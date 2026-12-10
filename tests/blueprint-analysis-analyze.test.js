import test from 'node:test';
import assert from 'node:assert/strict';

import {analyzeBlueprint} from '../src/engine/blueprint/analysis/analyze.js';
import {ANALYSIS_ERROR} from '../src/engine/blueprint/analysis/rules.js';
import {
    createVanillaAnalysisContext, itemId, recipeId,
    makeDoc, belt, inserter, machine, station, sprayer,
} from './helpers/blueprint-fixture.js';

const ctx = createVanillaAnalysisContext();
const IRON_ORE = itemId('铁矿');
const IRON_PLATE = itemId('铁块');
const IRON_RECIPE = recipeId('铁块', 1);

function chain(startIndex, length, options = {}) {
    const buildings = [];
    for (let i = 0; i < length; i += 1) {
        const index = startIndex + i;
        buildings.push(belt(index, {
            ...options,
            x: (options.x || 0) + i,
            output: i < length - 1 ? index + 1 : (options.tailOutput ?? -1),
            parameters: i === 0 ? (options.parameters || []) : [],
        }));
    }
    return {buildings, first: startIndex, last: startIndex + length - 1};
}

function assertFailure(report, code) {
    assert.equal(report.ok, false, `期望失败但得到 ok=true`);
    assert.equal(report.code, code, report.message);
    assert.deepEqual(report.products, []);
}

test('物流配送器未挂箱 → 忽略并警告，不阻塞分析', () => {
    const doc = makeDoc([{
        ...belt(1, {}),
        itemId: 2107,
        modelIndex: 371,
    }]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    assert.ok(report.warnings.some((w) => w.code === 'AN_W_UNSUPPORTED_BUILDING'));
});

test('分流器单入带无出带 → 不阻塞分析（入带流量回压，不计产物）', () => {
    const doc = makeDoc([
        belt(1, {parameters: [IRON_ORE, 0], output: 2}),
        {...belt(2, {x: 1, y: 0}), itemId: 2020, modelIndex: 38},
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
});


test('地基 1131 被连接引用 → 忽略不阻塞分析', () => {
    const doc = makeDoc([
        belt(1, {parameters: [IRON_ORE, 0], output: 2}),
        {...belt(2, {x: 1, y: 0}), itemId: 1131, modelIndex: 500},
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
});

test('储液罐 2106 作为仓储端点 → 不再整图拒绝', () => {
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, parameters: [IRON_ORE, 0]}),
        inserter(2, {from: 1, to: 3, x: 1, y: 0, x2: 2, y2: 0}),
        {...machine(3, {x: 2, y: 0}), itemId: 2106},
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
});

test('未连接的分流器被忽略，不阻塞分析', () => {
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, parameters: [IRON_ORE, 0]}),
        {...belt(2, {x: 20, y: 20}), itemId: 2020, modelIndex: 38},
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
});

test('outputObjIdx 指向不存在的建筑 → AN_E_BROKEN_LINK', () => {
    const doc = makeDoc([
        belt(1, {parameters: [IRON_ORE, 0], output: 999}),
    ]);
    assertFailure(analyzeBlueprint(doc, ctx), ANALYSIS_ERROR.BROKEN_LINK);
});

test('并带超过 3 个输入 → AN_E_MERGE_OVERFLOW', () => {
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, parameters: [IRON_ORE, 0], output: 10, outputToSlot: 1}),
        belt(2, {x: 0, y: 1, parameters: [IRON_ORE, 0], output: 10, outputToSlot: 2}),
        belt(3, {x: 0, y: 2, parameters: [IRON_ORE, 0], output: 10, outputToSlot: 3}),
        belt(4, {x: 0, y: 3, parameters: [IRON_ORE, 0], output: 10, outputToSlot: 1}),
        belt(10, {x: 5, y: 0}),
    ]);
    assertFailure(analyzeBlueprint(doc, ctx), ANALYSIS_ERROR.MERGE_OVERFLOW);
});

test('并带输入槽重复 → AN_E_SLOT_CONFLICT', () => {
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, parameters: [IRON_ORE, 0], output: 10, outputToSlot: 1}),
        belt(2, {x: 0, y: 1, parameters: [IRON_ORE, 0], output: 10, outputToSlot: 1}),
        belt(10, {x: 5, y: 0}),
    ]);
    assertFailure(analyzeBlueprint(doc, ctx), ANALYSIS_ERROR.SLOT_CONFLICT);
});

test('物流塔需求槽接收产物：R=60 C=0 → 剩余为最终产物', () => {
    const buildings = [];
    const input = chain(1, 3, {y: 0, parameters: [IRON_ORE, 0]});
    const output = chain(10, 2, {y: 5, tailOutput: 50});
    output.buildings[output.buildings.length - 1].outputToSlot = 0;
    buildings.push(
        ...input.buildings, ...output.buildings,
        machine(100, {itemId: 2302, recipeId: IRON_RECIPE}),
        inserter(200, {from: input.last, to: 100}),
        inserter(201, {from: 100, to: output.first}),
        station(50, {x: 20, y: 5, slots: [{itemId: IRON_PLATE, role: 2}]}),
    );
    const report = analyzeBlueprint(makeDoc(buildings), ctx);
    assert.equal(report.ok, true, report.message);
    const product = report.products.find((entry) => entry.itemId === IRON_PLATE);
    assert.ok(product);
    assert.equal(product.kind, 'final');
    assert.ok(Math.abs(product.rate - 60) < 1e-6, `实际 ${product.rate}`);
    assert.ok(Math.abs(product.evidence.stationReceived - 60) < 1e-6);
    assert.ok(Math.abs(product.evidence.surplus - 60) < 1e-6);
});

test('物流塔供应槽输入原料：C>R 不产生剩余产物', () => {
    const buildings = [];
    const input = chain(1, 3, {y: 0, input: 50, inputFromSlot: 0});
    const output = chain(10, 2, {y: 5});
    buildings.push(
        ...input.buildings, ...output.buildings,
        machine(100, {itemId: 2302, recipeId: IRON_RECIPE}),
        inserter(200, {from: input.last, to: 100}),
        inserter(201, {from: 100, to: output.first}),
        station(50, {x: 20, y: 0, slots: [{itemId: IRON_ORE, role: 1}]}),
    );
    const report = analyzeBlueprint(makeDoc(buildings), ctx);
    assert.equal(report.ok, true, report.message);
    const product = report.products.find((entry) => entry.itemId === IRON_PLATE);
    assert.ok(product);
    assert.equal(product.kind, 'final');
    assert.ok(Math.abs(product.rate - 60) < 1e-6, `实际 ${product.rate}`);
    assert.equal(report.products.some((entry) => entry.itemId === IRON_ORE), false);
});

test('电磁弹射器 2311：太阳帆外部供给 → 发射 30/min', () => {
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, parameters: [1501, 0]}),
        inserter(2, {from: 1, to: 3, x: 1, y: 0, x2: 2, y2: 0}),
        {...machine(3, {x: 2, y: 0}), itemId: 2311},
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    assert.deepEqual(report.launched, [{itemId: 1501, itemName: '太阳帆', perMinute: 30}]);
});

test('垂直发射井 2312：火箭外部供给 → 发射 7.5/min', () => {
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, parameters: [1503, 0]}),
        inserter(2, {from: 1, to: 3, x: 1, y: 0, x2: 2, y2: 0}),
        {...machine(3, {x: 2, y: 0}), itemId: 2312},
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    assert.deepEqual(report.launched, [{itemId: 1503, itemName: '小型运载火箭', perMinute: 7.5}]);
});

test('喷涂太阳帆喂弹射器：Mk.III 发射速率 ×1.75 = 52.5/min', () => {
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, parameters: [1501, 0], output: 2}),
        belt(2, {x: 1, y: 0}),
        inserter(3, {from: 2, to: 4, x: 2, y: 0, x2: 3, y2: 0}),
        {...machine(4, {x: 3, y: 0}), itemId: 2311},
        sprayer(9, {x: 0, y: 0}),
        belt(8, {x: 5, y: 0, parameters: [1143, 0], output: 9}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    assert.equal(report.launched.length, 1);
    assert.equal(report.launched[0].perMinute, 52.5);
});

test('分流器一入两出：入带外部铁矿按需供熔炉', () => {
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, parameters: [IRON_ORE, 0], output: 2}),
        {...machine(2, {x: 1, y: 0}), itemId: 2020},
        belt(3, {x: 2, y: 0, input: 2, inputFromSlot: 1}),
        inserter(4, {from: 3, to: 5, x: 3, y: 0, x2: 4, y2: 0}),
        machine(5, {x: 4, y: 0, recipeId: IRON_RECIPE}),
        belt(6, {x: 2, y: 1, input: 2, inputFromSlot: 2}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    const furnace = report.diagnostics.machineRates.find((m) => m.index === 5);
    assert.equal(furnace.inputs.get(IRON_ORE), 60);
});

test('分流器优先出口过滤与入带物品不一致 → 整图拒绝', () => {
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, parameters: [IRON_ORE, 0], output: 2}),
        {...machine(2, {x: 1, y: 0}), itemId: 2020, filterId: IRON_PLATE, parameters: [0, 1, 0, 0]},
        belt(3, {x: 2, y: 0, input: 2, inputFromSlot: 1}),
        belt(4, {x: 2, y: 1, input: 2, inputFromSlot: 2}),
    ]);
    assertFailure(analyzeBlueprint(doc, ctx), ANALYSIS_ERROR.MIXED_BELT);
});

test('分流器优先出口过滤与入带一致 → 按需供熔炉', () => {
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, parameters: [IRON_ORE, 0], output: 2}),
        {...machine(2, {x: 1, y: 0}), itemId: 2020, filterId: IRON_ORE, parameters: [1, 0, 0, 0]},
        belt(3, {x: 2, y: 0, input: 2, inputFromSlot: 0}),
        inserter(4, {from: 3, to: 5, x: 3, y: 0, x2: 4, y2: 0}),
        machine(5, {x: 4, y: 0, recipeId: IRON_RECIPE}),
        belt(6, {x: 2, y: 1, input: 2, inputFromSlot: 2}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    const furnace = report.diagnostics.machineRates.find((m) => m.index === 5);
    assert.equal(furnace.inputs.get(IRON_ORE), 60);
});

test('无配方分馏塔 → 反推出重氢分馏并警告', () => {
    const HYDROGEN = itemId('氢');
    const DEUTERIUM = itemId('重氢');
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, parameters: [HYDROGEN, 0]}),
        inserter(2, {from: 1, to: 3, x: 1, y: 0, x2: 2, y2: 0}),
        {...machine(3, {x: 2, y: 0}), itemId: 2314},
        inserter(4, {from: 3, to: 5, x: 3, y: 0, x2: 4, y2: 0}),
        belt(5, {x: 4, y: 0, parameters: [DEUTERIUM, 0]}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    assert.ok(report.warnings.some((w) => w.code === 'AN_W_RECIPE_INFERRED'));
    const frac = report.diagnostics.machineRates.find((m) => m.index === 3);
    assert.equal(frac.inferredRecipe > 0, true);
    assert.equal(frac.inputs.get(HYDROGEN), 0.6);
});

test('无配方研究站无法唯一推断 → 整图拒绝', () => {
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, parameters: [IRON_PLATE, 0]}),
        inserter(2, {from: 1, to: 3, x: 1, y: 0, x2: 2, y2: 0}),
        {...machine(3, {x: 2, y: 0}), itemId: 2901},
    ]);
    assertFailure(analyzeBlueprint(doc, ctx), ANALYSIS_ERROR.UNKNOWN_RECIPE);
});

test('无配方研究站按输入证据唯一命中电磁矩阵', () => {
    const COIL = itemId('磁线圈');
    const CIRCUIT = itemId('电路板');
    const MATRIX = itemId('电磁矩阵');
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, parameters: [COIL, 0]}),
        belt(6, {x: 0, y: 1, parameters: [CIRCUIT, 0]}),
        inserter(2, {from: 1, to: 3, x: 1, y: 0, x2: 2, y2: 0}),
        inserter(7, {from: 6, to: 3, x: 1, y: 1, x2: 2, y2: 0}),
        {...machine(3, {x: 2, y: 0}), itemId: 2901},
        inserter(4, {from: 3, to: 5, x: 3, y: 0, x2: 4, y2: 0}),
        belt(5, {x: 4, y: 0, parameters: [MATRIX, 0]}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    const lab = report.diagnostics.machineRates.find((m) => m.index === 3);
    assert.equal(lab.inferredRecipe > 0, true);
    assert.equal(lab.inputs.get(COIL), 20);
    assert.equal(lab.inputs.get(CIRCUIT), 20);
});

test('无配方采矿机按输出证据命中铁矿', () => {
    const doc = makeDoc([
        {...machine(1, {x: 0, y: 0}), itemId: 2301},
        inserter(2, {from: 1, to: 3, x: 1, y: 0, x2: 2, y2: 0}),
        belt(3, {x: 2, y: 0, parameters: [IRON_ORE, 0]}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    const miner = report.diagnostics.machineRates.find((m) => m.index === 1);
    assert.equal(miner.inferredRecipe > 0, true);
    assert.equal(miner.outputs.get(IRON_ORE), 30);
});

test('输出侧配送器：箱体盈余计配送运量，不作最终产物', () => {
    const doc = makeDoc([
        belt(10, {x: -2, y: 0, parameters: [IRON_ORE, 0]}),
        inserter(11, {from: 10, to: 1, x: -1, y: 0, x2: 0, y2: 0}),
        machine(1, {x: 0, y: 0, recipeId: IRON_RECIPE}),
        inserter(2, {from: 1, to: 3, x: 1, y: 0, x2: 2, y2: 0}),
        belt(3, {x: 2, y: 0, parameters: [IRON_PLATE, 0], output: 7}),
        belt(7, {x: 3, y: 0}),
        inserter(4, {from: 7, to: 5, x: 4, y: 0, x2: 5, y2: 0}),
        {...machine(5, {x: 5, y: 0}), itemId: 2101},
        {...machine(6, {x: 5, y: 0, z: 1}), itemId: 2107, filterId: IRON_PLATE, parameters: [2, 1, 30000, 1], inputObjIdx: 5},
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    assert.deepEqual(report.dispenserOut, [{itemId: IRON_PLATE, itemName: '铁块', perMinute: 60}]);
    assert.ok(report.warnings.some((w) => w.code === 'AN_W_DISPENSER_UNVERIFIED'));
    const plate = report.products.find((p) => p.itemId === IRON_PLATE);
    assert.ok(!plate || plate.kind !== 'final');
});

test('输入侧配送器：箱体作外部供料源供熔炉', () => {
    const doc = makeDoc([
        {...machine(1, {x: 0, y: 0}), itemId: 2101},
        {...machine(2, {x: 0, y: 0, z: 1}), itemId: 2107, filterId: IRON_ORE, parameters: [2, 2, 30000, 1], inputObjIdx: 1},
        inserter(3, {from: 1, to: 4, x: 1, y: 0, x2: 2, y2: 0}),
        belt(4, {x: 2, y: 0, parameters: [IRON_ORE, 0]}),
        inserter(5, {from: 4, to: 6, x: 3, y: 0, x2: 4, y2: 0}),
        machine(6, {x: 4, y: 0, recipeId: IRON_RECIPE}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    const furnace = report.diagnostics.machineRates.find((m) => m.index === 6);
    assert.equal(furnace.inputs.get(IRON_ORE), 60);
});

test('配送器过滤与箱体带流不一致 → 警告不拒绝', () => {
    const COPPER_PLATE = itemId('铜块');
    const doc = makeDoc([
        machine(1, {x: 0, y: 0, recipeId: IRON_RECIPE}),
        inserter(2, {from: 1, to: 3, x: 1, y: 0, x2: 2, y2: 0}),
        belt(3, {x: 2, y: 0, parameters: [IRON_PLATE, 0]}),
        inserter(4, {from: 3, to: 5, x: 3, y: 0, x2: 4, y2: 0}),
        {...machine(5, {x: 4, y: 0}), itemId: 2101},
        {...machine(6, {x: 4, y: 0, z: 1}), itemId: 2107, filterId: COPPER_PLATE, parameters: [2, 1, 30000, 1], inputObjIdx: 5},
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    assert.ok(report.warnings.some((w) => w.code === 'AN_W_DISPENSER_FILTER_MISMATCH'));
});
