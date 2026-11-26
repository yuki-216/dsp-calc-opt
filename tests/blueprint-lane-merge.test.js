import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {getViteServer, closeViteServer} from './helpers/vite-game-data.mjs';
import {layoutRows} from '../src/engine/blueprint/layout/row-layout.js';
import {buildFlowGraph} from '../src/engine/blueprint/layout/flow-graph.js';

const server = await getViteServer();
const {get_game_data} = await server.ssrLoadModule('/src/game_data.js');

test.after(async () => {
    await closeViteServer();
});

const rawData = JSON.parse(readFileSync(new URL('../data/Vanilla.json', import.meta.url), 'utf8'));

function row(idx, {outputs = {}, inputs = {}, count = 3, kind = 2, machineItemId = 2303, mainItem = '齿轮', gameRecipeId = 1}) {
    return {productionIndex: idx, outputs, inputs, count, kind, machineItemId, mainItem, gameRecipeId};
}

const OPTS = {beltLv: 1, inserterLv: 1, density: {doubleRow: false}};
const layout = (rows) => {
    const flow = buildFlowGraph(rows);
    return layoutRows(rows, flow, {...OPTS, gameData: get_game_data('Vanilla'), rawData});
};
const byIndexMap = (r) => new Map(r.buildings.map((b, i) => [i, b]));
const beltBeltInserters = (r) => {
    const byIndex = byIndexMap(r);
    return r.buildings.filter((b) => b.type === 'inserter'
        && b.inputObjIdx >= 0 && byIndex.get(b.inputObjIdx)?.type === 'belt'
        && b.outputObjIdx >= 0 && byIndex.get(b.outputObjIdx)?.type === 'belt');
};

test('同物品 4 个消费者 → 一条共享输出道 + 3 个带↔带转送，不再 GEN_E_LANES', () => {
    // 铁块 240/min 供 4 个齿轮行（各 60/min）：旧实现每条边一条输出道 → 4 道 > 3 直接报错。
    const rows = [
        row(0, {outputs: {铁块: 240}, inputs: {铁矿: 240, 电力: 80}, count: 8, kind: 1, machineItemId: 2302, mainItem: '铁块', gameRecipeId: 9997}),
        row(1, {inputs: {铁块: 60}, outputs: {齿轮: 20}, count: 3, mainItem: '齿轮', gameRecipeId: 9998}),
        row(2, {inputs: {铁块: 60}, outputs: {齿轮: 20}, count: 3, mainItem: '齿轮', gameRecipeId: 9998}),
        row(3, {inputs: {铁块: 60}, outputs: {齿轮: 20}, count: 3, mainItem: '齿轮', gameRecipeId: 9998}),
        row(4, {inputs: {铁块: 60}, outputs: {齿轮: 20}, count: 3, mainItem: '齿轮', gameRecipeId: 9998}),
    ];
    const r = layout(rows);
    assert.equal(r.ok, true, r.code ? `${r.code}: ${r.message}` : r.message);
    assert.equal(r.stats.links, 4, JSON.stringify(r.stats));
    assert.equal(r.stats.degraded, 0, JSON.stringify(r.stats));

    // 1 条主边直连 + 3 条带↔带转送分支
    const transfers = beltBeltInserters(r);
    assert.equal(transfers.length, 3, JSON.stringify(transfers.map((b) => [b.x, b.y])));

    // 每条转送分支沿 outputObjIdx 都能走到“被机器输入分拣器取料”的带（消费者输入道）
    const byIndex = byIndexMap(r);
    const machineFedBelts = new Set(r.buildings
        .filter((b) => b.type === 'inserter'
            && b.inputObjIdx >= 0 && byIndex.get(b.inputObjIdx)?.type === 'belt'
            && b.outputObjIdx >= 0 && byIndex.get(b.outputObjIdx)?.type === 'machine')
        .map((b) => b.inputObjIdx));
    for (const transfer of transfers) {
        let cursor = transfer.outputObjIdx >= 0 ? byIndex.get(transfer.outputObjIdx) : null;
        let reached = false;
        const seen = new Set();
        while (cursor && !seen.has(cursor)) {
            seen.add(cursor);
            if (machineFedBelts.has(r.buildings.indexOf(cursor))) reached = true;
            cursor = cursor.outputObjIdx >= 0 ? byIndex.get(cursor.outputObjIdx) : null;
        }
        assert.ok(reached, '转送分支应连到消费者输入道');
    }
});

test('同一物品双生产者供一行 → 一条输入道，道头并带槽位互异', () => {
    // 铁块需求 240/min → 2 条铁块熔炼行各 120，同供一个齿轮行：
    // 旧实现 2 条输入道；现在合并成 1 条道，两条上游在道头按槽位 1/2 并带。
    const rows = [
        row(0, {outputs: {铁块: 120}, inputs: {铁矿: 120, 电力: 40}, count: 4, kind: 1, machineItemId: 2302, mainItem: '铁块A', gameRecipeId: 9997}),
        row(1, {outputs: {铁块: 120}, inputs: {铁矿: 120, 电力: 40}, count: 4, kind: 1, machineItemId: 2302, mainItem: '铁块B', gameRecipeId: 9997}),
        row(2, {inputs: {铁块: 240}, outputs: {齿轮: 80}, count: 4, mainItem: '齿轮', gameRecipeId: 9998}),
    ];
    const r = layout(rows);
    assert.equal(r.ok, true, r.code ? `${r.code}: ${r.message}` : r.message);
    assert.equal(r.stats.links, 2, JSON.stringify(r.stats));
    assert.equal(r.stats.degraded, 0, JSON.stringify(r.stats));

    // 恰好一个道头被两条上游带并带，槽位必须互异（1..3）
    const belts = r.buildings.filter((b) => b.type === 'belt');
    const heads = new Map();
    for (const belt of belts) {
        if (belt.outputObjIdx < 0) continue;
        if (!heads.has(belt.outputObjIdx)) heads.set(belt.outputObjIdx, []);
        heads.get(belt.outputObjIdx).push(belt.outputToSlot);
    }
    const mergedHeads = [...heads.entries()].filter(([, slots]) => slots.length > 1);
    assert.equal(mergedHeads.length, 1, JSON.stringify(mergedHeads));
    const slots = mergedHeads[0][1];
    assert.equal(new Set(slots).size, slots.length, `并带槽位必须互异：${JSON.stringify(slots)}`);
    assert.ok(slots.every((slot) => slot >= 1 && slot <= 3), JSON.stringify(slots));
});

test('同一物品同时多生产者 + 多消费者 → 全连通，无降级', () => {
    // 3 个生产者各 60/min、2 个消费者各 90/min：守恒流会把 B 的 60 拆给 D/E，
    // 于是 B 的输出道有 2 条边（1 个转送分支），D/E 的输入道各有 2 条上游（并带槽位）。
    const rows = [
        row(0, {outputs: {铁块: 60}, inputs: {铁矿: 60, 电力: 20}, count: 2, kind: 1, machineItemId: 2302, mainItem: '铁块A', gameRecipeId: 9997}),
        row(1, {outputs: {铁块: 60}, inputs: {铁矿: 60, 电力: 20}, count: 2, kind: 1, machineItemId: 2302, mainItem: '铁块B', gameRecipeId: 9997}),
        row(2, {outputs: {铁块: 60}, inputs: {铁矿: 60, 电力: 20}, count: 2, kind: 1, machineItemId: 2302, mainItem: '铁块C', gameRecipeId: 9997}),
        row(3, {inputs: {铁块: 90}, outputs: {齿轮: 30}, count: 2, mainItem: '齿轮D', gameRecipeId: 9998}),
        row(4, {inputs: {铁块: 90}, outputs: {齿轮: 30}, count: 2, mainItem: '齿轮E', gameRecipeId: 9998}),
    ];
    const r = layout(rows);
    assert.equal(r.ok, true, r.code ? `${r.code}: ${r.message}` : r.message);
    assert.equal(r.stats.links, 4, JSON.stringify(r.stats));
    assert.equal(r.stats.degraded, 0, JSON.stringify(r.stats));
    assert.equal(beltBeltInserters(r).length, 1, '只有被拆分的 B 道需要 1 个转送分支');

    const belts = r.buildings.filter((b) => b.type === 'belt');
    const heads = new Map();
    for (const belt of belts) {
        if (belt.outputObjIdx < 0) continue;
        if (!heads.has(belt.outputObjIdx)) heads.set(belt.outputObjIdx, []);
        heads.get(belt.outputObjIdx).push(belt.outputToSlot);
    }
    const mergedHeads = [...heads.entries()].filter(([, slots]) => slots.length > 1);
    assert.equal(mergedHeads.length, 2, JSON.stringify(mergedHeads));
    for (const [, slots] of mergedHeads) {
        assert.equal(new Set(slots).size, slots.length, `并带槽位必须互异：${JSON.stringify(slots)}`);
    }
});

test('单侧 4 种输入原料 → 仍报 GEN_E_LANES（机器单侧 3 个输入端口的物理限制）', () => {
    // 4 种不同原料不是“同物品多边”，合并不适用；单台机器单侧只有 3 个输入端口，
    // 4 种输入需要跨侧混合布线（后续版本），当前明确报错而不是静默欠配。
    const rows = [
        row(0, {outputs: {铁矿: 60}, count: 3, kind: 1, machineItemId: 2302, mainItem: '铁矿', gameRecipeId: 9990}),
        row(1, {outputs: {铜矿: 60}, count: 3, kind: 1, machineItemId: 2302, mainItem: '铜矿', gameRecipeId: 9991}),
        row(2, {outputs: {煤矿: 60}, count: 3, kind: 1, machineItemId: 2302, mainItem: '煤矿', gameRecipeId: 9992}),
        row(3, {outputs: {石矿: 60}, count: 3, kind: 1, machineItemId: 2302, mainItem: '石矿', gameRecipeId: 9993}),
        row(4, {inputs: {铁矿: 15, 铜矿: 15, 煤矿: 15, 石矿: 15}, count: 3, mainItem: 'Complex', gameRecipeId: 9994}),
    ];
    const r = layout(rows);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'GEN_E_LANES');
});
