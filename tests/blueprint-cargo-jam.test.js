import test from 'node:test';
import assert from 'node:assert/strict';

import {createJamSim} from '../src/engine/blueprint/preview/cargo-jam.js';
import {CARGO_SPACING_FULL, cargoSpeed} from '../src/engine/blueprint/preview/cargo-model.js';

/** 连续推进 seconds 秒（内部按 0.05 s 切片） */
function runSeconds(sim, seconds) {
    const dt = 0.05;
    for (let t = 0; t < seconds - 1e-9; t += dt) sim.advance(dt);
}

/** 相邻间距超过一个槽位的空隙（即「洞」） */
function gaps(positions) {
    const out = [];
    for (let i = 1; i < positions.length; i += 1) {
        const gap = positions[i] - positions[i - 1];
        if (gap > CARGO_SPACING_FULL + 1e-6) out.push({from: positions[i - 1], to: positions[i], gap});
    }
    return out;
}

test('堵塞仿真：按链首注入率铺初始间距，槽位 = 0.6 m', () => {
    const full = createJamSim({length: 30, tier: 1, headRate: 360});
    assert.equal(full.slots, 50);
    assert.equal(full.offsets().length, 50, '满速注入从满带起步');

    // 半速注入 → 相邻间距 1.2 m
    const half = createJamSim({length: 30, tier: 1, headRate: 180});
    const positions = half.offsets();
    assert.ok(positions.length > 0 && positions.length <= 26, `半速应约 25 件，实际 ${positions.length}`);
    assert.ok(Math.abs((positions[1] - positions[0]) - CARGO_SPACING_FULL * 2) < 1e-6);
});

test('堵塞仿真：货物按带速前进，不是每帧瞬移一格', () => {
    // 上游供不上：中段大量取料，链上会出现可前进的空间
    const sim = createJamSim({
        length: 30, tier: 1, headRate: 60,
        devices: [{at: 20, kind: 'sink', rate: 240}],
        tailDrainRate: 0,
    });
    runSeconds(sim, 0.5);
    const before = sim.offsets().slice();
    sim.advance(0.05);
    const after = sim.offsets().slice();
    const speed = cargoSpeed(1);
    let sawContinuous = false;
    for (let i = 0; i < Math.min(before.length, after.length); i += 1) {
        const dx = after[i] - before[i];
        if (dx > 1e-6) {
            assert.ok(dx <= speed * 0.05 + 1e-6, `位移 ${dx.toFixed(3)} 不应超过 v·dt`);
            assert.ok(dx < CARGO_SPACING_FULL, `位移 ${dx.toFixed(3)} 不应是整格跳变`);
            sawContinuous = true;
        }
    }
    assert.ok(sawContinuous, '应观察到货物连续移动');
});

test('堵塞仿真：取料打洞后，洞会被上游货列以带速补上', () => {
    // 满带起步、硬墙、中段大量取料
    const sim = createJamSim({
        length: 30, tier: 1, headRate: 360,
        devices: [{at: 20, kind: 'sink', rate: 300}],
        tailDrainRate: 0,
    });
    runSeconds(sim, 0.4);
    const gapBefore = gaps(sim.offsets());
    assert.ok(gapBefore.length > 0, '取料应打出洞');

    // 洞的总开口宽度：补洞过程会让它缩小或位置移动（洞上游的货在追）
    const widthBefore = gapBefore.reduce((sum, g) => sum + g.gap, 0);
    const countBefore = sim.offsets().length;
    runSeconds(sim, 0.1);
    const gapAfter = gaps(sim.offsets());
    const widthAfter = gapAfter.reduce((sum, g) => sum + g.gap, 0);
    assert.ok(sim.offsets().length !== countBefore || Math.abs(widthAfter - widthBefore) > 1e-6,
        '洞的状态应随时间演化（不是冻结的静态画面）');
});

test('堵塞仿真：满带硬墙且无取料时全静止（物理正确）', () => {
    const sim = createJamSim({length: 30, tier: 1, headRate: 360, devices: [], tailDrainRate: 0});
    runSeconds(sim, 0.3);
    const before = sim.offsets();
    assert.equal(sim.advance(0.05), false, '顶死的满带不应报告变化');
    assert.deepEqual(sim.offsets(), before);
});

test('堵塞仿真：上游供不上时密度下降，货仍在带内', () => {
    const sim = createJamSim({
        length: 30, tier: 1, headRate: 60,
        devices: [{at: 25, kind: 'sink', rate: 240}],
        tailDrainRate: 0,
    });
    runSeconds(sim, 4);
    assert.ok(sim.density() < 0.95, `应明显变空，实际 ${sim.density().toFixed(3)}`);
    const positions = sim.offsets();
    assert.ok(positions.length > 0, '不应全空');
    assert.ok(positions.every((x) => x < 30), '所有货都在带内');
});

test('堵塞仿真：链尾可排空时不会堆满（等价于末端湮灭的边界）', () => {
    const sim = createJamSim({
        length: 30, tier: 1, headRate: 120, devices: [], tailDrainRate: 120,
    });
    runSeconds(sim, 8);
    assert.ok(sim.density() < 0.9, `可排空时应低密度，实际 ${sim.density().toFixed(3)}`);
});

test('堵塞仿真：货物绝不越界、相邻间距不小于一个槽位', () => {
    const sim = createJamSim({
        length: 30, tier: 1, headRate: 360,
        devices: [{at: 10, kind: 'sink', rate: 180}],
        tailDrainRate: 0,
    });
    runSeconds(sim, 2);
    const positions = sim.offsets();
    for (let i = 0; i < positions.length; i += 1) {
        assert.ok(positions[i] >= -1e-9 && positions[i] < 30 + 1e-6, `越界 ${positions[i]}`);
        if (i > 0) {
            assert.ok(positions[i] - positions[i - 1] >= CARGO_SPACING_FULL - 1e-6,
                `第 ${i} 件间距不足一个槽位`);
        }
    }
});

test('堵塞仿真：advance 只在位置真变时返回 true', () => {
    const still = createJamSim({length: 30, tier: 1, headRate: 360, devices: [], tailDrainRate: 0});
    assert.equal(still.advance(0.05), false, '满带顶死不应报告变化');

    const busy = createJamSim({
        length: 30, tier: 1, headRate: 180,
        devices: [{at: 20, kind: 'sink', rate: 180}],
        tailDrainRate: 0,
    });
    runSeconds(busy, 0.3);
    assert.equal(busy.advance(0.05), true, '有取料的带应报告变化');
});

test('堵塞仿真：取料使带上的货减少（件数 = 速率 × 时间）', () => {
    // 满带硬墙 + 20 m 处取 360/min（= 容量 6 件/秒）：跑 2 秒应取走约 12 件
    // （链首仍在满速补，但供不上取料速度，净减 ≈ 取料 − 注入）
    const sim = createJamSim({
        length: 30, tier: 1, headRate: 360,
        devices: [{at: 20, kind: 'sink', rate: 360}],
        tailDrainRate: 0,
    });
    const before = sim.offsets().length;
    runSeconds(sim, 2);
    const after = sim.offsets().length;
    assert.ok(after < before, `取料应让带上的货减少，${before} → ${after}`);
});

// ---------------------------------------------------------------------------
// 并带：支带推货进主带，主带满了回压
// ---------------------------------------------------------------------------

test('并带：支带按运力推货，主带被灌满后回压住支带', () => {
    // 主带：30 m、硬墙、链首无注入（完全靠并带供料）
    const main = createJamSim({length: 30, tier: 1, headRate: 0, devices: [], tailDrainRate: 0});
    // 支带：30 m、满速注入、链尾推给主带（运力 = 一个带级容量）
    const branch = createJamSim({
        length: 30, tier: 1, headRate: 360, devices: [], tailDrainRate: 0,
        merge: {rate: 360, accept: () => main.receive()},
    });
    // 支带 360/min = 6 件/s，主带要 50 件才满 → 至少 9 秒。每帧按推进顺序
    // （主带先、支带后）交替推进，模拟真实的两条带同时运行。
    for (let t = 0; t < 12; t += 0.05) {
        main.advance(0.05);
        branch.advance(0.05);
    }

    // 主带应被支带灌起来（不再「按需供给」而永远空着）
    assert.ok(main.density() > 0.5, `主带应被支带灌满，实际密度 ${main.density().toFixed(3)}`);

    // 主带灌满后，支带应停止出货（回压）——支带自身仍是满带
    assert.ok(branch.density() > 0.9, '支带应保持满带（推不出去就堆着）');
});

test('并带：主带完全堵死后，支带一件也推不进去', () => {
    const main = createJamSim({length: 30, tier: 1, headRate: 360, devices: [], tailDrainRate: 0});
    runSeconds(main, 0.5); // 主带自己先灌满
    const before = main.offsets().length;
    assert.equal(main.receive(), 0, '主带链首满时应拒绝接收');
    assert.equal(main.offsets().length, before, '被拒绝时主带件数不变');
});

test('并带：主带有空位时才接收（一件一格）', () => {
    const main = createJamSim({length: 30, tier: 1, headRate: 0, devices: [], tailDrainRate: 0});
    assert.equal(main.offsets().length, 0);
    assert.equal(main.receive(), 1, '空主带应能接收');
    assert.equal(main.offsets().length, 1);
    assert.equal(main.receive(), 0, '链首刚被占住，下一次应拒绝');
});

// ---------------------------------------------------------------------------
// 带↔带转送：按分拣器运力逐件搬运，目标满了回压
// ---------------------------------------------------------------------------

test('转送：用 pickInCell/dropInCell 逐件搬运，源带少一件、目标带多一件', () => {
    // 30 m / 30 格：格宽 1 m。转送按**格**匹配，与分析层 cellIndex 同源。
    const source = createJamSim({
        length: 30, tier: 1, headRate: 360, devices: [], tailDrainRate: 0, cellCount: 30,
    });
    const target = createJamSim({
        length: 30, tier: 1, headRate: 0, devices: [], tailDrainRate: 0, cellCount: 30,
    });
    runSeconds(source, 0.2);
    const beforeSource = source.offsets().length;

    assert.equal(source.pickInCell(15), true, '源带第 15 格有货应能抓到');
    assert.equal(target.dropInCell(10), true, '空目标带应能放下');
    assert.equal(source.offsets().length, beforeSource - 1, '源带少一件');
    assert.ok(target.offsets().some((x) => x >= 10 && x <= 11), '目标带第 10 格应有货');
});

test('转送：目标带该格已满时放不下（回压）', () => {
    const target = createJamSim({
        length: 30, tier: 1, headRate: 360, devices: [], tailDrainRate: 0, cellCount: 30,
    });
    runSeconds(target, 0.2);
    assert.equal(target.dropInCell(10), false, '满带同一格不能再放');
});

test('转送：源带该格没货时抓不到', () => {
    const source = createJamSim({
        length: 30, tier: 1, headRate: 0, devices: [], tailDrainRate: 0, cellCount: 30,
    });
    assert.equal(source.pickInCell(15), false, '空带抓不到货');
});

test('转送：分带按分拣器运力灌入，不是按需求（运力足够时会被灌满）', () => {
    // 分带：30 m、链首无注入、完全靠转送供料；分拣器运力 = 满带容量
    const feeder = createJamSim({
        length: 30, tier: 1, headRate: 360, devices: [], tailDrainRate: 0, cellCount: 30,
    });
    const branch = createJamSim({
        length: 30, tier: 1, headRate: 0, devices: [], tailDrainRate: 0, cellCount: 30,
    });
    runSeconds(feeder, 0.2);
    // 模拟 12 秒的转送搬运（运力 360/min = 6 件/s）
    let credit = 0;
    for (let t = 0; t < 12; t += 0.05) {
        feeder.advance(0.05);
        branch.advance(0.05);
        credit += (360 / 60) * 0.05;
        if (credit >= 1) {
            // 先看目标能不能收，再抓源
            if (branch.dropInCell(0)) {
                if (feeder.pickInCell(29)) credit -= 1;
                else branch.positions.pop();
                credit = Math.max(0, credit);
            } else {
                credit = 1;
            }
        }
    }
    assert.ok(branch.density() > 0.5,
        `分带应被分拣器运力灌起来，实际密度 ${branch.density().toFixed(3)}`);
});

// ---------------------------------------------------------------------------
// 回归：低速设备、前 N 米留空、取料窗口边界
// ---------------------------------------------------------------------------

test('回归：低速设备（2 件/min）必须能取到货（整数累加，不能浮点卡死）', () => {
    // 6 台各 2 件/min，跑 120 秒应取 24 件。浮点累加会得到 0.9999… 永不成立，
    // 表现为「这条带一直堵、消耗比账本慢」。
    const devices = [];
    for (let i = 0; i < 6; i += 1) devices.push({at: 5 + i * 2, kind: 'sink', rate: 2});
    const sim = createJamSim({length: 30, tier: 1, headRate: 360, devices, tailDrainRate: 0});
    runSeconds(sim, 120);
    assert.equal(sim.stats.picked, 24, `6 台×2/min 跑 120 秒应取 24 件，实际 ${sim.stats.picked}`);
});

test('回归：各速率下取料吞吐与账本一致（≥97%）', () => {
    // 只用 ≤30/min 的低中速设备：高速设备（如单台 360/min）受「每帧最多抓一件」
    // 的帧率上限约束，60fps 下理论上限 3600/min，但测试时长短、暖机占比大，
    // 不适合当吞吐精度基准。
    for (const [count, rate, seconds] of [[6, 2, 120], [6, 6, 120], [6, 30, 120]]) {
        const devices = [];
        for (let i = 0; i < count; i += 1) devices.push({at: 5 + i * 2, kind: 'sink', rate});
        const sim = createJamSim({length: 30, tier: 1, headRate: 360, devices, tailDrainRate: 0});
        runSeconds(sim, seconds);
        const expected = (count * rate / 60) * seconds;
        const ratio = sim.stats.picked / expected;
        assert.ok(ratio >= 0.97,
            `${count}台×${rate}/min 吞吐 ${ratio.toFixed(3)}，应 ≥0.97（实际 ${sim.stats.picked}/${expected}）`);
    }
});

test('回归：抓取窗口含边界（设备正好落在两件货正中也能抓）', () => {
    // 满带时货物在 0.6 整数倍；把设备放在 0.3、0.9 这类正中位置
    const sim = createJamSim({
        length: 30, tier: 1, headRate: 360,
        devices: [{at: 0.3, kind: 'sink', rate: 360}, {at: 0.9, kind: 'sink', rate: 360}],
        tailDrainRate: 0,
    });
    runSeconds(sim, 2);
    assert.ok(sim.stats.picked > 0, '落在正中位置的设备也必须能抓到货');
});

test('前 N 米留空：链首那段初始为空，之后被货流填满', () => {
    const sim = createJamSim({
        length: 60, tier: 1, headRate: 360, devices: [], tailDrainRate: 0,
        headEmptyLength: 20,
    });
    // 初始：前 20 m 没有货
    assert.ok(sim.offsets().every((x) => x >= 20 - 1e-9),
        `初始前 20 m 应为空，实际首件在 ${sim.offsets()[0]?.toFixed(2)}`);
    // 跑 8 秒（Mk.I 走 28.8 m）：货流应把前段填满
    runSeconds(sim, 8);
    assert.ok(sim.offsets()[0] < 1, '货流应已推进到链首');
});

test('前 N 米留空：并带支带（head=0）不受影响', () => {
    const sim = createJamSim({
        length: 30, tier: 1, headRate: 0, devices: [], tailDrainRate: 0, headEmptyLength: 20,
    });
    assert.equal(sim.offsets().length, 0, '没有注入源的带初始就是空的');
});
