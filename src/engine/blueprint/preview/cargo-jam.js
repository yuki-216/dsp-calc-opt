/**
 * 堵塞模式的**连续坐标**仿真（v2）。
 *
 * ## 为什么不是槽位格
 *
 * 传送带是**带驱动**的：货物躺在皮带上随皮带以带速 `v` 前进。前方有空位就一路以 `v`
 * 走，贴上前一件才停（硬球排斥，最小间距 0.6 m）。
 *
 * 用「每拍挪一格」的网格模型会把这件事演错：取料打洞后，一趟从尾向首的遍历会让整列
 * 在同一拍前移一格，洞瞬间被吸收——画面是「洞过两秒自动消失、其余货物全静止」。
 * 连续坐标下，补洞是**上游货列以带速连续推进 0.6 m**（用时 0.6/v 秒），肉眼可见；
 * 而且这个运动是一段一段向上游传播的波，和真实堵塞带一模一样。
 *
 * ## 模型
 *
 * `positions` 是升序的连续弧长（米）。每一帧：
 *
 * 1. **前进 + 硬球钳位**（从链尾向链首）：
 *    `x[i] = min(x[i] + v·dt, 前车 − 0.6, 链尾上限)`；
 * 2. **链尾排空**：有下游建筑时按 `tailDrainRate` 移除末尾货物（硬墙为 0）；
 * 3. **设备取料**：该位置附近有货就移除（留下一个洞）；
 * 4. **设备补入**：补在设备位置的空位上；
 * 5. **链首注入**：链首 0.6 m 内没有货才塞得进去，否则上游被顶停。
 *
 * 由此得到的画面：
 * - **前面有洞时**，后面的货以带速跟上去填，洞口上游出现一段「流动波」；
 * - **上游供不上时**，空段从链首一侧往尾部长；
 * - **满带 + 硬墙 + 无取料**才是真正全静止（物理正确）；
 * - 洞被补上后，整列又回到静止——但过程是动的，不是瞬移。
 *
 * 与静态孔图共用同一份 `removed`/`inserted` 速率，分析口径不变。
 */

import {CARGO_SPACING_FULL, cargoSpeed, singleLayerCapacity} from './cargo-model.js';

/** 单帧最大推进时间（秒）：切页回来时不补跑太久。 */
const MAX_SIM_DT = 0.1;

/**
 * 建一条链的堵塞仿真。
 *
 * @param {Object} options
 * @param {number} options.length 链长（米）
 * @param {number} options.tier 带级
 * @param {number} [options.headRate] 链首注入率（件/min，已折算到每块板）
 * @param {Array<{at: number, kind: 'sink'|'source', rate: number}>} [options.devices]
 *        设备表：`at` 沿链弧长（米），`rate` 件/min（已折算到每块板）
 * @param {number} [options.tailDrainRate] 链尾排空能力（件/min）；0 = 硬墙
 * @param {Object} [options.merge] 并带出口：`{rate, accept(n) => number}`，
 *        `rate` 是支带**推**货进主带的能力（一个分拣器/一条带的运力，件/min），
 *        `accept` 由主带提供——主带链首有空位才收，满了返回 0（回压）。
 * @returns {{
 *   slots: number, capacity: number, positions: number[],
 *   advance: (dt: number) => boolean,
 *   offsets: () => number[],
 *   density: () => number,
 * }}
 */
export function createJamSim({
    length, tier, headRate = 0, devices = [], tailDrainRate = 0, merge = null,
    headEmptyLength = 0,
}) {
    const capacity = singleLayerCapacity(tier);
    const speed = cargoSpeed(tier);
    const slots = Math.max(1, Math.ceil(length / CARGO_SPACING_FULL));
    /** 最尾一件能到的最远弧长（整件仍在带内） */
    const tailLimit = (slots - 1) * CARGO_SPACING_FULL;
    const head = Number.isFinite(headRate) ? Math.min(capacity, Math.max(0, headRate)) : 0;
    const drain = Number.isFinite(tailDrainRate)
        ? Math.max(0, Math.min(capacity, tailDrainRate)) : capacity;

    const sinks = [];
    const sources = [];
    for (const device of Array.isArray(devices) ? devices : []) {
        if (!device || !(device.rate > 0) || !Number.isFinite(device.rate)) continue;
        const at = Math.min(tailLimit, Math.max(0, Number.isFinite(device.at) ? device.at : 0));
        const entry = {at, rate: Math.min(capacity, device.rate), credit: 0, own: null};
        if (device.kind === 'source') sources.push(entry);
        else sinks.push(entry);
    }
    /**
     * 每台取料设备的**专属抓取窗口**（材料槽位，含端点）。
     *
     * 真实游戏里一台分拣器只抓自己那一格，同带多台各占一格、互不抢货。若这里让所有
     * 设备都按「离 at 最近的一件」抓，相邻设备会反复抢同一件：抢到的那台 credit 扣掉、
     * 没抢到的空抓，累计下来吞吐系统性偏低（实测 6 台各 2 件/min 的 run 只有 75%）。
     *
     * 分配规则：按设备在链上的先后排序，各自认领离自己最近的槽位；同一槽位有多台时，
     * 按运力比例分摊该槽位的抓取次数（用各自的 credit 上限表示份额）。
     */
    sinks.sort((a, b) => a.at - b.at);
    for (const sink of sinks) {
        sink.own = Math.round(sink.at / CARGO_SPACING_FULL);
    }
    // 同槽位多台：把这一格的产出按运力比例摊开（credit 累加已按各自 rate，天然按比例）
    const slotSinks = new Map();
    for (const sink of sinks) {
        if (!slotSinks.has(sink.own)) slotSinks.set(sink.own, []);
        slotSinks.get(sink.own).push(sink);
    }
    for (const [, group] of slotSinks) {
        if (group.length <= 1) continue;
        // 同格多台共享一个槽位：总取料速率不能超过「该槽位能提供的量」，
        // 即带宽容量；把每台的 rate 按组内比例缩到组总和 ≤ capacity。
        const total = group.reduce((sum, sink) => sum + sink.rate, 0);
        if (total > capacity) {
            const scale = capacity / total;
            for (const sink of group) sink.rate *= scale;
        }
    }

    /**
     * 初始状态：按链首注入率铺成自然间距。
     *
     * 不用「无脑填满」：满速注入 + 硬墙的带会在一秒内自己灌满，从稀疏起步才能看到
     * 填满过程；而注入不足时本来就该稀疏。
     */
    const positions = [];
    if (head > 0) {
        const step = Math.max(CARGO_SPACING_FULL, (capacity / head) * CARGO_SPACING_FULL);
        // 前 N 米留空：让每条带都能看到「货流进来 → 堆满 → 堵死」的启动过程，
        // 而不是一上来就是稳态（那样满速供料的带永远是静止的，看不出在动）。
        const empty = Math.max(0, Math.min(length, Number(headEmptyLength) || 0));
        for (let x = 0; x <= tailLimit + 1e-9; x += step) {
            if (x < empty - 1e-9) continue;
            positions.push(x);
        }
    }

    /** 升序插入（保持 0.6 m 间距；与已有货重叠则不插，返回是否插入） */
    function insertSorted(position) {
        const x = Math.max(0, Math.min(tailLimit, position));
        let low = 0;
        let high = positions.length;
        while (low < high) {
            const mid = (low + high) >> 1;
            if (positions[mid] < x) low = mid + 1;
            else high = mid;
        }
        // 与左右邻居都要留出一整个槽位，否则会画出重叠的货板
        const left = low > 0 ? positions[low - 1] : -Infinity;
        const right = low < positions.length ? positions[low] : Infinity;
        if (x - left < CARGO_SPACING_FULL - 1e-9) return false;
        if (right - x < CARGO_SPACING_FULL - 1e-9) return false;
        positions.splice(low, 0, x);
        return true;
    }

    /**
     * 抓取/占位窗口：半个槽位（含边界）。
     *
     * ⚠️ 必须是 `<=`：堵塞态下货物被压实到 0.6 的整数倍，若设备弧长正好落在两件
     * 货正中（距各 0.3 m），严格 `<` 会让它**永远抓不到货**，表现为「这条带的消耗
     * 比账本慢」，进而堆积、回压上游。
     */
    const REACH = CARGO_SPACING_FULL * 0.5 + 1e-6;

    /** 距离 `at` 半格内是否有货 */
    function occupiedNear(at) {
        for (const x of positions) {
            if (x > at + REACH) break;
            if (Math.abs(x - at) <= REACH) return true;
        }
        return false;
    }

    /**
     * 移除距设备最近的一件货（分拣器抓取）。
     *
     * 优先取**自己槽位**（`own`）上的那件：真实游戏里一台分拣器只作用于自己脚下
     * 那一格，同带多台各占一格、互不抢货。若这里让所有设备都抓「离 at 最近的一件」，
     * 相邻设备会反复抢同一件，累计吞吐系统性偏低。
     *
     * ⚠️ 但**不能只认 `own` 槽位**：`own = round(at / 0.6)` 是量化后的槽号，
     * 而链尾货停在 `tailLimit = (slots−1) × 0.6`，两者可能差出半个槽位。实测
     * run#12（19 m 带、设备在 18 m）时，第二台设备的窗口是 17.7~18.3，而货停在
     * 18.6 m —— 永久抓不到，链尾两件货静止卡死，画面上就是「这条支路一直堵」。
     *
     * 因此分两级：先按 `own` 槽位窗口找（保证多设备不抢货）；没有就退回
     * `at ± 半格`（真实分拣器能抓到路过脚下的货）。第二级只在专属槽位确实
     * 没货时才触发，不会破坏「各台认领一格」的分配。
     *
     * @param {number} at 设备弧长
     * @param {number|null} own 该设备认领的槽位（材料槽号）
     * @returns {boolean} 是否抓到
     */
    function removeNear(at, own = null) {
        // 第一级：专属槽位窗口
        if (own !== null) {
            const center = own * CARGO_SPACING_FULL;
            const hit = takeNearest(at, center - REACH, center + REACH);
            if (hit) return true;
        }
        // 第二级：脚下半格（含链尾被 tailLimit 挡在槽位栅格外的那件）
        return takeNearest(at, at - REACH, at + REACH);
    }

    /**
     * 在 `[lo, hi]` 区间里移除离 `at` 最近的一件货。
     * @param {number} at 设备弧长（用于就近比较）
     * @param {number} lo 区间下界（含）
     * @param {number} hi 区间上界（含）
     * @returns {boolean} 是否抓到
     */
    function takeNearest(at, lo, hi) {
        let best = -1;
        let bestDistance = Infinity;
        for (let i = 0; i < positions.length; i += 1) {
            const x = positions[i];
            if (x < lo) continue;
            if (x > hi) break;
            const distance = Math.abs(x - at);
            if (distance < bestDistance) {
                best = i;
                bestDistance = distance;
            }
        }
        if (best < 0) return false;
        positions.splice(best, 1);
        return true;
    }

    /**
     * 节拍累加器的等待上限（件）。
     *
     * ⚠️ 不能钳到 1：设备抓不到货时（同格多台抢、洞还没补到、上游一时没货）
     * 如果只留 1 的额度，每次等待都会**永久丢掉**攒下的那部分速率，导致渲染出的
     * 消耗速度系统性低于账本（表现为「带子一直堵，说明不需要那么多设备」）。
     * 给 4 件的后备额度：短暂等待不掉吞吐，最多连补 4 件，也不会爆发式取料。
     */
    const MAX_CREDIT = 4;

    /**
     * 节拍累加用**整数定点**，刻度 1e6。
     *
     * ⚠️ 浮点累加会卡死低速设备：2 件/min 的设备累加 30 秒应恰好到 1 件，
     * 但 `0.0333×1800` 的浮点结果是 `0.9999999999999684`，`>= 1` 永不成立，
     * 这台设备**一件也取不到**——表现为整条带一直堵（实测 6 台 2 件/min 全哑火）。
     * 整数累加没有这个问题。
     */
    const SCALE = 1000000;
    const perStep = (rate, dtSec) => Math.round((rate / 60) * dtSec * SCALE);

    let headCredit = 0;
    let tailCredit = 0;
    let mergeCredit = 0;
    /** 诊断计数：实际搬动件数（用于核对「渲染吞吐 vs 账本速率」） */
    const stats = {picked: 0, inserted: 0, drained: 0, merged: 0, headIn: 0, idleSink: 0};

    /**
     * 按真实时间推进。
     * @param {number} dt 秒
     * @returns {boolean} 位置是否有变化（供按需重绘）
     */
    function advance(dt) {
        if (!(dt > 0) || !(speed > 0)) return false;
        const step = Math.min(dt, MAX_SIM_DT);
        const dx = speed * step;
        let changed = false;

        // 1. 前进：每件都随带子走 v·dt，但不得超过前车 −0.6 / 链尾上限（硬球排斥）。
        //    从尾向首更新，`positions[i+1]` 已是本帧的新位置，钳位才不会滞后一帧。
        for (let i = positions.length - 1; i >= 0; i -= 1) {
            const limit = i === positions.length - 1
                ? tailLimit
                : positions[i + 1] - CARGO_SPACING_FULL;
            const next = Math.min(positions[i] + dx, limit);
            if (next > positions[i] + 1e-9) {
                positions[i] = next;
                changed = true;
            }
        }

        // 2a. 并带出口：支带把货**推**进主带。主带链首有空位才收得下，
        //     收不下就是这个支带堵了（回压）。这是「并带按带速跑满主带」的关键——
        //     不能用 tailFlow（需求值）当排空速率，那样支带永远不堵、主带永远不满。
        if (merge && positions.length > 0) {
            const tail = positions[positions.length - 1];
            if (tail >= tailLimit - 1e-9) {
                mergeCredit += perStep(merge.rate, step);
                if (mergeCredit >= SCALE) {
                    const accepted = merge.accept(1);
                    if (accepted > 0) {
                        positions.pop();
                        mergeCredit = Math.max(0, mergeCredit - accepted * SCALE);
                        stats.merged += 1;
                        changed = true;
                    } else {
                        mergeCredit = Math.min(mergeCredit, MAX_CREDIT * SCALE); // 主带满了：等
                    }
                }
            }
        }

        // 2b. 链尾排空（硬墙 drain = 0，什么都不做）
        if (!merge && drain > 0 && positions.length > 0) {
            tailCredit += perStep(drain, step);
            if (tailCredit >= SCALE) {
                const tail = positions[positions.length - 1];
                if (tail >= tailLimit - 1e-9) {
                    positions.pop();
                    tailCredit = Math.max(0, tailCredit - SCALE);
                    stats.drained += 1;
                    changed = true;
                } else {
                    tailCredit = Math.min(tailCredit, MAX_CREDIT * SCALE); // 尾部还没到，等待
                }
            }
        }

        // 3. 设备取料：攒够一件就抓；抓不到就等下一件到
        for (const sink of sinks) {
            sink.credit += perStep(sink.rate, step);
            if (sink.credit >= SCALE) {
                if (removeNear(sink.at, sink.own)) {
                    sink.credit = Math.max(0, sink.credit - SCALE);
                    stats.picked += 1;
                    changed = true;
                } else {
                    // 抓不到就保留额度（最多 MAX_CREDIT 件），下一次到货立刻补上
                    sink.credit = Math.min(sink.credit, MAX_CREDIT * SCALE);
                    stats.idleSink += 1;
                }
            }
        }

        // 4. 设备补入：补在设备位置的空位上
        for (const source of sources) {
            source.credit += perStep(source.rate, step);
            if (source.credit >= SCALE) {
                if (!occupiedNear(source.at) && insertSorted(source.at)) {
                    source.credit = Math.max(0, source.credit - SCALE);
                    stats.inserted += 1;
                    changed = true;
                } else {
                    source.credit = Math.min(source.credit, MAX_CREDIT * SCALE);
                }
            }
        }

        // 5. 链首注入：链首一整个槽位内没有货才塞得进去，否则上游被顶停
        if (head > 0) {
            headCredit += perStep(head, step);
            if (headCredit >= SCALE) {
                const room = positions.length === 0
                    || positions[0] >= CARGO_SPACING_FULL - 1e-9;
                if (room && insertSorted(0)) {
                    headCredit = Math.max(0, headCredit - SCALE);
                    stats.headIn += 1;
                    changed = true;
                } else {
                    headCredit = Math.min(headCredit, MAX_CREDIT * SCALE);
                }
            }
        }

        return changed;
    }

    /** 当前载货位置（米，升序） */
    const offsets = () => positions.slice();

    /** 当前密度（0..1） */
    const density = () => (slots > 0 ? positions.length / slots : 0);

    /**
     * 接收并带汇入的货（塞进主带链首）。链首一整个槽位内没有货才收得下；
     * 收不下就返回 0，由支带那边回压等待。
     * @returns {number} 实际接收件数（0 = 主带满了）
     */
    function receive() {
        return insertSorted(0) ? 1 : 0;
    }

    /**
     * 在当前链的指定弧长处抓走一件货（带↔带转送的分拣器取货端）。
     * @param {number} at 弧长（米）
     * @returns {boolean} 是否抓到
     */
    function pickAt(at) {
        return removeNear(at);
    }

    /**
     * 在当前链的指定弧长处放一件货（带↔带转送的分拣器放货端）。
     * 目标位置一个槽位内已有货就放不下（回压）。
     * @param {number} at 弧长（米）
     * @returns {boolean} 是否放进去了
     */
    function dropAt(at) {
        return insertSorted(at);
    }

    return {slots, capacity, positions, stats, advance, offsets, density, receive, pickAt, dropAt};
}
