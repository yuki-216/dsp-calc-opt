import test from 'node:test';
import assert from 'node:assert/strict';

import {buildFlowGraph} from '../src/engine/blueprint/layout/flow-graph.js';

function row(idx, outputs = {}, inputs = {}) {
    return {productionIndex: idx, outputs, inputs};
}

test('流图:链式配对——缺口转 source,行间边守恒', () => {
    const rows = [
        row(0, {铁块: 60}, {铁矿: 60, 电力: 30}),
        row(1, {齿轮: 30}, {铁块: 60, 电力: 20}),
    ];
    const {edges, rowOrder, cycleEdges} = buildFlowGraph(rows);
    // 铁矿:无 offer → source;电力:无 offer → grid;铁块:r0→r1
    const source = edges.find(e => e.from.kind === 'source');
    assert.equal(source.item, '铁矿');
    assert.equal(source.to.row, 0);
    const grid = edges.find(e => e.from.kind === 'grid');
    assert.equal(grid.item, '电力');
    assert.equal(grid.rate, 30);
    const beltEdge = edges.find(e => e.item === '铁块');
    assert.equal(beltEdge.from.row, 0);
    assert.equal(beltEdge.to.row, 1);
    assert.equal(beltEdge.rate, 60);
    assert.equal(cycleEdges.size, 0);
    // 布行顺序:生产者在前
    assert.deepEqual(rowOrder, [0, 1]);
});

test('流图:双指针切边——一条 offer 供多个 consumer 按需拆分', () => {
    const rows = [
        row(0, {铁块: 100}),
        row(1, {}, {铁块: 60}),
        row(2, {}, {铁块: 40}),
    ];
    const {edges} = buildFlowGraph(rows);
    const beltEdges = edges.filter(e => e.item === '铁块');
    assert.equal(beltEdges.length, 2);
    assert.deepEqual(beltEdges.map(e => e.rate).sort((a, b) => b - a), [60, 40]);
    // 每步至少耗尽一端:不存在碎边(>2 条)
});

test('流图:供给无主 → leftover 出口', () => {
    const rows = [row(0, {精炼油: 40, 氢: 20}, {原油: 60})];
    const {edges} = buildFlowGraph(rows);
    const leftover = edges.filter(e => e.to.kind === 'leftover');
    assert.deepEqual(leftover.map(e => e.item).sort(), ['原油的氢'.slice(0, 0) + '氢', '精炼油'].sort());
    // 原油无 offer → source
    assert.ok(edges.some(e => e.from.kind === 'source' && e.item === '原油'));
});

test('流图:电力剩余并入电网,不留带端出口', () => {
    const rows = [row(0, {电力: 50}, {煤: 10})];
    const {edges} = buildFlowGraph(rows);
    assert.ok(!edges.some(e => e.item === '电力' && e.to.kind === 'leftover'));
});

test('流图:循环检出——增产剂式回路的边标 inCycle,布行顺序不抛错', () => {
    // r0: 增产剂III ← 增产剂II; r1: 增产剂II ← 增产剂I; r2: 增产剂I ← 增产剂III(环)
    const rows = [
        row(0, {增产剂III: 10}, {增产剂II: 12}),
        row(1, {增产剂II: 12}, {增产剂I: 14}),
        row(2, {增产剂I: 14}, {增产剂III: 10, 金刚石: 2}),
    ];
    const {edges, cycleEdges, rowOrder} = buildFlowGraph(rows);
    assert.equal(cycleEdges.size, 3); // III>II, II>I, I>III 全在环上
    assert.ok(edges.every(e => !e.inCycle || cycleEdges.has(edges.indexOf(e))));
    // 金刚石需求 → source
    assert.ok(edges.some(e => e.from.kind === 'source' && e.item === '金刚石'));
    // 三行成一环,rowOrder 仍包含全部
    assert.deepEqual([...rowOrder].sort((a, b) => a - b), [0, 1, 2]);
});

test('流图:环与链混合——环外边不标 inCycle,拓扑序生产者在前', () => {
    // r0 铁矿→铁块(链首); r1/r2 构成小环; r3 消费铁块
    const rows = [
        row(0, {铁块: 60}, {铁矿: 60}),
        row(1, {A: 10}, {B: 8}),
        row(2, {B: 8}, {A: 10}),
        row(3, {齿轮: 30}, {铁块: 60}),
    ];
    const {edges, cycleEdges, rowOrder} = buildFlowGraph(rows);
    assert.equal(cycleEdges.size, 2); // 仅 r1↔r2 两条
    const ironEdge = edges.find(e => e.item === '铁块');
    assert.equal(ironEdge.inCycle, false);
    // r0 必须在 r3 前
    assert.ok(rowOrder.indexOf(0) < rowOrder.indexOf(3));
});
