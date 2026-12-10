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

test('物流配送器 2107 → 整图回退', () => {
    const doc = makeDoc([{
        ...belt(1, {}),
        itemId: 2107,
        modelIndex: 371,
    }]);
    assertFailure(analyzeBlueprint(doc, ctx), ANALYSIS_ERROR.DISPENSER_UNSUPPORTED);
});

test('分流器参与物流 → 不支持建筑', () => {
    const doc = makeDoc([
        belt(1, {parameters: [IRON_ORE, 0], output: 2}),
        {...belt(2, {x: 1, y: 0}), itemId: 2020, modelIndex: 38},
    ]);
    assertFailure(analyzeBlueprint(doc, ctx), ANALYSIS_ERROR.UNSUPPORTED_BUILDING);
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
