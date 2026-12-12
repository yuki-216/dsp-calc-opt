import test from 'node:test';
import assert from 'node:assert/strict';

import {optimizeBlueprint, optimizePartialMachineInserters} from '../src/engine/blueprint/analysis/optimize.js';
import {analyzeBlueprint} from '../src/engine/blueprint/analysis/analyze.js';
import {finalRates} from '../src/engine/blueprint/analysis/optimize-utils.js';
import {decodeBlueprint} from '../src/engine/blueprint/codec/index.js';
import {
    createVanillaAnalysisContext, itemId, recipeId,
    makeDoc, belt, inserter, machine, powerPole,
} from './helpers/blueprint-fixture.js';

const ctx = createVanillaAnalysisContext();
const IRON_ORE = itemId('铁矿');
const IRON_PLATE = itemId('铁块');
const IRON_RECIPE = recipeId('铁块', 1);

function chain(start, length, {x = 0, y = 0, itemId: beltItem = 2003, parameters = []} = {}) {
    const buildings = [];
    for (let i = 0; i < length; i += 1) {
        const index = start + i;
        buildings.push(belt(index, {
            itemId: beltItem,
            x: x + i,
            y,
            output: i < length - 1 ? index + 1 : -1,
            parameters: i === 0 ? parameters : [],
        }));
    }
    return {buildings, first: start, last: start + length - 1};
}

function makeBlueMachineDoc() {
    const input = chain(1, 3, {y: 0, parameters: [IRON_ORE, 0]});
    const output = chain(10, 2, {y: 5});
    const buildings = [
        ...input.buildings,
        ...output.buildings,
        machine(100, {itemId: 2302, recipeId: IRON_RECIPE, x: 0, y: 2.5}),
        inserter(200, {level: 3, from: input.last, to: 100, x: 2, y: 0, x2: 2, y2: 2.5}),
        inserter(201, {level: 3, from: 100, to: output.first, x: 2, y: 2.5, x2: 0, y2: 5}),
        powerPole(300, {x: 5, y: 5}),
    ];
    return makeDoc(buildings);
}

test('过度带级会被降到最低可行等级且产量不变', () => {
    const doc = makeBlueMachineDoc();
    const result = optimizeBlueprint(doc, ctx, {maxRounds: 1});
    assert.equal(result.ok, true, result.message);
    assert.equal(result.verified, true);
    assert.ok(result.diff.length > 0);
    assert.ok(result.diff.every((entry) => entry.kind === 'belt' || entry.kind === 'inserter'));

    const decoded = decodeBlueprint(result.blueprint, true);
    const originalByIndex = new Map(doc.buildings.map((building) => [building.index, building]));
    for (const building of decoded.buildings) {
        const original = originalByIndex.get(building.index);
        assert.ok(original);
        assert.equal(building.inputObjIdx, original.inputObjIdx);
        assert.equal(building.outputObjIdx, original.outputObjIdx);
        assert.deepEqual(building.localOffset, original.localOffset);
        assert.deepEqual(building.parameters, original.parameters);
    }
    const belts = decoded.buildings.filter((building) => building.itemId >= 2001 && building.itemId <= 2003);
    assert.ok(belts.length >= 5);
    assert.ok(belts.every((building) => building.itemId === 2001), '60/min 应全部降到 Mk.I');

    const plate = result.after.products.find((product) => product.itemId === IRON_PLATE && product.kind === 'final');
    assert.ok(plate);
    assert.ok(Math.abs(plate.rate - 60) < 1e-6, `产量应保持 60，实际 ${plate.rate}`);
    assert.ok(result.savings.delta > 0);
});

test('优化产物蓝图名加 -opt 后缀并保留原作者追加地址', () => {
    const base = makeBlueMachineDoc();
    const doc = {...base, author: '某玩家'};
    const result = optimizeBlueprint(doc, ctx, {maxRounds: 1});
    assert.equal(result.ok, true, result.message);
    const decoded = decodeBlueprint(result.blueprint, true);
    assert.equal(decoded.name, '分析测试-opt');
    assert.equal(decoded.author, '某玩家yuki-216.github.io/dsp-calc-opt/');
});

test('只允许 [2,3] 时不会降到 Mk.I', () => {
    const doc = makeBlueMachineDoc();
    const result = optimizeBlueprint(doc, ctx, {
        maxRounds: 1,
        beltLevels: [2, 3],
        includeInserters: false,
    });
    assert.equal(result.ok, true, result.message);
    const decoded = decodeBlueprint(result.blueprint, true);
    const originalByIndex = new Map(doc.buildings.map((building) => [building.index, building]));
    for (const building of decoded.buildings) {
        const original = originalByIndex.get(building.index);
        assert.ok(original);
        assert.equal(building.inputObjIdx, original.inputObjIdx);
        assert.equal(building.outputObjIdx, original.outputObjIdx);
        assert.deepEqual(building.localOffset, original.localOffset);
        assert.deepEqual(building.parameters, original.parameters);
    }
    const belts = decoded.buildings.filter((building) => building.itemId >= 2001 && building.itemId <= 2003);
    assert.ok(belts.every((building) => building.itemId === 2002), '应统一降到 Mk.II');
});

test('当前带级不在可选集内时强制替换到可选带级（升档）', () => {
    const base = makeBlueMachineDoc();
    const doc = {
        ...base,
        buildings: base.buildings.map((building) => (building.itemId === 2003
            ? {...building, itemId: 2001, modelIndex: 35}
            : building)),
    };
    const result = optimizeBlueprint(doc, ctx, {
        maxRounds: 1,
        includeInserters: false,
        beltLevels: [2, 3],
    });
    assert.equal(result.ok, true, result.message);
    const decoded = decodeBlueprint(result.blueprint, true);
    const belts = decoded.buildings.filter((building) => building.itemId >= 2001 && building.itemId <= 2003);
    assert.ok(belts.length >= 5);
    assert.ok(belts.every((building) => building.itemId === 2002), '全部应强制升到可选的 Mk.II');
    const plate = result.after.products.find((product) => product.itemId === IRON_PLATE && product.kind === 'final');
    assert.ok(plate && Math.abs(plate.rate - 60) < 1e-6, `产量应保持 60，实际 ${plate?.rate}`);
});

test('利用率超过安全线的输入带不降级', () => {
    // 11 台熔炉共享一条 Mk.II 输入带，信号 650/min → 利用率 650/720=90.3%
    const input = chain(1, 12, {y: 0, itemId: 2002, parameters: [IRON_ORE, 65001]});
    const buildings = [...input.buildings];
    for (let i = 0; i < 11; i += 1) {
        const output = chain(20 + i * 5, 2, {y: 5 + i * 2, itemId: 2003});
        buildings.push(...output.buildings);
        const mx = i * 3;
        const my = 2.5 + i * 2;
        buildings.push(machine(100 + i, {itemId: 2302, recipeId: IRON_RECIPE, x: mx, y: my}));
        buildings.push(inserter(200 + i, {
            level: 3, from: input.first + 1 + i, to: 100 + i,
            x: i, y: 0, x2: mx, y2: my, distance: 3,
        }));
        buildings.push(inserter(400 + i, {
            level: 3, from: 100 + i, to: output.first,
            x: mx, y: my, x2: mx, y2: 5 + i * 2, distance: 3,
        }));
    }
    const result = optimizeBlueprint(makeDoc(buildings), ctx, {
        maxRounds: 1,
        includeInserters: false,
        beltLevels: [1, 2],
        safety: 0.85,
    });
    assert.equal(result.ok, true, result.message);
    const decoded = decodeBlueprint(result.blueprint, true);
    const headBelt = decoded.buildings.find((building) => building.index === 1);
    assert.equal(headBelt.itemId, 2002, '高利用率头部不应降级（尾部低流量段可分段降级）');
    const inputBelts = decoded.buildings.filter((building) => building.index >= 1 && building.index <= 12);
    assert.ok(inputBelts.some((building) => building.itemId === 2002));
});

test('分拣器按排降级并保持同排等级一致', () => {
    const doc = makeBlueMachineDoc();
    const result = optimizeBlueprint(doc, ctx, {
        maxRounds: 1,
        includeBelts: false,
        inserterLevels: [1, 2, 3, 4],
    });
    assert.equal(result.ok, true, result.message);
    const decoded = decodeBlueprint(result.blueprint, true);
    const inserters = decoded.buildings.filter((building) => building.itemId >= 2011 && building.itemId <= 2014);
    assert.equal(inserters.length, 2);
    assert.ok(inserters.every((building) => building.itemId === 2011), '60/min 应降到黄抓');
    assert.ok(result.diff.every((entry) => entry.kind === 'inserter'));
    assert.ok(result.savings.inserterPowerKwBefore > result.savings.inserterPowerKwAfter,
        `分拣器功耗应下降：${result.savings.inserterPowerKwBefore} → ${result.savings.inserterPowerKwAfter}`);
});

test('当前分拣器等级不在可选集内时强制替换到可选等级（升档）', () => {
    const doc = makeBlueMachineDoc();
    const result = optimizeBlueprint(doc, ctx, {
        maxRounds: 1,
        includeBelts: false,
        inserterLevels: [4],
    });
    assert.equal(result.ok, true, result.message);
    const decoded = decodeBlueprint(result.blueprint, true);
    const inserters = decoded.buildings.filter((building) => building.itemId >= 2011 && building.itemId <= 2014);
    assert.equal(inserters.length, 2);
    assert.ok(inserters.every((building) => building.itemId === 2014), '应全部强制升到可选的白抓');
    const plate = result.after.products.find((product) => product.itemId === IRON_PLATE && product.kind === 'final');
    assert.ok(plate && Math.abs(plate.rate - 60) < 1e-6, `产量应保持 60，实际 ${plate?.rate}`);
});

test('末台定向降级:只按真实残余效率降该台的分拣器', () => {
    const input = chain(1, 3, {y: 0, parameters: [IRON_ORE, 0]});
    const output = chain(10, 2, {y: 5});
    const doc = makeDoc([
        ...input.buildings, ...output.buildings,
        machine(100, {itemId: 2302, recipeId: IRON_RECIPE}),
        inserter(200, {level: 2, from: input.last, to: 100}),
        inserter(201, {level: 2, from: 100, to: output.first, filterId: IRON_PLATE}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    // 构造“真实末台 60% 效率、分析平均份额 90%”的报告：按平均流量 30/min 看，
    // 末台应能降到黄抓；如果不按残余缩放，会误判为不能降。
    const fakeReport = {
        ...report,
        diagnostics: {
            ...report.diagnostics,
            machineRates: report.diagnostics.machineRates.map((entry) => (entry.index === 100
                ? {...entry, rate: 0.6}
                : entry)),
            sorterUtilization: report.diagnostics.sorterUtilization.map((entry) => ({
                ...entry,
                flow: 30,
                utilization: entry.capacity > 0 ? 30 / entry.capacity : 0,
            })),
        },
    };
    const result = optimizePartialMachineInserters(doc, fakeReport, ctx, finalRates(report), {
        includeInserters: true,
        inserterLevels: [1, 2, 3],
        safety: 0.85,
        partialTargets: [{machineIndex: 100, residualRate: 0.6}],
        sizingCache: new Map(),
    });
    assert.ok(result.doc, '应产生降级后的文档');
    const inserters = result.doc.buildings.filter((building) => building.itemId >= 2011 && building.itemId <= 2014);
    assert.equal(inserters.length, 2);
    assert.ok(inserters.every((building) => building.itemId === 2011), '30/min 末台应降到黄抓');
});

test('无最终产物时拒绝优化', () => {
    const doc = makeDoc([
        belt(1, {parameters: [IRON_ORE, 0]}),
    ]);
    const result = optimizeBlueprint(doc, ctx);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'AN_E_NO_FINAL_PRODUCTS');
});

test('优化器：分馏塔按稳态合成机处理，产物中不回写配方', () => {
    const HYDROGEN = itemId('氢');
    const DEUTERIUM = itemId('重氢');
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, parameters: [HYDROGEN, 0]}),
        inserter(2, {from: 1, to: 3, x: 1, y: 0, x2: 2, y2: 0}),
        {...machine(3, {x: 2, y: 0}), itemId: 2314},
        inserter(4, {from: 3, to: 5, x: 3, y: 0, x2: 4, y2: 0}),
        belt(5, {x: 4, y: 0, parameters: [DEUTERIUM, 0]}),
        // 未反应氢回流口：缺它塔稳态停转、没有最终产物可优化
        belt(6, {x: 2, y: 1, parameters: [HYDROGEN, 0], input: 3}),
    ]);
    const result = optimizeBlueprint(doc, ctx);
    assert.equal(result.ok, true, result.message || result.code);
    const outDoc = decodeBlueprint(result.blueprint, true);
    const frac = outDoc.buildings.find((b) => b.index === 3);
    assert.equal(frac.recipeId, 0);
    const original = doc.buildings.find((b) => b.index === 3);
    assert.equal(original.recipeId, 0);
});
