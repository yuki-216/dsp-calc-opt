import test from 'node:test';
import assert from 'node:assert/strict';

import {analyzeBlueprint} from '../src/engine/blueprint/analysis/analyze.js';
import {ANALYSIS_ERROR} from '../src/engine/blueprint/analysis/rules.js';
import {
    createVanillaAnalysisContext, itemId, recipeId,
    makeDoc, belt, inserter, machine, station, sprayer, piler, storage,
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

test('喷涂太阳帆喂弹射器：Mk.III 发射速率 ×2 = 60/min', () => {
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
    assert.equal(report.launched[0].perMinute, 60);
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

test('分流器优先口：优先出口先填满，其余出口分剩余（与并带直行先行同口径）', () => {
    // 熔炉产铁块 60/min 经分流器分给两台齿轮机（各耗 45）：
    // 优先口（槽 0）先行拿满 45，另一出口只剩 15（执行率 1/3）；
    // 无优先标记时按需求比例均分，各 30（执行率 2/3）。
    const GEAR_RECIPE = recipeId('齿轮', 4);
    const splitterDoc = (parameters) => makeDoc([
        belt(1, {x: 0, y: 0, parameters: [IRON_ORE, 0]}),
        inserter(10, {from: 1, to: 100, x: 0, y: 0, x2: 0, y2: 1}),
        machine(100, {x: 0, y: 1, itemId: 2302, recipeId: IRON_RECIPE}),
        inserter(11, {from: 100, to: 4, x: 0, y: 1, x2: 0, y2: 2}),
        belt(4, {x: 0, y: 2, parameters: [IRON_PLATE, 0], output: 41}),
        belt(41, {x: 1, y: 2, output: 2}),
        {...machine(2, {x: 2, y: 2}), itemId: 2020, filterId: IRON_PLATE, parameters},
        belt(5, {x: 2, y: 0, input: 2, inputFromSlot: 0}),
        belt(6, {x: 2, y: 4, input: 2, inputFromSlot: 2}),
        machine(201, {x: 3, y: 0, itemId: 2303, recipeId: GEAR_RECIPE}),
        machine(202, {x: 3, y: 4, itemId: 2303, recipeId: GEAR_RECIPE}),
        inserter(12, {from: 5, to: 201, x: 2, y: 0, x2: 3, y2: 0}),
        inserter(13, {from: 6, to: 202, x: 2, y: 4, x2: 3, y2: 4}),
        belt(7, {x: 4, y: 0}),
        belt(8, {x: 4, y: 4}),
        inserter(14, {from: 201, to: 7, x: 3, y: 0, x2: 4, y2: 0}),
        inserter(15, {from: 202, to: 8, x: 3, y: 4, x2: 4, y2: 4}),
    ]);
    const rateOf = (report, index) => report.diagnostics.machineRates.find((m) => m.index === index)?.rate;

    const priority = analyzeBlueprint(splitterDoc([1, 0, 0, 0]), ctx);
    assert.equal(priority.ok, true, priority.message);
    assert.ok(Math.abs(rateOf(priority, 201) - 1) < 1e-6, `priority outlet rate ${rateOf(priority, 201)}`);
    assert.ok(Math.abs(rateOf(priority, 202) - 1 / 3) < 1e-6, `other outlet rate ${rateOf(priority, 202)}`);

    const fair = analyzeBlueprint(splitterDoc([0, 0, 0, 0]), ctx);
    assert.equal(fair.ok, true, fair.message);
    assert.ok(Math.abs(rateOf(fair, 201) - 2 / 3) < 1e-6, `fair A rate ${rateOf(fair, 201)}`);
    assert.ok(Math.abs(rateOf(fair, 202) - 2 / 3) < 1e-6, `fair B rate ${rateOf(fair, 202)}`);
});

test('分馏塔直连带：稳态模型 1 层（吞吐 1800/min、重氢 18/min）', () => {
    const HYDROGEN = itemId('氢');
    const DEUTERIUM = itemId('重氢');
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, itemId: 2003, parameters: [HYDROGEN, 0], output: 3}),
        {...machine(3, {x: 2, y: 0}), itemId: 2314},
        belt(5, {x: 4, y: 0, itemId: 2003, parameters: [DEUTERIUM, 0], input: 3}),
        belt(6, {x: 2, y: 1, itemId: 2003, parameters: [HYDROGEN, 0], input: 3}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    assert.equal(report.warnings.some((w) => w.code === 'AN_W_RECIPE_INFERRED'), false);
    const frac = report.diagnostics.machineRates.find((m) => m.index === 3);
    assert.equal(frac.fractionator.layers, 1);
    assert.equal(frac.fractionator.throughputPerMinute, 1800);
    assert.equal(frac.fractionator.prob, 0.01);
    // 黑盒单塔组：对外只有净耗氢 = 重氢产出（铭牌 18），回流不进产出账
    assert.equal(frac.fractionator.cluster, true);
    assert.equal(frac.fractionator.Dmax, 18);
    assert.equal(frac.fractionator.towers[0].R, 1800);
    assert.equal(frac.inputs.get(HYDROGEN), 18);
    assert.equal(frac.outputs.get(DEUTERIUM), 18);
    assert.equal(frac.outputs.has(HYDROGEN), false);
    assert.equal(frac.rate, 1);
    assert.equal(frac.powerKw, 720);
});

test('分馏塔吃塔出 4 层氢：吞吐 7200/min、重氢 72/min', () => {
    const HYDROGEN = itemId('氢');
    const DEUTERIUM = itemId('重氢');
    const doc = makeDoc([
        station(1, {x: 0, y: 0, slots: [{itemId: HYDROGEN, role: 1}]}),
        belt(2, {x: 1, y: 0, itemId: 2003, parameters: [HYDROGEN, 0], input: 1, inputFromSlot: 0, output: 3}),
        {...machine(3, {x: 3, y: 0}), itemId: 2314},
        belt(5, {x: 5, y: 0, itemId: 2003, parameters: [DEUTERIUM, 0], input: 3}),
        // 回流带需承载 (1−p)·R=7128/min：首格双集装机翻倍到 4 层（格容量按处理后层数）才不背压
        belt(6, {x: 3, y: 1, itemId: 2003, parameters: [HYDROGEN, 0], input: 3, output: 7}),
        belt(7, {x: 4, y: 1, itemId: 2003, parameters: [HYDROGEN, 0]}),
        piler(8, {x: 3, y: 1}),
        piler(9, {x: 3, y: 1}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    const frac = report.diagnostics.machineRates.find((m) => m.index === 3);
    assert.equal(frac.fractionator.layers, 4);
    assert.equal(frac.fractionator.throughputPerMinute, 7200);
    assert.equal(frac.outputs.get(DEUTERIUM), 72);
    assert.equal(frac.rate, 1);
    assert.equal(frac.powerKw, 3960);
});

test('分馏塔输入带喷涂 Mk.III：成功率翻倍（p=2%）', () => {
    const HYDROGEN = itemId('氢');
    const DEUTERIUM = itemId('重氢');
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, itemId: 2003, parameters: [HYDROGEN, 0], output: 2}),
        belt(2, {x: 1, y: 0, itemId: 2003, output: 3}),
        {...machine(3, {x: 2, y: 0}), itemId: 2314},
        belt(5, {x: 4, y: 0, itemId: 2003, parameters: [DEUTERIUM, 0], input: 3}),
        belt(6, {x: 2, y: 1, itemId: 2003, parameters: [HYDROGEN, 0], input: 3}),
        sprayer(9, {x: 0, y: 0}),
        belt(8, {x: 5, y: 0, parameters: [1143, 0], output: 9}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    const frac = report.diagnostics.machineRates.find((m) => m.index === 3);
    assert.equal(frac.fractionator.sprayLevel, 3);
    assert.equal(frac.fractionator.prob, 0.02);
    assert.equal(frac.outputs.get(DEUTERIUM), 36);
    assert.equal(frac.powerKw, 1800);
});

test('分馏塔回流并回输入带：黑盒组净额账（新鲜带仅补净缺口）', () => {
    const HYDROGEN = itemId('氢');
    const DEUTERIUM = itemId('重氢');
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, itemId: 2003, parameters: [HYDROGEN, 0], output: 4}),
        belt(4, {x: 1, y: 0, itemId: 2003, parameters: [HYDROGEN, 0], output: 3}),
        belt(5, {x: 2, y: 1, itemId: 2003, parameters: [HYDROGEN, 0], input: 3, output: 4}),
        {...machine(3, {x: 3, y: 0}), itemId: 2314},
        belt(6, {x: 5, y: 0, itemId: 2003, parameters: [DEUTERIUM, 0], input: 3}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    assert.equal(report.warnings.some((w) => w.code === 'AN_W_FRACTIONATOR_LOOP_CLOSED'), false);
    // 氢在塔内循环必然同时有内部产出与外部补料，不应误报断链
    assert.equal(report.warnings.some((w) => w.code === 'AN_W_OUTPUT_UNCONNECTED'), false);
    const frac = report.diagnostics.machineRates.find((m) => m.index === 3);
    // 黑盒净额：对外耗氢 = 产出重氢 = 18；内部尝试率 1800 只进铭牌构成
    assert.equal(frac.inputs.get(HYDROGEN), 18);
    assert.equal(frac.outputs.get(DEUTERIUM), 18);
    assert.equal(frac.outputs.has(HYDROGEN), false);
    assert.equal(frac.fractionator.towers[0].R, 1800);
    assert.equal(frac.rate, 1);
    // 新鲜氢带只补净缺口 18/min；汇合带被组取走净额 18/min
    const usageOf = (index) => report.diagnostics.beltUtilization.find((c) => c.index === index);
    assert.ok(Math.abs(usageOf(1).flow - 18) < 1e-6, `fresh belt flow ${usageOf(1).flow}`);
    assert.ok(Math.abs(usageOf(4).removed - 18) < 1e-6, `merged belt removed ${usageOf(4).removed}`);
});

test('内部产出与外部供料下游并带汇合（外部补差）：不误报 OUTPUT_UNCONNECTED', () => {
    // 熔炉产铁块上带 4，与外部铁块带 6 并带汇入主带 5，同一条汇合带供消耗机：
    // 游戏并带「拐弯让直行」保证内部产出优先、外部只补缺口，两边实际已接上
    const GEAR_RECIPE = recipeId('齿轮', 4);
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, parameters: [IRON_ORE, 0]}),
        inserter(2, {from: 1, to: 100, x: 1, y: 0, x2: 2, y2: 0}),
        machine(100, {x: 2, y: 0, itemId: 2302, recipeId: IRON_RECIPE}),
        inserter(3, {from: 100, to: 4, x: 2, y: 0, x2: 3, y2: 0}),
        belt(4, {x: 3, y: 0, parameters: [IRON_PLATE, 0], output: 5, outputToSlot: 1}),
        belt(6, {x: 3, y: 1, parameters: [IRON_PLATE, 0], output: 5, outputToSlot: 2}),
        belt(5, {x: 4, y: 0}),
        inserter(7, {from: 5, to: 101, x: 4, y: 0, x2: 5, y2: 0}),
        machine(101, {x: 5, y: 0, itemId: 2303, recipeId: GEAR_RECIPE}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    assert.equal(report.warnings.some((w) => w.code === 'AN_W_OUTPUT_UNCONNECTED'), false,
        JSON.stringify(report.warnings));
    // 并带优先级（拐弯让直行）：直行支路（带 4，slot 1）内部产出 60 已覆盖全部需求，
    // 外部支路（带 6）补差为 0，汇合带流量恰为内部产出——旧分配口径下外部会另出 60 虚高一倍
    const usageOf = (index) => report.diagnostics.beltUtilization.find((c) => c.index === index);
    assert.equal(usageOf(5).flow, 60, `merged belt flow ${usageOf(5).flow}`);
    assert.equal(usageOf(6).flow, 0, `external branch flow ${usageOf(6).flow}`);
});

test('并带优先级归属：直行内部产出先行，物流塔只补缺口（stationWithdrawn 为缺口量）', () => {
    // 熔炉直行（slot 1）产铁块 60/min，两台齿轮机（各耗 45/min）共需 90：
    // 直行先供 60，物流塔支路（slot 2）只补 30——旧比例归属会算成塔出 60
    const GEAR_RECIPE = recipeId('齿轮', 4);
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, parameters: [IRON_ORE, 0]}),
        inserter(2, {from: 1, to: 100, x: 1, y: 0, x2: 2, y2: 0}),
        machine(100, {x: 2, y: 0, itemId: 2302, recipeId: IRON_RECIPE}),
        inserter(3, {from: 100, to: 4, x: 2, y: 0, x2: 3, y2: 0}),
        belt(4, {x: 3, y: 0, parameters: [IRON_PLATE, 0], output: 5, outputToSlot: 1}),
        belt(6, {x: 3, y: 1, parameters: [IRON_PLATE, 0], input: 50, output: 5, outputToSlot: 2}),
        belt(5, {x: 4, y: 0}),
        inserter(7, {from: 5, to: 101, x: 4, y: 0, x2: 5, y2: 0}),
        inserter(8, {from: 5, to: 102, x: 4, y: 0, x2: 6, y2: 0}),
        machine(101, {x: 5, y: 0, itemId: 2303, recipeId: GEAR_RECIPE}),
        machine(102, {x: 6, y: 0, itemId: 2303, recipeId: GEAR_RECIPE}),
        belt(71, {x: 5, y: 1, parameters: [itemId('齿轮'), 0]}),
        belt(72, {x: 6, y: 1, parameters: [itemId('齿轮'), 0]}),
        inserter(401, {from: 101, to: 71, x: 5, y: 0, x2: 5, y2: 1}),
        inserter(402, {from: 102, to: 72, x: 6, y: 0, x2: 6, y2: 1}),
        station(50, {x: 3, y: 3, slots: [{itemId: IRON_PLATE, role: 1}]}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    const plate = report.products.find((p) => p.itemId === IRON_PLATE);
    assert.ok(plate, JSON.stringify(report.products));
    assert.ok(Math.abs(plate.evidence.stationWithdrawn - 30) < 1e-6,
        `stationWithdrawn ${plate.evidence.stationWithdrawn}`);
    assert.ok(Math.abs(plate.evidence.consumed - 90) < 1e-6, `consumed ${plate.evidence.consumed}`);
});

test('并带无直行支路时回退比例分配：两支路皆转弯（slot 2/3）按供给潜力分需求', () => {
    // 塔出带（slot 2，运力 360×4层=1440）与外部带（slot 3，运力 360）汇合，无 slot 1
    // 且几何皆转弯（belt5 yaw=0 航向 +y，两支路点积 0.707/-0.707 < 0.9）：
    // 需求 45 按潜力比例分：塔 45×1440/1800=36、外部带 9
    const GEAR_RECIPE = recipeId('齿轮', 4);
    const doc = makeDoc([
        belt(6, {x: 3, y: 1, parameters: [IRON_PLATE, 0], input: 50, output: 5, outputToSlot: 2}),
        belt(7, {x: 3, y: -1, parameters: [IRON_PLATE, 0], output: 5, outputToSlot: 3}),
        belt(5, {x: 4, y: 0}),
        inserter(407, {from: 5, to: 101, x: 4, y: 0, x2: 5, y2: 0}),
        machine(101, {x: 5, y: 0, itemId: 2303, recipeId: GEAR_RECIPE}),
        belt(71, {x: 5, y: 1, parameters: [itemId('齿轮'), 0]}),
        inserter(401, {from: 101, to: 71, x: 5, y: 0, x2: 5, y2: 1}),
        station(50, {x: 3, y: 3, slots: [{itemId: IRON_PLATE, role: 1}]}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    const usageOf = (index) => report.diagnostics.beltUtilization.find((c) => c.index === index);
    assert.equal(usageOf(6).flow, 36, `station branch flow ${usageOf(6).flow}`);
    assert.equal(usageOf(7).flow, 9, `external branch flow ${usageOf(7).flow}`);
});

test('内部产出进仓、消耗走外部供料（真断链）：仍报 OUTPUT_UNCONNECTED 并附高亮索引', () => {
    const GEAR_RECIPE = recipeId('齿轮', 4);
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, parameters: [IRON_ORE, 0]}),
        inserter(2, {from: 1, to: 100, x: 1, y: 0, x2: 2, y2: 0}),
        machine(100, {x: 2, y: 0, itemId: 2302, recipeId: IRON_RECIPE}),
        inserter(3, {from: 100, to: 4, x: 2, y: 0, x2: 3, y2: 0}),
        belt(4, {x: 3, y: 0, parameters: [IRON_PLATE, 0]}),
        inserter(8, {from: 4, to: 50, x: 3, y: 0, x2: 4, y2: 0}),
        storage(50, {x: 4, y: 0}),
        belt(6, {x: 0, y: 3, parameters: [IRON_PLATE, 0]}),
        inserter(7, {from: 6, to: 101, x: 1, y: 3, x2: 2, y2: 3}),
        machine(101, {x: 2, y: 3, itemId: 2303, recipeId: GEAR_RECIPE}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    const warning = report.warnings.find((w) => w.code === 'AN_W_OUTPUT_UNCONNECTED');
    assert.ok(warning, JSON.stringify(report.warnings));
    assert.ok(warning.indexes.includes(100), `indexes ${warning.indexes}`);
    assert.ok(warning.indexes.includes(6), `indexes ${warning.indexes}`);
});

test('分馏塔输出带未标记：按连接槽位区分正面重氢口与侧面回流口', () => {
    const HYDROGEN = itemId('氢');
    const DEUTERIUM = itemId('重氢');
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, itemId: 2003, parameters: [HYDROGEN, 0], output: 3}),
        {...machine(3, {x: 2, y: 0}), itemId: 2314},
        // 两条输出带都没有物品标记：槽 0=正面重氢口，槽 1=侧面回流口
        belt(5, {x: 4, y: 0, itemId: 2003, input: 3, inputFromSlot: 0}),
        belt(6, {x: 2, y: 1, itemId: 2003, input: 3, inputFromSlot: 1}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    const frac = report.diagnostics.machineRates.find((m) => m.index === 3);
    assert.equal(frac.rate, 1);
    assert.equal(frac.outputs.get(DEUTERIUM), 18);
    assert.equal(frac.inputs.get(HYDROGEN), 18);
    assert.equal(frac.outputs.has(HYDROGEN), false);
    const beltItems = new Map(report.diagnostics.beltItems);
    assert.equal(beltItems.get(5), DEUTERIUM);
    assert.equal(beltItems.get(6), HYDROGEN);
});

test('两台分馏塔回流带互喂成环（带新鲜补氢）：黑盒组铭牌与净额账', () => {
    const HYDROGEN = itemId('氢');
    const DEUTERIUM = itemId('重氢');
    const doc = makeDoc([
        // 塔 310 的回流带经带 2 喂塔 324 输入；塔 324 的回流带经带 4 喂塔 310 输入，
        // 新鲜氢带 7 并入带 4（塔 310 的输入汇合点）
        belt(1, {x: 0, y: 1, itemId: 2003, parameters: [HYDROGEN, 0], input: 310, inputFromSlot: 1, output: 2}),
        belt(2, {x: 1, y: 1, itemId: 2003, parameters: [HYDROGEN, 0], output: 324}),
        belt(3, {x: 0, y: 2, itemId: 2003, parameters: [HYDROGEN, 0], input: 324, inputFromSlot: 1, output: 4}),
        belt(4, {x: 1, y: 2, itemId: 2003, parameters: [HYDROGEN, 0], output: 310}),
        belt(7, {x: 2, y: 2, itemId: 2003, parameters: [HYDROGEN, 0], output: 4}),
        {...machine(310, {x: 2, y: 0}), itemId: 2314},
        {...machine(324, {x: 3, y: 0}), itemId: 2314},
        belt(5, {x: 4, y: 0, itemId: 2003, parameters: [DEUTERIUM, 0], input: 310, inputFromSlot: 0}),
        belt(6, {x: 5, y: 0, itemId: 2003, parameters: [DEUTERIUM, 0], input: 324, inputFromSlot: 0}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    assert.equal(report.warnings.some((w) => w.code === 'AN_W_FRACTIONATOR_LOOP_CLOSED'), false);
    assert.deepEqual(report.diagnostics.machineRates.find((m) => m.index === 310).stackIndexes, [310, 324]);
    assert.equal(report.diagnostics.machineRates.find((m) => m.index === 310).fractionator.groupId, 1);
    // 黑盒：两塔折叠为根塔 310 一台合成机，324 不再单列
    const frac310 = report.diagnostics.machineRates.find((m) => m.index === 310);
    assert.equal(report.diagnostics.machineRates.some((m) => m.index === 324), false);
    assert.equal(frac310.rate, 1);
    assert.ok(Math.abs(frac310.inputs.get(HYDROGEN) - 35.82) < 1e-6, `net H=${frac310.inputs.get(HYDROGEN)}`);
    assert.ok(Math.abs(frac310.outputs.get(DEUTERIUM) - 35.82) < 1e-6);
    assert.equal(frac310.outputs.has(HYDROGEN), false);
    assert.deepEqual(frac310.fractionator.towers.map((t) => t.index), [310, 324]);
    assert.equal(frac310.fractionator.towers[0].R, 1800);
    assert.equal(frac310.fractionator.towers[1].R, 1782);
    // 新鲜带补总净消耗：18 + 18×0.99 = 35.82/min
    const freshFlow = report.diagnostics.beltUtilization.find((c) => c.index === 7)?.flow;
    assert.ok(Math.abs(freshFlow - 35.82) < 1e-4, `fresh belt flow ${freshFlow}`);
    // 簇内回流带按铭牌模型理论流量补显示（货物动画）：带 1 为 310 回流量 1782
    const retFlow = report.diagnostics.beltUtilization.find((c) => c.index === 1)?.flow;
    assert.ok(Math.abs(retFlow - 1782) < 1e-6, `return belt flow ${retFlow}`);
    const retRun = report.diagnostics.runs.find((r) => r.belts?.includes(1));
    assert.ok(Math.abs(retRun.insertedFlow - 1782) < 1e-6, `return run inserted ${retRun.insertedFlow}`);
    assert.equal(retRun.tailCapacity, Infinity);
    // 出带按塔份额放货：310 正面带 18/min、324 正面带 17.82/min（不被同池先到先得吃光）
    const prodFlow = (idx) => report.diagnostics.beltUtilization.find((c) => c.index === idx)?.flow;
    assert.ok(Math.abs(prodFlow(5) - 18) < 1e-6, `product belt5 flow ${prodFlow(5)}`);
    assert.ok(Math.abs(prodFlow(6) - 17.82) < 1e-6, `product belt6 flow ${prodFlow(6)}`);
    // 回流带容量按理论层高（1 层环路为 1800）：利用率不溢出、不应画成堵死
    const retCell = report.diagnostics.beltUtilization.find((c) => c.index === 1);
    assert.equal(retCell.capacity, 1800);
    assert.ok(retCell.utilization < 1, `return belt util ${retCell.utilization}`);
});

test('分馏塔簇：新鲜氢并带直入回流链中段（无分拣器）计入补氢上限', () => {
    // 同上环拓扑，但新鲜氢带 7 并入回流链中段带 3（内部链带）而非输入汇合带 4：
    // 并带直入须按供带运力给下游塔计补量、流量在供带尾计入簇净氢接收，
    // 否则整簇被判无外部补氢而停转（112.5 分馏版蓝图实测回归）。
    const HYDROGEN = itemId('氢');
    const DEUTERIUM = itemId('重氢');
    const doc = makeDoc([
        belt(1, {x: 0, y: 1, itemId: 2003, parameters: [HYDROGEN, 0], input: 310, inputFromSlot: 1, output: 2}),
        belt(2, {x: 1, y: 1, itemId: 2003, parameters: [HYDROGEN, 0], output: 324}),
        belt(3, {x: 0, y: 2, itemId: 2003, parameters: [HYDROGEN, 0], input: 324, inputFromSlot: 1, output: 4}),
        belt(4, {x: 1, y: 2, itemId: 2003, parameters: [HYDROGEN, 0], output: 310}),
        belt(7, {x: 2, y: 2, itemId: 2003, parameters: [HYDROGEN, 0], output: 3, outputToSlot: 2}),
        {...machine(310, {x: 2, y: 0}), itemId: 2314},
        {...machine(324, {x: 3, y: 0}), itemId: 2314},
        belt(5, {x: 4, y: 0, itemId: 2003, parameters: [DEUTERIUM, 0], input: 310, inputFromSlot: 0}),
        belt(6, {x: 5, y: 0, itemId: 2003, parameters: [DEUTERIUM, 0], input: 324, inputFromSlot: 0}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    const frac310 = report.diagnostics.machineRates.find((m) => m.index === 310);
    assert.equal(frac310.rate, 1);
    assert.ok(Math.abs(frac310.inputs.get(HYDROGEN) - 35.82) < 1e-6, `net H=${frac310.inputs.get(HYDROGEN)}`);
    assert.ok(Math.abs(frac310.outputs.get(DEUTERIUM) - 35.82) < 1e-6);
    // 取料事件落在供带首格：格载荷为 0、被取走 35.82
    const freshTaken = report.diagnostics.beltUtilization.find((c) => c.index === 7)?.removed;
    assert.ok(Math.abs(freshTaken - 35.82) < 1e-4, `fresh belt taken ${freshTaken}`);
});

test('四塔环阵列（新鲜氢单点注入）：黑盒铭牌按环内衰减 0.99^k 构成', () => {
    const HYDROGEN = itemId('氢');
    const DEUTERIUM = itemId('重氢');
    const towers = [310, 311, 312, 313];
    const buildings = [
        belt(400, {x: 0, y: 0, itemId: 2003, parameters: [HYDROGEN, 0], output: 310}),
        belt(401, {x: -1, y: 0, itemId: 2003, parameters: [HYDROGEN, 0], output: 400}),
    ];
    towers.forEach((tower, i) => {
        const ret = 402 + i * 2;
        const into = 403 + i * 2;
        const next = towers[(i + 1) % towers.length];
        // 末塔回流带直喂首塔输入汇合带 400（与新鲜带 401 同为其上游），不再单独建 into 带
        buildings.push(belt(ret, {x: i * 2, y: 1, itemId: 2003, parameters: [HYDROGEN, 0], input: tower, inputFromSlot: 1, output: i === towers.length - 1 ? 400 : into}));
        if (i < towers.length - 1) {
            buildings.push(belt(into, {x: i * 2 + 1, y: 1, itemId: 2003, parameters: [HYDROGEN, 0], output: next}));
        }
        buildings.push(belt(410 + i, {x: i * 2, y: 0, itemId: 2003, parameters: [DEUTERIUM, 0], input: tower, inputFromSlot: 0}));
        buildings.push({...machine(tower, {x: i * 2, y: 0}), itemId: 2314});
    });
    const report = analyzeBlueprint(makeDoc(buildings), ctx);
    assert.equal(report.ok, true, report.message);
    // 黑盒：四塔折叠为根塔 310 一台，逐塔理论尝试率在铭牌构成里衰减 0.99^k
    const frac = report.diagnostics.machineRates.find((m) => m.index === 310);
    assert.equal(report.diagnostics.machineRates.filter((m) => m.fractionator).length, 1);
    assert.equal(frac.rate, 1);
    const expectedR = [1800, 1782, 1764.18, 1746.5382];
    assert.deepEqual(frac.fractionator.towers.map((t) => t.index), towers);
    towers.forEach((tower, i) => {
        assert.ok(Math.abs(frac.fractionator.towers[i].R - expectedR[i]) < 1e-4, `tower ${tower} R=${frac.fractionator.towers[i].R}`);
    });
    assert.ok(Math.abs(frac.fractionator.Dmax - 70.927218) < 1e-4, `Dmax=${frac.fractionator.Dmax}`);
    assert.ok(Math.abs(frac.inputs.get(HYDROGEN) - 70.927218) < 1e-4);
    assert.equal(report.warnings.some((w) => w.code === 'AN_W_FRACTIONATOR_LOOP_CLOSED'), false);
});

test('串联塔阵 + 白抓中段补氢：补料落点与提取格重合时末塔补满', () => {
    const HYDROGEN = itemId('氢');
    const DEUTERIUM = itemId('重氢');
    const towers = [100, 101, 102, 103];
    const buildings = [
        belt(1, {x: 0, y: 0, itemId: 2003, parameters: [HYDROGEN, 0], output: 2}),
        belt(2, {x: 1, y: 0, itemId: 2003, parameters: [HYDROGEN, 0], output: 100}),
        belt(50, {x: 0, y: 3, itemId: 2003, parameters: [HYDROGEN, 0]}),
        // 白抓从补给带 50 抓氢、落到末塔输入带 305（该带在 run 中是第 2 格，塔 103 在此格提取）
        inserter(51, {itemId: 2014, from: 50, to: 305, x: 0, y: 3, x2: 3, y2: 3}),
    ];
    towers.forEach((tower, i) => {
        const ret = 300 + i * 2;
        const into = 301 + i * 2;
        buildings.push({...machine(tower, {x: 2 + i * 3, y: 0}), itemId: 2314});
        buildings.push(belt(200 + i, {x: 2 + i * 3, y: 0, itemId: 2003, parameters: [DEUTERIUM, 0], input: tower, inputFromSlot: 0}));
        buildings.push(belt(ret, {x: 2 + i * 3, y: 1, itemId: 2003, parameters: [HYDROGEN, 0], input: tower, inputFromSlot: 1, output: into}));
        buildings.push(belt(into, {x: 3 + i * 3, y: 1, itemId: 2003, parameters: [HYDROGEN, 0], output: i + 1 < towers.length ? towers[i + 1] : -1}));
    });
    const report = analyzeBlueprint(makeDoc(buildings), ctx);
    assert.equal(report.ok, true, report.message);
    // 黑盒：整链折叠为根塔 100 一台；白抓补氢在内部模型里把末塔理论尝试率顶回满额
    const frac = report.diagnostics.machineRates.find((m) => m.index === 100);
    assert.equal(report.diagnostics.machineRates.filter((m) => m.fractionator).length, 1);
    assert.equal(frac.rate, 1);
    assert.deepEqual(frac.fractionator.towers.map((t) => t.index), towers);
    assert.equal(frac.fractionator.towers[0].R, 1800);
    assert.equal(frac.fractionator.towers[1].R, 1782);
    assert.ok(Math.abs(frac.fractionator.towers[2].R - 1764.18) < 1e-6);
    // 白抓补量先进现有货载顶格、余量开新摞：末塔尝试率 = 回流 1746.5382 + 白抓补氢上限 1800
    assert.ok(Math.abs(frac.fractionator.towers[3].R - 3546.5382) < 1e-4, `R103=${frac.fractionator.towers[3].R}`);
    assert.ok(Math.abs(frac.fractionator.Dmax - 88.927182) < 1e-4, `Dmax=${frac.fractionator.Dmax}`);
    assert.equal(report.warnings.some((w) => w.code === 'AN_W_OUTPUT_UNCONNECTED'), false);
    // 簇内末塔输入带 305 显示流量 = 回流 1746.5382 + 白抓补量 1800
    const intoFlow = report.diagnostics.beltUtilization.find((c) => c.index === 305)?.flow;
    assert.ok(Math.abs(intoFlow - 3546.5382) < 1e-4, `into belt flow ${intoFlow}`);
    // 末塔正面出带 203 按其份额放货（35.4654/min）
    const prodFlow = report.diagnostics.beltUtilization.find((c) => c.index === 203)?.flow;
    assert.ok(Math.abs(prodFlow - 35.465382) < 1e-4, `product belt203 flow ${prodFlow}`);
});

test('分馏塔无回流口：停转（rate=0）并警告', () => {
    const HYDROGEN = itemId('氢');
    const DEUTERIUM = itemId('重氢');
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, itemId: 2003, parameters: [HYDROGEN, 0], output: 3}),
        {...machine(3, {x: 2, y: 0}), itemId: 2314},
        belt(5, {x: 4, y: 0, itemId: 2003, parameters: [DEUTERIUM, 0], input: 3}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    assert.ok(report.warnings.some((w) => w.code === 'AN_W_FRACTIONATOR_NO_RETURN'));
    const frac = report.diagnostics.machineRates.find((m) => m.index === 3);
    assert.equal(frac.rate, 0);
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

test('无配方研究站接入宇宙矩阵 → 上传模式（同速率终端消耗）', () => {
    const UNIVERSE = itemId('宇宙矩阵');
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, parameters: [UNIVERSE, 0]}),
        inserter(2, {from: 1, to: 3, x: 1, y: 0, x2: 2, y2: 0}),
        {...machine(3, {x: 2, y: 0}), itemId: 2901},
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    const lab = report.diagnostics.machineRates.find((m) => m.index === 3);
    assert.equal(lab.upload, true);
    assert.equal(lab.inputs.get(UNIVERSE), 60);
    assert.equal(report.products.some((entry) => entry.itemId === UNIVERSE), false);
});

test('无配方自演化研究站接入宇宙矩阵 → 上传模式按 Speed 倍率 180/min', () => {
    const UNIVERSE = itemId('宇宙矩阵');
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, parameters: [UNIVERSE, 0]}),
        inserter(2, {from: 1, to: 3, x: 1, y: 0, x2: 2, y2: 0}),
        {...machine(3, {x: 2, y: 0}), itemId: 2902},
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    const lab = report.diagnostics.machineRates.find((m) => m.index === 3);
    assert.equal(lab.upload, true);
    assert.equal(lab.inputs.get(UNIVERSE), 180);
});

test('研究站上传双色接入一色喷涂一色未喷 → 部分喷涂警告', () => {
    const EM = itemId('电磁矩阵');
    const UNIVERSE = itemId('宇宙矩阵');
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, parameters: [EM, 0], output: 2}),
        belt(2, {x: 1, y: 0}),
        inserter(3, {from: 2, to: 5, x: 2, y: 0, x2: 3, y2: 0}),
        belt(4, {x: 0, y: 1, parameters: [UNIVERSE, 0]}),
        inserter(6, {from: 4, to: 5, x: 2, y: 1, x2: 3, y2: 1}),
        {...machine(5, {x: 3, y: 0}), itemId: 2901},
        sprayer(9, {x: 0, y: 0}),
        belt(8, {x: 5, y: 0, parameters: [1143, 0], output: 9}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    const lab = report.diagnostics.machineRates.find((m) => m.index === 5);
    assert.equal(lab.upload, true);
    assert.equal(lab.partialSpray, true);
    assert.ok(report.warnings.some((w) => w.code === 'AN_W_LAB_PARTIAL_SPRAY'), JSON.stringify(report.warnings));
});

test('无配方研究站接入矩阵与非矩阵混料 → 整图拒绝', () => {
    const UNIVERSE = itemId('宇宙矩阵');
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, parameters: [UNIVERSE, 0]}),
        inserter(2, {from: 1, to: 4, x: 1, y: 0, x2: 2, y2: 0}),
        belt(3, {x: 0, y: 1, parameters: [IRON_PLATE, 0]}),
        inserter(5, {from: 3, to: 4, x: 1, y: 1, x2: 2, y2: 1}),
        {...machine(4, {x: 2, y: 0}), itemId: 2901},
    ]);
    assertFailure(analyzeBlueprint(doc, ctx), ANALYSIS_ERROR.UNKNOWN_RECIPE);
});

test('无配方采矿机输出证据唯一命中 → 按推断配方建模', () => {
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

test('无配方采矿机证据不唯一 → 外部供给边界机（不拒绝、不报警、不建模速率）', () => {
    const COPPER_ORE = itemId('铜矿');
    const doc = makeDoc([
        {...machine(1, {x: 0, y: 0}), itemId: 2301},
        inserter(2, {from: 1, to: 3, x: 1, y: 0, x2: 2, y2: 0}),
        belt(3, {x: 2, y: 0, parameters: [IRON_ORE, 0]}),
        inserter(4, {from: 1, to: 5, x: 1, y: 1, x2: 2, y2: 1}),
        belt(5, {x: 2, y: 1, parameters: [COPPER_ORE, 0]}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    const miner = report.diagnostics.machineRates.find((m) => m.index === 1);
    assert.equal(miner.extractorBoundary, true);
    assert.equal(report.warnings.some((w) => /UNKNOWN_RECIPE|UNSUPPORTED_BUILDING|RECIPE_INFERRED/.test(w.code)), false);
    assert.equal((report.diagnostics.beltItems || []).find(([k]) => k === 3)?.[1], IRON_ORE);
    assert.equal((report.diagnostics.beltItems || []).find(([k]) => k === 5)?.[1], COPPER_ORE);
});

test('无配方抽水站出带标记唯一 → 按推断配方建模（不拒绝）', () => {
    const SULFURIC = itemId('硫酸');
    const doc = makeDoc([
        {...machine(1, {x: 0, y: 0}), itemId: 2306},
        inserter(2, {from: 1, to: 3, x: 1, y: 0, x2: 2, y2: 0}),
        belt(3, {x: 2, y: 0, parameters: [SULFURIC, 0]}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    const pump = report.diagnostics.machineRates.find((m) => m.index === 1);
    assert.equal(pump.inferredRecipe > 0, true);
    assert.equal((report.diagnostics.beltItems || []).find(([k]) => k === 3)?.[1], SULFURIC);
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
