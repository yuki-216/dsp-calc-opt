import test from 'node:test';
import assert from 'node:assert/strict';

import {
    BELT_TIER_SPEED, CARGO_SPACING_FULL, FALLBACK_UTILIZATION,
    cargoSpeed, chainPlatesFor, createCargoTape, devicesForChain, headRateForRun,
    normalizeUtilization, platesPerCapacity, singleLayerCapacity, slotCountOf,
    steadyPhase, utilizationCells,
} from '../src/engine/blueprint/preview/cargo-model.js';
import {cargoPlateGeometry, cargoStackScale, PLATE_HALF_HEIGHT, UV_NONE} from '../src/engine/blueprint/preview/cargo-plate.js';
import {createJamSim} from '../src/engine/blueprint/preview/cargo-jam.js';

/** 建纸带并从稳态相位起步（相位 0 是「刚开带、上游还没货」的暖机态，不是画面常态） */
function tapeAtSteady(options) {
    const tape = createCargoTape(options);
    return {tape, phase: steadyPhase(tape.slots)};
}

// ---------------------------------------------------------------------------
// 基础常量与容量
// ---------------------------------------------------------------------------

test('满带间距恒为 0.6 m：三种带级都是「物理带速 ÷ 满带速率」', () => {
    // Mk.I 3.6 m/s ÷ 6 件/s、Mk.II 7.2 ÷ 12、Mk.III 18 ÷ 30 都是 0.6
    assert.equal(CARGO_SPACING_FULL, 0.6);
    assert.equal(BELT_TIER_SPEED[1], 3.6);
    assert.equal(singleLayerCapacity(1), 360);
    assert.equal(singleLayerCapacity(2), 720);
    assert.equal(singleLayerCapacity(3), 1800);
});

test('货物速度只由带级决定，与利用率无关（带匀速运转）', () => {
    assert.equal(cargoSpeed(1), 3.6);
    assert.equal(cargoSpeed(2), 7.2);
    assert.equal(cargoSpeed(3), 18);
    assert.equal(cargoSpeed(9), 3.6, '未知带级按 Mk.I');
});

test('槽位数：按满带间距向上取整', () => {
    assert.equal(slotCountOf(60), 100);
    assert.equal(slotCountOf(0.5), 1);
    assert.equal(slotCountOf(0), 0);
    assert.equal(slotCountOf(-1), 0);
});

test('容量折算：4 层塔出带（1440）在 Mk.I 上是每块板 4 件', () => {
    assert.equal(platesPerCapacity(1440, 360), 4);
    assert.equal(platesPerCapacity(360, 360), 1);
    assert.equal(platesPerCapacity(0, 360), 1, '没有容量数据时按 1 件/板');
    assert.equal(platesPerCapacity(100, 360), 1, '低于单层容量也只算 1（不放大）');
});

test('chainPlatesFor：等级交接处用本链首格容量算层数，不被 run 首格带级污染', () => {
    // 塔出带先 Mk.I（4 层 = 1440）后换 Mk.III：下游链首格容量 7200，按本链容量算是 4 层；
    // 若拿 run 首格 1440 除 Mk.III 单层 1800 会算成 1（交接处堆叠丢失的旧 bug）
    assert.equal(chainPlatesFor(7200, 1440, 3), 4);
    assert.equal(chainPlatesFor(1440, 1440, 1), 4);
    // 反向交接 Mk.III → Mk.I：下游首格 1440（4 层 × 360）同样是 4
    assert.equal(chainPlatesFor(1440, 7200, 1), 4);
    // 缺逐格数据时回退 run 首格容量
    assert.equal(chainPlatesFor(0, 1440, 1), 4);
    assert.equal(chainPlatesFor(0, 0, 3), 1);
});

test('headRateForRun：platesOverride 优先于 run 首格容量折算', () => {
    const run = {head: {kind: 'machine'}, hasProducer: true, headFlow: 2880, cellCapacity: 7200};
    // 不传 override 时按 run 首格（Mk.III 容量）除 Mk.I 单层算出 20，速率被压得过稀
    assert.equal(headRateForRun(run, 1).rate, 144);
    // 传入本链首格算出的 4 后，速率按实际每块板载货折算
    assert.equal(headRateForRun(run, 1, 0, 'jam', 4).rate, 720);
});

test('utilizationCells：透传并钳制 sprayLevel（缺失按未喷涂）', () => {
    const cells = utilizationCells([
        {index: 1, utilization: 0.5, sprayLevel: 2},
        {index: 2, utilization: 0.5},
        {index: 3, utilization: 0.5, sprayLevel: 9},
    ]);
    assert.equal(cells.get(1).sprayLevel, 2);
    assert.equal(cells.get(2).sprayLevel, 0);
    assert.equal(cells.get(3).sprayLevel, 3);
});

test('货物板几何：顶面 uv 在 [0,1]、平侧面 uv.y 在 [-1,0]、倒角为 UV_NONE 哨兵', () => {
    const geometry = cargoPlateGeometry();
    const uv = geometry.getAttribute('uv');
    const pos = geometry.getAttribute('position');
    let topCount = 0;
    let sideCount = 0;
    let bevelCount = 0;
    for (let i = 0; i < uv.count; i += 1) {
        const u = uv.getX(i);
        const v = uv.getY(i);
        if (u === UV_NONE) {
            bevelCount += 1;
            assert.equal(v, UV_NONE);
        } else if (Math.abs(pos.getZ(i) - PLATE_HALF_HEIGHT) < 1e-6) {
            topCount += 1;
            assert.ok(u >= 0 && u <= 1 && v >= 0 && v <= 1, `顶面 uv 应在 [0,1]：${u},${v}`);
        } else {
            sideCount += 1;
            assert.ok(u >= 0 && u <= 1, `平侧面 u 应在 [0,1]：${u}`);
            assert.ok(v >= -1 && v <= 0, `平侧面编码 v 应在 [-1,0]：${v}`);
        }
    }
    assert.equal(topCount, 6, '顶面 2 个三角形');
    assert.ok(sideCount > 0 && bevelCount > 0, '平侧面与倒角都应存在');
});

test('利用率归一化：null/NaN 走兜底，超界夹紧', () => {
    assert.equal(normalizeUtilization(null), FALLBACK_UTILIZATION);
    assert.equal(normalizeUtilization(Number.NaN), FALLBACK_UTILIZATION);
    assert.equal(normalizeUtilization(5), 1);
    assert.equal(normalizeUtilization(-2), 0);
    assert.equal(normalizeUtilization(0.3), 0.3);
});

// ---------------------------------------------------------------------------
// 纸带：注入与取料
// ---------------------------------------------------------------------------

test('满带进带：无消耗时整条链铺满（密度 1）', () => {
    const {tape, phase} = tapeAtSteady({length: 60, tier: 1, headRate: 360});
    assert.equal(tape.slots, 100);
    const offsets = tape.cargoOffsets(phase);
    assert.equal(offsets.length, 100, '100 个槽位全满');
    assert.ok(Math.abs(offsets[1] - offsets[0] - 0.6) < 1e-9, '间距恒为 0.6');
});

test('进带中途取料：洞只在取料点之后出现，取料点之前仍是满带', () => {
    // Mk.I 60 m，链首满速，30 m 处取走 1/4 容量
    const {tape, phase} = tapeAtSteady({
        length: 60, tier: 1, headRate: 360,
        devices: [{at: 30, kind: 'sink', rate: 90}],
    });
    const states = tape.statesAt(phase);
    const sinkSlot = Math.round(30 / CARGO_SPACING_FULL);
    for (let i = 0; i < sinkSlot; i += 1) {
        assert.equal(states[i], 1, `取料点之前第 ${i} 槽必须是满的`);
    }
    // 取料点之后：每 4 槽一个洞（取 90 / 容量 360）
    const tail = Array.from(states.slice(sinkSlot));
    const holes = tail.filter((value) => value === 0).length;
    const expected = tail.length * 0.25;
    assert.ok(Math.abs(holes - expected) <= 1, `洞数应约 ${expected}，实际 ${holes}`);
    // 洞之间等距：取料点之后的模式应是「每 4 槽一个洞」
    const firstHole = tail.indexOf(0);
    assert.ok(firstHole >= 0 && firstHole <= 4, `第一个洞应紧贴取料点，实际第 ${firstHole} 槽`);
});

test('洞随带速传播：相位推进后整排货一起平移，内部槽位逐格对应', () => {
    const {tape, phase} = tapeAtSteady({
        length: 60, tier: 1, headRate: 360,
        devices: [{at: 30, kind: 'sink', rate: 90}],
    });
    const base = tape.statesAt(phase);
    const shifted = tape.statesAt(phase + 10); // 前进 10 槽 = 6 m
    // 相位 p 下空间下标 i 的货 = 相位 p−10 下空间下标 i−10 的货。
    // 只在**最后一个设备下游**成立：设备门限之上的槽位还没被它取过，本来就会不同
    // （洞正是在货物走到设备处那一刻才被打出来）。
    const lastGate = Math.round(30 / CARGO_SPACING_FULL);
    // 起点要在「设备 + 10 格前也已在设备下游」之后：跨过门限的那一格状态本来就会变
    // （货物正是在走到设备处那一刻才被打洞），那不是渲染缺陷。
    for (let i = lastGate + 11; i < base.length - 12; i += 1) {
        assert.equal(shifted[i], base[i - 10], `第 ${i} 槽应等于 10 格前的位置`);
    }
    // 货物总数不变：整张孔图随相位平移，不是每帧重算密度
    assert.equal(shifted.length, base.length, '平移不改变货物数量');
});

test('相位推进不改变货物数量（不是每帧重算密度，而是平移孔图）', () => {
    const {tape, phase: start} = tapeAtSteady({
        length: 60, tier: 1, headRate: 360,
        devices: [{at: 30, kind: 'sink', rate: 180}, {at: 45, kind: 'source', rate: 90}],
    });
    const counts = new Set();
    for (let phase = start; phase < start + 40; phase += 0.25) {
        counts.add(tape.cargoOffsets(phase).length);
    }
    assert.equal(counts.size, 1, `货物数应恒定，实际出现 ${counts.size} 种：${[...counts]}`);
});

test('取料速率等于容量时，取料点之后整段为空', () => {
    const {tape, phase} = tapeAtSteady({
        length: 30, tier: 1, headRate: 360,
        devices: [{at: 15, kind: 'sink', rate: 360}],
    });
    const states = tape.statesAt(phase);
    const sinkSlot = Math.round(15 / CARGO_SPACING_FULL);
    for (let i = sinkSlot; i < states.length; i += 1) {
        assert.equal(states[i], 0, `取满容量后第 ${i} 槽应为空`);
    }
    for (let i = 0; i < sinkSlot; i += 1) {
        assert.equal(states[i], 1, `取料点之前的第 ${i} 槽应仍满带`);
    }
});

// ---------------------------------------------------------------------------
// 纸带：补洞与计量供料
// ---------------------------------------------------------------------------

test('上料补洞：取料后的空洞被下游补入填回（密度上升）', () => {
    // 取 180 再补 90：下游密度应回到 3/4
    const {tape, phase} = tapeAtSteady({
        length: 60, tier: 1, headRate: 360,
        devices: [
            {at: 20, kind: 'sink', rate: 180},
            {at: 40, kind: 'source', rate: 90},
        ],
    });
    const states = tape.statesAt(phase);
    const afterSource = Array.from(states.slice(Math.round(40 / CARGO_SPACING_FULL) + 1));
    const density = afterSource.reduce((sum, value) => sum + value, 0) / afterSource.length;
    assert.ok(Math.abs(density - 0.75) < 0.06, `补入后密度应约 0.75，实际 ${density.toFixed(3)}`);
});

test('计量供料：链首注入 180/min 时密度为 0.5', () => {
    const {tape, phase} = tapeAtSteady({length: 60, tier: 1, headRate: 180});
    const offsets = tape.cargoOffsets(phase);
    assert.ok(Math.abs(offsets.length - 50) <= 1, `应约 50 块货，实际 ${offsets.length}`);
});

test('极稀疏链：注入步长不超过链长，保证有货可见', () => {
    // 3.6 m 的短链 + 极低注入：仍至少画一块
    const {tape, phase} = tapeAtSteady({length: 3.6, tier: 1, headRate: 0.83});
    assert.ok(tape.cargoOffsets(phase).length >= 1, '稀疏链上仍应有货物');
});

test('零注入的空带不画货物', () => {
    const {tape, phase} = tapeAtSteady({length: 60, tier: 1, headRate: 0});
    assert.equal(tape.cargoOffsets(phase).length, 0);
});

// ---------------------------------------------------------------------------
// 工况判定与逐格数据整理
// ---------------------------------------------------------------------------

test('headRateForRun：塔/仓/外部来料且无生产者 = 满速灌入', () => {
    for (const kind of ['station', 'storage', 'external']) {
        const result = headRateForRun({head: {kind}, hasProducer: false}, 1);
        assert.equal(result.mode, 'saturated');
        assert.equal(result.rate, 360, '满速按单层容量');
    }
});

test('headRateForRun：机器供料/有生产者 = 按链首实际入流', () => {
    const machine = headRateForRun({head: {kind: 'machine'}, hasProducer: false, headFlow: 180}, 1);
    assert.equal(machine.mode, 'metered');
    assert.equal(machine.rate, 180);

    const produced = headRateForRun(
        {head: {kind: 'station'}, hasProducer: true, headFlow: 90, cellCapacity: 360}, 1,
    );
    assert.equal(produced.mode, 'metered', '有生产者优先，不按满带灌');
    assert.equal(produced.rate, 90);
});

test('headRateForRun：并带链湮灭模式按链首入流注入、堵塞模式不自产', () => {
    const run = {head: {kind: 'merge'}, hasProducer: false, headFlow: 120, cellCapacity: 360};
    // 堵塞模式：货物由支带 receive() 推力实推，链首不凭空注入
    assert.equal(headRateForRun(run, 1).rate, 0);
    assert.equal(headRateForRun(run, 1, 0, 'jam').rate, 0);
    // 湮灭模式：没有推力通道，链首入流（两条支带尾流之和）必须注入，否则主带画空
    const flowThrough = headRateForRun(run, 1, 0, 'flow-through');
    assert.equal(flowThrough.mode, 'metered');
    assert.equal(flowThrough.rate, 120);
});

test('headRateForRun：4 层塔出带的件/min 折算到每块板', () => {
    const result = headRateForRun(
        {head: {kind: 'machine'}, hasProducer: false, headFlow: 1440, cellCapacity: 1440}, 1,
    );
    assert.equal(result.rate, 360);
});

test('utilizationCells：保留 removed/inserted，同带取负载更高的那份', () => {
    const map = utilizationCells([
        {index: 5, utilization: 0.2, flow: 72, capacity: 360, removed: 10, inserted: 0},
        {index: 5, utilization: 0.7, flow: 252, capacity: 360, removed: 30, inserted: 5},
        {index: null, utilization: 1},
        null,
    ]);
    assert.equal(map.size, 1);
    assert.equal(map.get(5).removed, 30);
    assert.equal(map.get(5).inserted, 5);
    assert.equal(utilizationCells(null).size, 0);
});

test('devicesForChain：设备落在格中心，同格先取后补', () => {
    const cells = new Map([
        [1, {removed: 0, inserted: 0, capacity: 360}],
        [2, {removed: 120, inserted: 0, capacity: 360}],
        [3, {removed: 60, inserted: 30, capacity: 360}],
    ]);
    const devices = devicesForChain([1, 2, 3], cells, 30, 360);
    assert.equal(devices.length, 3);
    // 第 2 格覆盖 10~20 m，设备落在格中心 15 m。
    // 不能用格左沿 10 m：分拣器抓取窗口只有 ±0.3 m，贴格边界会把货判给相邻格。
    assert.equal(devices[0].at, 15, '第 2 格（下标 1）的中心在 15 m');
    assert.equal(devices[0].kind, 'sink');
    assert.equal(devices[0].rate, 120);
    assert.equal(devices[1].kind, 'sink');
    assert.equal(devices[1].at, 25, '第 3 格的中心在 25 m');
    assert.equal(devices[2].kind, 'source', '同格先 sink 后 source');
    assert.equal(devicesForChain([], cells, 30, 360).length, 0);
});

// ---------------------------------------------------------------------------
// v2 堵塞模式：链尾硬墙，货物压实、上游顶停
// ---------------------------------------------------------------------------

test('堵塞模式：链尾不可排空时整条带灌满静止', () => {
    const {tape, phase} = tapeAtSteady({length: 60, tier: 1, headRate: 180});
    const flow = tape.cargoOffsets(phase);
    const jam = tape.cargoOffsetsJammed(phase, true);

    // 湮灭：半载稀疏流动
    assert.equal(flow.length, 50);
    // 堵塞：链尾是硬墙 → 上游灌满，整条带密度 1
    assert.equal(jam.length, 100, '堵塞时带被灌满');
    assert.ok(Math.abs(jam[1] - jam[0] - CARGO_SPACING_FULL) < 1e-6, '满带紧排 0.6 m');
    assert.ok(Math.abs(jam[jam.length - 1] - 59.4) < 1e-6, '最后一件顶在链尾');
});

test('堵塞模式：链尾可排空（塔/仓/机器）时不堵，与湮灭模式一致', () => {
    const {tape, phase} = tapeAtSteady({length: 60, tier: 1, headRate: 180});
    const flow = tape.cargoOffsets(phase);
    const jam = tape.cargoOffsetsJammed(phase, false);
    assert.deepEqual(jam, flow, '能排空的带不该被画成堵塞');
});

test('堵塞模式：满带时两种模式一致', () => {
    const {tape, phase} = tapeAtSteady({length: 60, tier: 1, headRate: 360});
    const flow = tape.cargoOffsets(phase);
    const jam = tape.cargoOffsetsJammed(phase, true);
    assert.equal(jam.length, flow.length);
    assert.ok(Math.abs(jam[0] - flow[0]) < 1e-6);
});

test('堵塞模式：相邻货物不重叠（最小间距 = 一个槽位）', () => {
    const {tape, phase} = tapeAtSteady({length: 60, tier: 1, headRate: 180});
    const jam = tape.cargoOffsetsJammed(phase);
    for (let i = 1; i < jam.length; i += 1) {
        assert.ok(jam[i] - jam[i - 1] >= CARGO_SPACING_FULL - 1e-6,
            `第 ${i} 件与前一件间距 ${(jam[i] - jam[i - 1]).toFixed(3)} 小于槽位`);
    }
});

test('堵塞仿真：receiveAt 按汇合点弧长入带，不塞链首', () => {
    const sim = createJamSim({
        length: 60, tier: 1, headRate: 0, devices: [], tailDrainRate: 0, cellCount: 6,
    });
    assert.equal(sim.receiveAt(30), 1);
    const offs = sim.offsets();
    assert.equal(offs.length, 1);
    assert.ok(offs[0] >= 29.4 && offs[0] <= 40, `落点应在 30 m 格附近，实际 ${offs[0]}`);
    // 满格起点：receive() 仍插链首（旧口径兼容）
    const sim2 = createJamSim({
        length: 60, tier: 1, headRate: 0, devices: [], tailDrainRate: 0, cellCount: 6,
    });
    assert.equal(sim2.receive(), 1);
    assert.ok(sim2.offsets()[0] < 0.6, `receive 应落在链首，实际 ${sim2.offsets()[0]}`);
});

test('堵塞仿真：initialStep 按稳态间距预填（并带长链免启动填充等待）', () => {
    const sim = createJamSim({
        length: 60, tier: 1, headRate: 0, devices: [], tailDrainRate: Infinity, cellCount: 6, initialStep: 6,
    });
    assert.equal(sim.offsets().length, 10);
    assert.ok(sim.offsets()[0] >= 0 && sim.offsets()[0] <= 6, `首件应在首个节拍内，实际 ${sim.offsets()[0]}`);
    assert.ok(Math.abs(sim.offsets()[1] - sim.offsets()[0] - 6) < 1e-9);
});

test('堵塞仿真：receiveAt 满带时向两侧找空槽、空带时精确落汇合口', () => {
    const dense = createJamSim({
        length: 60, tier: 1, headRate: 0, devices: [], tailDrainRate: 0, cellCount: 6, initialStep: 0.6,
    });
    assert.equal(dense.receiveAt(30), 0, '满带无空槽时应拒绝（回压）');
    dense.advance(0.1);
    const accepted = dense.receiveAt(30);
    assert.ok(accepted === 0 || accepted === 1);
    const empty = createJamSim({
        length: 60, tier: 1, headRate: 0, devices: [], tailDrainRate: 0, cellCount: 6,
    });
    assert.equal(empty.receiveAt(30.5), 1);
    // 对齐到 0.6 槽网格（30.5 → 30.6）
    assert.ok(Math.abs(empty.offsets()[0] - 30.6) < 1e-9, `落点 ${empty.offsets()[0]}`);
});

test('堵塞模式：压实后不会超出带尾', () => {
    const {tape, phase} = tapeAtSteady({length: 60, tier: 1, headRate: 360});
    const jam = tape.cargoOffsetsJammed(phase);
    for (const offset of jam) {
        assert.ok(offset <= tape.slots * CARGO_SPACING_FULL + 1e-6, `货物 ${offset} 超出带尾`);
    }
});

test('堵塞模式：有取料的带堵住后也是满带（上游持续灌，尾部出不去）', () => {
    const {tape, phase} = tapeAtSteady({
        length: 60, tier: 1, headRate: 360,
        devices: [{at: 30, kind: 'sink', rate: 90}],
    });
    const jam = tape.cargoOffsetsJammed(phase, true);
    assert.equal(jam.length, 100, '链尾不通 → 灌满');
    for (let i = 1; i < jam.length; i += 1) {
        assert.ok(Math.abs((jam[i] - jam[i - 1]) - CARGO_SPACING_FULL) < 1e-6, '满带紧排');
    }
});

test('堵塞模式与湮灭模式可切换，且都返回升序位置', () => {
    const {tape, phase} = tapeAtSteady({length: 30, tier: 1, headRate: 360});
    for (const fn of [tape.cargoOffsets, tape.cargoOffsetsJammed]) {
        const offsets = fn(phase);
        for (let i = 1; i < offsets.length; i += 1) {
            assert.ok(offsets[i] >= offsets[i - 1], '位置必须升序');
        }
    }
});

// ---------------------------------------------------------------------------
// 堆叠层数 → 货物板视觉高度（渲染层把「一叠几件」画成多高的板）
// ---------------------------------------------------------------------------

test('cargoStackScale：1 层保持原高，层数越高板越高', () => {
    assert.equal(cargoStackScale(1), 1);
    assert.ok(cargoStackScale(2) > 1);
    assert.ok(cargoStackScale(3) > cargoStackScale(2));
    assert.ok(cargoStackScale(4) > cargoStackScale(3));
    // 封顶：超过 4 层按 4 层处理
    assert.equal(cargoStackScale(99), cargoStackScale(4));
    // 非法/缺失按 1 层
    assert.equal(cargoStackScale(0), 1);
    assert.equal(cargoStackScale(NaN), 1);
    assert.equal(cargoStackScale(undefined), 1);
});
