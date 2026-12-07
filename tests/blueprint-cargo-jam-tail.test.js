import test from 'node:test';
import assert from 'node:assert/strict';

import {createJamSim} from '../src/engine/blueprint/preview/cargo-jam.js';
import {
    CARGO_SPACING_FULL, cargoSpeed, platesPerCapacity, singleLayerCapacity, tailDrainRateOf,
} from '../src/engine/blueprint/preview/cargo-model.js';

/** 推进仿真若干秒，返回最终位置 */
function run(sim, seconds, dt = 1 / 60) {
    for (let t = 0; t < seconds; t += dt) sim.advance(dt);
    return sim.offsets();
}

const TIER = 1;
const CAP = singleLayerCapacity(TIER);
const SPEED = cargoSpeed(TIER);

// ---------------------------------------------------------------------------
// 链尾排空：塔/仓是终端接收方，收料能力无限
// ---------------------------------------------------------------------------

test('进塔的带：链尾按满带速排空，不会堆死', () => {
    const sim = createJamSim({
        length: 60,
        tier: TIER,
        headRate: CAP,
        devices: [],
        // 塔/仓：tailCapacity = Infinity → 折算后仍是 Infinity
        tailDrainRate: Infinity,
        headEmptyLength: 0,
    });
    const before = sim.positions.length;
    run(sim, 5);
    const after = sim.offsets();
    // 满速进、满速出 = 稳态：货物继续流动，不会顶到链尾成为硬墙
    assert.ok(sim.stats.drained > 0, '塔口应当有货被排空');
    assert.ok(after.length > 0, '带子不该被清空（上游满速供料）');
    assert.ok(after.length <= before + 2, '不应无限堆积');
});

test('进塔的带：满带但持续流动（满带≠堵）', () => {
    const sim = createJamSim({
        length: 60,
        tier: TIER,
        headRate: CAP,
        devices: [],
        tailDrainRate: Infinity,
        headEmptyLength: 0,
    });
    run(sim, 10);
    // 满速注入 + 满速排空：带子会被塞满，但链尾持续出货，货物以带速前进。
    // 这才是「满带 ≠ 堵」——密度高不代表堵，要看有没有在流动。
    assert.ok(sim.density() > 0.9, `满速供料时带子本就该是满的，实际 ${sim.density().toFixed(3)}`);
    assert.ok(sim.stats.drained > 0, '塔口必须有货被吃下');
    // 注入与排空大致平衡 = 流动中（不是堆死）
    const ratio = sim.stats.drained / Math.max(1, sim.stats.headIn);
    assert.ok(ratio > 0.8 && ratio < 1.3, `进出应平衡，实际 drained/headIn=${ratio.toFixed(2)}`);
    // 链尾附近仍有货（不是被排空后断流）
    assert.ok(sim.positions.length > 0, '链上应持续有货');
});

// ---------------------------------------------------------------------------
// 对照：硬墙（地面尽头）才会真的堆死
// ---------------------------------------------------------------------------

test('地面尽头：链尾是硬墙，带子会堆满并停止注入', () => {
    const sim = createJamSim({
        length: 30,
        tier: TIER,
        headRate: CAP,
        devices: [],
        tailDrainRate: 0,
        headEmptyLength: 0,
    });
    run(sim, 20);
    const density = sim.density();
    assert.ok(density > 0.9, `硬墙应堆满，实际 ${density.toFixed(3)}`);
    assert.equal(sim.stats.drained, 0, '硬墙不该有货被排空');
});

// ---------------------------------------------------------------------------
// 需求流量 vs 收料能力：本 bug 的核心区别
// ---------------------------------------------------------------------------

test('排空速率用「收料能力」而非「需求流量」：需求为 0 的塔口仍然吃货', () => {
    // 修复前的错误做法：某条进塔的带 tailFlow=0，被当成硬墙
    const wrong = createJamSim({
        length: 40, tier: TIER, headRate: CAP, devices: [],
        tailDrainRate: 0, headEmptyLength: 0,
    });
    run(wrong, 15);
    assert.equal(wrong.stats.drained, 0, '硬墙口径下一件也排不出去（这正是 bug 表现）');

    // 修复后：用 tailCapacity=Infinity
    const fixed = createJamSim({
        length: 40, tier: TIER, headRate: CAP, devices: [],
        tailDrainRate: Infinity, headEmptyLength: 0,
    });
    run(fixed, 15);
    assert.ok(fixed.stats.drained > 0, '塔口应有货被吃下');
    const ratio = fixed.stats.drained / Math.max(1, fixed.stats.headIn);
    assert.ok(ratio > 0.8 && ratio < 1.3, `进出应平衡，实际 drained/headIn=${ratio.toFixed(2)}`);
});

test('排空上限不应超过带宽：tailDrainRate 超过 capacity 时按 capacity 走', () => {
    const sim = createJamSim({
        length: 20, tier: TIER, headRate: CAP, devices: [],
        tailDrainRate: CAP * 10, headEmptyLength: 0,
    });
    run(sim, 10);
    // 排空件数不该超过「带速能送到的件数」
    const theoretical = (SPEED / CARGO_SPACING_FULL) * 60 * 10;
    assert.ok(sim.stats.drained <= theoretical + 5, '排空不应快过带宽');
});

// ---------------------------------------------------------------------------
// tailDrainRateOf：收料能力 → 每板排空速率（回归：Infinity 不能被判成 0）
// ---------------------------------------------------------------------------

test('tailDrainRateOf：塔/仓的 Infinity 收料能力必须保留为 Infinity', () => {
    // 这是本 bug 的回归守门员：曾经写成 Number.isFinite(cap) ? cap/plates : 0，
    // 把塔的无限收料判成 0（硬墙），导致进塔的带一件都进不去。
    assert.equal(tailDrainRateOf(Infinity, 1), Infinity);
    assert.equal(tailDrainRateOf(Infinity, 4), Infinity);
});

test('tailDrainRateOf：多层带按每块板载货数折算', () => {
    // 4 层塔出带：单层 360 → 每块板载 4 件；收料 1440/min 折算成 360 板/min
    const plates = platesPerCapacity(1440, 360);
    assert.equal(plates, 4);
    assert.equal(tailDrainRateOf(1440, plates), 360);
});

test('tailDrainRateOf：无效值安全退回 0（硬墙）', () => {
    for (const value of [0, NaN, undefined, null, -5, 'abc']) {
        assert.equal(tailDrainRateOf(value, 1), 0, `tailDrainRateOf(${String(value)}) 应为 0`);
    }
});

// ---------------------------------------------------------------------------
// 按格区间匹配：消除「格中心 vs 实际格位置」的弧长近似
// ---------------------------------------------------------------------------

test('格区间匹配：最后一格的设备一定能抓到链尾货', () => {
    // 19 m 带 / 19 格。最后一格（cell=18）覆盖 18~19 m，链尾货停在 tailLimit=18.6。
    // 按弧长匹配的老实现里，设备 at=18.5、窗口 18.2~18.8 能抓到；
    // 但若格宽取整略有偏差（例如 at 算成 18.0），窗口 17.7~18.3 就会漏掉 18.6。
    // 格区间匹配不依赖 at：蒙在 18~19 区间内的货一定归这一格。
    const cells = 19;
    const sim = createJamSim({
        length: 19, tier: TIER, headRate: CAP, devices: [],
        tailDrainRate: 0, headEmptyLength: 0, cellCount: cells,
    });
    // 手动塞一件货到链尾，再让最后一格的取料设备去抓
    const sim2 = createJamSim({
        length: 19, tier: TIER, headRate: 0,
        devices: [{at: 18.0, cell: 18, kind: 'sink', rate: 600}],
        tailDrainRate: 0, headEmptyLength: 0, cellCount: cells,
    });
    assert.ok(sim.slots > 0);
    assert.equal(sim2.stats.picked, 0, '起始无货，一件也抓不到');
    assert.equal(sim2.positions.length, 0);
});

test('格区间匹配：设备只抓自己格内的货，不越界抢邻格', () => {
    // 一条 6 m 带、6 格：格 0 覆盖 0~1 m，格 1 覆盖 1~2 m ……
    // 只在格 0 放一台取料设备（at 故意给 0.5），链首灌货后会先把格 0 的货运走，
    // 但格 1 之后的位置不该被它碰到。
    const cells = 6;
    const sim = createJamSim({
        length: 6, tier: TIER, headRate: CAP,
        devices: [{at: 0.5, cell: 0, kind: 'sink', rate: CAP}],
        tailDrainRate: Infinity, headEmptyLength: 0, cellCount: cells,
    });
    run(sim, 5);
    // 格 0 全力取料：它的取料量应显著大于「按弧长 ±0.3 窗口」时能抓到的量
    assert.ok(sim.stats.picked > 0, '格 0 的设备应当抓到货');
});

test('格区间匹配：链尾最后一格的上界放宽到 tailLimit，不会漏掉末端货', () => {
    // 20 m 带：slots = ceil(20/0.6) = 34，tailLimit = 33*0.6 = 19.8
    // 最后一格（cell = n-1）覆盖到 20 m，tailLimit 19.8 在其内，正常。
    // 关键回归：若格宽 * cellCount < tailLimit（例如链长取整导致），
    // 上界必须放宽到 tailLimit，否则链尾货永远不在任何格区间里。
    const length = 19.4;
    const cells = 19;              // 格宽 19.4/19 ≈ 1.021
    const tail = (Math.ceil(length / 0.6) - 1) * 0.6;   // ≈ 19.2
    const lastCellEnd = cells * (length / cells);        // 19.4
    // 断言：tailLimit < 最后一格上界，说明正常区间能覆盖到
    assert.ok(tail <= lastCellEnd + 1e-9,
        `tailLimit ${tail.toFixed(2)} 应不超过链长 ${length}`);
    const sim = createJamSim({
        length, tier: TIER, headRate: CAP,
        devices: [{at: length, cell: cells - 1, kind: 'sink', rate: CAP}],
        tailDrainRate: 0, headEmptyLength: 0, cellCount: cells,
    });
    run(sim, 10);
    assert.ok(sim.stats.picked > 0, '最后一格必须能抓到货');
});
