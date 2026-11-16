import test from 'node:test';
import assert from 'node:assert/strict';

import {buildAnalysisGraph} from '../src/engine/blueprint/analysis/graph.js';
import {analyzeCollision} from '../src/engine/blueprint/analysis/collision/analyze-collision.js';
import {getDefaultColliderCatalog} from '../src/engine/blueprint/analysis/collision/catalog.js';
import {colliderToLocalBox} from '../src/engine/blueprint/analysis/collision/frame.js';
import {boxesOverlap, segmentDistanceSquared} from '../src/engine/blueprint/analysis/collision/obb.js';
import {
    createVanillaAnalysisContext, recipeId,
    makeDoc, belt, inserter, machine, powerPole,
} from './helpers/blueprint-fixture.js';

const ctx = createVanillaAnalysisContext();
const catalog = getDefaultColliderCatalog();
const IRON_RECIPE = recipeId('铁块', 1);

function graphOf(buildings) {
    return buildAnalysisGraph(makeDoc(buildings), ctx);
}

test('碰撞目录：版本、模型解析与建造盒', () => {
    assert.equal(catalog.buildId, '25955035');
    assert.equal(catalog.version, '0.10.35.29151');
    const model = catalog.resolve(2303, 65);
    assert.ok(model);
    assert.ok(model.colliders.length > 0);
    assert.equal(catalog.resolve(9999, 9999), null);
});

test('OBB：相交、分离、相切不判交叠', () => {
    const unit = {half: [1, 1, 1], axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]]};
    const at = (x) => ({center: [x, 0, 0], ...unit});
    assert.equal(boxesOverlap(at(0), at(1)), true);
    assert.equal(boxesOverlap(at(0), at(3)), false);
    assert.equal(boxesOverlap(at(0), at(2)), false, '相切不算正体积交叠');
    assert.equal(segmentDistanceSquared(at(0), [2, 0, 0], [3, 0, 0]), 1);
});

test('坐标适配：yaw 0/90 的建造盒朝向', () => {
    const assembler = {localOffset: {x: 10, y: 20, z: 0}, yaw: 0};
    const model = catalog.resolve(2303, 65);
    const box0 = colliderToLocalBox(assembler, model.colliders[0]);
    assert.ok(box0);
    // Unity y(up) → blueprint z；Unity z(forward) → blueprint y
    assert.ok(Math.abs(box0.axes[1][2]) > 0.99, '第二轴应为 +Z（高度）');

    const rotated = colliderToLocalBox({...assembler, yaw: 90}, model.colliders[0]);
    assert.ok(rotated);
    const dotZ0 = Math.abs(rotated.axes[0][2]);
    assert.ok(dotZ0 < 1e-6, 'yaw 旋转不应改变轴的高度分量');
});

test('静态建筑重叠 → 冲突', () => {
    const result = analyzeCollision(graphOf([
        machine(1, {itemId: 2303, recipeId: IRON_RECIPE, x: 10, y: 10}),
        machine(2, {itemId: 2303, recipeId: IRON_RECIPE, x: 10, y: 10}),
    ]), {catalog});
    assert.equal(result.ok, false);
    assert.ok(result.conflicts.some((entry) => entry.type === 'static'));
});

test('分开 4 m 的建筑不冲突', () => {
    const result = analyzeCollision(graphOf([
        machine(1, {itemId: 2303, recipeId: IRON_RECIPE, x: 10, y: 10}),
        machine(2, {itemId: 2303, recipeId: IRON_RECIPE, x: 14, y: 10}),
    ]), {catalog});
    assert.equal(result.ok, true);
});

test('带节点侵占建筑盒 → 冲突；有分拣器连接则豁免', () => {
    const unlinked = analyzeCollision(graphOf([
        machine(1, {itemId: 2303, recipeId: IRON_RECIPE, x: 10, y: 10}),
        belt(2, {x: 10, y: 8.6, parameters: [1101, 0]}),
    ]), {catalog});
    assert.equal(unlinked.ok, false);
    assert.ok(unlinked.conflicts.some((entry) => entry.type === 'belt-building'));

    const linked = analyzeCollision(graphOf([
        machine(1, {itemId: 2303, recipeId: IRON_RECIPE, x: 10, y: 10}),
        belt(2, {x: 10, y: 8.6, parameters: [1101, 0]}),
        inserter(3, {from: 2, to: 1, x: 10, y: 8.6, x2: 10, y2: 10, distance: 2}),
    ]), {catalog});
    assert.equal(linked.ok, true);
});

test('带↔带：native 只报未验证；source-conservative 报 0.46m 保守告警', () => {
    const buildings = [
        belt(1, {x: 0, y: 0, output: 2}),
        belt(2, {x: 2, y: 0}),
        belt(3, {x: 1, y: -1, output: 4}),
        belt(4, {x: 1, y: 1}),
    ];
    const native = analyzeCollision(graphOf(buildings), {catalog});
    assert.equal(native.ok, true);
    assert.equal(native.mode, 'native');
    assert.ok(native.conservative.length > 0, '仍提示带段接近，但标为未验证');
    assert.ok(native.conservative.every((entry) => entry.severity === 'unverified'));

    const conservative = analyzeCollision(graphOf(buildings), {catalog, mode: 'source-conservative'});
    assert.equal(conservative.ok, true);
    assert.ok(conservative.conservative.length > 0);
    assert.ok(conservative.conservative.every((entry) => entry.severity === 'conservative'));
});

test('分拣器跨度超出范围 → 冲突', () => {
    const result = analyzeCollision(graphOf([
        machine(1, {itemId: 2303, recipeId: IRON_RECIPE, x: 0, y: 10}),
        belt(2, {x: 0, y: 0, parameters: [1101, 0]}),
        inserter(3, {from: 2, to: 1, x: 0, y: 0, x2: 0, y2: 10, distance: 3}),
    ]), {catalog});
    assert.equal(result.ok, false);
    assert.ok(result.conflicts.some((entry) => entry.rule === 'inserter-span-length'));
});

test('1.5 格外的电塔不误报：网格→米后实际不重叠', () => {
    // 1.5 格≈1.885 m；熔炉半宽 1.45 + 电塔半宽 0.3 = 1.75 m
    const result = analyzeCollision(graphOf([
        machine(1, {itemId: 2302, recipeId: IRON_RECIPE, x: 10, y: 10}),
        powerPole(2, {x: 11.5, y: 10}),
    ]), {catalog});
    assert.equal(result.ok, true);
    assert.equal(result.conflicts.length, 0);
});

test('1.3 格外的电塔仍判相交：换算后确实重叠', () => {
    const result = analyzeCollision(graphOf([
        machine(1, {itemId: 2302, recipeId: IRON_RECIPE, x: 10, y: 10}),
        powerPole(2, {x: 11.3, y: 10}),
    ]), {catalog});
    assert.equal(result.ok, false);
    assert.ok(result.conflicts.some((entry) => entry.type === 'static'));
});

test('电塔自身参与静态碰撞', () => {
    const result = analyzeCollision(graphOf([
        powerPole(1, {x: 5, y: 5}),
        machine(2, {itemId: 2303, recipeId: IRON_RECIPE, x: 5, y: 5}),
    ]), {catalog});
    assert.equal(result.ok, false);
});

test('分拣器之间按原生动态拉伸盒互撞', () => {
    const result = analyzeCollision(graphOf([
        machine(1, {itemId: 2303, recipeId: IRON_RECIPE, x: 0, y: 10}),
        machine(2, {itemId: 2303, recipeId: IRON_RECIPE, x: 0.2, y: 10}),
        belt(3, {x: 0, y: 0, parameters: [1101, 0]}),
        belt(4, {x: 0.2, y: 0, parameters: [1101, 0]}),
        inserter(5, {from: 3, to: 1, x: 0, y: 0, x2: 0, y2: 10, distance: 3}),
        inserter(6, {from: 4, to: 2, x: 0.2, y: 0, x2: 0.2, y2: 10, distance: 3}),
    ]), {catalog});
    assert.ok(result.conflicts.some((entry) => entry.type === 'inserter-inserter'), JSON.stringify(result.conflicts));
});
