import test from 'node:test';
import assert from 'node:assert/strict';

import {layoutRows} from '../src/engine/blueprint/layout/row-layout.js';
import {buildFlowGraph} from '../src/engine/blueprint/layout/flow-graph.js';
import {BELT_ITEM_ID} from '../src/engine/blueprint/layout/geometry.js';

function row(idx, {outputs = {}, inputs = {}, count = 3, kind = 2, machineItemId = 2303, mainItem = '齿轮'}) {
    return {productionIndex: idx, outputs, inputs, count, kind, machineItemId, mainItem, gameRecipeId: 1};
}

const OPTS = {beltLv: 1, inserterLv: 1};

test('单行:source 入 + leftover 出 + 电网,实体占格互斥,坐标非负', () => {
    const rows = [row(0, {outputs: {齿轮: 60}, inputs: {铁块: 60, 电力: 30}})];
    const flow = buildFlowGraph(rows);
    const r = layoutRows(rows, flow, OPTS);
    assert.equal(r.ok, true, r.message);
    const machines = r.buildings.filter(b => b.type === 'machine');
    assert.equal(machines.length, 3);
    assert.equal(machines[0].recipeId, 1);
    // 60/min → Mk.I 带(2001)
    const belts = r.buildings.filter(b => b.type === 'belt');
    assert.ok(belts.length >= 2, '输入/输出各一条道');
    assert.ok(belts.every(b => b.itemId === BELT_ITEM_ID[1]));
    // source/leftover stub 各一（带头带参数）
    const stubs = belts.filter(b => b.stub);
    assert.equal(stubs.length, 2);
    assert.ok(stubs.some(s => s.stub.item === '铁块' && s.stub.side === 'in'));
    assert.ok(stubs.some(s => s.stub.item === '齿轮' && s.stub.side === 'out'));
    // 分拣器：每台机器进/出各 1 臂（12/min < 90/min）
    assert.equal(r.buildings.filter(b => b.type === 'inserter').length, 6);
    assert.ok(r.stats.poles > 0);
    // 占格互斥由内部 take 断言保证；坐标平移后非负
    assert.ok(r.buildings.every(b => b.x >= 0 && b.y >= 0));
    assert.equal(r.width > 0 && r.height > 0, true);
    // 电力边不布带
    assert.ok(!flow.edges.some(e => e.item === '电力' && e.from.kind !== 'grid'));
});

test('双行链:连接边单链铺设,无降级', () => {
    const rows = [
        row(0, {outputs: {铁块: 60}, inputs: {铁矿: 60, 电力: 20}, kind: 1, machineItemId: 2302, mainItem: '铁块'}),
        row(1, {outputs: {齿轮: 30}, inputs: {铁块: 60, 电力: 15}}),
    ];
    const flow = buildFlowGraph(rows);
    const r = layoutRows(rows, flow, OPTS);
    assert.equal(r.ok, true, r.message);
    assert.equal(r.stats.links, 1);
    assert.equal(r.stats.degraded, 0);
    // 铁矿无生产者 → in stub；齿轮无人消费 → out stub；铁块走行间连接
    assert.deepEqual(
        r.stats.stubs.map(s => `${s.item}:${s.kind}`).sort(),
        ['铁矿:in', '齿轮:out'], // UTF-16 序
    );
    // 连接链:输出道→走廊→输入道为一条路径(pathId 相同;stub 路径按任意格带 stub 识别)
    const belts = r.buildings.filter(b => b.type === 'belt');
    const stubPathIds = new Set(belts.filter(b => b.stub).map(b => b.pathId));
    const linkPathIds = new Set(belts.filter(b => !stubPathIds.has(b.pathId)).map(b => b.pathId));
    assert.equal(linkPathIds.size, 1, `连接边应为单条路径,实际 ${linkPathIds.size} 条`);
    // 链上拐角:存在竖直带(yaw 0/180)与水平带(yaw 90/270)混合
    const yaws = new Set(belts.filter(b => linkPathIds.has(b.pathId)).map(b => b.yaw));
    assert.ok(yaws.size >= 2, '折线应含拐弯');
});

test('带级自动升级:720/min → Mk.II(2002);1800/min → Mk.III(2003)', () => {
    for (const [rate, expectItem] of [[720, 2002], [1800, 2003]]) {
        const rows = [row(0, {outputs: {齿轮: rate}, inputs: {铁块: rate}, count: 1})];
        const flow = buildFlowGraph(rows);
        // 集装分拣器跨度1=900/min 才吃得下单台 900/min
        const r = layoutRows(rows, flow, {...OPTS, inserterLv: 4});
        assert.equal(r.ok, true, r.message);
        const leftoverBelt = r.buildings.find(b => b.type === 'belt' && b.stub?.side === 'out');
        assert.equal(leftoverBelt.itemId, expectItem, `${rate}/min 应为 ${expectItem}`);
    }
});

test('超单带流量:>1800/min 报 GEN_E_BELT_OVERFLOW', () => {
    const rows = [row(0, {outputs: {齿轮: 2000}, inputs: {铁块: 2000}})];
    const flow = buildFlowGraph(rows);
    const r = layoutRows(rows, flow, OPTS);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'GEN_E_BELT_OVERFLOW');
});

test('单侧道数 >3 报 GEN_E_LANES', () => {
    const rows = [row(0, {outputs: {齿轮: 4}, inputs: {甲: 1, 乙: 1, 丙: 1, 丁: 1}})];
    const flow = buildFlowGraph(rows);
    const r = layoutRows(rows, flow, OPTS);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'GEN_E_LANES');
});

test('低产率多臂:share 超过单臂容量时并联,超过 3 臂报 GEN_E_ARMS', () => {
    // Mk.I 分拣器跨度1=90/min:单台 200/min 需 3 臂(可),500/min 需 6 臂(报错)
    const rows3 = [row(0, {outputs: {齿轮: 200}, inputs: {铁块: 200}, count: 1})];
    const r3 = layoutRows(rows3, buildFlowGraph(rows3), OPTS);
    assert.equal(r3.ok, true, r3.message);
    assert.equal(r3.buildings.filter(b => b.type === 'inserter').length, 6); // 进3+出3

    const rows6 = [row(0, {outputs: {齿轮: 500}, inputs: {铁块: 500}, count: 1})];
    const r6 = layoutRows(rows6, buildFlowGraph(rows6), OPTS);
    assert.equal(r6.ok, false);
    assert.equal(r6.code, 'GEN_E_ARMS');
});

test('交叉连接降级:出口列与轨道深度冲突的边拆为双 stub,其余照常连接', () => {
    // 三边场景:r0 产 A(供 r2 与 r3),r1 产 B(供 r2)。
    // Tarjan 栈序使 r3(A 的消费者)堆叠在 r2 之下 → r3 的边占浅轨道、出口列最大,
    // r2 的两条边轨道更深而出口列更小 → 全部违约降级,仅 r3 的边保持连接。
    const rows = [
        row(0, {outputs: {A: 20}, count: 1, mainItem: 'A'}),
        row(1, {outputs: {B: 10}, count: 1, mainItem: 'B'}),
        row(2, {inputs: {A: 10, B: 10}, count: 1, mainItem: 'C'}),
        row(3, {inputs: {A: 10}, count: 1, mainItem: 'D'}),
    ];
    const flow = buildFlowGraph(rows);
    const r = layoutRows(rows, flow, OPTS);
    assert.equal(r.ok, true, r.message);
    assert.equal(r.stats.links, 1, '只剩一条可无交叉连接的边');
    assert.equal(r.stats.degraded, 2);
    const stubItems = r.stats.stubs.map(s => `${s.item}:${s.kind}`).sort();
    assert.deepEqual(stubItems, ['A:in', 'A:out', 'B:in', 'B:out']); // 两条降级边 → 各 in+out
    // 降级边的 stub 带头带参数
    const stubBelts = r.buildings.filter(b => b.type === 'belt' && b.stub && b.stub.item === 'A');
    assert.equal(stubBelts.length, 2);
    assert.ok(stubBelts.every(b => b.stub.rate === 10));
});
