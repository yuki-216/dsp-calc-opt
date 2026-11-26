import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {getViteServer, closeViteServer} from './helpers/vite-game-data.mjs';
import {decodeBlueprint} from '../src/engine/blueprint/codec/index.js';
import {analyzeBlueprint, createAnalysisContext} from '../src/engine/blueprint/analysis/analyze.js';
import {optimizeBlueprint} from '../src/engine/blueprint/analysis/optimize.js';
import {ITEM_MODEL_INDEX} from '../src/engine/blueprint/preview/catalog.js';

const server = await getViteServer();
const {get_game_data} = await server.ssrLoadModule('/src/game_data.js');
const {generateBlueprint} = await server.ssrLoadModule('/src/engine/blueprint/layout/generate.js');

test.after(async () => {
    await closeViteServer();
});

const rawData = JSON.parse(readFileSync(new URL('../data/Vanilla.json', import.meta.url), 'utf8'));
const ctx = createAnalysisContext(rawData);
const fixture = (name) => readFileSync(new URL(`./fixtures/blueprint/${name}`, import.meta.url), 'utf8').trim();

test('集成：refinery-same-side 给出确定性报告', () => {
    const doc = decodeBlueprint(fixture('refinery-same-side.txt'));
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    assert.deepEqual(
        report.products.map((product) => `${product.itemName}:${product.rate}`).sort(),
        ['氢:15', '精炼油:30'], // UTF-16 序
    );
    assert.equal(report.stats.buildings, 13);
    assert.equal(report.spray.level, 0);
    assert.equal(report.collision.ok, true, '源项目离线模型未发现碰撞');
    assert.equal(report.power.ok, false, '样本没有电塔，供电应报告未覆盖');
});

test('集成：dense-73125 无候选节点合并，但混带导致整图拒绝且不输出产量', () => {
    const doc = decodeBlueprint(fixture('dense-73125-proliferator.txt'));
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, false);
    assert.deepEqual(report.diagnostics.denseCandidates, []);
    assert.equal(report.products.length, 0);
    assert.equal(report.bottlenecks.length, 0);
    assert.ok(['AN_E_MIXED_BELT', 'AN_E_ITEM_AMBIGUOUS', 'AN_E_ITEM_CONFLICT'].includes(report.code), report.code);
});

test('集成：M2 生成蓝图可分析——物品/喷涂/层数/最终产物闭合', async () => {
    const result = await generateBlueprint({
        gameData: get_game_data('Vanilla'),
        schemeData: {item_recipe_choices: {}, scheme_for_recipe: [], selected_fuel: '无'},
        settings: {},
        needs: [{id: '齿轮', count: 10}],
        sprayCosts: null,
        rawData,
        tier: 1,
        beltLv: 1,
        inserterLv: 1,
    });
    assert.equal(result.ok, true, result.message);

    const doc = decodeBlueprint(result.blueprint, true);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    assert.equal(report.warnings.some((warning) => warning.code.startsWith('AN_E_')), false);
    assert.equal(report.spray.level, 0);
    assert.deepEqual(report.diagnostics.denseCandidates, []);
    assert.equal(report.power.ok, true, '生成器电塔应覆盖全部消费者并单网');
    assert.equal(report.power.consumption.inserters.count, 48);
    assert.ok(report.power.consumption.inserters.totalKw > 0);
    assert.equal(report.collision.ok, true, '生成蓝图静态/带/分拣器预检应无冲突');

    const gear = report.products.find((product) => product.itemName === '齿轮');
    assert.ok(gear, '应识别到最终产物齿轮');
    assert.equal(gear.kind, 'final');
    // 需求 10（/s 口径）= 600/min；生成器按需求配置带级与入口，分析产量应闭合到需求。
    assert.ok(Math.abs(gear.rate - 600) < 1e-6, `齿轮产量应为需求 600/min，实际 ${gear.rate}`);
    const plate = report.products.find((product) => product.itemName === '铁块');
    assert.equal(plate.kind, 'intermediate');

    // 带物品身份全部来自生成器写在路径起点的标记
    assert.ok(report.diagnostics.itemEvidence.length > 0);
    assert.ok(report.diagnostics.itemEvidence.every((entry) => entry.source === 'belt-marker'));

    // 生成器每条带起点写物品标记；外部输入带端（铁矿 source）额外写 999900 信号标识，其余 0
    const ironOreId = rawData.items.find((item) => item.Name === '铁矿').ID;
    const markedBelts = doc.buildings.filter((building) =>
        building.itemId >= 2001 && building.itemId <= 2003 && building.parameters[0] > 0);
    assert.ok(markedBelts.length > 0, '应至少有一个带物品标记的路径起点');
    assert.ok(markedBelts.every((building) => building.parameters[1] === 0 || building.parameters[1] === 999900),
        '标记带 parameters[1] 只能是 0 或外部输入信号，不能是速率/其它代号');
    const signalBelts = markedBelts.filter((building) => building.parameters[1] === 999900);
    assert.equal(signalBelts.length, 1, '只有铁矿外部输入带端带信号标识');
    assert.equal(signalBelts[0].parameters[0], ironOreId, '信号标识应写在铁矿入口带上');
});

test('集成：混排等级双排——齿轮 9.5/min 生成 Mk.I+Mk.II 上下两排，高等级在上排远端且分析闭合', async () => {
    const result = await generateBlueprint({
        gameData: get_game_data('Vanilla'),
        schemeData: {item_recipe_choices: {}, scheme_for_recipe: [], selected_fuel: '无'},
        settings: {},
        needs: [{id: '齿轮', count: 9.5}],
        sprayCosts: null,
        rawData,
        tier: 1,
        beltLv: 1,
        inserterLv: 4,
    });
    assert.equal(result.ok, true, result.message);

    const doc = decodeBlueprint(result.blueprint, true);
    const gearMachines = doc.buildings
        .filter((building) => building.itemId === 2303 || building.itemId === 2304);
    const gearYs = [...new Set(gearMachines.map((building) => building.localOffset.y))].sort((a, b) => a - b);
    assert.equal(gearYs.length, 2, '混排设备应拆成上下两排');
    const lower = gearMachines.filter((building) => building.localOffset.y === gearYs[0])
        .sort((a, b) => a.localOffset.x - b.localOffset.x);
    const upper = gearMachines.filter((building) => building.localOffset.y === gearYs[1])
        .sort((a, b) => a.localOffset.x - b.localOffset.x);
    assert.ok(lower.every((building) => building.itemId === 2303), '下排应全为 Mk.I');
    assert.deepEqual(upper.map((building) => building.itemId),
        [2303, 2303, 2303, 2303, 2304, 2304], '上排东端应是高等级设备');

    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    assert.equal(report.warnings.some((warning) => warning.code.startsWith('AN_E_')), false);
    assert.equal(report.collision.ok, true, '混排行静态/带/分拣器预检应无冲突');
    assert.equal(report.power.ok, true, '混排行电塔应覆盖全部消费者并单网');
});

test('集成：M2 蓝图不减产降级并严格回写', async () => {
    const result = await generateBlueprint({
        gameData: get_game_data('Vanilla'),
        schemeData: {item_recipe_choices: {}, scheme_for_recipe: [], selected_fuel: '无'},
        settings: {},
        needs: [{id: '齿轮', count: 10}],
        sprayCosts: null,
        rawData,
        tier: 1,
        beltLv: 3,
        inserterLv: 4,
    });
    assert.equal(result.ok, true, result.message);
    const doc = decodeBlueprint(result.blueprint, true);
    // 生成器现在按“低等级优先”选分拣器；本用例要验证降级器本身，
    // 先把全部分拣器人为升到集装级，再让 optimizeBlueprint 降回来。
    // 带级保持生成值（升带会改变原料带满速供给，从而改变理论产量）。
    for (const building of doc.buildings) {
        if (building.itemId >= 2011 && building.itemId <= 2014) {
            building.itemId = 2014;
            building.modelIndex = ITEM_MODEL_INDEX[2014] ?? building.modelIndex;
        }
    }
    const optimized = optimizeBlueprint(doc, ctx, {maxRounds: 1});
    assert.equal(optimized.ok, true, optimized.message);
    assert.equal(optimized.verified, true);
    assert.ok(optimized.diff.length > 0);
    assert.ok(optimized.diff.every((entry) => entry.kind === 'belt' || entry.kind === 'inserter'));
    assert.ok(optimized.savings.delta > 0);
    const gear = optimized.after.products.find((product) => product.itemName === '齿轮');
    assert.ok(gear);
    assert.ok(Math.abs(gear.rate - 600) < 1e-6, `降级后齿轮产量应保持 600（需求口径），实际 ${gear.rate}`);

    const decoded = decodeBlueprint(optimized.blueprint, true);
    assert.equal(decoded.buildings.length, doc.buildings.length);
    const beforeByIndex = new Map(doc.buildings.map((building) => [building.index, building]));
    for (const building of decoded.buildings) {
        const before = beforeByIndex.get(building.index);
        assert.equal(building.inputObjIdx, before.inputObjIdx);
        assert.equal(building.outputObjIdx, before.outputObjIdx);
        assert.deepEqual(building.localOffset, before.localOffset);
    }
});

test('集成：结构矩阵 60/min 堆叠研究站与物品守恒', () => {
    const doc = decodeBlueprint(fixture('structure-matrix-60.txt'));
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    const matrix = report.products.find((product) => product.itemId === 6003);
    assert.ok(matrix, '应识别结构矩阵');
    assert.equal(matrix.kind, 'final');
    assert.ok(Math.abs(matrix.rate - 60) < 1e-6, `结构矩阵应为 60，实际 ${matrix.rate}`);

    for (const product of report.products) {
        if (product.evidence.produced <= 1e-9) continue;
        assert.ok(
            product.evidence.consumed <= product.evidence.produced + 1e-6,
            `${product.itemName} 消耗 ${product.evidence.consumed} 超过产量 ${product.evidence.produced}`,
        );
    }
    const titanium = report.diagnostics.machineRates.find((machine) => machine.recipeId === 26);
    assert.ok(titanium);
    assert.ok(Math.abs(titanium.rate - 8 / 9) < 1e-6, `钛晶石机应受有机晶体供给限制，实际 ${titanium.rate}`);
    assert.ok(report.diagnostics.beltItems.length > 0, '分析结果应提供带物品映射');
});

test('集成：无电塔样本自动补 2201，供电闭合且产物不变', () => {
    const doc = decodeBlueprint(fixture('refinery-same-side.txt'));
    const before = analyzeBlueprint(doc, ctx);
    assert.equal(before.ok, true, before.message);
    assert.equal(before.power.poles, 0);
    assert.ok(before.power.uncoveredWarning.length > 0);

    const result = optimizeBlueprint(doc, ctx, {
        includeBelts: false,
        includeInserters: false,
        powerRepair: 'warning',
        maxRounds: 1,
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.verified, true);
    assert.equal(result.after.power.ok, true);
    assert.ok(result.after.power.poles > 0);
    assert.ok(result.diff.some((entry) => entry.kind === 'power' && entry.change === 'added'));
    assert.equal(result.after.collision.ok, true);
    const beforeProducts = new Map(before.products
        .filter((product) => product.kind === 'final')
        .map((product) => [product.itemId, product.rate]));
    for (const product of result.after.products.filter((entry) => entry.kind === 'final')) {
        assert.ok(product.rate + 1e-6 >= (beforeProducts.get(product.itemId) || 0));
    }
});

test('集成：无电塔样本最小重建 2201，供电闭合且产物不变', () => {
    const doc = decodeBlueprint(fixture('refinery-same-side.txt'));
    const result = optimizeBlueprint(doc, ctx, {
        includeBelts: false,
        includeInserters: false,
        powerRepair: 'regenerate-warning',
        maxRounds: 1,
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.verified, true);
    assert.equal(result.after.power.ok, true);
    assert.ok(result.after.power.poles > 0);
    assert.ok(result.diff.some((entry) => entry.kind === 'power' && entry.change === 'added'));
    assert.equal(result.after.collision.ok, true);
});

test('集成：生成蓝图按整档保守布杆，分析重建不增加塔数', async () => {
    const generated = await generateBlueprint({
        gameData: get_game_data('Vanilla'),
        schemeData: {item_recipe_choices: {}, scheme_for_recipe: [], selected_fuel: '无'},
        settings: {},
        needs: [{id: '齿轮', count: 10}],
        sprayCosts: null,
        rawData,
        tier: 1,
        beltLv: 1,
        inserterLv: 4,
    });
    assert.equal(generated.ok, true, generated.message);
    const doc = decodeBlueprint(generated.blueprint, true);
    const before = analyzeBlueprint(doc, ctx);
    assert.equal(before.power.ok, true);
    const beforePoles = before.power.poles;

    const result = optimizeBlueprint(doc, ctx, {
        includeBelts: false,
        includeInserters: false,
        powerRepair: 'regenerate-warning',
        maxRounds: 1,
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.after.power.ok, true);
    assert.ok(result.after.power.poles <= beforePoles,
        `分析重建不应增加塔数：${beforePoles} → ${result.after.power.poles}`);
    const beforeProducts = new Map(before.products
        .filter((product) => product.kind === 'final')
        .map((product) => [product.itemId, product.rate]));
    for (const product of result.after.products.filter((entry) => entry.kind === 'final')) {
        assert.ok(product.rate + 1e-6 >= (beforeProducts.get(product.itemId) || 0));
    }
});
