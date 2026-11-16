import test from 'node:test';
import assert from 'node:assert/strict';

import {layoutRows, arrangeMachineLevels, allocateMachineUnits} from '../src/engine/blueprint/layout/row-layout.js';
import {buildFlowGraph} from '../src/engine/blueprint/layout/flow-graph.js';
import {BELT_ITEM_ID, planSingleInserterArm} from '../src/engine/blueprint/layout/geometry.js';

function row(idx, {outputs = {}, inputs = {}, count = 3, kind = 2, machineItemId = 2303, mainItem = '齿轮'}) {
    return {productionIndex: idx, outputs, inputs, count, kind, machineItemId, mainItem, gameRecipeId: 1};
}

// 旧单排用例固定关闭双排，避免几何断言随密度模块变化；双排用例单独开启。
const OPTS = {beltLv: 1, inserterLv: 1, density: {doubleRow: false}};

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
    assert.equal(r.stats.poles, 0, '电杆已移到生成最终阶段');
    assert.equal(r.buildings.filter(b => b.type === 'pole').length, 0);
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

test('单臂生成:超出所选等级自动升到集装，不再生成多臂', () => {
    // Mk.I 所选上限下 200/min 单臂不够 → 自动升到 2014，仍只有进/出各 1 臂。
    const rows3 = [row(0, {outputs: {齿轮: 200}, inputs: {铁块: 200}, count: 1})];
    const r3 = layoutRows(rows3, buildFlowGraph(rows3), OPTS);
    assert.equal(r3.ok, true, r3.message);
    const inserters3 = r3.buildings.filter(b => b.type === 'inserter');
    assert.equal(inserters3.length, 2); // 进1 + 出1
    assert.ok(inserters3.every(b => b.itemId === 2014));
    assert.ok(r3.stats.inserterEscalations > 0);
    assert.ok(r3.warnings.some(w => w.includes('自动升到集装级')));

    // 500/min 也仍是一臂，不报 GEN_E_ARMS。
    const rows6 = [row(0, {outputs: {齿轮: 500}, inputs: {铁块: 500}, count: 1})];
    const r6 = layoutRows(rows6, buildFlowGraph(rows6), OPTS);
    assert.equal(r6.ok, true, r6.message);
    assert.equal(r6.buildings.filter(b => b.type === 'inserter').length, 2);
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

test('单臂选型:优先所选上限，不足自动升到集装', () => {
    assert.deepEqual(planSingleInserterArm(60, 1, 4),
        {level: 1, escalated: false, overCapacity: false, preferredMax: 4, capacity: 90, required: 60});
    assert.equal(planSingleInserterArm(200, 1, 4).level, 3);   // Mk.III 360/min
    const over = planSingleInserterArm(1000, 1, 4);            // Mk.IV 900/min 仍不足，但只出 1 臂
    assert.equal(over.level, 4);
    assert.equal(over.escalated, true);
    assert.equal(over.overCapacity, true);
    const escalated = planSingleInserterArm(200, 1, 1);        // 所选 Mk.I 不够 → 自动升到集装
    assert.equal(escalated.level, 4);
    assert.equal(escalated.escalated, true);
    assert.equal(escalated.overCapacity, false);
    assert.equal(planSingleInserterArm(0, 1, 4).level, 0);
});

test('混排调换:单侧供应不足→最高等级到远端；双侧相等→两端各一台；双侧不等→只动低供应侧', () => {
    const low = {levelIndex: 0, capacity: 1, itemId: 2303};
    const high = {levelIndex: 1, capacity: 2, itemId: 2304};
    const specs = [low, low, high, high];

    // 西侧进料不足：最远端在东端
    assert.deepEqual(arrangeMachineLevels(specs, {westRatio: 0.9}).map(s => s.itemId),
        [2303, 2303, 2304, 2304]);
    // 东侧进料不足：最远端在西端
    assert.deepEqual(arrangeMachineLevels(specs, {eastRatio: 0.9}).map(s => s.itemId),
        [2304, 2303, 2303, 2304]);
    // 两侧相等：两台高等级分到两端
    assert.deepEqual(arrangeMachineLevels(specs, {westRatio: 0.9, eastRatio: 0.9}).map(s => s.itemId),
        [2304, 2303, 2303, 2304]);
    // 西侧供应率更低：只把高等级换到东端（升序已满足）
    assert.deepEqual(arrangeMachineLevels(specs, {westRatio: 0.8, eastRatio: 0.9}).map(s => s.itemId),
        [2303, 2303, 2304, 2304]);
    // 东侧供应率更低：高等级换到西端
    assert.deepEqual(arrangeMachineLevels(specs, {westRatio: 0.9, eastRatio: 0.8}).map(s => s.itemId),
        [2304, 2303, 2303, 2304]);
    // 供应充足不调换
    assert.deepEqual(arrangeMachineLevels(specs, {westRatio: 1, eastRatio: 1}).map(s => s.itemId),
        [2303, 2303, 2304, 2304]);
});

test('混排占流:从来源端依次跑满，只有最远端一台欠载', () => {
    const specs = [
        {levelIndex: 0, capacity: 1, itemId: 2303},
        {levelIndex: 0, capacity: 1, itemId: 2303},
        {levelIndex: 1, capacity: 2, itemId: 2304},
    ];
    const west = allocateMachineUnits(specs, 3.2, 'west');
    assert.ok(Math.abs(west[0] - 1 / 3.2) < 1e-9);
    assert.ok(Math.abs(west[1] - 1 / 3.2) < 1e-9);
    assert.ok(Math.abs(west[2] - 1.2 / 3.2) < 1e-9);
    const east = allocateMachineUnits(specs, 3.2, 'east');
    assert.ok(Math.abs(east[0] - 0.2 / 3.2) < 1e-9);
    assert.ok(Math.abs(east[1] - 1 / 3.2) < 1e-9);
    assert.ok(Math.abs(east[2] - 2 / 3.2) < 1e-9);
});

test('混排行机器按调换后的等级生成；东侧进料时最高等级落在西端', () => {
    const specs = [
        {levelIndex: 0, capacity: 1, itemId: 2303},
        {levelIndex: 0, capacity: 1, itemId: 2303},
        {levelIndex: 0, capacity: 1, itemId: 2303},
        {levelIndex: 1, capacity: 2, itemId: 2304},
    ];
    // v1 实际仍从西侧铺带；这里用 entrySide='east' 只验证“供应方向→等级调换”的接线。
    const mixed = {
        ...row(0, {outputs: {齿轮: 120}, inputs: {铁块: 120}, count: 4}),
        machineSpecs: specs,
        installedCapacity: 5,
        actualUnits: 4.5,
        entrySide: 'east',
    };
    const flow = buildFlowGraph([mixed]);
    const r = layoutRows([mixed], flow, OPTS);
    assert.equal(r.ok, true, r.message);
    const machines = r.buildings.filter(b => b.type === 'machine');
    assert.deepEqual(machines.map(b => b.itemId), [2304, 2303, 2303, 2303]);
    assert.equal(r.buildings.filter(b => b.type === 'inserter').length, 8);
});

test('双排:单进单出 4 台 → 上下两排，共享输出带，输入 U 形回接', () => {
    const rows = [row(0, {outputs: {齿轮: 120}, inputs: {铁块: 120}, count: 4})];
    const r = layoutRows(rows, buildFlowGraph(rows), {beltLv: 1, inserterLv: 4, density: {doubleRow: true}});
    assert.equal(r.ok, true, r.message);
    assert.equal(r.stats.doubleRows, 1);
    assert.equal(r.stats.singleRows, 0);
    const machines = r.buildings.filter(b => b.type === 'machine');
    assert.equal(machines.length, 4);
    const ys = [...new Set(machines.map(b => b.y))];
    assert.equal(ys.length, 2, '应拆成上下两排');
    assert.equal(machines.filter(b => b.y === ys[0]).length, 2);
    assert.equal(machines.filter(b => b.y === ys[1]).length, 2);
    assert.equal(machines.filter(b => b.yaw === 180).length, 2, '上排机器 yaw=180');
    assert.equal(r.buildings.filter(b => b.type === 'inserter').length, 8); // 每台进/出各 1 臂
    const stubs = r.stats.stubs.map(s => `${s.item}:${s.kind}`).sort();
    assert.deepEqual(stubs, ['铁块:in', '齿轮:out']);
});

test('双排:多输入/多输出 → 多条 U 形输入 + 多条共享输出带', () => {
    const rows = [row(0, {
        inputs: {甲: 60, 乙: 60},
        outputs: {丙: 60, 丁: 60},
        count: 4,
        mainItem: '丙',
    })];
    const r = layoutRows(rows, buildFlowGraph(rows), {beltLv: 1, inserterLv: 4, density: {doubleRow: true}});
    assert.equal(r.ok, true, r.message);
    assert.equal(r.stats.doubleRows, 1);
    const machines = r.buildings.filter(b => b.type === 'machine');
    assert.equal(machines.length, 4);
    assert.equal(new Set(machines.map(b => b.y)).size, 2);
    const inserters = r.buildings.filter(b => b.type === 'inserter');
    assert.equal(inserters.length, 16); // 4 台 × (2 进 + 2 出)
    assert.equal(new Set(inserters.map(b => `${b.x},${b.y}`)).size, 16,
        '上下排/多输出臂不能落在同一带格');
    assert.ok(inserters.every(b => b.itemId >= 2011 && b.itemId <= 2014));
    const stubs = r.stats.stubs.map(s => `${s.item}:${s.kind}`).sort();
    assert.deepEqual(stubs, ['丁:out', '丙:out', '乙:in', '甲:in']);
});

test('双排:link 输入从东侧 feeder 接入 U 形带', () => {
    const rows = [
        row(0, {outputs: {铁块: 120}, count: 2, mainItem: '铁块'}),
        row(1, {inputs: {铁块: 120}, outputs: {齿轮: 120}, count: 2, mainItem: '齿轮'}),
    ];
    const r = layoutRows(rows, buildFlowGraph(rows), {beltLv: 1, inserterLv: 4, density: {doubleRow: true}});
    assert.equal(r.ok, true, r.message);
    assert.equal(r.stats.doubleRows, 1);
    assert.equal(r.stats.singleRows, 1);
    assert.equal(r.stats.links, 1);
    const consumerMachines = r.buildings
        .filter(b => b.type === 'machine' && b.productionIndex === 1);
    assert.equal(consumerMachines.length, 2);
    assert.equal(new Set(consumerMachines.map(b => b.y)).size, 2, 'link 输入行仍应双排');
});

test('双排:不适用的机器类型保持单排', () => {
    const rows = [row(0, {outputs: {精炼油: 60}, inputs: {原油: 60}, count: 4, kind: 3, mainItem: '精炼油'})];
    const r = layoutRows(rows, buildFlowGraph(rows), {beltLv: 1, inserterLv: 4, density: {doubleRow: true}});
    assert.equal(r.ok, true, r.message);
    assert.equal(r.stats.doubleRows, 0);
    assert.equal(r.stats.singleRows, 1);
    assert.equal(new Set(r.buildings.filter(b => b.type === 'machine').map(b => b.y)).size, 1);
});
