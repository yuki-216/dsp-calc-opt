import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {getViteServer, closeViteServer} from './helpers/vite-game-data.mjs';
import {decodeBlueprint} from '../src/engine/blueprint/codec/index.js';
import {analyzeBlueprint, createAnalysisContext, parseBeltSignal} from '../src/engine/blueprint/analysis/analyze.js';
import {optimizeBlueprint} from '../src/engine/blueprint/analysis/optimize.js';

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
    assert.ok(Math.abs(gear.rate - 10) < 1e-6, `齿轮产量应为 10/min，实际 ${gear.rate}`);
    const plate = report.products.find((product) => product.itemName === '铁块');
    assert.equal(plate.kind, 'intermediate');

    // 带物品身份全部来自生成器写在路径起点的标记
    assert.ok(report.diagnostics.itemEvidence.length > 0);
    assert.ok(report.diagnostics.itemEvidence.every((entry) => entry.source === 'belt-marker'));

    // 生成器每条带起点都写标记：源 stub 带生成速度信号
    const sourceStub = doc.buildings.find((building) =>
        building.itemId >= 2001 && building.itemId <= 2003 && building.parameters[0] > 0 &&
        building.parameters[1] > 0);
    assert.ok(sourceStub, '应至少有一个带生成速度信号的源 stub');
    const sourceSignal = parseBeltSignal(sourceStub.parameters);
    assert.ok(sourceSignal.speed > 0, '源 stub 信号应解析出生成速度');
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
    const optimized = optimizeBlueprint(doc, ctx, {maxRounds: 1});
    assert.equal(optimized.ok, true, optimized.message);
    assert.equal(optimized.verified, true);
    assert.ok(optimized.diff.length > 0);
    assert.ok(optimized.diff.every((entry) => entry.kind === 'belt' || entry.kind === 'inserter'));
    assert.ok(optimized.savings.delta > 0);
    const gear = optimized.after.products.find((product) => product.itemName === '齿轮');
    assert.ok(gear);
    assert.ok(Math.abs(gear.rate - 10) < 1e-6, `降级后齿轮产量应保持 10，实际 ${gear.rate}`);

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
