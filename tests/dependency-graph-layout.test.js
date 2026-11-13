import test from 'node:test';
import assert from 'node:assert/strict';

import {compute_item_layers, filter_layering_edges} from '../src/dependency-graph-layout.js';

test('无环图:原料层0,产物按 1+max(原料层) 逐层加深', () => {
    const items = new Set(['铁矿', '铁块', '齿轮', '铜块', '电动机']);
    const edges = [
        {from: '铁块', to: '铁矿'},
        {from: '齿轮', to: '铁块'},
        {from: '电动机', to: '铁块'},
        {from: '电动机', to: '齿轮'},
        {from: '电动机', to: '铜块'},
    ];
    const layers = compute_item_layers(items, edges);
    assert.equal(layers.get('铁矿'), 0);
    assert.equal(layers.get('铜块'), 0);
    assert.equal(layers.get('铁块'), 1);
    assert.equal(layers.get('齿轮'), 2);
    assert.equal(layers.get('电动机'), 3);
});

test('氢→临界光子 分层时始终忽略（渲染保留）:重氢非直接采集时全图可分层', () => {
    // 回路:氢→临界光子(对撞机副产氢)→引力透镜(透镜配方)→奇异物质→重氢→氢
    const items = new Set(['可燃冰', '原油', '金刚石', '铁矿', '氢', '重氢', '奇异物质',
        '引力透镜', '临界光子', '反物质', '磁线圈', '电磁矩阵', '宇宙矩阵']);
    const edges = [
        {from: '氢', to: '可燃冰'},
        {from: '氢', to: '原油'},
        {from: '氢', to: '临界光子'},       // 分层时忽略的副产边（渲染保留）
        {from: '临界光子', to: '引力透镜'},  // 透镜配方:保留
        {from: '引力透镜', to: '金刚石'},
        {from: '引力透镜', to: '奇异物质'},
        {from: '奇异物质', to: '重氢'},
        {from: '重氢', to: '氢'},           // 重氢非直接采集:回路成立
        {from: '反物质', to: '临界光子'},
        {from: '电磁矩阵', to: '磁线圈'},
        {from: '磁线圈', to: '铁矿'},
        {from: '宇宙矩阵', to: '反物质'},
        {from: '宇宙矩阵', to: '电磁矩阵'},
    ];
    const layers = compute_item_layers(items, edges);

    assert.equal(layers.size, items.size);
    for (const item of ['可燃冰', '原油', '金刚石', '铁矿']) {
        assert.equal(layers.get(item), 0, `${item} 应在层0`);
    }
    assert.equal(layers.get('氢'), 1);
    assert.equal(layers.get('重氢'), 2);
    assert.equal(layers.get('奇异物质'), 3);
    assert.equal(layers.get('引力透镜'), 4);
    assert.equal(layers.get('临界光子'), 5);
    assert.equal(layers.get('反物质'), 6);
    assert.equal(layers.get('磁线圈'), 1);
    assert.equal(layers.get('电磁矩阵'), 2);
    assert.equal(layers.get('宇宙矩阵'), 7);

    const filtered = filter_layering_edges(edges);
    assert.ok(!filtered.some(e => e.from === '氢' && e.to === '临界光子'),
        '氢→临界光子 应在分层时忽略');
    assert.ok(filtered.some(e => e.from === '临界光子' && e.to === '引力透镜'),
        '应保留 临界光子→引力透镜');

    for (const {from, to} of filtered) {
        assert.ok(layers.get(from) >= layers.get(to) + 1, `${from}(${layers.get(from)}) 应深于 ${to}(${layers.get(to)})`);
    }
});

test('重氢走直接采集配方时,分层仍忽略 氢→临界光子（渲染保留）', () => {
    // 没有 重氢→氢,原本无环;但分层仍忽略该副产边（渲染保留）
    const items = new Set(['氢', '临界光子', '引力透镜', '奇异物质', '重氢']);
    const edges = [
        {from: '氢', to: '临界光子'},
        {from: '临界光子', to: '引力透镜'},
        {from: '引力透镜', to: '奇异物质'},
        {from: '奇异物质', to: '重氢'},
    ];
    const filtered = filter_layering_edges(edges);
    assert.equal(filtered.length, 3);
    assert.ok(!filtered.some(e => e.from === '氢' && e.to === '临界光子'));

    const layers = compute_item_layers(items, edges);
    assert.equal(layers.size, items.size);
    assert.equal(layers.get('氢'), 0);
    assert.equal(layers.get('重氢'), 0);
    assert.equal(layers.get('奇异物质'), 1);
    assert.equal(layers.get('引力透镜'), 2);
    assert.equal(layers.get('临界光子'), 3);
});

test('临界光子走无中生有配方时,分层仍忽略该边,孤立节点安全', () => {
    const items = new Set(['氢', '临界光子', '重氢']);
    const edges = [
        {from: '氢', to: '临界光子'},
        {from: '重氢', to: '氢'},
    ];
    const filtered = filter_layering_edges(edges);
    assert.equal(filtered.length, 1);
    assert.deepEqual(filtered[0], {from: '重氢', to: '氢'});

    const layers = compute_item_layers(items, edges);
    assert.equal(layers.size, items.size);
    assert.equal(layers.get('临界光子'), 0);
});

test('分层只忽略 氢→临界光子,两种透镜边和其他边都保留', () => {
    const edges = [
        {from: '临界光子', to: '引力透镜'},
        {from: '临界光子', to: '黑雾引力透镜'},
        {from: '氢', to: '临界光子'},
        {from: '临界光子', to: '其他'},
        {from: '引力透镜', to: '奇异物质'},
        {from: '奇异物质', to: '重氢'},
        {from: '重氢', to: '氢'},
    ];
    const filtered = filter_layering_edges(edges);
    assert.equal(filtered.length, edges.length - 1);
    assert.ok(!filtered.some(e => e.from === '氢' && e.to === '临界光子'));
    assert.ok(filtered.some(e => e.from === '临界光子' && e.to === '引力透镜'));
    assert.ok(filtered.some(e => e.from === '临界光子' && e.to === '黑雾引力透镜'));
    assert.ok(filtered.some(e => e.from === '临界光子' && e.to === '其他'));
});

test('黑雾透镜配方:分层同样只忽略 氢→临界光子,临界光子跟随黑雾透镜链', () => {
    // 氢→临界光子→黑雾引力透镜→引力透镜→奇异物质→重氢→氢
    const items = new Set(['可燃冰', '原油', '金刚石', '铁矿', '氢', '重氢', '奇异物质',
        '引力透镜', '黑雾引力透镜', '临界光子', '黑雾矩阵', '电磁矩阵']);
    const edges = [
        {from: '氢', to: '可燃冰'},
        {from: '氢', to: '原油'},
        {from: '氢', to: '临界光子'},
        {from: '临界光子', to: '黑雾引力透镜'},
        {from: '黑雾引力透镜', to: '引力透镜'},
        {from: '黑雾引力透镜', to: '黑雾矩阵'},
        {from: '引力透镜', to: '金刚石'},
        {from: '引力透镜', to: '奇异物质'},
        {from: '奇异物质', to: '重氢'},
        {from: '重氢', to: '氢'},
        {from: '电磁矩阵', to: '铁矿'},
    ];
    const layers = compute_item_layers(items, edges);

    assert.equal(layers.size, items.size);
    for (const item of ['可燃冰', '原油', '金刚石', '铁矿', '黑雾矩阵']) {
        assert.equal(layers.get(item), 0, `${item} 应在层0`);
    }
    assert.equal(layers.get('氢'), 1);
    assert.equal(layers.get('重氢'), 2);
    assert.equal(layers.get('奇异物质'), 3);
    assert.equal(layers.get('引力透镜'), 4);
    assert.equal(layers.get('黑雾引力透镜'), 5);
    assert.equal(layers.get('临界光子'), 6);
    assert.equal(layers.get('电磁矩阵'), 1);

    const filtered = filter_layering_edges(edges);
    assert.ok(!filtered.some(e => e.from === '氢' && e.to === '临界光子'));
    assert.ok(filtered.some(e => e.from === '临界光子' && e.to === '黑雾引力透镜'));

    for (const {from, to} of filtered) {
        assert.ok(layers.get(from) >= layers.get(to) + 1, `${from}(${layers.get(from)}) 应深于 ${to}(${layers.get(to)})`);
    }
});
