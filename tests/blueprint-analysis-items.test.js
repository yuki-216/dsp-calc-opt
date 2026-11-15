import test from 'node:test';
import assert from 'node:assert/strict';

import {buildAnalysisGraph} from '../src/engine/blueprint/analysis/graph.js';
import {resolveBeltItems} from '../src/engine/blueprint/analysis/items.js';
import {ANALYSIS_ERROR} from '../src/engine/blueprint/analysis/rules.js';
import {
    createVanillaAnalysisContext, itemId, recipeId,
    makeDoc, belt, inserter, machine,
} from './helpers/blueprint-fixture.js';

const ctx = createVanillaAnalysisContext();
const IRON_ORE = itemId('铁矿');
const IRON_PLATE = itemId('铁块');
const GEAR = itemId('齿轮');
const IRON_RECIPE = recipeId('铁块', 1);
const GEAR_RECIPE = recipeId('齿轮', 4);
const CIRCUIT_RECIPE = recipeId('电路板', 4);

function resolve(buildings) {
    const graph = buildAnalysisGraph(makeDoc(buildings), ctx);
    return {graph, result: resolveBeltItems(graph, ctx)};
}

function assertAnalysisError(fn, code) {
    assert.throws(fn, (error) => {
        assert.equal(error.name, 'AnalysisError');
        assert.equal(error.code, code, error.message);
        return true;
    });
}

test('显式物品标记沿带链传播', () => {
    const {result} = resolve([
        belt(1, {parameters: [IRON_ORE, 0], output: 2}),
        belt(2, {output: 3}),
        belt(3, {}),
    ]);
    assert.equal(result.beltItems.get(1), IRON_ORE);
    assert.equal(result.beltItems.get(2), IRON_ORE);
    assert.equal(result.beltItems.get(3), IRON_ORE);
    assert.equal(result.evidence[0].source, 'belt-marker');
});

test('分拣器 FilterID 作为直接证据', () => {
    const {result} = resolve([
        belt(1, {output: 2}),
        belt(2, {}),
        machine(10, {itemId: 2302, recipeId: IRON_RECIPE}),
        inserter(20, {from: 2, to: 10, filterId: IRON_ORE}),
    ]);
    assert.equal(result.beltItems.get(1), IRON_ORE);
    assert.equal(result.beltItems.get(2), IRON_ORE);
    assert.ok(result.evidence.some((entry) => entry.source === 'inserter-filter'));
});

test('单原料配方可唯一推断输入带物品', () => {
    const {result} = resolve([
        belt(1, {output: 2}),
        belt(2, {}),
        // 齿轮配方只有铁块一种原料；无标记无过滤也能唯一推断
        machine(10, {itemId: 2303, recipeId: GEAR_RECIPE}),
        inserter(20, {from: 2, to: 10}),
    ]);
    assert.equal(result.beltItems.get(1), IRON_PLATE);
    assert.equal(result.beltItems.get(2), IRON_PLATE);
});

test('单产物配方可唯一推断输出带物品', () => {
    const {result} = resolve([
        belt(1, {output: 2}),
        belt(2, {}),
        machine(10, {itemId: 2303, recipeId: GEAR_RECIPE}),
        inserter(20, {from: 10, to: 2}),
    ]);
    assert.equal(result.beltItems.get(1), GEAR);
    assert.equal(result.beltItems.get(2), GEAR);
});

test('带↔带分拣器把两条带合并为同一物品链', () => {
    const {result} = resolve([
        belt(1, {parameters: [IRON_PLATE, 0]}),
        belt(2, {}),
        inserter(20, {from: 1, to: 2, filterId: IRON_PLATE}),
    ]);
    assert.equal(result.beltItems.get(1), IRON_PLATE);
    assert.equal(result.beltItems.get(2), IRON_PLATE);
});

test('多原料配方 + 无标记输入带 → AN_E_ITEM_AMBIGUOUS', () => {
    assertAnalysisError(() => resolve([
        belt(1, {output: 2}),
        belt(2, {output: 3}),
        belt(3, {}),
        machine(10, {itemId: 2303, recipeId: CIRCUIT_RECIPE}),
        inserter(20, {from: 3, to: 10}),
    ]), ANALYSIS_ERROR.ITEM_AMBIGUOUS);
});

test('标记物品不在配方端口 → AN_E_ITEM_CONFLICT', () => {
    assertAnalysisError(() => resolve([
        belt(1, {parameters: [IRON_ORE, 0]}),
        machine(10, {itemId: 2303, recipeId: GEAR_RECIPE}),
        inserter(20, {from: 1, to: 10}),
    ]), ANALYSIS_ERROR.ITEM_CONFLICT);
});

test('同一带链出现两个物品标记 → AN_E_MIXED_BELT', () => {
    assertAnalysisError(() => resolve([
        belt(1, {parameters: [IRON_ORE, 0], output: 2}),
        belt(2, {parameters: [IRON_PLATE, 0]}),
    ]), ANALYSIS_ERROR.MIXED_BELT);
});

test('未知物品标记 → AN_E_UNKNOWN_ITEM', () => {
    assertAnalysisError(() => resolve([
        belt(1, {parameters: [9999, 0]}),
    ]), ANALYSIS_ERROR.UNKNOWN_ITEM);
});
