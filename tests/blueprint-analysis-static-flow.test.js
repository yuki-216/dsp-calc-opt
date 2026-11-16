import test from 'node:test';
import assert from 'node:assert/strict';

import {analyzeBlueprint} from '../src/engine/blueprint/analysis/analyze.js';
import {ANALYSIS_ERROR, ANALYSIS_WARNING} from '../src/engine/blueprint/analysis/rules.js';
import {
    createVanillaAnalysisContext, itemId, recipeId,
    makeDoc, belt, inserter, machine, sprayer, station,
} from './helpers/blueprint-fixture.js';

const ctx = createVanillaAnalysisContext();
const IRON_ORE = itemId('铁矿');
const IRON_PLATE = itemId('铁块');
const COPPER_PLATE = itemId('铜块');
const CIRCUIT = itemId('电路板');
const IRON_RECIPE = recipeId('铁块', 1);
const CIRCUIT_RECIPE = recipeId('电路板', 4);

/** 逐格带链；返回带上最后一个 index */
function beltChain(startIndex, length, options = {}) {
    const buildings = [];
    for (let i = 0; i < length; i += 1) {
        const index = startIndex + i;
        buildings.push(belt(index, {
            ...options,
            output: i < length - 1 ? index + 1 : (options.tailOutput ?? -1),
            parameters: i === 0 ? (options.parameters || []) : [],
            x: (options.x || 0) + i,
            y: options.y || 0,
            z: options.z || 0,
        }));
    }
    return {buildings, first: startIndex, last: startIndex + length - 1};
}

/**
 * 单台机器的标准蓝图：输入带链 → 机器 → 输出带链。
 * @param {Object} options
 */
function singleMachineDoc({machineIndex = 100, machineItem = 2302, recipe = IRON_RECIPE, inputItem, outputItem, mode = 0, inputParameters = null}) {
    const input = beltChain(1, 3, {parameters: inputParameters || [inputItem, 0], y: 0});
    const output = beltChain(10, 2, {y: 5});
    return {
        input,
        output,
        buildings: [
            ...input.buildings,
            ...output.buildings,
            machine(machineIndex, {itemId: machineItem, recipeId: recipe, productionMode: mode}),
            inserter(200, {from: input.last, to: machineIndex}),
            inserter(201, {from: machineIndex, to: output.first, filterId: outputItem || 0}),
        ],
    };
}

test('简单 DAG：铁矿 60/min → 铁块 60/min，地面出口为最终产物', () => {
    const doc = singleMachineDoc({inputItem: IRON_ORE, outputItem: IRON_PLATE});
    const report = analyzeBlueprint(makeDoc(doc.buildings), ctx);
    assert.equal(report.ok, true, report.message);
    assert.equal(report.products.length, 1);
    assert.equal(report.products[0].itemId, IRON_PLATE);
    assert.equal(report.products[0].kind, 'final');
    assert.ok(Math.abs(report.products[0].rate - 60) < 1e-9);
    // 输入带按机器需求 60 供料，而不是灌满 360
    assert.equal(report.bottlenecks.some((entry) => entry.type === 'belt'), false);
});

test('标记代号不再限制生成速度：无头带按满带速供料', () => {
    const buildings = [];
    const input = beltChain(1, 4, {parameters: [IRON_ORE, 12001], y: 0}); // AAAABC: 0120/1层
    buildings.push(...input.buildings);
    for (let i = 0; i < 3; i += 1) {
        const out = beltChain(10 + i * 5, 2, {y: 5 + i * 2});
        buildings.push(...out.buildings);
        buildings.push(machine(100 + i, {itemId: 2302, recipeId: IRON_RECIPE}));
        buildings.push(inserter(200 + i, {from: input.last - i, to: 100 + i}));
        buildings.push(inserter(210 + i, {from: 100 + i, to: out.first}));
    }
    const report = analyzeBlueprint(makeDoc(buildings), ctx);
    assert.equal(report.ok, true, report.message);
    const plate = report.products.find((product) => product.itemId === IRON_PLATE);
    assert.ok(plate, '应产出铁块');
    // 三台炉各需 60，合计 180；无头带满速 360，标记 120 不参与供料
    assert.ok(Math.abs(plate.rate - 180) < 1e-6, `实际 ${plate.rate}`);
});

test('带容量成为瓶颈：7 台熔炉需 420/min，Mk.I 带只能供 360/min', () => {
    const buildings = [];
    const input = beltChain(1, 8, {y: 0});
    buildings.push(...input.buildings);
    for (let i = 0; i < 7; i += 1) {
        const out = beltChain(10 + i * 5, 2, {y: 5 + i * 2});
        buildings.push(...out.buildings);
        buildings.push(machine(100 + i, {itemId: 2302, recipeId: IRON_RECIPE}));
        buildings.push(inserter(200 + i, {from: input.first + 1 + i, to: 100 + i}));
        buildings.push(inserter(210 + i, {from: 100 + i, to: out.first}));
    }
    const report = analyzeBlueprint(makeDoc(buildings), ctx);
    assert.equal(report.ok, true, report.message);
    const plate = report.products.find((product) => product.itemId === IRON_PLATE);
    assert.ok(plate);
    assert.ok(Math.abs(plate.rate - 360) < 1e-6, `实际 ${plate.rate}`);
    const beltBottleneck = report.bottlenecks.find((entry) => entry.type === 'belt');
    assert.ok(beltBottleneck, '应报告输入带瓶颈');
    assert.ok(beltBottleneck.utilization >= 0.999);
});

test('物流塔出带按 4 层：Mk.I 可供应 7 台熔炉 420/min', () => {
    const buildings = [];
    const input = beltChain(1, 8, {y: 0, input: 50, inputFromSlot: 0});
    buildings.push(...input.buildings);
    for (let i = 0; i < 7; i += 1) {
        const out = beltChain(10 + i * 5, 2, {y: 5 + i * 2});
        buildings.push(...out.buildings);
        buildings.push(machine(100 + i, {itemId: 2302, recipeId: IRON_RECIPE}));
        buildings.push(inserter(200 + i, {from: input.first + 1 + i, to: 100 + i}));
        buildings.push(inserter(210 + i, {from: 100 + i, to: out.first}));
    }
    buildings.push(station(50, {x: 20, y: 0, slots: [{itemId: IRON_ORE, role: 1}]}));
    const report = analyzeBlueprint(makeDoc(buildings), ctx);
    assert.equal(report.ok, true, report.message);
    const plate = report.products.find((product) => product.itemId === IRON_PLATE);
    assert.ok(plate);
    // 塔出带：360 × 4 = 1440 运力，7 台炉合计需 420，全部满足
    assert.ok(Math.abs(plate.rate - 420) < 1e-6, `实际 ${plate.rate}`);
});

test('分拣器运力成为瓶颈：距 2 黄抓 45/min 限制电路板进料', () => {
    const buildings = [];
    const iron = beltChain(1, 3, {y: 0, parameters: [IRON_PLATE, 0]});
    const copper = beltChain(10, 3, {y: 3, parameters: [COPPER_PLATE, 0]});
    const output = beltChain(20, 2, {y: 6});
    buildings.push(
        ...iron.buildings, ...copper.buildings, ...output.buildings,
        // 制造台 Mk.I 0.75 速：电路板 45 craft/min，需铁块 90/min、铜块 45/min、产电路板 90/min
        machine(100, {itemId: 2303, recipeId: CIRCUIT_RECIPE}),
        inserter(200, {from: iron.last, to: 100, distance: 2}), // 45/min ← 瓶颈
        inserter(201, {from: copper.last, to: 100, distance: 1}), // 90/min
        inserter(202, {from: 100, to: output.first, filterId: CIRCUIT}),
    );
    const report = analyzeBlueprint(makeDoc(buildings), ctx);
    assert.equal(report.ok, true, report.message);
    const circuit = report.products.find((product) => product.itemId === CIRCUIT);
    assert.ok(circuit, '应产出电路板');
    assert.ok(Math.abs(circuit.rate - 45) < 1e-6, `实际 ${circuit.rate}`);
    const sorterBottleneck = report.bottlenecks.find((entry) => entry.type === 'sorter');
    assert.ok(sorterBottleneck, '应报告分拣器瓶颈');
    assert.ok(sorterBottleneck.utilization >= 0.999);
    assert.equal(sorterBottleneck.index, 200);
});

test('增产模式 + 有效喷涂 → 产出乘 1.25', () => {
    const doc = singleMachineDoc({
        inputItem: IRON_ORE,
        outputItem: IRON_PLATE,
        mode: 2,
    });
    // 输入带中段放喷涂机；供料带 [1143,0]
    const spray = sprayer(300, {x: 2, y: 0, z: 0});
    const feed = belt(301, {x: 10, y: 0, z: 0, parameters: [1143, 0], output: 300});
    doc.buildings.push(spray, feed);
    const report = analyzeBlueprint(makeDoc(doc.buildings), ctx);
    assert.equal(report.ok, true, report.message);
    assert.equal(report.spray.level, 3);
    assert.equal(report.spray.sources.some((source) => source.kind === 'sprayer'), true);
    const plate = report.products.find((product) => product.itemId === IRON_PLATE);
    // 熔炉 60/min × 1.25 = 75/min；输入仍是 60/min
    assert.ok(Math.abs(plate.rate - 75) < 1e-6, `实际 ${plate.rate}`);
    const machineRate = report.diagnostics.machineRates[0];
    assert.equal(machineRate.sprayEffected, true);
});

test('带环 → AN_E_UNSUPPORTED_FLOW，不输出产量', () => {
    const report = analyzeBlueprint(makeDoc([
        belt(1, {x: 0, y: 0, parameters: [IRON_ORE, 0], output: 2}),
        belt(2, {x: 5, y: 0, parameters: [IRON_ORE, 0], output: 1}),
    ]), ctx);
    assert.equal(report.ok, false);
    assert.equal(report.code, ANALYSIS_ERROR.UNSUPPORTED_FLOW);
    assert.deepEqual(report.products, []);
});

test('混带 → AN_E_MIXED_BELT', () => {
    const report = analyzeBlueprint(makeDoc([
        belt(1, {x: 0, y: 0, parameters: [IRON_ORE, 0], output: 2}),
        belt(2, {x: 1, y: 0, parameters: [IRON_PLATE, 0]}),
    ]), ctx);
    assert.equal(report.ok, false);
    assert.equal(report.code, ANALYSIS_ERROR.MIXED_BELT);
});

test('同一带链多消费者共享：按上游优先，给出提示但不静默均分', () => {
    const buildings = [];
    const input = beltChain(1, 5, {y: 0, parameters: [IRON_PLATE, 0]});
    buildings.push(...input.buildings);
    // 齿轮厂与电路板厂都需要铁块（不同配方共享同一带链）
    buildings.push(
        machine(100, {itemId: 2303, recipeId: recipeId('齿轮', 4)}),
        machine(101, {itemId: 2303, recipeId: recipeId('电路板', 4)}),
        inserter(200, {from: input.first + 1, to: 100}),
        inserter(201, {from: input.first + 2, to: 101}),
    );
    const report = analyzeBlueprint(makeDoc(buildings), ctx);
    assert.equal(report.ok, true, report.message);
    assert.ok(report.warnings.some((warning) => warning.code === ANALYSIS_WARNING.UNSORTED_FLOW));
});

test('中间产物带标记代号不参与流量，仍由生产者供料', () => {
    const doc = singleMachineDoc({inputItem: IRON_ORE, outputItem: IRON_PLATE});
    // 输出带头部写 999/min 速率标记，但该带由机器生产者供料
    doc.output.buildings[0].parameters = [IRON_PLATE, 999];
    const report = analyzeBlueprint(makeDoc(doc.buildings), ctx);
    assert.equal(report.ok, true, report.message);
    const plate = report.products.find((product) => product.itemId === IRON_PLATE);
    assert.ok(plate);
    assert.ok(Math.abs(plate.rate - 60) < 1e-6, `实际 ${plate.rate}`);
});

test('并带需求超过容量：实际流量封顶，报告需求/溢出而不是 >100% 负载', () => {
    const report = analyzeBlueprint(makeDoc([
        belt(1, {x: 0, y: 0, output: 3, itemId: 2003, parameters: [IRON_ORE, 0]}),
        belt(2, {x: 0, y: 2, output: 3, itemId: 2003, parameters: [IRON_ORE, 0]}),
        belt(3, {x: 5, y: 1, output: 50, itemId: 2003}),
        station(50, {x: 10, y: 1, slots: [{itemId: IRON_ORE, role: 2}]}),
    ]), ctx);
    assert.equal(report.ok, true, report.message);
    const entry = report.bottlenecks.find((item) => item.type === 'belt' && item.index === 3);
    assert.ok(entry, JSON.stringify(report.bottlenecks));
    assert.equal(entry.flow, 1800);
    assert.equal(entry.utilization, 1);
    assert.equal(entry.requestedFlow, 3600);
    assert.ok(Math.abs(entry.demandUtilization - 2) < 1e-9);
    assert.equal(entry.overflow, 1800);
});

test('堆叠研究站按层数放大产能；带↔带输出末端计入最终产物', () => {
    const DIAMOND = itemId('金刚石');
    const TITANIUM_CRYSTAL = itemId('钛晶石');
    const MATRIX = itemId('结构矩阵');
    const buildings = [];
    // 两条输入带：金刚石 / 钛晶石
    const in1 = beltChain(1, 3, {x: 8, y: 0, parameters: [DIAMOND, 0]});
    const in2 = beltChain(10, 3, {x: 8, y: 2, parameters: [TITANIUM_CRYSTAL, 0]});
    buildings.push(...in1.buildings, ...in2.buildings);
    // 两层研究站：下层 100，上层 101（inputObjIdx 指下层，槽位 15）
    const lower = machine(100, {itemId: 2901, recipeId: 27, x: 10, y: 1, z: 0});
    const upper = {
        ...machine(101, {itemId: 2901, recipeId: 27, x: 10, y: 1, z: 3}),
        inputObjIdx: 100,
        inputFromSlot: 15,
    };
    buildings.push(lower, upper);
    // 输入/输出分拣器只接下层
    buildings.push(
        inserter(200, {from: in1.last, to: 100, x: 10, y: 0, x2: 10, y2: 1}),
        inserter(201, {from: in2.last, to: 100, x: 10, y: 2, x2: 10, y2: 1}),
    );
    // 输出带 A → 带↔带分拣器 → 输出带 B（B 末端无下游）
    buildings.push(
        belt(20, {x: 10, y: 5, output: 21}),
        belt(21, {x: 11, y: 5}),
        belt(30, {x: 12, y: 5}),
        inserter(202, {from: 100, to: 20, x: 10, y: 2, x2: 10, y2: 4}),
        inserter(203, {from: 21, to: 30, filterId: MATRIX, x: 11, y: 5, x2: 12, y2: 5}),
    );
    const report = analyzeBlueprint(makeDoc(buildings), ctx);
    assert.equal(report.ok, true, report.message);
    const matrix = report.products.find((product) => product.itemId === MATRIX);
    assert.ok(matrix, '应识别结构矩阵');
    assert.equal(matrix.kind, 'final');
    // 两层研究站 = 2 × 7.5 = 15/min；末端原始外部补料被钳到净产出
    assert.ok(Math.abs(matrix.rate - 15) < 1e-6, `实际 ${matrix.rate}`);
    const root = report.diagnostics.machineRates.find((machineRate) => machineRate.index === 100);
    assert.equal(root.stackSize, 2);
    assert.equal(root.rate, 1);
});
