import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {getViteServer, closeViteServer} from './helpers/vite-game-data.mjs';
import {layoutRows} from '../src/engine/blueprint/layout/row-layout.js';
import {buildFlowGraph} from '../src/engine/blueprint/layout/flow-graph.js';
import {planV2Candidates, topologicalOrders, consecutivePartitions} from '../src/engine/blueprint/layout/v2/pack.js';
import {decodeBlueprint} from '../src/engine/blueprint/codec/index.js';
import {analyzeBlueprint, createAnalysisContext} from '../src/engine/blueprint/analysis/analyze.js';

const server = await getViteServer();
const {get_game_data} = await server.ssrLoadModule('/src/game_data.js');
const {generateBlueprint} = await server.ssrLoadModule('/src/engine/blueprint/layout/generate.js');

test.after(async () => {
    await closeViteServer();
});

const rawData = JSON.parse(readFileSync(new URL('../data/Vanilla.json', import.meta.url), 'utf8'));
const ctx = createAnalysisContext(rawData);

function row(idx, {outputs = {}, inputs = {}, count = 3, kind = 2, machineItemId = 2303, mainItem = '齿轮'}) {
    return {productionIndex: idx, outputs, inputs, count, kind, machineItemId, mainItem, gameRecipeId: 1};
}

test('pack：拓扑序/列分区纯函数', () => {
    const deps = [[], [0], [0, 1]];
    const orders = topologicalOrders(deps);
    assert.ok(orders.length >= 1);
    assert.ok(orders.every((order) => order.length === 3));
    // 拓扑约束：0 在 1 前、1 在 2 前
    for (const order of orders) {
        assert.ok(order.indexOf(0) < order.indexOf(1));
        assert.ok(order.indexOf(1) < order.indexOf(2));
    }
    const partitions = consecutivePartitions(3);
    assert.deepEqual(partitions[0], [3]);
    assert.ok(partitions.some((g) => g.join(',') === '1,1,1'));
});

test('pack：结构矩阵候选按面积+宽高差排序且满足纬带约束', () => {
    const rows = [
        row(0, {outputs: {钛块: 180}, inputs: {钛石: 360}, count: 6, kind: 1, machineItemId: 2302, mainItem: '钛块'}),
        row(1, {outputs: {金刚石: 80}, inputs: {金伯利矿石: 30}, count: 1, kind: 1, machineItemId: 2302, mainItem: '金刚石'}),
        row(2, {outputs: {钛晶石: 60}, inputs: {钛块: 180, 有机晶体: 60}, count: 6, mainItem: '钛晶石'}),
        row(3, {inputs: {金刚石: 60, 钛晶石: 60}, count: 8, kind: 6, machineItemId: 2901, mainItem: '结构矩阵'}),
    ];
    const flow = buildFlowGraph(rows);
    const candidates = planV2Candidates({
        rows, flow, band: {height: 161, C: 1000},
    });
    assert.ok(candidates.length >= 1, '应至少有一个可行候选');
    for (const candidate of candidates) {
        assert.ok(candidate.W > 0 && candidate.H > 0);
        assert.ok(candidate.H <= 161 && candidate.W <= 1000);
    }
    // 排序：面积+3·宽高差 升序
    for (let i = 1; i < candidates.length; i += 1) {
        assert.ok(candidates[i - 1].score <= candidates[i].score);
    }
});

test('v2 端到端：结构矩阵 60/min 占地更小、带宽更少、连通无断链', async () => {
    const baseOpts = {
        gameData: get_game_data('Vanilla'),
        schemeData: {item_recipe_choices: {金刚石: 2}, scheme_for_recipe: [], selected_fuel: '无'},
        settings: {
            is_time_unit_minute: true,
            mineralize_list: {钛石: true, 金伯利矿石: true, 有机晶体: true},
        },
        needs: [{id: '结构矩阵', count: 60}],
        sprayCosts: null,
        rawData,
        tier: 1,
        beltLevels: [1],
        inserterLevels: [1, 2, 3, 4],
        safety: 0.85,
    };
    const v1 = await generateBlueprint({...baseOpts, density: {}});
    const v2 = await generateBlueprint({...baseOpts, density: {v2: true}});
    assert.equal(v1.ok, true, v1.message);
    assert.equal(v2.ok, true, v2.message);
    assert.ok(v2.stats.v2Search, '应记录 v2 候选搜索');
    assert.equal(v2.stats.degraded, 0);
    assert.equal(v2.stats.links, 3);
    // 面积优先：v2 占地应不大于 v1（列打包把长条改为近方）
    const v1Area = v1.stats.width * v1.stats.height;
    const v2Area = v2.stats.width * v2.stats.height;
    assert.ok(v2Area <= v1Area, `v2 占地 ${v2.stats.width}×${v2.stats.height}=${v2Area} 应 ≤ v1 ${v1.stats.width}×${v1.stats.height}=${v1Area}`);
    // 连接更短：v2 带数应少于 v1
    assert.ok(v2.stats.belts < v1.stats.belts,
        `v2 带数 ${v2.stats.belts} 应 < v1 ${v1.stats.belts}`);

    const doc = decodeBlueprint(v2.blueprint, true);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    assert.ok(report.products.some((product) => product.itemId === 6003 && Math.abs(product.rate - 60) < 1e-6),
        JSON.stringify(report.products));
    assert.ok(!report.diagnostics.disconnectedItems?.length,
        JSON.stringify(report.diagnostics.disconnectedItems));
    assert.ok(!report.warnings.some((warning) => warning.code === 'AN_W_OUTPUT_UNCONNECTED'));
});

test('v2 传送带反向：消费者在生产者西侧时，输出道向西流出', () => {
    const rows = [
        row(0, {outputs: {A: 20}, inputs: {铁矿: 20, 电力: 10}, kind: 1, machineItemId: 2302, mainItem: '铁块'}),
        row(1, {inputs: {A: 20}, count: 3, mainItem: '齿轮'}),
    ];
    const flow = buildFlowGraph(rows);
    // 消费者放在生产者西侧：最短连接 = 生产者西端口 → 消费者东端口，
    // 生产者输出道必须向西流出（点序反转）。
    const placements = new Map([
        [0, {x0: 30, y0: 4}],
        [1, {x0: 4, y0: 20}],
    ]);
    const r = layoutRows(rows, flow, {
        beltLv: 1, inserterLv: 1, density: {doubleRow: false},
        itemIdByName: new Map([['A', 1101]]),
        v2Placements: placements,
    });
    assert.equal(r.ok, true, r.message);
    assert.equal(r.stats.links, 1, JSON.stringify(r.stats));
    assert.equal(r.stats.degraded, 0);
    assert.equal(r.stats.router.astar, 1, '唯一 link 应走 A*');

    // 输出道方向断言：A 物品标记（链头）在道东端（x ≥ 33），链向西流。
    const markerBelts = r.buildings.filter((b) => b.type === 'belt'
        && Array.isArray(b.parameters) && b.parameters[0] === 1101);
    assert.equal(markerBelts.length, 1, 'A link 应有物品标记');
    assert.ok(markerBelts[0].x >= 33,
        `反向链头应在道东端，实际 x=${markerBelts[0].x}`);

    // 消费者输入道向西流：链尾（无下游带）在西端（坐标平移后 x 更小、y 在两行之间）。
    const tails = r.buildings.filter((b) => b.type === 'belt' && b.outputObjIdx === -1
        && !b.stub && b.y >= 15);
    assert.ok(tails.some((belt) => belt.x <= 6),
        `反向消费道链尾应在西端：${JSON.stringify(tails.map((belt) => [belt.x, belt.y, belt.outputObjIdx]))}`);
});
