/**
 * 传送带货物流：**纸带模型**（空间梳齿 + 单一相位）。
 *
 * 游戏里的 `CargoPath` 就是一卷穿孔纸带：`buffer` 按 0.06 m 一格排开，一件货占 10 格
 * （`kCargoLength`，即 0.6 m），`Update()` 每次把整卷纸带按带速平移。分拣器取货是
 * `Array.Clear(buffer, i, 10)`——在取料点**打一个洞**，洞随后跟着纸带一起走。
 *
 * 关键结论（也是前几版踩过的坑）：
 * - **不能**在材料坐标里存一张静态 0/1 图案然后平移：一台固定在空间的设备在带子的
 *   参照系里是向后跑的，它在「还没到货」的材料上动作，会让链首凭空出现洞。
 * - 也不能把设备当成「在固定槽位上打洞」：洞必须随带速往下游漂。
 *
 * 正确的形式是：**材料槽号固定的孔列 + 只作用于已流到设备处的槽位**。
 * 相位 p = 已流过链首的槽位数，槽位 k 位于空间下标 `i = p − k`。设备 d 在空间位置
 * `pos_d`，只能作用于 `i ≥ pos_d` 的槽位（货物得先走到它那儿）。于是：
 * - 洞在设备位置生成（设备之前那段只受注入和上游设备影响）；
 * - 洞随带速传播（相位推进时 `i = p − k` 整体平移，k 的孔列固定）；
 * - 没有周期化、没有量化误差、没有分段接缝（k 固定，只是参与它的设备数随位置变化）。
 *
 * 口径（docs/蓝图预览渲染.md §4）：
 * - 槽位（slot）= 0.6 m = 满带货物间距，与带级无关（3.6/6、7.2/12、18/30 都是 0.6）；
 * - 速度恒为 `cargoSpeed(tier)`，洞与货同速；
 * - 密度是**输出**：注入率与沿途取走/补入累积出来的结果，不是输入参数；
 * - 设备时序用**梳齿步长**表达（步长 = 容量 ÷ 速率）：「等间隔规则拿取和放置」，
 *   不需要知道某一瞬时设备脚下是货还是洞，也不需要逐帧挤压/碰撞模拟；
 * - 梳齿相位没对上目标（取料遇到洞、上料遇到货）时，本次节拍内向下游顺延到最近的
 *   可作用槽位——一次动作仍是一次事件，密度不会被画错。
 *
 * 供料工况（两个边界，都不影响求解器）：
 * - `saturated`：链首是塔/仓/外部来料——边界按满速灌入，带被顶满，沿途取走后变稀；
 *   「无消耗就是满带」正是这个工况。
 * - `metered`：链首是机器、并带或转送——进多少算多少。
 *
 * 全部为纯函数，可直接用 node:test 覆盖。
 */

/**
 * 满带时相邻货物的间距（米）= 槽位长度。
 *
 * 游戏里三种带级的满带间距**恒为 0.6 m**：Mk.I 6 件/s ÷ 3.6 m/s、Mk.II 12 ÷ 7.2、
 * Mk.III 30 ÷ 18 都是 0.6。货物板本身 0.5 m 见方，所以满带时板间留 0.1 m 缝。
 */
export const CARGO_SPACING_FULL = 0.6;
/** 带级 → 物理速度（m/s）。游戏 beltSpeed 1/2/5 × 3.6 */
export const BELT_TIER_SPEED = {1: 3.6, 2: 7.2, 3: 18};
/** 没有分析数据时的兜底利用率（半载） */
export const FALLBACK_UTILIZATION = 0.5;


/**
 * 归一化利用率：null/NaN → 兜底；夹在 [0,1]。
 * @param {number|null|undefined} utilization
 * @returns {number}
 */
export function normalizeUtilization(utilization) {
    if (utilization === null || utilization === undefined) return FALLBACK_UTILIZATION;
    const value = Number(utilization);
    if (!Number.isFinite(value)) return FALLBACK_UTILIZATION;
    return Math.min(1, Math.max(0, value));
}

/**
 * 货物移动速度（m/s）：**只由带级决定，与利用率无关**。
 *
 * 传送带是匀速运转的——带速固定，货少只是更稀疏，洞也以同样的速度向下游漂。
 * @param {number} tier 1|2|3
 */
export function cargoSpeed(tier) {
    return BELT_TIER_SPEED[tier] ?? BELT_TIER_SPEED[1];
}

/**
 * 单层运输容量（件/min）：带物理带速 ÷ 满带间距。
 *
 * 分析器给的 `capacity` 含集装层数（塔出带 4 层 → 1440）。预览只画一排货物板，
 * 一块板代表一个「货物单位」（集装时是一叠），所以速率要先折算到每块板。
 *
 * @param {number} tier 1|2|3
 * @returns {number} 360 / 720 / 1800
 */
export function singleLayerCapacity(tier) {
    return (cargoSpeed(tier) / CARGO_SPACING_FULL) * 60;
}

/**
 * 一条链需要多少个槽位（向上取整）。
 * @param {number} length 链长（米）
 * @returns {number}
 */
export function slotCountOf(length) {
    if (!(length > 0)) return 0;
    return Math.max(1, Math.ceil(length / CARGO_SPACING_FULL));
}

/**
 * 一块货物板承载的物品数（≥1）：分析器容量 ÷ 单层容量。
 *
 * 4 层塔出带的容量是 1440（= 4 × 360），每块板实际载 4 件；集装 4 件的带同理。
 * @param {number} capacity 该格容量（件/min）
 * @param {number} layerCapacity 单层容量（件/min）
 * @returns {number}
 */
export function platesPerCapacity(capacity, layerCapacity) {
    const value = Number(capacity) / Number(layerCapacity);
    if (!Number.isFinite(value) || value < 1) return 1;
    return value;
}

/**
 * 一条预览链（单一带级 path）的每块板载货数。
 *
 * 必须优先用**该链首格自身**的容量（含层数）：一条分析 run 可以中途换带级
 * （如塔出带先 Mk.I 再 Mk.III），run 首格容量是首格带级的绝对值，拿它除以下游
 * 链的单层容量会把层数算错（如 1440÷1800→1），交接处看起来堆叠丢失、闪变成 1 层。
 * 逐格容量只有在缺分析数据时才回退到 run 首格容量。
 *
 * @param {number} cellCapacity 该链首格带 beltUtilization.capacity（含层数），缺失传 0
 * @param {number} runCellCapacity run 首格容量（回退用）
 * @param {number} tier 该链带级
 * @returns {number} 每块板承载物品数（≥1）
 */
export function chainPlatesFor(cellCapacity, runCellCapacity, tier) {
    const capacity = Number(cellCapacity) > 0 ? Number(cellCapacity) : Number(runCellCapacity);
    return platesPerCapacity(capacity, singleLayerCapacity(tier));
}

/**
 * 链尾排空速率（每块板件/min）＝ 出口**收料能力** ÷ 每块板载货数。
 *
 * ⚠️ 输入是「能力」而不是「需求流量」：塔/仓是终端接收方，产能无限
 * （`tailCapacity = Infinity`）；传给 `createJamSim` 后按带宽钳到满带速，
 * 语义就是「送到就收」。若误用需求流量，下游此刻不要货就会让带子假堵。
 *
 * ⚠️ 不能拿 `Number.isFinite` 当有效性判断——`Infinity` 恰恰是塔/仓的合法值，
 * 那个判断会把它变成 0（硬墙）。本项目已在这个坑里错过两次。
 * `NaN > 0` 与 `0 > 0` 都为 false，缺数据/无效值自然退回 0。
 *
 * @param {number} tailCapacity 出口收料能力（件/min），塔/仓为 Infinity
 * @param {number} plates 每块货物板承载的物品数（≥1）
 * @returns {number} 每块板的排空速率（件/min），可为 Infinity
 */
export function tailDrainRateOf(tailCapacity, plates = 1) {
    const capacity = Number(tailCapacity);
    if (!(capacity > 0)) return 0;
    const perPlate = Number(plates) > 1 ? Number(plates) : 1;
    return capacity / perPlate;
}

/**
 * 构造一条链的纸带：**材料坐标孔图** + 相位采样。
 *
 * ## 坐标与门限
 *
 * 材料槽号 `k` = 「第 k 个进入链首的货物槽」。相位 `p`（已流过链首的槽位数）时，
 * 它位于空间下标 `i = p − k`。设备 d 在空间位置 `pos_d`，只能作用于**已经流到它
 * 那里**的槽位：`i ≥ pos_d` ⇒ `k ≤ p − pos_d`。
 *
 * 换到建图扫描的视角（k 从 0 递增），这条门限就是：**设备在 `k ≥ pos_d` 之前不动作**。
 *
 * ## 建图：每台设备一个饱和累加器
 *
 * - 一激活（`k ≥ pos_d`）就开始每过一个槽位攒 `速率/容量` 次；
 * - 攒满就尝试动作：取料遇到货打洞、上料遇到洞补货；
 * - 目标不匹配时（取料遇洞 / 上料遇货）**等着**，累加器停在满刻度，
 *   下一个可作用槽位立刻动作。
 *
 * 这正是「等间隔规则拿取和放置」——机器按自己的节拍来，遇到对不上就等下一件。
 * 它同时解决了两个问题：
 * - **洞在设备处生成**（门限保证设备上游不动）；
 * - **补洞不需要相位对齐**（源会等到下一个洞再补，密度自然回到 流入+速率）。
 *
 * 之前几版失败的原因：把设备当成「作用于材料槽 k 的固定节拍」，等于假设设备开火
 * 相位永远正好对上目标——一旦 sink 和 source 的节拍不可公度，补洞就全部扑空，
 * 下游密度被画成空的（也就是用户看到的「越来越糟」）。
 *
 * @param {Object} options
 * @param {number} options.length 链长（米）
 * @param {number} options.tier 带级
 * @param {number} [options.headRate] 链首注入率（件/min，**已折算到每块板**）
 * @param {Array<{at: number, kind: 'sink'|'source', rate: number}>} [options.devices]
 *        设备表：`at` 沿链弧长（米），`rate` 件/min（已折算到每块板）
 * @returns {{
 *   slots: number, period: number, pattern: Uint8Array, density: number,
 *   capacity: number, headRate: number, deviceCount: number,
 *   stateAt: (materialSlot: number) => number,
 *   statesAt: (phase: number) => Uint8Array,
 *   cargoOffsets: (phase: number) => number[],
 * }}
 */
export function createCargoTape({length, tier, headRate = 0, devices = []}) {
    const capacity = singleLayerCapacity(tier);
    const slots = slotCountOf(length);
    if (slots <= 0 || !(capacity > 0)) {
        return {
            slots: 0, period: 0, pattern: new Uint8Array(0), density: 0,
            capacity, headRate: 0, deviceCount: 0,
            stateAt: () => 0, statesAt: () => new Uint8Array(0), cargoOffsets: () => [],
        };
    }

    const head = Number.isFinite(headRate) ? Math.min(capacity, Math.max(0, headRate)) : 0;
    // 极稀疏链的显示下限：注入/补入步长不超过链槽数，保证链上始终有货可见
    // （旧口径「间距上限取 min(24 m, 链长)」是同一个观感取舍；取料不受此限。）
    const displayCap = Math.max(1, slots);
    const headStep = head > 0 ? Math.min(capacity / head, displayCap) : Infinity;

    const list = (Array.isArray(devices) ? devices : [])
        .filter((device) => device && device.rate > 0 && Number.isFinite(device.rate))
        .map((device) => {
            const rate = Math.min(capacity, device.rate);
            const rawStep = capacity / rate;
            return {
                at: Number.isFinite(device.at) ? Math.max(0, device.at) : 0,
                kind: device.kind === 'source' ? 'source' : 'sink',
                step: Math.max(1, device.kind === 'source' ? Math.min(rawStep, displayCap) : rawStep),
            };
        })
        // 沿链从首到尾：货物依次经过它们；同位置先取后补（下游先拿、上游再放）
        .sort((a, b) => a.at - b.at || (a.kind === 'sink' ? -1 : 1));

    const count = list.length;
    for (let i = 0; i < count; i += 1) {
        const device = list[i];
        // 门限与锚点都取设备所在材料槽位：k 走到这里之前它不动作，第一次动作就在设备处
        device.gate = Math.max(0, Math.round(device.at / CARGO_SPACING_FULL));
    }

    /**
     * 材料槽 k 是否落在「每 step 格一次、锚在 anchor」的节拍上。
     *
     * 用 floor 差判定（`floor((k−offset)/step)` 在 k 处是否进位）：支持小数 step，
     * 并严格保证每 step 个槽命中一次——密度 = 速率/容量，不会被取整带偏。
     * @param {number} k
     * @param {number} anchor
     * @param {number} step
     * @returns {boolean}
     */
    const isBeat = (k, anchor, step) => {
        if (!(step >= 1)) return false;
        if (k < anchor) return false;
        return Math.floor((k - anchor) / step) !== Math.floor((k - 1 - anchor) / step);
    };

    const headBeat = (k) => {
        if (!Number.isFinite(headStep) || headStep <= 0) return false;
        return Math.floor(k / headStep) !== Math.floor((k - 1) / headStep);
    };

    /**
     * 材料槽 k、空间下标 i 处的载货状态。
     *
     * 状态 = 链首注入 + 所有**已经流过该槽位上游**（`gate ≤ i`）的设备节拍增量，
     * 按位置顺序夹在 [0,1]。门限用空间下标而不是材料槽号——这是「洞在设备处生成」
     * 与「洞随带速传播」同时成立的关键：
     * - 设备上游的槽位还没被它碰过，保持注入/上游设备的原状；
     * - 相位推进时 i 增大，设备对同一个 k 的作用不会重算，图案整体平移。
     *
     * @param {number} k 材料槽号
     * @param {number} i 空间下标（0 = 链首）
     * @returns {number}
     */
    function stateAtSlot(k, i) {
        let value = headBeat(k) ? 1 : 0;
        for (let d = 0; d < count; d += 1) {
            const device = list[d];
            if (device.gate > i) continue;
            if (!isBeat(k, device.gate, device.step)) continue;
            const wantsCargo = device.kind === 'sink';
            if (wantsCargo ? value === 1 : value === 0) value = wantsCargo ? 0 : 1;
        }
        return value;
    }

    let cargo = 0;
    const period = slots;
    const pattern = new Uint8Array(period);
    for (let k = 0; k < period; k += 1) {
        // 稳态采样：把窗口放到链尾之后，此时所有设备都已生效
        pattern[k] = stateAtSlot(k, slots);
        cargo += pattern[k];
    }

    /**
     * 材料槽位 `k` 在**链尾**（所有设备已生效）的载货状态（0/1）。诊断/测试用。
     * @param {number} k 材料槽号
     * @returns {number}
     */
    function stateAt(k) {
        if (!(k >= 0)) return 0;
        return stateAtSlot(Math.floor(k), slots);
    }

    /**
     * 当前相位下所有货物板的弧长位置（米，升序）。
     *
     * 材料坐标：槽位 k 在相位 p 时位于空间下标 `i = p − k`。位置 `x = i·0.6`
     * **不做网格取整**，整排货随相位连续平移，洞与货同速。
     *
     * 默认口径（`flow-through`，末端湮灭）：货物走到链尾即离开，带子始终以带速前进。
     *
     * @param {number} phase 已流过链首的槽位数（浮点，随带速单调增长）
     * @returns {number[]}
     */
    function cargoOffsets(phase) {
        const p = Number.isFinite(phase) ? Math.max(0, phase) : 0;
        const base = Math.floor(p);
        const frac = p - base;
        const out = [];
        for (let index = 0; index < slots; index += 1) {
            const k = base - index;
            if (k < 0) break;
            if (stateAtSlot(k, index) === 1) out.push((index + frac) * CARGO_SPACING_FULL);
        }
        return out;
    }

    /**
     * **堵塞模式**（`jam`）：链尾是硬墙，货物出不去。
     *
     * 判相看链尾边界，不看当前货量：
     *
     * | 链尾 | 稳态 | 画法 |
     * |---|---|---|
     * | 没有任何下游建筑（地面尽头） | 带被灌满、整列停住 | **整条带满带静止** |
     * | 塔/仓/机器/带（能排空） | 不堵 | 与 `flow-through` 相同 |
     *
     * 为什么不是「把现有稀疏货压实到尾部」：那只是把同一份流量换个地方摆，画面会
     * 变成「链尾一小撮、前面空一大段」，既不像堵也不像流动。真实过程是上游一直往里
     * 塞、尾部出不去，带子被**灌满**（`CargoPath.TryInsertCargo` 找不到连续空位后
     * 上游顶停），稳态就是满带静止——所以正确画法是密度 1、相位冻结。
     *
     * @param {number} phase 已流过链首的槽位数
     * @param {boolean} [blocked] 链尾是否不可排空（默认 true）
     * @returns {number[]} 货物弧长位置（米，升序）
     */
    function cargoOffsetsJammed(phase, blocked = true) {
        if (!blocked) return cargoOffsets(phase);
        const out = [];
        for (let i = 0; i < slots; i += 1) {
            out.push(i * CARGO_SPACING_FULL);
        }
        return out;
    }

    /**
     * 当前相位下每个空间槽位是否载货（供测试/诊断；渲染用 `cargoOffsets`）。
     * @param {number} phase
     * @returns {Uint8Array} 长度 = slots，下标 0 = 链首
     */
    function statesAt(phase) {
        const states = new Uint8Array(Math.max(0, slots));
        const p = Number.isFinite(phase) ? Math.max(0, phase) : 0;
        const base = Math.floor(p);
        for (let index = 0; index < slots; index += 1) {
            const k = base - index;
            if (k < 0) break;
            states[index] = stateAtSlot(k, index);
        }
        return states;
    }

    return {
        slots,
        period,
        pattern,
        density: cargo / period,
        capacity,
        headRate: head,
        deviceCount: count,
        stateAt,
        statesAt,
        cargoOffsets,
        cargoOffsetsJammed,
    };
}

/**
 * 稳态起始相位（槽位）：窗口完全落在暖机段之后。
 *
 * 材料槽 k 在「流过链首 k 个槽位」时进入窗口；要让窗口里全部是被设备处理过的稳态
 * 货物，p 至少越过「链长 + 最后一个设备位置」。取链槽数的 3 倍留足余量。
 * @param {number} slots
 * @returns {number}
 */
export function steadyPhase(slots) {
    const n = Number(slots);
    if (!(n > 0)) return 0;
    return Math.ceil(n) * 3;
}

/**
 * 把带利用率表整理成「每条带 index → 该格数据」。
 *
 * 保留 `flow` / `removed` / `inserted`：纸带要用**实际取走/补入量**做梳齿步长，
 * 不能用铭牌容量——求解器已经把「供不上」算进实际流量了。
 * @param {Array<{index: number, utilization: number, flow?: number, capacity?: number,
 *                removed?: number, inserted?: number}>|null|undefined} beltUtilization
 * @returns {Map<number, {utilization: number, flow: number, capacity: number,
 *                        removed: number, inserted: number}>}
 */
export function utilizationCells(beltUtilization) {
    const map = new Map();
    if (!Array.isArray(beltUtilization)) return map;
    for (const cell of beltUtilization) {
        if (!cell || !Number.isInteger(cell.index)) continue;
        const entry = {
            utilization: normalizeUtilization(cell.utilization),
            flow: Number.isFinite(cell.flow) ? cell.flow : 0,
            capacity: Number.isFinite(cell.capacity) ? cell.capacity : 0,
            removed: Number.isFinite(cell.removed) ? cell.removed : 0,
            inserted: Number.isFinite(cell.inserted) ? cell.inserted : 0,
            // 喷涂等级（0..3）：货物板侧面喷涂箭头标记数按此画，缺数据视为未喷涂
            sprayLevel: Number.isFinite(cell.sprayLevel)
                ? Math.min(3, Math.max(0, Math.round(cell.sprayLevel))) : 0,
        };
        // 同一条带可能出现在多个 run 中（分叉/合并），取负载更高的一份
        const prev = map.get(cell.index);
        if (!prev || entry.flow > prev.flow) map.set(cell.index, entry);
    }
    return map;
}

/**
 * 链首注入率与工况。
 *
 * - `saturated`：塔/仓/外部来料且链上无生产者——边界按满速灌入（无消耗即满带）；
 * - `metered`：机器供料、并带、转送——按链上**实际进入**的量注入：
 *   链首入流 `headFlow` + 沿途插入 `insertedFlow`。生产链的货物多半是中途上带的，
 *   只看 `headFlow` 会得到 0，整条带被画空。
 *
 * @param {{head?: {kind?: string}, hasProducer?: boolean, headFlow?: number,
 *          insertedFlow?: number, cellCapacity?: number}|null|undefined} run
 *        diagnostics.runs 的一项
 * @param {number} tier
 * @param {number} [fallbackFlow] 没有分析数据时的兜底流量（件/min）
 * @param {number} [platesOverride] 调用方按该链首格容量算好的每块板载货数
 *        （见 chainPlatesFor）；run 中途换带级时必须传，否则速率按错误层数折算
 * @returns {{rate: number, mode: 'saturated'|'metered'}} rate 已折算到每块板
 */
export function headRateForRun(run, tier, fallbackFlow = 0, mode = 'jam', platesOverride = null) {
    const layerCapacity = singleLayerCapacity(tier);
    const kind = run?.head?.kind;
    // ⚠️ 并带汇入的链首**不能自己长货**：这条 run 的货物全部来自上游支带
    // （`mergeTargetRunId` 指向它，支带按 `receive()` 推进来）。此时 `headFlow`
    // 记录的是「汇入后的总流量」，不是「凭空注入量」。若照它注入，主带会被
    // 现实中不存在的货灌满，反过来把真正的 merge 通道堵死——画面上表现为
    // 支路满死（密度 1.0）而主带几乎没在消耗，且整条链比理论更堵。
    const inserted = Number.isFinite(run?.insertedFlow) ? run.insertedFlow : 0;
    // 湮灭模式没有 receive() 推力通道，merge 链的货物只能靠链首按 headFlow 注入，
    // 不注入则整条主带画空；堵塞模式仍走 receive() 推力，链首保持不自产。
    if (kind === 'merge' && mode !== 'flow-through') return {rate: 0, mode: 'metered'};
    /**
     * 塔/仓/外部来料且链上无生产者 = 这条带本身不产货，货是从边界灌进来的。
     *
     * ⚠️ 但**只有「链首就是供给口」才能按满带速灌**。若这条带是外部来料
     * 分流中的一条（沿途 `insertedFlow > 0`），它实际只分到账本里的那一份，
     * 灌满会凭空放大流量、把下游主带顶死（真实案例：60/min 的支路被按
     * 1800/min 灌满，密度 1.0 冲进主带，整条链比理论更堵）。
     */
    const greedy = !run?.hasProducer && !(inserted > 0)
        && (kind === 'station' || kind === 'storage' || kind === 'external');
    if (greedy) return {rate: layerCapacity, mode: 'saturated'};
    const head = Number.isFinite(run?.headFlow) ? run.headFlow : Number(fallbackFlow) || 0;
    const flow = head + inserted;
    const plates = platesOverride ?? platesPerCapacity(run?.cellCapacity, layerCapacity);
    return {rate: Math.max(0, flow / plates), mode: 'metered'};
}

/**
 * 把一条链上的逐格数据整理成纸带设备表。
 *
 * 每个设备项同时带两种位置表示：
 *
 * - `at`：格中心弧长 `(i + 0.5) / n × total`（米）。纸带模型按弧长建门限用；
 * - `cell`：格序号 `i`。堵塞仿真按**格区间**匹配用（见 `cargo-jam.js` 的
 *   `removeInCell`），不依赖任何弧长近似。
 *
 * ⚠️ 不能用格左沿 `i / n × total`：那会让设备整体偏上游半格，而抓取窗口只有
 * ±0.3 m（半个货距），偏半格就抓不到路过自己格子的货——表现为设备长期空转
 * （`idleSink` 暴涨）、上游堆积，而账本上的 `removed` 却是满的。
 *
 * 速率按该格的「每块板承载物品数」折算；同一格里先取后补。
 *
 * @param {number[]} cellIndexes 带 index 序列（链序）
 * @param {Map<number, {removed: number, inserted: number, capacity: number}>} cells
 *        utilizationCells 的结果
 * @param {number} total 链总弧长（米）
 * @param {number} layerCapacity 单层容量（件/min）
 * @returns {Array<{at: number, cell: number, kind: 'sink'|'source', rate: number}>}
 */
export function devicesForChain(cellIndexes, cells, total, layerCapacity) {
    const out = [];
    const n = cellIndexes?.length ?? 0;
    if (n === 0 || !(total > 0)) return out;
    for (let i = 0; i < n; i += 1) {
        const cell = cells?.get?.(cellIndexes[i]);
        if (!cell) continue;
        const plates = platesPerCapacity(cell.capacity, layerCapacity);
        const at = ((i + 0.5) / n) * total;
        // 先 sink 后 source：同一格下游先取、上游再补
        if (cell.removed > 0) out.push({at, cell: i, kind: 'sink', rate: cell.removed / plates});
        if (cell.inserted > 0) out.push({at, cell: i, kind: 'source', rate: cell.inserted / plates});
    }
    return out;
}
