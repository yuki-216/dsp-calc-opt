import test from 'node:test';
import assert from 'node:assert/strict';

import {analyzeBlueprint, createAnalysisContext} from '../src/engine/blueprint/analysis/analyze.js';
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
        mode: 0, // 游戏中 parameters[0]=0 → 开关停在「额外产出」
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
    // 喷涂机消耗 = 被喷涂的铁矿 60/min ÷ Mk.III 喷涂次数 75（游戏 ItemProto.HpMax）
    assert.equal(report.spray.usage.length, 1);
    assert.equal(report.spray.usage[0].index, 300);
    assert.ok(Math.abs(report.spray.usage[0].feedPerMinute - 0.8) < 1e-6,
        `实际 ${report.spray.usage[0].feedPerMinute}`);
});

test('蓝图参数缺省（未写 parameters）= 开关停在额外产出，有喷涂就按增产算', () => {
    // 游戏里制造设备只存一个 forceAccMode 布尔：parameters[0] > 0 才是强制加速，
    // 缺省/0 都是「额外产出」。作者不点开关时蓝图里就是 0。
    const doc = singleMachineDoc({inputItem: IRON_ORE, outputItem: IRON_PLATE});
    doc.buildings = doc.buildings.map((building) => (building.recipeId > 0
        ? {...building, parameters: []}
        : building));
    doc.buildings.push(sprayer(300, {x: 2, y: 0, z: 0}));
    doc.buildings.push(belt(301, {x: 10, y: 0, z: 0, parameters: [1143, 0], output: 300}));
    const report = analyzeBlueprint(makeDoc(doc.buildings), ctx);
    assert.equal(report.ok, true, report.message);
    const machineRate = report.diagnostics.machineRates.find((entry) => entry.index === 100);
    assert.equal(machineRate.productionMode, 2, '默认应是增产（额外产出）');
    assert.equal(machineRate.sprayEffected, true);
    const plate = report.products.find((product) => product.itemId === IRON_PLATE);
    assert.ok(Math.abs(plate.rate - 75) < 1e-6, `实际 ${plate.rate}`);
});

test('只能加速的配方：开关停在额外产出也按加速算（游戏 productive=false）', () => {
    // X射线裂解 Proliferator=1（只可加速）。合成数据里把原料设成可减产、配方不可减产
    const refineCtx = createAnalysisContext({
        items: [
            {ID: 8101, Name: '原油'}, {ID: 8102, Name: '精炼油'}, {ID: 8103, Name: '氢'},
            {ID: 1143, Name: '增产剂 Mk.III'},
            {ID: 9901, Name: '炼油厂', Speed: 1},
        ],
        recipes: [{
            ID: 9301, Name: 'X射线裂解', Type: 2,
            Items: [8103], ItemCounts: [1], Results: [8102], ResultCounts: [1],
            TimeSpend: 60, Proliferator: 1, Factories: [9901],
        }],
    });
    const input = beltChain(1, 3, {y: 0, parameters: [8103, 0]});
    const output = beltChain(10, 2, {y: 5, parameters: [8102, 0]});
    const report = analyzeBlueprint(makeDoc([
        ...input.buildings, ...output.buildings,
        machine(100, {itemId: 9901, recipeId: 9301, parameters: [0]}),
        inserter(200, {from: input.last, to: 100}),
        inserter(201, {from: 100, to: output.first}),
        sprayer(300, {x: 2, y: 0, z: 0}),
        belt(301, {x: 10, y: 0, z: 0, parameters: [1143, 0], output: 300}),
    ]), refineCtx);
    assert.equal(report.ok, true, report.message);
    const machineRate = report.diagnostics.machineRates.find((entry) => entry.index === 100);
    assert.equal(machineRate.productionMode, 1, '不可额外产出的配方应走加速');
    assert.equal(machineRate.sprayEffected, true);
    // 加速 ×2：60 craft/min → 120 craft/min；输出黄抓 90/min 是瓶颈，最终 90/min
    const oil = report.products.find((product) => product.itemId === 8102);
    assert.ok(Math.abs(oil.rate - 90) < 1e-6, `实际 ${oil.rate}`);
    assert.ok(Math.abs(machineRate.outputs.get(8102) - 120) < 1e-9, '机器满速产出应是加速后的 120');
});

test('加速模式 + 有效喷涂 → 原料与产出同比 ×2', () => {
    const doc = singleMachineDoc({inputItem: IRON_ORE, outputItem: IRON_PLATE, mode: 1});
    doc.buildings.push(sprayer(300, {x: 2, y: 0, z: 0}));
    doc.buildings.push(belt(301, {x: 10, y: 0, z: 0, parameters: [1143, 0], output: 300}));
    // 满负荷 120/min：输入/输出分拣器换成蓝抓（360/min），不让分拣器先成为瓶颈
    doc.buildings = doc.buildings.map((building) => (building.itemId === 2011
        ? inserter(building.index, {
            level: 3, from: building.inputObjIdx, to: building.outputObjIdx, filterId: building.filterId,
        })
        : building));
    const report = analyzeBlueprint(makeDoc(doc.buildings), ctx);
    assert.equal(report.ok, true, report.message);
    const plate = report.products.find((product) => product.itemId === IRON_PLATE);
    // 熔炉 60/min × 2 = 120/min；输入铁矿同样是 120/min。只放大原料需求、不放大产出的话，
    // 加速熔炉会被算成“吃 120 矿、出 60 锭”
    assert.ok(Math.abs(plate.rate - 120) < 1e-6, `实际 ${plate.rate}`);
    const machineRate = report.diagnostics.machineRates[0];
    assert.equal(machineRate.productionMode, 1);
    assert.equal(machineRate.sprayEffected, true);
    assert.ok(Math.abs(machineRate.rate - 1) < 1e-9);
    assert.ok(Math.abs(machineRate.inputs.get(IRON_ORE) - 120) < 1e-9);
    assert.ok(Math.abs(machineRate.outputs.get(IRON_PLATE) - 120) < 1e-9);
    // 输入带按加速后的需求 120 供料；喷涂机消耗 = 被喷涂的 120 ÷ Mk.III 的次数 75
    const flowOf = (index) => report.diagnostics.beltUtilization.find((cell) => cell.index === index)?.flow;
    assert.ok(Math.abs(flowOf(1) - 120) < 1e-6, `输入带首格 ${flowOf(1)}`);
    assert.ok(Math.abs(report.spray.usage[0].feedPerMinute - 1.6) < 1e-6,
        `增产剂消耗 ${report.spray.usage[0].feedPerMinute}`);
    assert.equal(report.bottlenecks.some((entry) => entry.type === 'sorter'), false);
});

test('喷涂机从供料带按消耗取货：供料带流量 = 被喷涂货物流量 ÷ 喷涂次数', () => {
    const output = beltChain(10, 2, {y: 5});
    const buildings = [
        // 货物带：铁矿 60/min 经过喷涂机后进熔炉
        belt(1, {x: 10, y: 10, z: 0, yaw: 0, parameters: [IRON_ORE, 0], output: 2}),
        belt(2, {x: 10, y: 11, z: 0, yaw: 0}),
        sprayer(5, {x: 10, y: 10, z: 0}),
        // 高处供料带（原生 addon1）：喷涂机的取货格是第 3 格
        belt(3, {x: 8, y: 9, z: 1, yaw: 90, parameters: [1143, 0], output: 4}),
        belt(4, {x: 9, y: 9, z: 1, yaw: 90, output: 6}),
        belt(6, {x: 10, y: 9, z: 1, yaw: 90, output: 7}),
        belt(7, {x: 11, y: 9, z: 1, yaw: 90}),
        ...output.buildings,
        machine(100, {itemId: 2302, recipeId: IRON_RECIPE, productionMode: 0}),
        inserter(200, {from: 2, to: 100}),
        inserter(201, {from: 100, to: output.first, filterId: IRON_PLATE}),
    ];
    const report = analyzeBlueprint(makeDoc(buildings), ctx);
    assert.equal(report.ok, true, report.message);
    assert.equal(report.spray.level, 3);
    const usage = report.diagnostics.sprayerUsage;
    assert.equal(usage.length, 1);
    assert.equal(usage[0].index, 5);
    assert.ok(Math.abs(usage[0].itemsPerMinute - 60) < 1e-6, `被喷涂货物 ${usage[0].itemsPerMinute}`);
    // 60/min ÷ Mk.III 的 75 次 = 0.8/min
    assert.ok(Math.abs(usage[0].feedPerMinute - 0.8) < 1e-6, `增产剂消耗 ${usage[0].feedPerMinute}`);
    // 供料带只送消耗量：取货格上游 0.8/min，下游被取空
    const flowOf = (index) => report.diagnostics.beltUtilization.find((cell) => cell.index === index)?.flow;
    assert.ok(Math.abs(flowOf(3) - 0.8) < 1e-6, `供料带首格 ${flowOf(3)}`);
    assert.ok(Math.abs(flowOf(4) - 0.8) < 1e-6, `取货格上游 ${flowOf(4)}`);
    assert.equal(flowOf(7), 0);
});

test('货物已被上游喷涂机喷过：下游喷涂机不再消耗增产剂', () => {
    const output = beltChain(10, 2, {y: 5});
    const buildings = [
        belt(1, {x: 10, y: 10, z: 0, yaw: 0, parameters: [IRON_ORE, 0], output: 2}),
        belt(2, {x: 10, y: 11, z: 0, yaw: 0, output: 8}),
        belt(8, {x: 10, y: 12, z: 0, yaw: 0}),
        sprayer(5, {x: 10, y: 10, z: 0}),
        sprayer(9, {x: 10, y: 12, z: 0}),
        belt(3, {x: 8, y: 9, z: 1, yaw: 90, parameters: [1143, 0], output: 4}),
        belt(4, {x: 9, y: 9, z: 1, yaw: 90, output: 6}),
        belt(6, {x: 10, y: 9, z: 1, yaw: 90}),
        // 第二台喷涂机的供料带：独立一条（其 addon1 位置），同样标记 Mk.III
        belt(13, {x: 10, y: 11, z: 1, yaw: 90, parameters: [1143, 0], output: 14}),
        belt(14, {x: 11, y: 11, z: 1, yaw: 90}),
        ...output.buildings,
        machine(100, {itemId: 2302, recipeId: IRON_RECIPE, productionMode: 0}),
        inserter(200, {from: 8, to: 100}),
        inserter(201, {from: 100, to: output.first, filterId: IRON_PLATE}),
    ];
    const report = analyzeBlueprint(makeDoc(buildings), ctx);
    assert.equal(report.ok, true, report.message);
    const usage = new Map(report.diagnostics.sprayerUsage.map((entry) => [entry.index, entry]));
    assert.ok(Math.abs(usage.get(5).feedPerMinute - 0.8) < 1e-6, `第一台 ${usage.get(5).feedPerMinute}`);
    assert.equal(usage.get(9).feedPerMinute, 0);
    const secondFeed = report.diagnostics.beltUtilization.filter((cell) => cell.index === 13 || cell.index === 14);
    assert.equal(secondFeed.length, 2);
    assert.ok(secondFeed.every((cell) => cell.flow === 0), '第二台喷涂机的供料带应无流量');
});

test('供料带中途分出带↔带转送：转送按目标需求走，整条供料带不被灌满', () => {
    const outputA = beltChain(10, 2, {y: 5});
    const outputB = beltChain(30, 2, {y: 15});
    const buildings = [
        // 两条货物带：铁矿 60/min 各经一台喷涂机后进熔炉
        belt(1, {x: 10, y: 10, z: 0, yaw: 0, parameters: [IRON_ORE, 0], output: 2}),
        belt(2, {x: 10, y: 11, z: 0, yaw: 0}),
        belt(41, {x: 10, y: 20, z: 0, yaw: 0, parameters: [IRON_ORE, 0], output: 42}),
        belt(42, {x: 10, y: 21, z: 0, yaw: 0}),
        sprayer(5, {x: 10, y: 10, z: 0}),
        sprayer(9, {x: 10, y: 20, z: 0}),
        // 主供料带：经过喷涂机 5 的取货格后，由带↔带分拣器转送给第二条供料带
        belt(3, {x: 8, y: 9, z: 1, yaw: 90, parameters: [1143, 0], output: 4}),
        belt(4, {x: 9, y: 9, z: 1, yaw: 90, output: 6}),
        belt(6, {x: 10, y: 9, z: 1, yaw: 90, output: 7}),
        belt(7, {x: 11, y: 9, z: 1, yaw: 90}),
        belt(13, {x: 9, y: 19, z: 1, yaw: 90, output: 14}),
        belt(14, {x: 10, y: 19, z: 1, yaw: 90, output: 15}),
        belt(15, {x: 11, y: 19, z: 1, yaw: 90}),
        inserter(310, {from: 7, to: 13}),
        ...outputA.buildings, ...outputB.buildings,
        machine(100, {itemId: 2302, recipeId: IRON_RECIPE, productionMode: 0}),
        machine(101, {itemId: 2302, recipeId: IRON_RECIPE, productionMode: 0, y: 10}),
        inserter(200, {from: 2, to: 100}),
        inserter(201, {from: 100, to: outputA.first, filterId: IRON_PLATE}),
        inserter(202, {from: 42, to: 101}),
        inserter(203, {from: 101, to: outputB.first, filterId: IRON_PLATE}),
    ];
    const report = analyzeBlueprint(makeDoc(buildings), ctx);
    assert.equal(report.ok, true, report.message);
    const usage = new Map(report.diagnostics.sprayerUsage.map((entry) => [entry.index, entry]));
    assert.ok(Math.abs(usage.get(5).feedPerMinute - 0.8) < 1e-6, `第一台 ${usage.get(5).feedPerMinute}`);
    assert.ok(Math.abs(usage.get(9).feedPerMinute - 0.8) < 1e-6, `第二台靠转送供料 ${usage.get(9).feedPerMinute}`);
    const flowOf = (index) => report.diagnostics.beltUtilization.find((cell) => cell.index === index)?.flow;
    // 整条供料带只送两台的消耗 1.6/min（各 0.8）；转送若按无限需求，首格会被灌到满带速 360
    assert.ok(Math.abs(flowOf(3) - 1.6) < 1e-6, `主供料带首格 ${flowOf(3)}`);
    assert.ok(Math.abs(flowOf(6) - 0.8) < 1e-6, `取货格下游 ${flowOf(6)}`);
    assert.equal(flowOf(7), 0);
    assert.ok(Math.abs(flowOf(13) - 0.8) < 1e-6, `转送目标首格 ${flowOf(13)}`);
    assert.equal(flowOf(15), 0);
    // 两台熔炉都吃到 Mk.III 增产：铁块 75/min × 2
    const plate = report.products.find((product) => product.itemId === IRON_PLATE);
    assert.ok(Math.abs(plate.rate - 150) < 1e-6, `实际 ${plate.rate}`);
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

test('同一带链多消费者共享：按需求比例分配，且不再为此警告', () => {
    const buildings = [];
    const input = beltChain(1, 5, {y: 0, parameters: [IRON_PLATE, 0]});
    buildings.push(...input.buildings);
    // 齿轮厂与电路板厂都需要铁块（不同配方共享同一带链）。
    // 分配口径：按 fullDemand × rateCap 的需求比例切分（均分，不是游戏里的空间先后）。
    // 多配方共带是常见合法结构，不再发 AN_W_UNSORTED_FLOW（2026-12 移除该警告）。
    buildings.push(
        machine(100, {itemId: 2303, recipeId: recipeId('齿轮', 4)}),
        machine(101, {itemId: 2303, recipeId: recipeId('电路板', 4)}),
        inserter(200, {from: input.first + 1, to: 100}),
        inserter(201, {from: input.first + 2, to: 101}),
    );
    const report = analyzeBlueprint(makeDoc(buildings), ctx);
    assert.equal(report.ok, true, report.message);
    assert.ok(!report.warnings.some((warning) =>
        warning.code === ANALYSIS_WARNING.UNSORTED_FLOW &&
        warning.message.includes('多个不同配方的消费者')),
    `不应再警告多配方共带：${JSON.stringify(report.warnings)}`);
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

// ---------------------------------------------------------------------------
// 机器↔机器直连分拣器（熔炉直连制造台，不经传送带）
// ---------------------------------------------------------------------------

const GEAR = itemId('齿轮');
const GEAR_RECIPE = recipeId('齿轮', 4);
const MAGNET_RECIPE = recipeId('磁铁', 1);
const COIL = itemId('磁线圈');
const COIL_RECIPE = recipeId('磁线圈', 4);

const rateOf = (report, index) => report.diagnostics.machineRates.find((entry) => entry.index === index);
const sorterFlow = (report, index) => report.diagnostics.sorterUtilization.find((entry) => entry.index === index);

/** 铁矿带 → 熔炉(铁块) → 直连分拣器 300 → 制造台 Mk.I(齿轮) → 输出带 */
function directLinkDoc(linkOptions = {}) {
    const input = beltChain(1, 3, {y: 0, parameters: [IRON_ORE, 0]});
    const output = beltChain(10, 2, {y: 5});
    return makeDoc([
        ...input.buildings, ...output.buildings,
        machine(100, {itemId: 2302, recipeId: IRON_RECIPE}),
        machine(101, {itemId: 2303, recipeId: GEAR_RECIPE, x: 8, y: 0}),
        inserter(200, {from: input.last, to: 100}),
        inserter(300, {from: 100, to: 101, ...linkOptions}),
        inserter(301, {from: 101, to: output.first, filterId: GEAR}),
    ]);
}

test('机器↔机器直连：熔炉的铁块直接进制造台，按目标需求搬运', () => {
    const report = analyzeBlueprint(directLinkDoc(), ctx);
    assert.equal(report.ok, true, report.message);
    const ignored = report.warnings.find((warning) =>
        warning.code === ANALYSIS_WARNING.UNSUPPORTED_BUILDING && warning.message.includes('分拣器 300'));
    assert.equal(ignored, undefined, '直连分拣器不应再被忽略');
    const gear = report.products.find((product) => product.itemId === GEAR);
    assert.ok(gear, '应产出齿轮');
    // 制造台 Mk.I 0.75 速：45 craft/min，只需铁块 45/min；熔炉跟着降到 0.75
    assert.ok(Math.abs(gear.rate - 45) < 1e-6, `实际 ${gear.rate}`);
    assert.ok(Math.abs(rateOf(report, 101).rate - 1) < 1e-9);
    assert.ok(Math.abs(rateOf(report, 100).rate - 0.75) < 1e-9);
    assert.ok(Math.abs(sorterFlow(report, 300).flow - 45) < 1e-9);
    // 运行图：按物品种类聚合——铁块只有一张卡（直连与否都不影响成卡），
    // 两台机器各占一条配方边；铭牌按全部生产机器计，理论产量按当前执行率计
    const {nodes, edges} = report.diagnostics.runGraph;
    const machineEdges = edges.filter((edge) => edge.kind === 'machine');
    assert.equal(machineEdges.length, 2);
    const nodeOf = (name) => nodes.find((node) => node.itemName === name);
    const plateEdge = machineEdges.find((edge) => edge.from === IRON_ORE && edge.to === IRON_PLATE);
    const gearEdge = machineEdges.find((edge) => edge.from === IRON_PLATE && edge.to === GEAR);
    assert.ok(plateEdge && gearEdge, JSON.stringify(machineEdges));
    assert.deepEqual(plateEdge.machines, [100]);
    assert.deepEqual(plateEdge.recipes, [IRON_RECIPE]);
    assert.deepEqual(gearEdge.machines, [101]);
    assert.deepEqual(gearEdge.recipes, [GEAR_RECIPE]);
    assert.ok(Math.abs(plateEdge.flow - 45) < 1e-6, JSON.stringify(plateEdge));
    assert.ok(Math.abs(gearEdge.flow - 45) < 1e-6, JSON.stringify(gearEdge));
    const plateNodes = nodes.filter((node) => node.itemName === '铁块');
    assert.equal(plateNodes.length, 1);
    assert.equal(plateNodes[0].external, false);
    assert.equal(plateNodes[0].producers, 1);
    assert.ok(Math.abs(plateNodes[0].theoretical - 45) < 1e-6, JSON.stringify(plateNodes[0]));
    assert.ok(Math.abs(plateNodes[0].nameplate - 60) < 1e-6, JSON.stringify(plateNodes[0]));
    assert.ok(Math.abs(plateNodes[0].utilization - 0.75) < 1e-9);
    assert.equal(nodeOf('铁矿').external, true);
    assert.ok(Math.abs(nodeOf('铁矿').consumed - 45) < 1e-6);
});

test('直连分拣器运力不足：距 3 黄抓 30/min 卡住制造台，报告分拣器瓶颈', () => {
    const report = analyzeBlueprint(directLinkDoc({distance: 3}), ctx);
    assert.equal(report.ok, true, report.message);
    const gear = report.products.find((product) => product.itemId === GEAR);
    assert.ok(Math.abs(gear.rate - 30) < 1e-6, `实际 ${gear.rate}`);
    assert.ok(Math.abs(rateOf(report, 101).rate - 30 / 45) < 1e-9);
    const sorter = report.bottlenecks.find((entry) => entry.type === 'sorter' && entry.index === 300);
    assert.ok(sorter, JSON.stringify(report.bottlenecks));
    assert.ok(sorter.utilization >= 0.999);
});

test('一个源直连两台机器：按权重平分，不会先到先得锁死一侧', () => {
    // 磁铁炉 100/101/102 各产 40/min，101 同时直连两台磁线圈台 110/111。
    // 两台磁线圈台满速各需磁铁 90/min，铜块管够 → 各拿 60，三台炉全部满速。
    // 先到先得会让 110 独占 101 的产出，111 拿不够而降速，连带 102 停在半速。
    const ore = beltChain(1, 6, {y: 0, parameters: [IRON_ORE, 0]});
    const copper = beltChain(10, 6, {y: 3, parameters: [COPPER_PLATE, 0]});
    const outA = beltChain(20, 2, {y: 6});
    const outB = beltChain(30, 2, {y: 9});
    const buildings = [
        ...ore.buildings, ...copper.buildings, ...outA.buildings, ...outB.buildings,
        machine(100, {itemId: 2302, recipeId: MAGNET_RECIPE}),
        machine(101, {itemId: 2302, recipeId: MAGNET_RECIPE, y: 1}),
        machine(102, {itemId: 2302, recipeId: MAGNET_RECIPE, y: 2}),
        machine(110, {itemId: 2303, recipeId: COIL_RECIPE, y: 6}),
        machine(111, {itemId: 2303, recipeId: COIL_RECIPE, y: 9}),
        inserter(200, {from: ore.first + 1, to: 100}),
        inserter(201, {from: ore.first + 2, to: 101}),
        inserter(202, {from: ore.first + 3, to: 102}),
        inserter(300, {from: 100, to: 110, distance: 2}),
        inserter(301, {from: 101, to: 110, distance: 2}),
        inserter(302, {from: 101, to: 111, distance: 2}),
        inserter(303, {from: 102, to: 111, distance: 2}),
        inserter(210, {from: copper.first + 1, to: 110}),
        inserter(211, {from: copper.first + 2, to: 111}),
        inserter(220, {from: 110, to: outA.first, filterId: COIL}),
        inserter(221, {from: 111, to: outB.first, filterId: COIL}),
    ];
    const report = analyzeBlueprint(makeDoc(buildings), ctx);
    assert.equal(report.ok, true, report.message);
    for (const index of [100, 101, 102]) {
        assert.ok(Math.abs(rateOf(report, index).rate - 1) < 1e-9, `磁铁炉 ${index} 应满速`);
    }
    for (const index of [110, 111]) {
        assert.ok(Math.abs(rateOf(report, index).rate - 60 / 90) < 1e-9, `磁线圈台 ${index} 拿到 60/min`);
    }
    assert.ok(Math.abs(sorterFlow(report, 300).flow - 40) < 1e-9);
    assert.ok(Math.abs(sorterFlow(report, 301).flow - 20) < 1e-9);
    assert.ok(Math.abs(sorterFlow(report, 302).flow - 20) < 1e-9);
    assert.ok(Math.abs(sorterFlow(report, 303).flow - 40) < 1e-9);
    const coil = report.products.find((product) => product.itemId === COIL);
    assert.ok(Math.abs(coil.rate - 120) < 1e-6, `实际 ${coil.rate}`);
});

test('直连的目标配方不需要源的产物：警告并忽略，不算物流', () => {
    const copper = beltChain(10, 3, {y: 3, parameters: [COPPER_PLATE, 0]});
    const output = beltChain(20, 2, {y: 6});
    // 熔炉产铁块，磁线圈台只要磁铁和铜块：游戏里这条分拣器永远取不到货
    const report = analyzeBlueprint(makeDoc([
        ...copper.buildings, ...output.buildings,
        machine(100, {itemId: 2302, recipeId: IRON_RECIPE, x: 8, y: 0}),
        machine(101, {itemId: 2303, recipeId: COIL_RECIPE}),
        inserter(300, {from: 100, to: 101}),
        inserter(210, {from: copper.last, to: 101}),
        inserter(220, {from: 101, to: output.first, filterId: COIL}),
    ]), ctx);
    assert.equal(report.ok, true, report.message);
    assert.ok(report.warnings.some((warning) =>
        warning.code === ANALYSIS_WARNING.UNSORTED_FLOW && warning.message.includes('分拣器 300')));
    assert.ok(rateOf(report, 101).rate < 1e-9, '磁铁没有来源，磁线圈台停机');
    assert.equal(sorterFlow(report, 300), undefined);
});

test('直连分拣器的过滤物品不在「源产物 ∩ 目标原料」→ AN_E_ITEM_CONFLICT', () => {
    const report = analyzeBlueprint(directLinkDoc({filterId: COPPER_PLATE}), ctx);
    assert.equal(report.ok, false);
    assert.equal(report.code, ANALYSIS_ERROR.ITEM_CONFLICT);
});

test('白抓的两端都是机器：没有带速可依，仍按无效端点组合忽略', () => {
    const report = analyzeBlueprint(directLinkDoc({level: 4}), ctx);
    assert.equal(report.ok, true, report.message);
    assert.ok(report.warnings.some((warning) =>
        warning.code === ANALYSIS_WARNING.UNSUPPORTED_BUILDING && warning.message.includes('分拣器 300')));
    assert.ok(rateOf(report, 101).rate < 1e-9, '铁块没有来源，制造台停机');
});

test('机器↔机器直连成环 → AN_E_UNSUPPORTED_FLOW', () => {
    const loopCtx = createAnalysisContext({
        items: [{ID: 8002, Name: '甲'}, {ID: 8003, Name: '乙'}, {ID: 9901, Name: '合成炉', Speed: 1}],
        recipes: [
            {ID: 9101, Name: '乙变甲', Type: 1, Items: [8003], ItemCounts: [1], Results: [8002], ResultCounts: [1], TimeSpend: 60},
            {ID: 9102, Name: '甲变乙', Type: 1, Items: [8002], ItemCounts: [1], Results: [8003], ResultCounts: [1], TimeSpend: 60},
        ],
    });
    const report = analyzeBlueprint(makeDoc([
        machine(100, {itemId: 9901, recipeId: 9101}),
        machine(101, {itemId: 9901, recipeId: 9102, x: 8, y: 0}),
        inserter(300, {from: 100, to: 101}),
        inserter(301, {from: 101, to: 100}),
    ]), loopCtx);
    assert.equal(report.ok, false);
    assert.equal(report.code, ANALYSIS_ERROR.UNSUPPORTED_FLOW);
    assert.deepEqual(report.products, []);
});

test('无过滤直连有多个候选物品：运力按目标满负荷需求分摊，给提示', () => {
    // 合成炉：原矿 → 粗锭 + 副气；合成台：粗锭 + 副气 → 精件。一条黄抓搬两种物品
    const multiCtx = createAnalysisContext({
        items: [
            {ID: 8001, Name: '原矿'}, {ID: 8002, Name: '粗锭'}, {ID: 8003, Name: '副气'}, {ID: 8004, Name: '精件'},
            {ID: 9901, Name: '合成炉', Speed: 1}, {ID: 9902, Name: '合成台', Speed: 1},
        ],
        recipes: [
            {ID: 9201, Name: '合成冶炼', Type: 1, Items: [8001], ItemCounts: [1],
                Results: [8002, 8003], ResultCounts: [1, 1], TimeSpend: 60},
            {ID: 9202, Name: '合成加工', Type: 4, Items: [8002, 8003], ItemCounts: [1, 1],
                Results: [8004], ResultCounts: [1], TimeSpend: 60},
        ],
    });
    const input = beltChain(1, 3, {y: 0, parameters: [8001, 0]});
    const output = beltChain(10, 2, {y: 5});
    const report = analyzeBlueprint(makeDoc([
        ...input.buildings, ...output.buildings,
        machine(100, {itemId: 9901, recipeId: 9201}),
        machine(101, {itemId: 9902, recipeId: 9202, x: 8, y: 0}),
        inserter(200, {from: input.last, to: 100}),
        inserter(300, {from: 100, to: 101}), // 距 1 黄抓 90/min：粗锭、副气各 45
        inserter(301, {from: 101, to: output.first, filterId: 8004}),
    ]), multiCtx);
    assert.equal(report.ok, true, report.message);
    const hint = report.warnings.find((warning) =>
        warning.code === ANALYSIS_WARNING.UNSORTED_FLOW && warning.message.includes('分拣器 300'));
    assert.ok(hint, JSON.stringify(report.warnings));
    assert.equal(hint.severity, 'hint');
    assert.ok(hint.message.includes('粗锭') && hint.message.includes('副气'));
    const fine = report.products.find((product) => product.itemId === 8004);
    assert.ok(Math.abs(fine.rate - 45) < 1e-6, `实际 ${fine.rate}`);
    assert.ok(Math.abs(sorterFlow(report, 300).flow - 90) < 1e-9);
    const sorter = report.bottlenecks.find((entry) => entry.type === 'sorter' && entry.index === 300);
    assert.ok(sorter, '分拣器满载应报告为瓶颈');
});

// ---------------------------------------------------------------------------
// 需求运力口径 beltDemand（与 F/C 实际负载并存）
// ---------------------------------------------------------------------------

test('beltDemand：需求按「该格及下游取料事件满负荷需求」的后缀和递减', () => {
    // 一条带上两台熔炉各取 60/min（满负荷），链首供 360
    const buildings = [];
    const input = beltChain(1, 6, {y: 0, parameters: [IRON_ORE, 0]});
    buildings.push(...input.buildings);
    for (let i = 0; i < 2; i += 1) {
        const out = beltChain(10 + i * 5, 2, {y: 5 + i * 2});
        buildings.push(...out.buildings);
        buildings.push(machine(100 + i, {itemId: 2302, recipeId: IRON_RECIPE}));
        buildings.push(inserter(200 + i, {from: input.first + 1 + i * 2, to: 100 + i}));
        buildings.push(inserter(210 + i, {from: 100 + i, to: out.first}));
    }
    const report = analyzeBlueprint(makeDoc(buildings), ctx);
    assert.equal(report.ok, true, report.message);
    const demand = report.diagnostics.beltDemand;
    assert.ok(Array.isArray(demand) && demand.length > 0, '应输出 beltDemand');
    const byIndex = new Map(demand.map((e) => [e.index, e]));
    // 逐格需求单调不增（后缀和）
    const cells = input.buildings.map((b) => byIndex.get(b.index)).filter(Boolean);
    for (let i = 1; i < cells.length; i += 1) {
        assert.ok(cells[i].demand <= cells[i - 1].demand + 1e-9,
            `需求应沿链递减：cell${i - 1}=${cells[i - 1].demand} → cell${i}=${cells[i].demand}`);
    }
    // 链首需求 = 两台满负荷 60 + 60
    assert.ok(Math.abs(cells[0].demand - 120) < 1e-6, `链首需求 ${cells[0].demand}`);
    // 需求口径 ≠ 实际流量口径（F/C）：这里带容量 360，实际流量 120
    assert.equal(cells[0].capacity, 360);
    const actual = report.diagnostics.beltUtilization.find((c) => c.index === cells[0].index);
    assert.ok(Math.abs(actual.flow - 120) < 1e-6);
    assert.ok(Math.abs(actual.utilization - 120 / 360) < 1e-9);
});





test('并带上游喷涂状态不一致：报警告并按未喷涂计算', () => {
    // 两条支路汇入同一条主带（带20）：支路 A 被喷涂机 5 喷过，支路 B 是裸料。
    // 并带需要两个上游带的 outputObjIdx 都指向带20，且 outputToSlot 分配 1/2 不重复。
    const output = beltChain(50, 2, {y: 5});
    const buildings = [
        // 支路 A：铁矿 → 喷涂机 5 → 并带
        belt(1, {x: 10, y: 10, z: 0, yaw: 0, parameters: [IRON_ORE, 0], output: 2}),
        belt(2, {x: 10, y: 11, z: 0, yaw: 0, output: 20, outputToSlot: 1}),
        sprayer(5, {x: 10, y: 10, z: 0}),
        belt(3, {x: 8, y: 9, z: 1, yaw: 90, parameters: [1143, 0], output: 4}),
        belt(4, {x: 9, y: 9, z: 1, yaw: 90, output: 6}),
        belt(6, {x: 10, y: 9, z: 1, yaw: 90, output: 7}),
        belt(7, {x: 11, y: 9, z: 1, yaw: 90}),
        // 支路 B：裸铁矿 → 并带（同一主带，槽位 2）
        belt(41, {x: 10, y: 12, z: 0, yaw: 90, parameters: [IRON_ORE, 0], output: 20, outputToSlot: 2}),
        // 主带（并带点下游）
        belt(20, {x: 11, y: 11, z: 0, yaw: 0}),
        ...output.buildings,
        machine(100, {itemId: 2302, recipeId: IRON_RECIPE, productionMode: 0}),
        inserter(200, {from: 2, to: 100}),
        inserter(201, {from: 100, to: output.first, filterId: IRON_PLATE}),
    ];
    const report = analyzeBlueprint(makeDoc(buildings), ctx);
    assert.equal(report.ok, true, report.message);
    const codes = report.warnings.map((w) => w.code);
    assert.ok(codes.includes(ANALYSIS_WARNING.MERGE_SPRAY_MISMATCH),
        `应报 MERGE_SPRAY_MISMATCH，实际 ${JSON.stringify(codes)}`);
});

test('分拣器转送头继承上游堆叠层数：下游带容量按满层算（等级交接不掉层）', () => {
    // 塔出带（Mk.I，四层）→ 分拣器 → 下游 Mk.III 带：
    // 游戏里分拣器整摞搬运，下游层数应继承上游的 4，而不是按无头带默认 1 层。
    const buildings = [
        station(300, {slots: [{itemId: IRON_ORE, role: 1}]}),
        belt(1, {x: 0, y: 0, output: 2, input: 300, parameters: [IRON_ORE, 0]}),
        belt(2, {x: 1, y: 0}),
        inserter(200, {from: 2, to: 3}),
        belt(3, {x: 3, y: 0, itemId: 2003, output: 4, parameters: [IRON_ORE, 0]}),
        belt(4, {x: 4, y: 0, itemId: 2003}),
    ];
    const report = analyzeBlueprint(makeDoc(buildings), ctx);
    assert.equal(report.ok, true, report.message);
    const usage = new Map(report.diagnostics.beltUtilization.map((cell) => [cell.index, cell]));
    assert.equal(usage.get(1).capacity, 360 * 4, '塔出带首格四层');
    assert.equal(usage.get(3).capacity, 1800 * 4, '转送下游 Mk.III 应继承四层');
    assert.equal(usage.get(4).capacity, 1800 * 4);
});

test('塔硬编码输出堆叠优先于科技上限参数；跟随科技的塔按参数', () => {
    const towerBelt = (pilerCount) => {
        const tower = station(300, {slots: [{itemId: IRON_ORE, role: 1}]});
        tower.parameters[328] = pilerCount;
        return [
            tower,
            belt(1, {x: 0, y: 0, output: 2, input: 300, parameters: [IRON_ORE, 0]}),
            belt(2, {x: 1, y: 0}),
        ];
    };
    // 写死 2 层 + 参数 4 → 按写死 2（720）
    const hardcoded = analyzeBlueprint(makeDoc(towerBelt(2)), ctx);
    assert.equal(hardcoded.ok, true, hardcoded.message);
    assert.equal(hardcoded.diagnostics.beltUtilization.find((c) => c.index === 1).capacity, 360 * 2);
    // 跟随科技（写死 0）+ 参数 2 → 按参数 2；参数 4 → 按 4
    const follow2 = analyzeBlueprint(makeDoc(towerBelt(0)), {...ctx, stationStackLayers: 2});
    assert.equal(follow2.diagnostics.beltUtilization.find((c) => c.index === 1).capacity, 360 * 2);
    const follow4 = analyzeBlueprint(makeDoc(towerBelt(0)), ctx);
    assert.equal(follow4.diagnostics.beltUtilization.find((c) => c.index === 1).capacity, 360 * 4);
});

test('守恒校正需求侧逆拓扑 caps：下游饥饿不再滚雪球压垮上游（112.5 反物质胶囊蓝图回归）', () => {
    // 链：2×齿轮机（Mk.I 0.75 速，各 45/min）→ 2×电机机（各耗齿轮 22.5/min）→ 涡轮机
    // （满负荷耗电机/线圈各 45/min）；涡轮的线圈分拣器距 3 只给 30/min，
    // 涡轮执行率被卡在 2/3。手算稳态不动点：涡轮 2/3 → 电机消耗 30 →
    // 电机机 2/3（产 30）→ 齿轮消耗 30 → 齿轮机 1/3（产 30，与消耗对账）。
    // 首轮（无 caps）账齿轮产 90 耗 45（电机按满速算的假象）；旧实现按
    // 首轮账给齿轮机 0.5，超产 15/min 在并带尾账面消失——同死端残差一类。
    // 旧的 12 轮只降迭代会在第 2 轮起反复因「下游被压低而产大于耗」再压上游。
    const GEAR = itemId('齿轮');
    const COIL = itemId('磁线圈');
    const TURBINE = itemId('电磁涡轮');
    const GEAR_RECIPE = recipeId('齿轮', 4);
    const MOTOR_RECIPE = recipeId('电动机', 4);
    const TURBINE_RECIPE = recipeId('电磁涡轮', 4);
    const doc = makeDoc([
        // 铁块带 1-3
        belt(1, {x: 0, y: 0, parameters: [IRON_PLATE, 0], output: 2}),
        belt(2, {x: 1, y: 0, output: 3}),
        belt(3, {x: 2, y: 0}),
        // 齿轮机
        machine(201, {x: 0, y: 2, itemId: 2303, recipeId: GEAR_RECIPE}),
        machine(202, {x: 3, y: 2, itemId: 2303, recipeId: GEAR_RECIPE}),
        inserter(301, {from: 1, to: 201, x: 0, y: 0, x2: 0, y2: 2}),
        inserter(302, {from: 3, to: 202, x: 2, y: 0, x2: 3, y2: 2}),
        // 齿轮出带并带 11/12 → 13 → 14
        belt(11, {x: 0, y: 3, parameters: [GEAR, 0], output: 13, outputToSlot: 1}),
        belt(12, {x: 3, y: 3, output: 13, outputToSlot: 2}),
        belt(13, {x: 1, y: 3, output: 14}),
        belt(14, {x: 2, y: 3}),
        inserter(303, {from: 201, to: 11, x: 0, y: 2, x2: 0, y2: 3}),
        inserter(304, {from: 202, to: 12, x: 3, y: 2, x2: 3, y2: 3}),
        // 电机机
        machine(211, {x: 2, y: 5, itemId: 2303, recipeId: MOTOR_RECIPE}),
        machine(212, {x: 5, y: 5, itemId: 2303, recipeId: MOTOR_RECIPE}),
        inserter(305, {from: 14, to: 211, x: 2, y: 3, x2: 2, y2: 5}),
        inserter(306, {from: 13, to: 212, x: 1, y: 3, x2: 5, y2: 5}),
        inserter(307, {from: 2, to: 211, x: 1, y: 0, x2: 2, y2: 5}),
        inserter(308, {from: 3, to: 212, x: 2, y: 0, x2: 5, y2: 5}),
        // 磁线圈带 21-23（距 3 黄抓进料，限流 30/min；进电机机够用、进涡轮机卡脖子）
        belt(21, {x: 0, y: 8, parameters: [COIL, 0], output: 22}),
        belt(22, {x: 1, y: 8, output: 23}),
        belt(23, {x: 2, y: 8}),
        inserter(309, {from: 21, to: 211, distance: 2, x: 0, y: 8, x2: 2, y2: 5}),
        inserter(310, {from: 22, to: 212, distance: 2, x: 1, y: 8, x2: 5, y2: 5}),
        inserter(311, {from: 23, to: 221, distance: 3, x: 2, y: 8, x2: 3, y2: 11}),
        // 电机出带并带 31/32 → 33
        belt(31, {x: 2, y: 6, output: 33, outputToSlot: 1}),
        belt(32, {x: 5, y: 6, output: 33, outputToSlot: 2}),
        belt(33, {x: 3, y: 6}),
        inserter(312, {from: 211, to: 31, x: 2, y: 5, x2: 2, y2: 6}),
        inserter(313, {from: 212, to: 32, x: 5, y: 5, x2: 5, y2: 6}),
        inserter(314, {from: 33, to: 221, x: 3, y: 6, x2: 3, y2: 11}),
        // 涡轮机 + 出带
        machine(221, {x: 3, y: 11, itemId: 2303, recipeId: TURBINE_RECIPE}),
        belt(41, {x: 3, y: 12}),
        inserter(315, {from: 221, to: 41, x: 3, y: 11, x2: 3, y2: 12}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    const rateOf = (index) => report.diagnostics.machineRates.find((m) => m.index === index)?.rate;
    assert.ok(Math.abs(rateOf(201) - 1 / 3) < 1e-6, `gear1 rate ${rateOf(201)}`);
    assert.ok(Math.abs(rateOf(202) - 1 / 3) < 1e-6, `gear2 rate ${rateOf(202)}`);
    assert.ok(Math.abs(rateOf(211) - 2 / 3) < 1e-6, `motor1 rate ${rateOf(211)}`);
    assert.ok(Math.abs(rateOf(212) - 2 / 3) < 1e-6, `motor2 rate ${rateOf(212)}`);
    assert.ok(Math.abs(rateOf(221) - 2 / 3) < 1e-6, `turbine rate ${rateOf(221)}`);
    const turbine = report.products.find((entry) => entry.itemId === TURBINE);
    assert.ok(turbine && Math.abs(turbine.rate - 15) < 1e-6, JSON.stringify(turbine));
});

test('死端残差：消费者被 caps 压低后铁块产出收敛到最终消耗 67.5、地面出账为零', () => {
    // 链：2×熔炉（各产铁块 60/min）→ 铁块共带 → 齿轮机（耗铁块 45）+ 电机机
    // （耗铁块 45/齿轮 22.5/线圈 22.5）；齿轮机被电机需求压到 0.5（产齿轮 22.5），
    // 电机机满速、涡轮机被电机供给卡在 0.5。首轮账铁块产 120 耗 90，一次性 caps
    // 把熔炉压到 0.75 后消费者耗铁块只剩 67.5，残差 22.5 沿死端带尾走地面出账
    // 冒充最终产物——死端残差一档应把熔炉再压到 0.5625（产 67.5 = 最终消耗）。
    const GEAR = itemId('齿轮');
    const COIL = itemId('磁线圈');
    const GEAR_RECIPE = recipeId('齿轮', 4);
    const MOTOR_RECIPE = recipeId('电动机', 4);
    const TURBINE_RECIPE = recipeId('电磁涡轮', 4);
    const doc = makeDoc([
        // 铁矿带 1-3
        belt(1, {x: 0, y: 0, parameters: [IRON_ORE, 0], output: 2}),
        belt(2, {x: 1, y: 0, output: 3}),
        belt(3, {x: 2, y: 0}),
        // 熔炉
        machine(101, {x: 0, y: 2, itemId: 2302, recipeId: IRON_RECIPE}),
        machine(102, {x: 3, y: 2, itemId: 2302, recipeId: IRON_RECIPE}),
        inserter(301, {from: 1, to: 101, x: 0, y: 0, x2: 0, y2: 2}),
        inserter(302, {from: 3, to: 102, x: 2, y: 0, x2: 3, y2: 2}),
        // 铁块带 11-13（熔炉插入、齿轮/电机取料，尾部死端无下游）
        belt(11, {x: 0, y: 3, parameters: [IRON_PLATE, 0], output: 12}),
        belt(12, {x: 1, y: 3, output: 13}),
        belt(13, {x: 2, y: 3}),
        inserter(303, {from: 101, to: 11, x: 0, y: 2, x2: 0, y2: 3}),
        inserter(304, {from: 102, to: 12, x: 3, y: 2, x2: 1, y2: 3}),
        machine(201, {x: 1, y: 5, itemId: 2303, recipeId: GEAR_RECIPE}),
        inserter(305, {from: 12, to: 201, x: 1, y: 3, x2: 1, y2: 5}),
        // 齿轮带 21-22 → 电机机
        belt(21, {x: 1, y: 6, parameters: [GEAR, 0], output: 22}),
        belt(22, {x: 2, y: 6}),
        inserter(306, {from: 201, to: 21, x: 1, y: 5, x2: 1, y2: 6}),
        machine(211, {x: 2, y: 8, itemId: 2303, recipeId: MOTOR_RECIPE}),
        inserter(307, {from: 13, to: 211, x: 2, y: 3, x2: 2, y2: 8}),
        inserter(308, {from: 22, to: 211, x: 2, y: 6, x2: 2, y2: 8}),
        // 磁线圈带 41-43（外部供料：进电机机够用、进涡轮机距 3 限流 30/min）
        belt(41, {x: 0, y: 11, parameters: [COIL, 0], output: 42}),
        belt(42, {x: 1, y: 11, output: 43}),
        belt(43, {x: 2, y: 11}),
        inserter(309, {from: 41, to: 211, distance: 2, x: 0, y: 11, x2: 2, y2: 8}),
        inserter(310, {from: 43, to: 221, distance: 3, x: 2, y: 11, x2: 3, y2: 14}),
        // 电机带 31-32 → 涡轮机
        belt(31, {x: 2, y: 9, output: 32}),
        belt(32, {x: 3, y: 9}),
        inserter(311, {from: 211, to: 31, x: 2, y: 8, x2: 2, y2: 9}),
        machine(221, {x: 3, y: 14, itemId: 2303, recipeId: TURBINE_RECIPE}),
        inserter(312, {from: 32, to: 221, x: 3, y: 9, x2: 3, y2: 14}),
        belt(51, {x: 3, y: 15}),
        inserter(313, {from: 221, to: 51, x: 3, y: 14, x2: 3, y2: 15}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    const rateOf = (index) => report.diagnostics.machineRates.find((m) => m.index === index)?.rate;
    assert.ok(Math.abs(rateOf(101) - 0.5625) < 1e-6, `furnace1 rate ${rateOf(101)}`);
    assert.ok(Math.abs(rateOf(102) - 0.5625) < 1e-6, `furnace2 rate ${rateOf(102)}`);
    assert.ok(Math.abs(rateOf(201) - 0.5) < 1e-6, `gear rate ${rateOf(201)}`);
    assert.ok(Math.abs(rateOf(211) - 1) < 1e-6, `motor rate ${rateOf(211)}`);
    assert.ok(Math.abs(rateOf(221) - 0.5) < 1e-6, `turbine rate ${rateOf(221)}`);
    const plate = report.products.find((entry) => entry.itemId === IRON_PLATE);
    assert.ok(plate, JSON.stringify(report.products));
    assert.ok(Math.abs(plate.evidence.produced - 67.5) < 1e-6, `produced ${plate.evidence.produced}`);
    assert.ok(Math.abs(plate.evidence.consumed - 67.5) < 1e-6, `consumed ${plate.evidence.consumed}`);
    assert.ok(Math.abs(plate.evidence.groundExit) < 1e-6, `groundExit ${plate.evidence.groundExit}`);
});
