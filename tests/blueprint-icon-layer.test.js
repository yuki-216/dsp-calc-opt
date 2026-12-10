import test from 'node:test';
import assert from 'node:assert/strict';

import * as THREE from 'three';

import {
    IconLayer, cullOverlaps, iconPushDistance,
    PROLIFERATOR_LEVEL_COLORS, PRODUCTION_MODE_COLORS,
} from '../src/engine/blueprint/preview/icon-layer.js';

test('iconPushDistance：沿线推距覆盖自身包围球，且不为 0/NaN', () => {
    // 研究站：高 4 m、底宽 ~3 m → 半高 2、半径 1.5，推距应略大于 hypot(2, 1.5) = 2.5
    const push = iconPushDistance({top: 4, bottom: 0, foot: 3});
    assert.ok(push > Math.hypot(2, 1.5), `推距 ${push} 应超过包围球半径`);
    assert.ok(push < Math.hypot(2, 1.5) + 0.2, '余量不能太大，否则图标会浮到别的机器前面');
    // 缺字段时用默认值，不产生 NaN / 负数
    for (const info of [{}, {top: 2}, {top: 8, bottom: 1, foot: 6}]) {
        const value = iconPushDistance(info);
        assert.ok(Number.isFinite(value) && value > 0, `info=${JSON.stringify(info)} → ${value}`);
    }
    // 更高的机器推得更远（熔炉 vs 研究站）
    assert.ok(iconPushDistance({top: 8, bottom: 0, foot: 2}) > iconPushDistance({top: 2, bottom: 0, foot: 2}));
});

test('cullOverlaps：按深度近的优先，重叠的后一个隐藏', () => {
    const xs = [10, 12];
    const ys = [10, 10];
    const depth = [100, 10];          // 第二个更近
    const candidate = new Uint8Array([1, 1]);
    const visible = cullOverlaps(xs, ys, depth, candidate, 24);
    assert.equal(visible[0], 0, '远的被更近的重叠挡住');
    assert.equal(visible[1], 1);
});

test('cullOverlaps：距离足够远都显示；候选为 0 的不显示', () => {
    const visible = cullOverlaps([0, 100, 50], [0, 0, 0], [1, 2, 3], new Uint8Array([1, 1, 0]), 24);
    assert.equal(visible[0], 1);
    assert.equal(visible[1], 1);
    assert.equal(visible[2], 0);
});

test('增产指示色：等级色是游戏内图标主色（Mk.I 金 / Mk.II 绿 / Mk.III 蓝），环色区分模式', () => {
    assert.equal(PROLIFERATOR_LEVEL_COLORS[0], null);
    const [r1, g1, b1] = PROLIFERATOR_LEVEL_COLORS[1];
    assert.ok(r1 > g1 && g1 > b1, 'Mk.I 偏金黄（红>绿>蓝）');
    const [r2, g2, b2] = PROLIFERATOR_LEVEL_COLORS[2];
    assert.ok(g2 > r2 && g2 > b2, 'Mk.II 偏绿');
    const [r3, g3, b3] = PROLIFERATOR_LEVEL_COLORS[3];
    assert.ok(b3 > g3 && b3 > r3, 'Mk.III 偏蓝');

    // 环色：增产金色、加速青色，两者必须可区分
    const product = PRODUCTION_MODE_COLORS[2];
    const speed = PRODUCTION_MODE_COLORS[1];
    assert.ok(product[0] > 0.9 && product[2] < 0.4, '增产环金色');
    assert.ok(speed[2] > 0.9 && speed[0] < 0.4, '加速环青色');
});

/** 构造一个不走图集加载的图标层（直接塞实例几何） */
function makeLayer(items) {
    const layer = Object.create(IconLayer.prototype);
    const ring = new Float32Array(items.length * 4);
    const fill = new Float32Array(items.length * 4);
    const geometry = {
        attributes: {aRing: {array: ring, needsUpdate: false}, aFill: {array: fill, needsUpdate: false}},
        getAttribute(name) { return this.attributes[name]; },
    };
    items.forEach((item, i) => {
        if (item.ring) ring.set([...item.ring, 1], i * 4);
        if (item.fill) fill.set([...item.fill, 0.9], i * 4);
    });
    layer.geometry = geometry;
    layer._items = items;
    return {layer, ring, fill};
}

test('applyEffects：只给生效的建筑写环色/填充，其它清零', () => {    const {layer, ring, fill} = makeLayer([
        {center: {x: 0, y: 0, z: 0}, uv: [0, 0, 1, 1], buildingIndex: 10},
        {center: {x: 1, y: 0, z: 0}, uv: [0, 0, 1, 1], buildingIndex: 11},
        {center: {x: 2, y: 0, z: 0}, uv: [0, 0, 1, 1], buildingIndex: undefined}, // 标记图标
    ]);
    layer.applyEffects((index) => (index === 10
        ? {ring: PRODUCTION_MODE_COLORS[2], fill: PROLIFERATOR_LEVEL_COLORS[3]}
        : null));
    assert.deepEqual([...ring.slice(0, 4)].map((v) => Math.round(v * 100) / 100),
        [0.98, 0.72, 0.2, 1], '增产环金色');
    assert.deepEqual([...fill.slice(0, 4)].map((v) => Math.round(v * 100) / 100),
        [0.01, 0.48, 0.75, 0.9], 'Mk.III 蓝填充');
    assert.deepEqual([...ring.slice(4, 8)], [0, 0, 0, 0], '未生效机器无环');
    assert.deepEqual([...fill.slice(4, 8)], [0, 0, 0, 0], '未生效机器无填充');
    assert.deepEqual([...ring.slice(8, 12)], [0, 0, 0, 0], '标记图标无环');
    assert.equal(layer.geometry.getAttribute('aRing').needsUpdate, true);
});

test('图集加载失败：failed 置位、onError 回调、retry 用同一批图标再试', async () => {
    const errors = [];
    const layer = new IconLayer(new THREE.Group(), {
        url: 'https://invalid.example/icon.png',
        onError: (_err, url) => errors.push(url),
    });
    const items = [{center: {x: 0, y: 0, z: 0}, uv: [0, 0, 1, 1]}];
    assert.equal(await layer.build(items), 0, '失败时不画');
    assert.equal(layer.failed, true);
    assert.deepEqual(errors, ['https://invalid.example/icon.png']);
    assert.equal(await layer.retry(), 0, '仍失败时不画');
    assert.equal(errors.length, 2, '重试再次失败应再次回调');
    layer.dispose();
});
