/**
 * 静态带流：带链 run、端口事件、机器/分拣器/带容量与瓶颈。
 *
 * 模型边界（docs/蓝图分析器.md §5）：
 *  - 只支持有序、流向确定的图：带链由 outputObjIdx 方向确定，并带由多个上游汇入；
 *  - 环路（带环或机器依赖环）→ AN_E_UNSUPPORTED_FLOW，不使用 LP 兜底；
 *  - 机器↔机器直连分拣器（熔炉直连制造台，不经带）每轮搬运
 *    min(源机器产出, 目标机器需求, 分拣器运力)，并作为依赖边参与环检测；
 *  - 同一带链多个消费者按需求比例公平分配（applyFairShares，模型选择而非
 *    游戏空间顺序）；多配方共带是常见合法结构，不再为此发 AN_W_UNSORTED_FLOW；
 *  - 机器执行率迭代到稳定；不收敛视为不支持。
 *
 * 口径：原料边界按满物理带速 × 头部层数供料（无头带 1 层、物流塔出带 4 层）；
 * 不读取带 parameters[1] 的标记代号/速率。机器执行率受输入可得量、
 * 分拣器运力、输出带容量与输出分拣器运力共同约束；最终产物/塔仓剩余由 final-products 汇总。
 */

import {
    ANALYSIS_ERROR, ANALYSIS_WARNING, AnalysisError,
    MAX_STACK_LAYERS, PRODUCTION_MODE, PROLIFERATOR_EFFECTS, PROLIFERATOR_SPRAY_TIMES, launchAccMilli,
    HYDROGEN_ITEM_ID, DEUTERIUM_ITEM_ID, FRACTIONATOR_IDLE_KW, FRACTIONATOR_POWER_RATIO,
    LAUNCH_INC_ABILITY, beltPhysicalSpeed, fractionatorSteadyRates,
} from './rules.js';
import {advanceCell, headState, indexBeltDevices} from './stacking.js';
import {buildRunGraph} from './run-graph.js';

const MAX_SOLVE_ITERATIONS = 80;
const RATE_EPSILON = 1e-7;
/** 喷涂机消耗跟随带格载荷收敛用的相对容差 */
const LOAD_EPSILON = 1e-6;
const BOTTLENECK_LIMIT = 100;
const UTILIZATION_REPORT_THRESHOLD = 0.9;

/**
 * 归一化集装科技上限（1..4，默认 4）。
 *
 * 游戏里塔出带层数：塔设「跟随科技」（蓝图 pilerCount=0）时取集装科技上限；
 * 塔自身写死层数（pilerCount>0，存于蓝图参数）时按写死值、优先于本参数。
 * 生成器写蓝图时仍按 4 层硬编码，两条口径互不影响。
 *
 * @param {Object} options solveStaticFlow 的选项
 * @returns {number}
 */
function stationStackLayers(options) {
    const raw = Number(options?.stationStackLayers);
    if (!Number.isFinite(raw)) return MAX_STACK_LAYERS;
    return Math.min(MAX_STACK_LAYERS, Math.max(1, Math.round(raw)));
}

/**
 * 静态带流求解。
 * @param {Object} graph
 * @param {Map<number, number>} beltItems
 * @param {{level: number, sources: Array}} sprayInfo
 * @returns {Object}
 */
export function solveStaticFlow(graph, beltItems, sprayInfo, options = {}) {
    const runs = buildRuns(graph, beltItems);
    // 孤立带不建 run，不算“没有起点”
    if (runs.length === 0 && [...graph.belts.values()].some((belt) => !belt.isolated)) {
        throw new AnalysisError(
            ANALYSIS_ERROR.UNSUPPORTED_FLOW,
            '传送带图没有可确定的起点（可能是环带）',
        );
    }
    const runOfBelt = new Map();
    runs.forEach((run) => {
        run.cells.forEach((belt, cellIndex) => {
            runOfBelt.set(belt.index, {runId: run.id, cellIndex});
        });
    });

    const devices = indexBeltDevices(graph);
    const order = topoOrder(runs, graph);
    computeCellStates(order, runs, devices, graph, stationStackLayers(options));

    const specs = collectMachinePorts(graph, beltItems, runOfBelt);
    const machineLinks = collectMachineLinks(graph, specs, options.items);
    const intakes = collectSprayerIntakes(graph, runOfBelt);
    const effects = prepareMachineRates(graph, specs, sprayInfo, runs);
    detectMachineCycles(graph, machineLinks);
    const events = buildRunEvents(graph, beltItems, runOfBelt, runs, specs, effects, intakes, machineLinks);

    const flow = solveWithConservation(order, runs, events, effects, graph, intakes);
    addMachineFlowBottlenecks(flow, graph, effects);

    // 并带目标：支带 run 链尾的下游带 → 它所属的 run。主带满了要回压支带，
    // 所以这个关系必须输出给预览（湮灭模式不用它，堵塞模式靠它把支带的推力接力过来）。
    for (const run of runs) {
        const tail = run.cells[run.cells.length - 1];
        const downstream = tail?.downstream;
        if (downstream?.kind !== 'belt') continue;
        const target = runOfBelt.get(downstream.index);
        if (target && target.runId !== run.id) run.mergeTargetRunId = target.runId;
    }

    // 外部供料运力上限（分析图外部节点铭牌）：塔/仓/采集出带与无头供料带的
    // 物理运力（带速 × 层数，塔出带含集装层数，已在 cellStates 计入）按物品求和。
    // 并带/转送 run 的外部份额由其上游供料 run 计入，不在此重复计。
    const externalCapacity = new Map();
    const externalSupplyRuns = new Map();
    for (const run of runs) {
        const supply = run.head.kind === 'station' || run.head.kind === 'storage'
            || run.head.kind === 'extractor' || (run.head.kind === 'external' && !run.hasProducer);
        if (!supply) continue;
        const capacity = run.cellStates[0]?.capacity || 0;
        if (capacity > 0) {
            externalCapacity.set(run.itemId, (externalCapacity.get(run.itemId) || 0) + capacity);
        }
        // 逐带明细（外部卡悬浮提示用）：链首带号 + 运力 + 本带实供量（分段归属
        // 消耗量；链首流量含按满额需求分配的回压滞留，不代表实供）
        if (!externalSupplyRuns.has(run.itemId)) externalSupplyRuns.set(run.itemId, []);
        externalSupplyRuns.get(run.itemId).push({
            belt: run.cells[0]?.index ?? run.id,
            capacity,
            flow: flow.supplyAttribution?.get(run.id) || 0,
        });
    }

    return {
        runs: runs.map((run) => ({
            id: run.id,
            head: run.head,
            belts: run.cells.map((belt) => belt.index),
            itemId: run.itemId,
            // 链首实际入流与链尾剩余：预览的纸带按 headFlow 注入、按 tailFlow 判工况
            headFlow: Number.isFinite(run.headFlow) ? run.headFlow : 0,
            tailFlow: run.tailFlow,
            // 链上沿途插入总量（机器并带/转送汇入）。生产链的 headFlow 常为 0，
            // 货物是中途上带的；预览需要它来判断「这条带上到底有没有货」。
            insertedFlow: Number.isFinite(run.insertedFlow) ? run.insertedFlow : 0,
            // 链尾出口类型：'none' = 没有任何下游建筑（地面尽头，会堵）；
            // 其余是能排空的口（塔/仓/机器/带）。预览的堵塞模式按它判相。
            tailKind: run.tailKind || 'none',
            // 链尾排空能力（件/min）：能排空的口按此速率出货。
            // ⚠️ 塔/仓是**终端接收方**，收料能力无限（`tailCapacity = Infinity`）。
            // 不能用 `Number.isFinite` 兜底——那会把 Infinity 判成 0，预览据此把进塔的
            // 带当成硬墙，堵塞模式里所有进塔的带都会堆死。
            // 并带出口（tailKind === 'belt'）不是排空口——支带是**推**货进主带，
            // 主带满了就要回压住支带。预览据此把并带从「按需排空」改成「推到主带」。
            tailCapacity: typeof run.tailCapacity === 'number' && !Number.isNaN(run.tailCapacity)
                ? run.tailCapacity : 0,
            // 并带上游：支带 run → 主带 run（按链尾 `downstream` 及其 run 解析）
            mergeTargetRunId: Number.isInteger(run.mergeTargetRunId) ? run.mergeTargetRunId : null,
            // 链首格容量（含集装层数）：预览把件/min 折算成「每块货物板」
            cellCapacity: run.cellStates[0]?.capacity || 0,
            hasProducer: run.hasProducer,
        })),
        // 带↔带转送的推力边：`{inserterIndex, capacity, itemId, fromRunId, fromCellIndex,
        // toRunId, toCellIndex}`。堵塞模式按它逐件搬运（源带抓一件、目标带收一件），
        // capacity 是分拣器运力，这是分带的**注入速率**，不是按需求值。
        beltTransfers: events.transferLinks || [],
        runGraph: buildRunGraph({graph, flow, items: options.items || null, effects, externalCapacity, externalSupplyRuns}),
        machineRates: [...graph.machines.values()].map((machine) => {
            const effect = effects.get(machine.index);
            return {
                index: machine.index,
                recipeId: machine.recipeId,
                inferredRecipe: machine.inferredRecipe || 0,
                itemId: machine.itemId,
                rate: machine.rate,
                stackSize: machine.stackSize || 1,
                stackIndexes: machine.stackIndexes || [machine.index],
                productionMode: machine.productionMode,
                sprayEffected: effect?.sprayEffected ?? false,
                upload: !!machine.upload,
                extractorBoundary: !!machine.extractorBoundary,
                inputSpray: effect?.inputSpray || [],
                partialSpray: effect?.partialSpray || false,
                // 分馏塔稳态诊断（层高/概率/吞吐/满功率耗电）与按执行率折算的平均功率：
                // 游戏功率随缓冲存量变化，低执行率时按待机↔满功率线性插值近似（近似口径）
                fractionator: effect?.fractionator || null,
                powerKw: effect?.fractionator
                    ? Math.round((machine.rate > 0
                        ? FRACTIONATOR_IDLE_KW + (effect.fractionator.powerKwFull - FRACTIONATOR_IDLE_KW) * Math.min(1, machine.rate)
                        : FRACTIONATOR_IDLE_KW) * 10) / 10
                    : undefined,
                inputs: effect?.fullInputs ?? new Map(),
                outputs: effect?.fullOutputs ?? new Map(),
            };
        }),
        // 每台有效喷涂机：被喷涂货物流量与增产剂消耗（供料带利用率 = 消耗 ÷ 带容量）
        sprayerUsage: intakes.map((intake) => ({
            index: intake.sprayerIndex,
            itemId: intake.event?.itemId ?? intake.itemId,
            itemsPerMinute: intake.itemsPerMinute,
            feedPerMinute: intake.feedPerMinute,
            sprayTimes: intake.sprayTimes,
        })),
        bottlenecks: flow.bottlenecks,
        produced: flow.produced,
        consumed: flow.consumed,
        launched: flow.launched,
        dispenserOut: flow.dispenserOut,
        externalSupply: flow.externalSupply,
        groundExit: flow.groundExit,
        stationIn: flow.stationIn,
        stationOut: flow.stationOut,
        storageIn: flow.storageIn,
        storageOut: flow.storageOut,
        sprayerFeed: flow.sprayerFeed,
        beltUsage: flow.beltUsage,
        // 需求运力口径（D/C）：该格及下游的满负荷需求，与 F/C 实际负载并存
        beltDemand: flow.beltDemand || [],
        inserterUsage: flow.inserterUsage,
    };
}

// ---------------------------------------------------------------------------
// run 构建
// ---------------------------------------------------------------------------

/**
 * 带链 run：从没有唯一上游带的位置开始，沿 outputObjIdx 走到下一个并带点。
 * @param {Object} graph
 * @param {Map<number, number>} beltItems
 * @returns {Array}
 */
function buildRuns(graph, beltItems) {
    // 孤立带（items.js 标记）不参与物流，不建 run
    const belts = [...graph.belts.values()].filter((belt) => !belt.isolated)
        .sort((a, b) => a.index - b.index);
    const runs = [];
    const assigned = new Set();
    for (const start of belts) {
        if (start.upstreamBelts.length === 1) continue;
        const run = {
            id: runs.length,
            cells: [],
            itemId: beltItems.get(start.index) || 0,
            head: null,
            cellStates: [],
            tailState: null,
            tailFlow: 0,
            externalRemaining: 0,
            externalKind: null,
            hasProducer: false,
            mergePredecessorRuns: [],
            mergeStraightRunId: null,
            flowSegments: [],
            transferHeadEdges: [],
            transferSources: [],
            transferOut: new Map(),
        };
        let cursor = start;
        while (cursor) {
            run.cells.push(cursor);
            assigned.add(cursor.index);
            const nextIndex = cursor.nextBeltIndex;
            if (nextIndex === null) break;
            const next = graph.belts.get(nextIndex);
            if (!next) break;
            if (next.upstreamBelts.length !== 1) break;
            cursor = next;
        }
        run.head = describeHead(start, graph);
        runs.push(run);
    }

    if (assigned.size !== belts.length) {
        const missing = belts.filter((belt) => !assigned.has(belt.index)).map((belt) => belt.index);
        throw new AnalysisError(
            ANALYSIS_ERROR.UNSUPPORTED_FLOW,
            `有 ${missing.length} 条传送带处于闭环或不可达链上（例如 ${missing.slice(0, 5).join(',')}）`,
            {belts: missing},
        );
    }

    const runIdOfBelt = new Map();
    const runPositionOfBelt = new Map();
    runs.forEach((run) => run.cells.forEach((belt, cellIndex) => {
        runIdOfBelt.set(belt.index, run.id);
        runPositionOfBelt.set(belt.index, {runId: run.id, cellIndex});
    }));
    for (const run of runs) {
        if (run.head.kind === 'merge') {
            run.mergePredecessorRuns = orderMergePredecessors(
                [...new Set(run.head.upstreamBelts.map((index) => runIdOfBelt.get(index)))],
                run, runs,
            );
        }
        for (const belt of run.cells) {
            // 簇内回流带头来源是已被折叠的成员塔、不产生流量事件，不计生产者
            // （否则含外部供带的链 run 会被误判自产、链首外部供流被判 0）
            if (belt.headSource?.kind === 'machine' && !belt.fractionatorInternal) run.hasProducer = true;
        }
    }
    for (const ins of graph.inserters.values()) {
        if (ins.invalid) continue;
        if (ins.from.kind === 'machine' && ins.to.kind === 'belt') {
            const runId = runIdOfBelt.get(ins.to.index);
            if (runId !== undefined && !graph.belts.get(ins.to.index)?.fractionatorInternal) {
                runs[runId].hasProducer = true;
            }
        }
    }
    // 带↔带分拣器把“生产者供料”状态传下去，否则输出末端会被误判成外部输入链。
    const transferEdges = [];
    for (const ins of graph.inserters.values()) {
        if (ins.invalid) continue;
        if (ins.from.kind !== 'belt' || ins.to.kind !== 'belt') continue;
        const source = runIdOfBelt.get(ins.from.index);
        const target = runIdOfBelt.get(ins.to.index);
        if (source !== undefined && target !== undefined && source !== target) {
            transferEdges.push([source, target]);
            runs[target].transferSources.push(source);
            const targetPos = runPositionOfBelt.get(ins.to.index);
            if (targetPos?.cellIndex === 0) {
                runs[target].transferHeadEdges.push({
                    sourceRunId: source,
                    capacity: ins.capacityPerMinute,
                    inserterIndex: ins.index,
                });
            }
        }
    }
    // 分流器：入带 run → 出带 run 的无上限转送边（每个出带口一条，键含出带 index 以便逐口记账）
    for (const sp of graph.splitters?.values() || []) {
        for (const outPort of sp.outPorts) {
            const targetPos = runPositionOfBelt.get(outPort.beltIndex);
            if (!targetPos || targetPos.cellIndex !== 0) continue;
            for (const inPort of sp.inPorts) {
                const sourceRunId = runIdOfBelt.get(inPort.beltIndex);
                if (sourceRunId === undefined || sourceRunId === targetPos.runId) continue;
                runs[targetPos.runId].transferHeadEdges.push({
                    sourceRunId,
                    capacity: Infinity,
                    inserterIndex: `${sp.index}:${outPort.beltIndex}`,
                    splitter: true,
                });
                runs[targetPos.runId].transferSources.push(sourceRunId);
                transferEdges.push([sourceRunId, targetPos.runId]);
            }
        }
    }
    for (const run of runs) {
        if (run.transferHeadEdges.length > 0) {
            run.head = {kind: 'transfer', edges: run.transferHeadEdges};
        }
    }
    let changed = true;
    while (changed) {
        changed = false;
        for (const [source, target] of transferEdges) {
            if (runs[source]?.hasProducer && !runs[target]?.hasProducer) {
                runs[target].hasProducer = true;
                changed = true;
            }
        }
    }
    return runs;
}

function describeHead(belt, graph) {
    if (belt.upstreamBelts.length > 1) {
        return {kind: 'merge', upstreamBelts: belt.upstreamBelts};
    }
    const source = belt.headSource;
    if (!source) return {kind: 'external', beltIndex: belt.index};
    if (source.kind === 'station') {
        const station = graph.stations.get(source.index);
        const slot = belt.record.inputFromSlot;
        return {
            kind: 'station',
            stationIndex: source.index,
            slot,
            slotItemId: station?.slots[slot]?.itemId || 0,
            slotRole: station?.slots[slot]?.role || 0,
        };
    }
    if (source.kind === 'storage') return {kind: 'storage', storageIndex: source.index};
    if (source.kind === 'machine') {
        // 无配方采集设备边界机：链首按外部供给处理（见 headFlow）
        return graph.machines.get(source.index)?.extractorBoundary
            ? {kind: 'extractor', machineIndex: source.index}
            : {kind: 'machine', machineIndex: source.index};
    }
    if (source.kind === 'splitter') return {kind: 'splitter', splitterIndex: source.index};
    if (source.kind === 'dispenser') return {kind: 'dispenser', dispenserIndex: source.index};
    return {kind: 'external', beltIndex: belt.index};
}

/**
 * 并带前驱按游戏并带优先级排序：直行支路最前（其流量先被下游消耗，拐弯支路只补缺口）。
 * 直行支路判定：上游带尾格 outputToSlot === 1（与汇合带头格共线直入的槽位，槽位由图构建
 * 阶段校验唯一）；无 slot 1 时用几何：上游尾格→汇合头格走向与汇合带头格 yaw 航向的
 * 点积最大且 > 0.9 者。其余按槽位升序、再按 run id 升序（确定性）。
 */
function orderMergePredecessors(predecessorIds, run, runs) {
    if (predecessorIds.length < 2) return predecessorIds;
    const slotOf = (predId) => {
        const cells = runs[predId]?.cells || [];
        const tail = cells[cells.length - 1];
        return tail?.record?.outputToSlot ?? 0;
    };
    let straightId = null;
    for (const predId of predecessorIds) {
        if (slotOf(predId) === 1) { straightId = predId; break; }
    }
    if (straightId === null) {
        const headRec = run.cells[0]?.record;
        if (headRec?.localOffset) {
            const yaw = (headRec.yaw || 0) * Math.PI / 180;
            const headDir = {x: Math.sin(yaw), y: Math.cos(yaw)};
            let bestDot = 0.9;
            for (const predId of predecessorIds) {
                const cells = runs[predId]?.cells || [];
                const tailRec = cells[cells.length - 1]?.record;
                if (!tailRec?.localOffset) continue;
                const dx = headRec.localOffset.x - tailRec.localOffset.x;
                const dy = headRec.localOffset.y - tailRec.localOffset.y;
                const len = Math.hypot(dx, dy);
                if (len < 1e-9) continue;
                const dot = (dx / len) * headDir.x + (dy / len) * headDir.y;
                if (dot > bestDot) { bestDot = dot; straightId = predId; }
            }
        }
    }
    run.mergeStraightRunId = straightId;
    if (straightId === null) return predecessorIds;
    return [
        straightId,
        ...predecessorIds.filter((id) => id !== straightId)
            .sort((a, b) => (slotOf(a) - slotOf(b)) || (a - b)),
    ];
}

function topoOrder(runs, graph = null) {
    const state = new Array(runs.length).fill(0);
    const order = [];
    const visit = (run) => {
        if (state[run.id] === 1) {
            throw new AnalysisError(
                ANALYSIS_ERROR.UNSUPPORTED_FLOW,
                `传送带并带关系存在环（run ${run.id}）`,
            );
        }
        if (state[run.id] === 2) return;
        state[run.id] = 1;
        // 分馏塔回流链排在同汇合的其他前置链之前处理：外部补料缺口按本轮回流量算
        // （见 headFlow），回流链后处理会吃到上一轮尾流、瞬时缺口让塔执行率被误降且
        // 迭代只降不升无法恢复。四塔环上曾实测：新鲜带序号小于回流带时 310 被误降到 0.9901。
        const predecessors = [...run.mergePredecessorRuns].sort((a, b) => {
            const rank = (id) => (graph && isFractionatorReturnRun(runs[id], runs, graph) ? 1 : 0);
            return rank(b) - rank(a);
        });
        for (const predecessor of predecessors) visit(runs[predecessor]);
        for (const edge of run.transferHeadEdges || []) visit(runs[edge.sourceRunId]);
        state[run.id] = 2;
        order.push(run);
    };
    for (const run of runs) visit(run);
    return order;
}

// ---------------------------------------------------------------------------
// 每格层数/喷涂/容量
// ---------------------------------------------------------------------------

function computeCellStates(order, runs, devices, graph = null, stationLayers = MAX_STACK_LAYERS) {
    for (const run of order) {
        const first = run.cells[0];
        const upstreamLayers = [];
        const upstreamSprayLevels = [];
        if (run.head.kind === 'merge') {
            for (const predecessor of run.mergePredecessorRuns) {
                const state = runs[predecessor].tailState;
                if (state) {
                    upstreamLayers.push(state.layers);
                    upstreamSprayLevels.push(state.sprayLevel);
                }
            }
            /**
             * 并带的上游喷涂状态不一致 → 警告，并按**未喷涂**处理。
             *
             * 真实游戏里汇入主带的是混合流：部分货有涂层、部分没有，下游机器
             * 取料时随机拿到其中一种，增产效果时有时无。本项目不做混合建模，
             * 统一按最保守口径——只要有一条支路未喷涂，整条合并链就视为未喷涂。
             *
             * 为什么不能取 max（曾如此）：那会把「一条已喷 + 一条裸料」判成全部
             * 已喷涂，下游机器被错算成拿到增产加成，且后续喷涂机不再计消耗，
             * 结果既高估产出又少算增产剂。
             */
            if (upstreamSprayLevels.length > 1) {
                const min = Math.min(...upstreamSprayLevels);
                const max = Math.max(...upstreamSprayLevels);
                if (max > min) {
                    const where = run.cells?.[0]
                        ? `带 ${run.cells[0].index}`
                        : `run#${run.id}`;
                    graph?.warnings?.push({
                        code: ANALYSIS_WARNING.MERGE_SPRAY_MISMATCH,
                        message: `${where} 的并带上游喷涂状态不一致（等级 ${upstreamSprayLevels.join(' / ')}），`
                            + '混合流按未喷涂计算，增产效果不生效',
                        belts: (run.cells ?? []).map((cell) => cell.index),
                    });
                    // 按未喷涂算：覆盖 headState 里的 max 结果
                    upstreamSprayLevels.length = 0;
                    upstreamSprayLevels.push(0);
                }
            }
        } else if (run.head.kind === 'transfer') {
            // 带↔带分拣器转入：游戏里分拣器按「整摞」搬运货物（放货时按
            // 平均 stack 与等比例 inc 把 stack/inc 写回目标带），堆叠层数与
            // 喷涂等级都随货传下去。曾漏传：下游被当无头带按 1 层算容量，
            // 等级交接处预览画成单层（与上游堆叠闪变）。
            for (const edge of run.head.edges || run.transferHeadEdges || []) {
                const state = runs[edge.sourceRunId]?.tailState;
                if (state) {
                    upstreamLayers.push(state.layers);
                    upstreamSprayLevels.push(state.sprayLevel);
                }
            }
            // 多个不同喷涂来源汇入同一头带时按未喷涂保守处理（与并带混合流同口径）
            if (upstreamSprayLevels.length > 1
                && Math.max(...upstreamSprayLevels) > Math.min(...upstreamSprayLevels)) {
                upstreamSprayLevels.length = 0;
                upstreamSprayLevels.push(0);
            }
        }
        let state = headState(first, {
            upstreamLayers,
            upstreamSprayLevels,
            stationLayers,
            // 塔自身在蓝图里写死的输出堆叠层数（pilerCount>0 时优先于科技上限参数）
            stationPilerCount: first.headSource?.kind === 'station'
                ? (graph?.stations.get(first.headSource.index)?.pilerCount || 0)
                : 0,
        });
        run.cellStates = [];
        // 每格进入前的状态：喷涂机只喷尚未喷涂的货物，判断消耗要看入口喷涂等级
        run.cellInputs = [];
        for (const belt of run.cells) {
            run.cellInputs.push(state);
            state = advanceCell(belt, state, devices);
            run.cellStates.push(state);
        }
        run.tailState = state;
    }
}

// ---------------------------------------------------------------------------
// 喷涂机取货
// ---------------------------------------------------------------------------

/**
 * 有效喷涂机的增产剂取货点。
 *
 * 游戏里喷涂机直接从供料带格取货（addon1 高处供料带，不经分拣器），每喷 1 个货物扣
 * 1 次喷涂；同一货物带格上多台喷涂机只有第一台在消耗（后面的货物已被喷过）。
 * @param {Object} graph
 * @param {Map<number, {runId: number, cellIndex: number}>} runOfBelt
 * @returns {Array<Object>} 每项含 sprayerIndex / cargo（货物带格）/ feed（供料带格或 null）
 */
function collectSprayerIntakes(graph, runOfBelt) {
    const intakes = [];
    const claimedCargo = new Set();
    const sprayers = [...graph.sprayers.values()].sort((a, b) => a.index - b.index);
    for (const sprayer of sprayers) {
        if (!sprayer.effective || !sprayer.feed) continue;
        const cargo = runOfBelt.get(sprayer.attachedBelt);
        if (!cargo || claimedCargo.has(sprayer.attachedBelt)) continue;
        const byInserter = sprayer.feed.kind === 'inserter';
        const feed = byInserter ? null : runOfBelt.get(sprayer.feed.index);
        if (!byInserter && !feed) continue;
        // 供料带格与货物带格重合：无法既是货物又是涂料，不建模消耗
        if (feed && feed.runId === cargo.runId && feed.cellIndex === cargo.cellIndex) continue;
        claimedCargo.add(sprayer.attachedBelt);
        intakes.push({
            sprayerIndex: sprayer.index,
            itemId: sprayer.feed.itemId || 0,
            sprayTimes: PROLIFERATOR_SPRAY_TIMES[sprayer.level] || 1,
            cargo,
            feed,
            event: null,
            itemsPerMinute: 0,
            feedPerMinute: 0,
        });
    }
    return intakes;
}

// ---------------------------------------------------------------------------
// 机器端口
// ---------------------------------------------------------------------------

/**
 * 机器端口：points 是带上的取料/放料点（runId+cellIndex），directCapacity 是无带直连
 * （塔/仓/喷涂机↔机器）的分拣器容量。
 */
function collectMachinePorts(graph, beltItems, runOfBelt) {
    const specs = new Map();
    const ensure = (machine) => {
        if (!specs.has(machine.index)) {
            specs.set(machine.index, {inputs: new Map(), outputs: new Map()});
        }
        return specs.get(machine.index);
    };
    const ensureEntry = (map, itemId) => {
        if (!map.has(itemId)) map.set(itemId, {points: [], directCapacity: 0, directLinks: []});
        return map.get(itemId);
    };

    for (const ins of [...graph.inserters.values()].sort((a, b) => a.index - b.index)) {
        if (ins.invalid) continue;
        const beltSide = ins.from.kind === 'belt' ? ins.from : ins.to.kind === 'belt' ? ins.to : null;
        const other = ins.from.kind === 'belt' ? ins.to : ins.from;
        const belt = beltSide ? graph.belts.get(beltSide.index) : null;
        const beltItem = belt ? beltItems.get(belt.index) || 0 : 0;
        const position = belt ? runOfBelt.get(belt.index) : null;

        if (other.kind === 'machine') {
            // 机器↔机器直连没有带侧端口，由 collectMachineLinks 建模
            if (!beltSide) continue;
            const machine = graph.machines.get(other.index);
            if (!machine) continue;
            // 采集边界机无配方端口：跳过产物/原料校验，链首外部供给在 headFlow 处理
            if (machine.extractorBoundary) continue;
            const spec = ensure(machine);
            const beltToMachine = ins.from.kind === 'belt';
            const itemId = ins.filterId || beltItem;
            if (!itemId) {
                graph.warnings.push({
                    code: ANALYSIS_WARNING.UNSORTED_FLOW,
                    message: `分拣器 ${ins.index} 连接机器 ${machine.index} 但物品未知，已忽略`,
                    indexes: [ins.index, machine.index],
                });
                continue;
            }
            const candidates = beltToMachine ? machine.baseInputs : machine.baseOutputs;
            if (!candidates.some((entry) => entry.itemId === itemId)) {
                throw new AnalysisError(
                    ANALYSIS_ERROR.ITEM_CONFLICT,
                    `分拣器 ${ins.index} 搬运的物品 ${itemId} 不在机器 ${machine.index} 的配方` +
                        `${beltToMachine ? '原料' : '产物'}中`,
                    {inserterIndex: ins.index, machineIndex: machine.index, itemId},
                );
            }
            if (position) {
                const entry = ensureEntry(beltToMachine ? spec.inputs : spec.outputs, itemId);
                entry.points.push({...position, capacity: ins.capacityPerMinute, inserterIndex: ins.index});
            }
            continue;
        }

        const machineSide = ins.from.kind === 'machine' ? ins.from : ins.to.kind === 'machine' ? ins.to : null;
        if (!machineSide) continue;
        if (other.kind !== 'station' && other.kind !== 'storage' && other.kind !== 'sprayer') continue;
        const machine = graph.machines.get(machineSide.index);
        if (!machine) continue;
        const spec = ensure(machine);
        const machineIsSource = ins.from.kind === 'machine';
        let itemId = ins.filterId;
        if (!itemId) {
            const candidates = machineIsSource ? machine.baseOutputs : machine.baseInputs;
            if (candidates.length === 1) itemId = candidates[0].itemId;
        }
        if (!itemId) {
            graph.warnings.push({
                code: ANALYSIS_WARNING.UNSORTED_FLOW,
                message: `分拣器 ${ins.index} 连接机器 ${machine.index} 与 ${other.kind}，缺少过滤物品，已忽略`,
                indexes: [ins.index, machine.index],
            });
            continue;
        }
        const entry = ensureEntry(machineIsSource ? spec.outputs : spec.inputs, itemId);
        entry.directCapacity += ins.capacityPerMinute;
        entry.directLinks.push({kind: other.kind, index: other.index, capacity: ins.capacityPerMinute});
    }
    return specs;
}

/**
 * 机器↔机器直连分拣器（熔炉直连制造台等，不经传送带）。
 *
 * 游戏里无过滤的分拣器按**目标机器的需求**从源机器产出中取货（`InserterComponent.InternalUpdate`
 * 把 `needsPool[insertTarget]` 传给 `PickFrom`），运力公式与机器↔带相同。
 * 每条 link 是一个物品方向；搬运量在 runPass 里同时受源产出、目标需求与分拣器运力限制。
 *
 * 端口记账只往 specs 的 directLinks 写 `kind: 'machine'`（不加 directCapacity——那一路按
 * 无限源/汇处理），运行图沿它追溯上游机器的输入带链。
 *
 * @param {Object} graph
 * @param {Map<number, Object>} specs collectMachinePorts 结果（原地追加 directLinks）
 * @param {Map<number, Object>} [items] 物品表（警告文案用）
 * @returns {Array<{inserterIndex: number, from: number, to: number, itemId: number, capacity: number}>}
 */
function collectMachineLinks(graph, specs, items) {
    const links = [];
    const label = (itemId) => items?.get?.(itemId)?.Name || `物品 ${itemId}`;
    const notePort = (machineIndex, itemId, peerIndex, onOutputSide) => {
        if (!specs.has(machineIndex)) {
            specs.set(machineIndex, {inputs: new Map(), outputs: new Map()});
        }
        const spec = specs.get(machineIndex);
        const map = onOutputSide ? spec.outputs : spec.inputs;
        if (!map.has(itemId)) map.set(itemId, {points: [], directCapacity: 0, directLinks: []});
        map.get(itemId).directLinks.push({kind: 'machine', index: peerIndex, capacity: 0});
    };

    for (const ins of [...graph.inserters.values()].sort((a, b) => a.index - b.index)) {
        if (ins.invalid) continue;
        if (ins.from.kind !== 'machine' || ins.to.kind !== 'machine') continue;
        const source = graph.machines.get(ins.from.index);
        const target = graph.machines.get(ins.to.index);
        if (!source || !target) continue;

        let candidates;
        if (ins.filterId > 0) {
            const fromOutputs = source.baseOutputs.some((entry) => entry.itemId === ins.filterId);
            const intoInputs = target.baseInputs.some((entry) => entry.itemId === ins.filterId);
            if (!fromOutputs || !intoInputs) {
                throw new AnalysisError(
                    ANALYSIS_ERROR.ITEM_CONFLICT,
                    `分拣器 ${ins.index} 直连机器 ${source.index} → ${target.index}，` +
                        `过滤物品 ${ins.filterId} 不在「源机器产物 ∩ 目标机器原料」中`,
                    {inserterIndex: ins.index, itemId: ins.filterId},
                );
            }
            candidates = [ins.filterId];
        } else {
            candidates = source.baseOutputs
                .filter((entry) => target.baseInputs.some((input) => input.itemId === entry.itemId))
                .map((entry) => entry.itemId);
        }

        const pair = `分拣器 ${ins.index} 直连机器 ${source.index} → ${target.index}`;
        if (candidates.length === 0) {
            // 目标配方不需要源机器的任何产物：游戏里这条分拣器永远取不到货
            graph.warnings.push({
                code: ANALYSIS_WARNING.UNSORTED_FLOW,
                message: `${pair}，但目标配方不需要源机器的任何产物，已忽略`,
                indexes: [ins.index, source.index, target.index],
            });
            continue;
        }
        if (candidates.length > 1) {
            graph.warnings.push({
                code: ANALYSIS_WARNING.UNSORTED_FLOW,
                severity: 'hint',
                message: `${pair} 有多个候选物品（${candidates.map(label).join('、')}），` +
                    '运力按目标满负荷需求比例分摊',
                indexes: [ins.index, source.index, target.index],
            });
        }

        // 多个候选共用这条分拣器的时间：运力按目标机器对各物品的满负荷需求分摊
        const demands = candidates.map((itemId) => {
            const entry = target.baseInputs.find((input) => input.itemId === itemId);
            return entry.perCraft * target.craftsPerMinute;
        });
        const totalDemand = demands.reduce((sum, value) => sum + value, 0);
        for (let i = 0; i < candidates.length; i += 1) {
            const share = candidates.length === 1 ? 1
                : (totalDemand > 0 ? demands[i] / totalDemand : 1 / candidates.length);
            const itemId = candidates[i];
            links.push({
                inserterIndex: ins.index,
                from: source.index,
                to: target.index,
                itemId,
                capacity: ins.capacityPerMinute * share,
            });
            notePort(source.index, itemId, target.index, true);
            notePort(target.index, itemId, source.index, false);
        }
    }
    return links;
}

/**
 * 分馏塔全负荷速率（稳态合成机，不走通用增产剂乘区）：
 * 吞吐由输入带格的实际层数定（1800·layers），成功概率由该格喷涂等级定
 * （accTableMilli 加成，见 rules.fractionatorSteadyRates）。流量恒按毛流建模：
 * 输入 R、回流氢 (1−p)·R 外排——回流在环内循环时由求解迭代自然闭合
 * （外部补料在 headFlow 按缺口供给），不做剪断净化。
 * 输入点取直连输入带尾格（游戏实际接法，无分拣器），分拣器供料的蓝图同样支持；
 * 多个输入点取带号最小者（确定性，混合层高不做加权）。
 */
function fractionatorEffect(graph, machine, specs, runs) {
    const inputBeltIndexes = [...(machine.inputBeltIndexes || [])];
    const spec = specs.get(machine.index);
    for (const point of spec?.inputs.get(HYDROGEN_ITEM_ID)?.points || []) {
        const belt = runs[point.runId]?.cells?.[point.cellIndex];
        if (belt && !inputBeltIndexes.includes(belt.index)) inputBeltIndexes.push(belt.index);
    }
    inputBeltIndexes.sort((a, b) => a - b);
    let layers = 1;
    let sprayLevel = 0;
    if (inputBeltIndexes.length > 0) {
        const target = inputBeltIndexes[0];
        let found = false;
        for (const run of runs) {
            if (found) break;
            // 直连输入带在 run 尾、格状态即带尾状态；分拣器取料点取该格状态
            const cellIndex = run.cells.findIndex((belt) => belt.index === target);
            if (cellIndex >= 0) {
                const state = run.cellStates?.[cellIndex];
                layers = state?.layers ?? 1;
                sprayLevel = state?.sprayLevel ?? 0;
                found = true;
            }
        }
    }
    const rates = fractionatorSteadyRates({layers, sprayLevel});
    const fullInputs = new Map([[HYDROGEN_ITEM_ID, rates.inputPerMinute]]);
    const fullOutputs = new Map([
        [DEUTERIUM_ITEM_ID, rates.deuteriumPerMinute],
        [HYDROGEN_ITEM_ID, rates.returnedPerMinute],
    ]);
    return {
        fullInputs,
        fullOutputs,
        sprayEffected: sprayLevel > 0,
        inputSpray: [{itemId: HYDROGEN_ITEM_ID, sprayed: sprayLevel > 0}],
        partialSpray: false,
        fractionator: {...rates},
    };
}

/**
 * 分馏塔组黑盒铭牌：内部简化迭代只算全组最大重氢产出 Dmax，对外恒为单输出
 * （耗氢 = Dmax、产重氢 = Dmax），环内回流不进产出统计。逐塔输入层高/喷涂取
 * 输入带格状态（堆叠传播已含集装机翻倍与转送继承）；
 * 外部补氢上限 = 各供料带容量（物理带速 × 格层高）与分拣器供料运力之和，
 * 再受注入点带余量约束；无回流口或无重氢口的塔稳态停转（该塔 R=0）。
 */
function fractionatorClusterEffect(graph, machine, specs, runs) {
    const cluster = machine.fractionatorCluster;
    const posOf = new Map();
    runs.forEach((run) => run.cells.forEach((belt, cellIndex) => posOf.set(belt.index, {runId: run.id, cellIndex})));
    const stateAt = (beltIndex) => {
        const p = posOf.get(beltIndex);
        return p ? runs[p.runId].cellStates?.[p.cellIndex] ?? null : null;
    };
    const spec = specs.get(machine.index);
    const infos = cluster.members.map((idx) => {
        const info = cluster.memberInfo[idx];
        const inputIdx = info.inputBeltIndexes.find((bi) => graph.belts.get(bi)?.downstream?.index === idx)
            ?? info.inputBeltIndexes[0] ?? null;
        const st = inputIdx != null ? stateAt(inputIdx) : null;
        const belt = inputIdx != null ? graph.belts.get(inputIdx) : null;
        let layers = st?.layers ?? 1;
        let sprayLevel = st?.sprayLevel ?? 0;
        let makeupCap = 0;
        let feedWeighted = 0;
        for (const bi of info.inputBeltIndexes) {
            const b = graph.belts.get(bi);
            if (!b || b.fractionatorInternal) continue;
            const capB = beltPhysicalSpeed(b.level) * (stateAt(bi)?.layers ?? 1);
            makeupCap += capB;
            feedWeighted += capB * (stateAt(bi)?.layers ?? 1);
        }
        const feedLayers = makeupCap > 0 ? feedWeighted / makeupCap : layers;
        // 分拣器供料（注册在簇根上）：补量上限按分拣器运力计，层高回落到取料格状态
        if (idx === machine.index) {
            const rootInputs = spec?.inputs.get(HYDROGEN_ITEM_ID);
            for (const point of rootInputs?.points || []) {
                makeupCap += point.capacity;
                const pst = runs[point.runId]?.cellStates?.[point.cellIndex];
                feedWeighted += point.capacity * (pst?.layers ?? 1);
                if (inputIdx == null) {
                    layers = pst?.layers ?? layers;
                    sprayLevel = pst?.sprayLevel ?? sprayLevel;
                }
            }
            makeupCap += rootInputs?.directCapacity || 0;
        }
        const hasProductPort = info.productBeltIndexes.length > 0
            || (idx === machine.index && ((spec?.outputs.get(DEUTERIUM_ITEM_ID)?.points?.length || 0) > 0
                || (spec?.outputs.get(DEUTERIUM_ITEM_ID)?.directCapacity || 0) > 0));
        return {
            index: idx,
            layers,
            feedLayers,
            feedWeighted,
            whiteCap: 0,
            physInput: belt ? beltPhysicalSpeed(belt.level) : 1800,
            sprayLevel,
            p: 0.01 * (1 + launchAccMilli(sprayLevel)),
            beltCap: belt ? beltPhysicalSpeed(belt.level) * layers : 1800 * layers,
            makeupCap,
            blocked: info.returnBeltIndexes.length === 0 || !hasProductPort,
        };
    });
    // 白抓/普通分拣器向簇内回流带补氢：落点在内部链上任意带时，下游塔得补氢上限
    // （源带在簇外才计补量；源带在簇内属内部搬运，只按恢复层高计、不重复计补量）。
    // 落点塔由沿带链下游走到塔确定（落点不必是末端输入带）。
    for (const ins of graph.inserters.values()) {
        if (ins.invalid || ins.from?.kind !== 'belt' || ins.to?.kind !== 'belt') continue;
        const toBelt = graph.belts.get(ins.to.index);
        if (!toBelt?.fractionatorInternal) continue;
        let cursor = toBelt;
        let targetIdx = null;
        const seenB = new Set();
        while (cursor && !seenB.has(cursor.index)) {
            seenB.add(cursor.index);
            const down = cursor.downstream;
            if (down?.kind === 'machine') {
                targetIdx = down.index;
                break;
            }
            if (down?.kind !== 'belt') break;
            cursor = graph.belts.get(down.index);
        }
        const target = infos.find((t) => t.index === targetIdx);
        if (!target) continue;
        const sourceBelt = graph.belts.get(ins.from.index);
        if (sourceBelt?.fractionatorInternal) continue;
        const sourceLayers = stateAt(ins.from.index)?.layers ?? 1;
        const sourceCap = sourceBelt ? beltPhysicalSpeed(sourceBelt.level) * sourceLayers : 0;
        // 白抓插放是往现有货载上顶格（不新增货载，直到缺口填满才开新摞），
        // 补量单独记账、混合时按「先填缺口、余量开新摞」处理，与直供带分开
        target.whiteCap += Math.min(ins.capacityPerMinute || 0, sourceCap);
    }
    // 带↔带并带直入回流链（无分拣器）：供带尾指向链上带时，其运力计入沿链
    // 下游塔的补氢上限（与直供带同口径，按供带格层高成摞）
    for (const belt of graph.belts.values()) {
        if (belt.fractionatorInternal) continue;
        if (belt.downstream?.kind !== 'belt') continue;
        const targetBelt = graph.belts.get(belt.downstream.index);
        if (!targetBelt?.fractionatorInternal) continue;
        let cursor = targetBelt;
        let targetIdx = null;
        const seenB = new Set();
        while (cursor && !seenB.has(cursor.index)) {
            seenB.add(cursor.index);
            const down = cursor.downstream;
            if (down?.kind === 'machine') {
                targetIdx = down.index;
                break;
            }
            if (down?.kind !== 'belt') break;
            cursor = graph.belts.get(down.index);
        }
        const target = infos.find((t) => t.index === targetIdx);
        if (!target) continue;
        const layers = stateAt(belt.index)?.layers ?? 1;
        const capB = beltPhysicalSpeed(belt.level) * layers;
        target.makeupCap += capB;
        target.feedWeighted += capB * layers;
    }
    for (const t of infos) {
        if (t.makeupCap > 0) t.feedLayers = t.feedWeighted / t.makeupCap;
    }
    const posByTower = new Map(infos.map((t, i) => [t.index, i]));
    // 逐边恢复标记：集装机在回流链上（graph.pilers 贴靠链上带）或白抓落点在链上
    const edgeRestore = cluster.edges.map((e) => {
        const chainSet = new Set(e.chain || []);
        for (const piler of graph.pilers.values()) {
            if (chainSet.has(piler.attachedBelt)) return true;
        }
        for (const ins of graph.inserters.values()) {
            if (!ins.invalid && ins.to?.kind === 'belt' && chainSet.has(ins.to.index)) return true;
        }
        return false;
    });
    const layersArr = infos.map((t) => t.layers);
    let R = infos.map((t) => (t.blocked ? 0 : Math.min(1800 * t.layers, t.beltCap)));
    let ret = R.map((r, i) => r * (1 - infos[i].p));
    // 高斯-塞德尔扫掠顺序：从有外部补氢的塔出发沿喂入边传播（Jacobi 同步更新在
    // ceil() 层高下会出现双周期振荡：28 塔环实测层高 4/2 交替假象）
    const sweepOrder = [];
    {
        const seenT = new Set();
        const queue = infos.filter((t) => t.makeupCap > 0).map((t) => t.index);
        while (queue.length > 0) {
            const idx = queue.shift();
            if (seenT.has(idx)) continue;
            seenT.add(idx);
            sweepOrder.push(posByTower.get(idx));
            for (const e of cluster.edges) {
                if (e.from === idx && !seenT.has(e.to)) queue.push(e.to);
            }
        }
        for (let i = 0; i < infos.length; i++) {
            if (!seenT.has(infos[i].index)) sweepOrder.push(i);
        }
    }
    const wUseArr = infos.map(() => 0);
    const totalMakeupCap = infos.reduce((a, t) => a + t.makeupCap + (t.whiteCap || 0), 0);
    if (totalMakeupCap <= 0) {
        // 无任何外部补氢源：环内守恒 ΣR=(1−p)ΣR 只许零解（有限步衰减残留不是稳态）
        R = infos.map(() => 0);
        ret = R.slice();
    }
    for (let iter = 0; totalMakeupCap > 0 && iter < 500; iter++) {
        let changed = 0;
        for (const i of sweepOrder) {
            const t = infos[i];
            if (t.blocked) {
                changed = Math.max(changed, Math.abs(R[i]));
                R[i] = 0;
                ret[i] = 0;
                continue;
            }
            let retIn = 0;
            let retCargosIn = 0;
            cluster.edges.forEach((e, ei) => {
                if (e.to !== t.index) return;
                const from = posByTower.get(e.from);
                if (from === undefined) return;
                const sOut = edgeRestore[ei]
                    ? 4
                    : Math.max(1, Math.min(4, Math.ceil(layersArr[from] - 0.1)));
                retIn += ret[from];
                retCargosIn += sOut > 0 ? ret[from] / sOut : 0;
            });
            // 白抓补量优先（填现有货载缺口、不增货载），余量开新摞；直供带按其层高成摞混入。
            // 层高弛豫 0.5：注入塔混合与 cap 互为因果，直接迭代会双周期振荡。
            const physIn = t.physInput || 1800;
            const capNow = Math.min(1800 * layersArr[i], physIn * layersArr[i]);
            const headroomNow = Math.max(0, physIn * layersArr[i] - retIn);
            const wUse = Math.max(0, Math.min(t.whiteCap || 0, capNow - retIn, headroomNow));
            wUseArr[i] = wUse;
            const dUse = Math.max(0, Math.min(t.makeupCap, capNow - retIn - wUse, headroomNow - wUse));
            const capped = Math.min(capNow, retIn + wUse + dUse);
            const deficit = Math.max(0, retCargosIn * 4 - retIn);
            const overflow = Math.max(0, wUse - deficit);
            const totItems = retIn + wUse + dUse;
            const totCargos = retCargosIn + overflow / 4 + (dUse > 0 && t.feedLayers > 0 ? dUse / t.feedLayers : 0);
            const sNew = totItems > 0 && totCargos > 0 ? totItems / totCargos : layersArr[i];
            const sClamped = Math.max(1, Math.min(4, layersArr[i] + 0.5 * (sNew - layersArr[i])));
            changed = Math.max(changed, Math.abs(capped - R[i]), Math.abs(sClamped - layersArr[i]) * 1800);
            R[i] = capped;
            layersArr[i] = sClamped;
            ret[i] = capped * (1 - t.p);
        }
        if (changed < 1e-7) break;
    }
    // 簇内回流带理论流量（预览货物动画用）：链上每带 = 上游塔回流量，
    // 外部补氢落点之后的带再叠加该塔白抓补量；analyze 按簇执行率缩放后写入诊断
    cluster.edges.forEach((e, ei) => {
        const from = posByTower.get(e.from);
        const to = posByTower.get(e.to);
        if (from === undefined || to === undefined) return;
        const sOut = edgeRestore[ei]
            ? 4
            : Math.max(1, Math.min(4, Math.ceil(layersArr[from] - 0.1)));
        const dropPositions = [];
        for (const ins of graph.inserters.values()) {
            if (ins.invalid || ins.from?.kind !== 'belt' || ins.to?.kind !== 'belt') continue;
            const srcBelt = graph.belts.get(ins.from.index);
            if (srcBelt?.fractionatorInternal) continue;
            const dp = (e.chain || []).indexOf(ins.to.index);
            if (dp >= 0) dropPositions.push(dp);
        }
        (e.chain || []).forEach((bi, idx2) => {
            const b = graph.belts.get(bi);
            if (!b) return;
            let f = ret[from];
            if (dropPositions.some((dp) => idx2 >= dp)) f += wUseArr[to] || 0;
            b.theoreticalFlow = Math.max(b.theoreticalFlow || 0, f);
            b.theoreticalLayers = Math.max(b.theoreticalLayers || 0, sOut);
        });
    });
    const Dmax = infos.reduce((sum, t, i) => sum + t.p * R[i], 0);
    const sumR = R.reduce((a, r) => a + r, 0);
    const sAvg = sumR > 0 ? infos.reduce((a, t, i) => a + R[i] * layersArr[i], 0) / sumR : 1;
    const maxSpray = infos.reduce((a, t) => Math.max(a, t.sprayLevel), 0);
    // 簇功率 = 逐塔之和（每塔以其尝试率 R_i 计缓冲件数 R_i/60）
    const powerKwFull = Dmax > 0
        ? infos.reduce((sum, t, i) => sum
            + 720 * FRACTIONATOR_POWER_RATIO[LAUNCH_INC_ABILITY[t.sprayLevel]]
                * (1 + Math.max(0, R[i] / 60 - 30) / 20), 0)
        : FRACTIONATOR_IDLE_KW;
    const fullInputs = new Map();
    const fullOutputs = new Map();
    if (Dmax > 0) {
        fullInputs.set(HYDROGEN_ITEM_ID, Dmax);
        fullOutputs.set(DEUTERIUM_ITEM_ID, Dmax);
    }
    const allSprayed = infos.length > 0 && infos.every((t) => t.sprayLevel > 0);
    return {
        fullInputs,
        fullOutputs,
        sprayEffected: allSprayed && Dmax > 0,
        inputSpray: [{itemId: HYDROGEN_ITEM_ID, sprayed: allSprayed}],
        partialSpray: false,
        fractionator: {
            cluster: true,
            groupId: cluster.groupId,
            Dmax,
            towers: infos.map((t, i) => ({index: t.index, R: R[i], D: t.p * R[i], s: layersArr[i], p: t.p})),
            layers: sAvg,
            sprayLevel: maxSpray,
            prob: sumR > 0 ? Dmax / sumR : 0,
            throughputPerMinute: sumR,
            deuteriumPerMinute: Dmax,
            returnedPerMinute: 0,
            netHydrogenPerMinute: Dmax,
            powerKwFull,
        },
    };
}

/**
 * 机器全负荷速率与喷涂效果；sprayed 依据输入端口所在带格的喷涂状态。
 */
function prepareMachineRates(graph, specs, sprayInfo, runs) {
    const effects = new Map();
    for (const machine of graph.machines.values()) {
        if (machine.fractionatorCluster) {
            effects.set(machine.index, fractionatorClusterEffect(graph, machine, specs, runs));
            continue;
        }
        if (machine.fractionator) {
            effects.set(machine.index, fractionatorEffect(graph, machine, specs, runs));
            continue;
        }
        const spec = specs.get(machine.index) || {inputs: new Map(), outputs: new Map()};
        let sprayed = machine.baseInputs.length > 0;
        const inputSpray = [];
        for (const entry of machine.baseInputs) {
            const port = spec.inputs.get(entry.itemId);
            let entrySprayed = !!port && port.points.length > 0;
            if (entrySprayed) {
                for (const point of port.points) {
                    const state = runs[point.runId]?.cellStates[point.cellIndex];
                    if (!state || state.sprayLevel <= 0) {
                        entrySprayed = false;
                        break;
                    }
                }
            }
            inputSpray.push({itemId: entry.itemId, sprayed: entrySprayed});
            if (!entrySprayed) sprayed = false;
        }

        const mode = machine.productionMode;
        let speedMultiplier = 1;
        let productMultiplier = 1;
        let effectApplied = false;
        // 原料全部被喷涂才有增产等级（游戏取所有原料增产等级的最小值）；
        // 模式只有加速/额外产出两种，没有“未启用”
        if (sprayed && sprayInfo.level > 0 && !machine.upload) {
            const effect = PROLIFERATOR_EFFECTS[sprayInfo.level];
            if (mode === PRODUCTION_MODE.SPEED) {
                speedMultiplier = effect.speed;
            } else {
                productMultiplier = effect.product;
            }
            effectApplied = true;
        }

        // 发射器：喷涂加速走 Cargo.accTableMilli（与通用增产剂速度乘区不同，等级 3 为 1.75 而非 2.0）
        if (machine.launcher && sprayed && sprayInfo.level > 0) {
            speedMultiplier = 1 + launchAccMilli(sprayInfo.level);
            effectApplied = true;
        }

        // 加速模式每分钟完成更多次配方：原料与产出同比放大；增产模式只放大产出
        const fullInputs = new Map();
        const fullOutputs = new Map();
        for (const entry of machine.baseInputs) {
            const rate = entry.perCraft * machine.craftsPerMinute * speedMultiplier;
            if (rate > 0) fullInputs.set(entry.itemId, (fullInputs.get(entry.itemId) || 0) + rate);
        }
        for (const entry of machine.baseOutputs) {
            const rate = entry.perCraft * machine.craftsPerMinute * speedMultiplier * productMultiplier;
            if (rate > 0) fullOutputs.set(entry.itemId, (fullOutputs.get(entry.itemId) || 0) + rate);
        }
        const partialSpray = !!machine.upload
            && inputSpray.some((e) => e.sprayed) && inputSpray.some((e) => !e.sprayed);
        effects.set(machine.index, {fullInputs, fullOutputs, sprayEffected: effectApplied, inputSpray, partialSpray});
    }
    return effects;
}

/**
 * 机器依赖环：输出带链 → 同带链上的输入机器。塔/仓是边界，不在此连边。
 * 机器↔机器直连分拣器是直接的依赖边（源机器 → 目标机器）。
 *
 * @param {Object} graph
 * @param {Array<{inserterIndex: number, from: number, to: number}>} machineLinks
 */
function detectMachineCycles(graph, machineLinks = []) {
    const componentOf = buildBeltComponents(graph);
    const producers = new Map();
    const consumers = new Map();
    const add = (map, component, machineIndex) => {
        if (component === undefined) return;
        // 黑盒折叠后簇内非根塔已删出 machines：其内部边不参与依赖环判定
        if (!graph.machines.has(machineIndex)) return;
        if (!map.has(component)) map.set(component, new Set());
        map.get(component).add(machineIndex);
    };
    for (const ins of graph.inserters.values()) {
        if (ins.invalid) continue;
        if (ins.from.kind === 'belt' && ins.to.kind === 'machine') {
            add(consumers, componentOf.get(ins.from.index), ins.to.index);
        } else if (ins.from.kind === 'machine' && ins.to.kind === 'belt') {
            add(producers, componentOf.get(ins.to.index), ins.from.index);
        }
    }
    for (const belt of graph.belts.values()) {
        const component = componentOf.get(belt.index);
        if (belt.headSource?.kind === 'machine') add(producers, component, belt.headSource.index);
        if (belt.downstream?.kind === 'machine') add(consumers, component, belt.downstream.index);
    }

    // 经分馏塔的环是氢循环流的正常形态（未反应氢在塔阵列内循环），由迭代求解收敛到
    // 循环稳态，不整图拒绝；纯机器环（如分拣器直连成环）仍按不支持处理。
    const cycleTowers = new Set();
    const isFractionator = (index) => !!graph.machines.get(index)?.fractionator;

    const edges = new Map();
    for (const [component, producerSet] of producers) {
        const consumerSet = consumers.get(component);
        if (!consumerSet) continue;
        for (const producer of producerSet) {
            for (const consumer of consumerSet) {
                if (producer === consumer) {
                    if (isFractionator(producer)) {
                        cycleTowers.add(producer);
                        continue;
                    }
                    throw new AnalysisError(
                        ANALYSIS_ERROR.UNSUPPORTED_FLOW,
                        `机器 ${producer} 的输出又回到自身输入（依赖环）`,
                        {machineIndex: producer},
                    );
                }
                if (!edges.has(producer)) edges.set(producer, new Set());
                edges.get(producer).add(consumer);
            }
        }
    }
    for (const link of machineLinks) {
        if (link.from === link.to) {
            if (isFractionator(link.from)) {
                cycleTowers.add(link.from);
                continue;
            }
            throw new AnalysisError(
                ANALYSIS_ERROR.UNSUPPORTED_FLOW,
                `机器 ${link.from} 经分拣器 ${link.inserterIndex} 直连自身（依赖环）`,
                {machineIndex: link.from},
            );
        }
        if (!edges.has(link.from)) edges.set(link.from, new Set());
        edges.get(link.from).add(link.to);
    }

    const color = new Map();
    const stack = [];
    const visit = (node) => {
        color.set(node, 1);
        stack.push(node);
        for (const next of edges.get(node) || []) {
            if (color.get(next) === 1) {
                const cycle = stack.slice(stack.indexOf(next));
                if (cycle.some((index) => isFractionator(index))) {
                    for (const index of cycle) {
                        if (isFractionator(index)) cycleTowers.add(index);
                    }
                    continue;
                }
                throw new AnalysisError(
                    ANALYSIS_ERROR.UNSUPPORTED_FLOW,
                    `机器依赖存在环：${node} → ${next}`,
                    {machines: [node, next]},
                );
            }
            if (!color.get(next)) visit(next);
        }
        stack.pop();
        color.set(node, 2);
    };
    for (const machine of graph.machines.keys()) {
        if (!color.get(machine)) visit(machine);
    }

    // 经分馏塔成环是黑盒预期模型（簇内环已折叠消化、簇外经塔环由迭代求解），不再警告
}

function buildBeltComponents(graph) {
    const parent = new Map();
    const find = (x) => {
        let root = x;
        while (parent.get(root) !== root) root = parent.get(root);
        let cursor = x;
        while (parent.get(cursor) !== root) {
            const next = parent.get(cursor);
            parent.set(cursor, root);
            cursor = next;
        }
        return root;
    };
    for (const belt of graph.belts.values()) parent.set(belt.index, belt.index);
    for (const belt of graph.belts.values()) {
        if (belt.nextBeltIndex !== null && parent.has(belt.nextBeltIndex)) {
            const a = find(belt.index);
            const b = find(belt.nextBeltIndex);
            if (a !== b) parent.set(b, a);
        }
    }
    const componentOf = new Map();
    for (const belt of graph.belts.values()) componentOf.set(belt.index, find(belt.index));
    return componentOf;
}

// ---------------------------------------------------------------------------
// run 事件
// ---------------------------------------------------------------------------

function buildRunEvents(graph, beltItems, runOfBelt, runs, specs, effects, intakes = [], machineLinks = []) {
    const removals = runs.map((run) => run.cells.map(() => []));
    const insertions = runs.map((run) => run.cells.map(() => []));
    const directInputs = new Map();
    const directOutputs = new Map();
    const sprayerSinks = new Map();

    /** 带↔带转送的**推力**边（供预览堵塞模式逐件搬运；与 buildRuns 的 merge 边无关） */
    const transferLinks = [];
    const push = (target, belt, event) => {
        const position = runOfBelt.get(belt.index);
        if (!position) return null;
        const pushed = {
            ...event,
            runId: position.runId,
            cellIndex: position.cellIndex,
        };
        target[position.runId][position.cellIndex].push(pushed);
        return pushed;
    };

    // 机器端口（按带格聚合多个分拣器臂）
    for (const [machineIndex, spec] of specs) {
        for (const [itemId, entry] of spec.inputs) {
            for (const point of entry.points) {
                const list = removals[point.runId][point.cellIndex];
                let event = list.find((candidate) => candidate.kind === 'machine-input' &&
                    candidate.machineIndex === machineIndex && candidate.itemId === itemId);
                if (!event) {
                    event = {
                        kind: 'machine-input', machineIndex, itemId, capacity: 0, inserterIndexes: [],
                        runId: point.runId, cellIndex: point.cellIndex,
                    };
                    list.push(event);
                }
                event.capacity += point.capacity;
                event.inserterIndexes.push(point.inserterIndex);
            }
            if (entry.directCapacity > 0 && !directInputs.has(machineIndex)) {
                directInputs.set(machineIndex, new Map());
            }
            if (entry.directCapacity > 0) {
                directInputs.get(machineIndex).set(itemId, {
                    capacity: entry.directCapacity,
                    links: entry.directLinks,
                });
            }
        }
        for (const [itemId, entry] of spec.outputs) {
            for (const point of entry.points) {
                const list = insertions[point.runId][point.cellIndex];
                let event = list.find((candidate) => candidate.kind === 'machine-output' &&
                    candidate.machineIndex === machineIndex && candidate.itemId === itemId);
                if (!event) {
                    event = {
                        kind: 'machine-output', machineIndex, itemId, capacity: 0, inserterIndexes: [],
                        runId: point.runId, cellIndex: point.cellIndex,
                    };
                    list.push(event);
                }
                event.capacity += point.capacity;
                event.inserterIndexes.push(point.inserterIndex);
            }
            if (entry.directCapacity > 0) {
                if (!directOutputs.has(machineIndex)) directOutputs.set(machineIndex, new Map());
                directOutputs.get(machineIndex).set(itemId, {
                    capacity: entry.directCapacity,
                    links: entry.directLinks,
                });
            }
        }
    }

    // 带 ↔ 塔/仓/喷涂机（非机器端）
    for (const ins of graph.inserters.values()) {
        if (ins.invalid) continue;
        const fromBelt = ins.from.kind === 'belt' ? graph.belts.get(ins.from.index) : null;
        const toBelt = ins.to.kind === 'belt' ? graph.belts.get(ins.to.index) : null;
        const itemFromBelt = (belt) => (belt ? beltItems.get(belt.index) || 0 : 0);
        if (fromBelt && toBelt && toBelt.fractionatorInternal) {
            // 外部源 → 簇内回流带：补氢在源带取货点计入黑盒接收（目标带不建插入事件，
            // 簇内搬运不进带流账本）；源带本身在簇内时整条跳过（内部循环不重复计补量）
            if (!fromBelt.fractionatorInternal && toBelt.fractionatorClusterRoot != null) {
                const itemId = ins.filterId || itemFromBelt(fromBelt);
                const pushedRemoval = push(removals, fromBelt, {
                    kind: 'machine-input',
                    machineIndex: toBelt.fractionatorClusterRoot,
                    itemId,
                    capacity: ins.capacityPerMinute,
                    inserterIndexes: [ins.index],
                });
                const targetPos = runOfBelt.get(toBelt.index);
                if (pushedRemoval && targetPos) {
                    transferLinks.push({
                        inserterIndex: ins.index,
                        capacity: ins.capacityPerMinute,
                        itemId,
                        fromRunId: pushedRemoval.runId,
                        fromCellIndex: pushedRemoval.cellIndex,
                        toRunId: targetPos.runId,
                        toCellIndex: targetPos.cellIndex,
                    });
                }
            }
        } else if (fromBelt && toBelt && !toBelt.fractionatorInternal) {
            // 带↔带分拣器：目标带若以该带为首格，走 transfer 头流量；
            // 否则退回目标端补料事件（非首格转送）。
            const itemId = ins.filterId || itemFromBelt(fromBelt);
            const targetPos = runOfBelt.get(toBelt.index);
            const targetRun = targetPos ? runs[targetPos.runId] : null;
            const headTransfer = targetPos?.cellIndex === 0 && targetRun?.transferHeadEdges.some(
                (edge) => edge.inserterIndex === ins.index);
            const pushedRemoval = push(removals, fromBelt, {
                kind: 'sink-transfer',
                itemId,
                capacity: ins.capacityPerMinute,
                inserterIndexes: [ins.index],
                transferTargetRunId: headTransfer ? targetPos.runId : undefined,
            });
            if (!headTransfer) {
                push(insertions, toBelt, {
                    kind: 'external-source',
                    sourceKind: 'transfer',
                    itemId,
                    capacity: ins.capacityPerMinute,
                    inserterIndexes: [ins.index],
                });
            }
            // 带↔带转送的**推力**边：分拣器按自己的运力从源带抓货、塞进目标带。
            // 目标带满了就抓不动（回压）——预览的堵塞模式按这条边逐件搬运，
            // 不能用「按需求分配到的流量」当注入速率，那样分带永远不会堵。
            if (pushedRemoval && targetPos) {
                transferLinks.push({
                    inserterIndex: ins.index,
                    capacity: ins.capacityPerMinute,
                    itemId,
                    fromRunId: pushedRemoval.runId,
                    fromCellIndex: pushedRemoval.cellIndex,
                    toRunId: targetPos.runId,
                    toCellIndex: targetPos.cellIndex,
                });
            }
        } else if (fromBelt && (ins.to.kind === 'station' || ins.to.kind === 'storage')) {
            push(removals, fromBelt, {
                kind: ins.to.kind === 'station' ? 'sink-station' : 'sink-storage',
                index: ins.to.index,
                itemId: ins.filterId || itemFromBelt(fromBelt),
                capacity: ins.capacityPerMinute,
                inserterIndexes: [ins.index],
            });
        } else if (toBelt && (ins.from.kind === 'station' || ins.from.kind === 'storage')) {
            push(insertions, toBelt, {
                kind: 'external-source',
                sourceKind: ins.from.kind,
                index: ins.from.index,
                itemId: ins.filterId || itemFromBelt(toBelt),
                capacity: ins.capacityPerMinute,
                inserterIndexes: [ins.index],
            });
        } else if (fromBelt && ins.to.kind === 'sprayer') {
            const pushed = push(removals, fromBelt, {
                kind: 'sink-sprayer',
                index: ins.to.index,
                itemId: ins.filterId || itemFromBelt(fromBelt),
                // 分拣器额定容量只是初值；有效喷涂机的容量每轮按实际消耗重算（见 runPass）
                capacity: ins.capacityPerMinute,
                inserterIndexes: [ins.index],
            });
            if (pushed) sprayerSinks.set(ins.to.index, pushed);
        }
    }

    // 喷涂机从供料带格直接取增产剂（游戏里的实际接法，不经分拣器）；
    // 分拣器供料的有效喷涂机沿用上面已建的事件，只把事件挂到取货点上。
    for (const intake of intakes) {
        if (!intake.feed) {
            intake.event = sprayerSinks.get(intake.sprayerIndex) || null;
            continue;
        }
        intake.event = push(removals, runs[intake.feed.runId].cells[intake.feed.cellIndex], {
            kind: 'sink-sprayer',
            index: intake.sprayerIndex,
            itemId: intake.itemId || runs[intake.feed.runId].itemId || 0,
            capacity: 0,
            inserterIndexes: [],
        });
    }

    // 直连：机器 → 带（头）/ 带 → 机器（尾）
    for (const belt of graph.belts.values()) {
        // 分馏塔簇内部回流带：黑盒折叠后不建事件（带仍在 run 内参与层高传播，流量为 0）
        if (belt.fractionatorInternal) continue;
        const position = runOfBelt.get(belt.index);
        if (!position) continue;
        const run = runs[position.runId];
        const isHead = position.cellIndex === 0;
        const isTail = position.cellIndex === run.cells.length - 1;
        if (isHead && belt.headSource?.kind === 'machine') {
            const machine = graph.machines.get(belt.headSource.index);
            if (machine) {
                // 黑盒簇多正面口：每条出带只放该塔份额（全簇产出池否则被先处理的那条带吃光、其余出带画空）
                let outCapacity = Infinity;
                if (machine.fractionatorCluster) {
                    const tw = effects.get(machine.index)?.fractionator?.towers?.find((t) =>
                        (machine.fractionatorCluster.memberInfo[t.index]?.productBeltIndexes || []).includes(belt.index));
                    if (tw) outCapacity = tw.D;
                }
                push(insertions, belt, {
                    kind: 'machine-output',
                    machineIndex: machine.index,
                    itemId: beltItems.get(belt.index) || 0,
                    capacity: outCapacity,
                    inserterIndexes: [],
                });
            }
        }
        if (isTail && belt.downstream?.kind === 'machine') {
            const machine = graph.machines.get(belt.downstream.index);
            if (machine) {
                push(removals, belt, {
                    kind: 'machine-input',
                    machineIndex: machine.index,
                    itemId: beltItems.get(belt.index) || 0,
                    capacity: Infinity,
                    inserterIndexes: [],
                });
            }
        }
        // 带并入分馏塔簇内回流链（无分拣器直入，供带可为链 run 首格或独立尾格）：
        // 链上流量在逻辑上汇入簇根的净氢输入（与白抓补氢落点同记账，
        // 见 fractionatorClusterEffect 补量）
        if (belt.downstream?.kind === 'belt') {
            const targetBelt = graph.belts.get(belt.downstream.index);
            if (targetBelt?.fractionatorInternal && targetBelt.fractionatorClusterRoot != null) {
                push(removals, belt, {
                    kind: 'machine-input',
                    machineIndex: targetBelt.fractionatorClusterRoot,
                    itemId: beltItems.get(belt.index) || 0,
                    capacity: Infinity,
                    inserterIndexes: [],
                });
            }
        }
    }

    assignEventFullDemand(removals, effects, 'fullInputs');
    assignEventFullDemand(insertions, effects, 'fullOutputs');
    assignLinkFullDemand(machineLinks, effects);

    const sortEvents = (list) => list.sort((a, b) =>
        (a.inserterIndexes[0] ?? 0) - (b.inserterIndexes[0] ?? 0));
    removals.forEach((run) => run.forEach(sortEvents));
    insertions.forEach((run) => run.forEach(sortEvents));
    // 分流器：入带按每个出带口各建一个 sink-splitter 取料事件（无运力上限，份额按出带需求在公平分配时定；
    // 优先口 priority 由图解析层按槽位标记给出，分配时先行填充，见 applyFairShares）
    for (const sp of graph.splitters?.values() || []) {
        for (const inPort of sp.inPorts) {
            const inBelt = graph.belts.get(inPort.beltIndex);
            if (!inBelt) continue;
            for (const outPort of sp.outPorts) {
                const targetPos = runOfBelt.get(outPort.beltIndex);
                if (!targetPos || targetPos.cellIndex !== 0) continue;
                push(removals, inBelt, {
                    kind: 'sink-splitter',
                    itemId: beltItems.get(inPort.beltIndex) || 0,
                    capacity: Infinity,
                    inserterIndexes: [`${sp.index}:${outPort.beltIndex}`],
                    transferTargetRunId: targetPos.runId,
                    priority: !!outPort.priority,
                });
            }
        }
    }
    // 格内取料顺序：分流器优先口排到最前（信号量归属 consumeExternal 按此序扣段，
    // 与并带直行支路先扣一致）；其余事件相对序不变（稳定排序）
    for (const run of removals) {
        for (const cell of run) {
            cell.sort((a, b) => (b.priority ? 1 : 0) - (a.priority ? 1 : 0));
        }
    }

    return {removals, insertions, directInputs, directOutputs, machineLinks, transferLinks};
}

/**
 * 机器↔机器直连的份额权重与“满负荷需求”：源满产出按运力分摊到它的各去向、
 * 目标满需求按运力分摊到它的各来源，取两侧较小者。单源单目标时就是
 * min(源满产出, 目标满需求)；满负荷需求超过分拣器运力即静态瓶颈（口径同
 * assignEventFullDemand）。
 */
function assignLinkFullDemand(machineLinks, effects) {
    const outTotal = new Map();
    const inTotal = new Map();
    for (const link of machineLinks) {
        const outKey = `${link.from}|${link.itemId}`;
        const inKey = `${link.to}|${link.itemId}`;
        outTotal.set(outKey, (outTotal.get(outKey) || 0) + link.capacity);
        inTotal.set(inKey, (inTotal.get(inKey) || 0) + link.capacity);
    }
    for (const link of machineLinks) {
        const produced = effects.get(link.from)?.fullOutputs.get(link.itemId) || 0;
        const wanted = effects.get(link.to)?.fullInputs.get(link.itemId) || 0;
        link.weight = Math.min(
            produced * (link.capacity / (outTotal.get(`${link.from}|${link.itemId}`) || 1)),
            wanted * (link.capacity / (inTotal.get(`${link.to}|${link.itemId}`) || 1)),
        );
        link.fullDemand = link.weight;
    }
}

/**
 * 目标机器“不算本物品”时上一轮达到的执行率：其它输入的获得率与输出的插入率的最小值。
 *
 * 直连的目标侧需求用它缩放，而不是“当前执行率 × 满负荷需求”——那会自我实现：
 * 目标因缺本物品而降速后需求跟着缩，来源被回压，再也回不到满速。
 * 本物品是目标的瓶颈（其它约束允许更高）就放开了要；别的物品才是瓶颈才回压来源。
 *
 * @param {number} machineIndex
 * @param {number} itemId
 * @param {Map} effects
 * @param {Object|null} previous 上一轮 runPass 结果（received/inserted）；首轮按满需求
 * @returns {number} 0..1
 */
function wantedRate(machineIndex, itemId, effects, previous) {
    if (!previous) return 1;
    const received = previous.received.get(machineIndex) || new Map();
    const inserted = previous.inserted.get(machineIndex) || new Map();
    const effect = effects.get(machineIndex);
    let rate = 1;
    for (const [other, full] of effect?.fullInputs || []) {
        if (other !== itemId && full > 0) rate = Math.min(rate, (received.get(other) || 0) / full);
    }
    for (const [other, full] of effect?.fullOutputs || []) {
        if (full > 0) rate = Math.min(rate, (inserted.get(other) || 0) / full);
    }
    return rate;
}

/**
 * 给每条机器直连定本轮的搬运上限与目标侧需求。
 *
 * 权重是满负荷份额（assignLinkFullDemand）。一个源分给多台机器、或一台机器由多个源
 * 供料时按权重平分，两侧各自再按“产出 / 权重和”“需求 / 权重和”缩放——
 * 同带流的 applyOutputShares / applyFairShares。先到先得会把共享的源锁死在先处理的一侧。
 *
 * @param {Array} machineLinks
 * @param {Map} effects
 * @param {Map} remainingOutput 各机器本轮剩余产出（未扣直连）
 * @param {Object|null} previous
 */
function applyMachineLinks(machineLinks, effects, remainingOutput, previous) {
    const outTotal = new Map();
    const inTotal = new Map();
    const demand = new Map();
    for (const link of machineLinks) {
        const outKey = `${link.from}|${link.itemId}`;
        const inKey = `${link.to}|${link.itemId}`;
        outTotal.set(outKey, (outTotal.get(outKey) || 0) + link.weight);
        inTotal.set(inKey, (inTotal.get(inKey) || 0) + link.weight);
        // 目标对该物品的直连总需求；同一目标的各来源共用一份，逐条扣减
        if (!demand.has(inKey)) {
            demand.set(inKey, (effects.get(link.to)?.fullInputs.get(link.itemId) || 0)
                * wantedRate(link.to, link.itemId, effects, previous));
        }
    }
    for (const link of machineLinks) {
        const produced = remainingOutput.get(link.from)?.get(link.itemId) || 0;
        const outShare = Math.min(1, produced / (outTotal.get(`${link.from}|${link.itemId}`) || Infinity));
        const inKey = `${link.to}|${link.itemId}`;
        const inShare = Math.min(1, demand.get(inKey) / (inTotal.get(inKey) || Infinity));
        link.limit = Math.min(link.capacity, link.weight * outShare, link.weight * inShare);
        link.demand = demand.get(inKey);
    }
}

/**
 * 记录每个机器端口事件在“机器满负荷”时需要搬运的量（按分拣器容量比例分摊）。
 * 用于识别“分拣器容量小于满负荷需求”的静态瓶颈——只在实际运行时流量会下降，
 * 但不能因此认为该分拣器不是瓶颈。
 */
function assignEventFullDemand(runEvents, effects, field) {
    const groups = new Map();
    for (const cells of runEvents) {
        for (const cell of cells) {
            for (const event of cell) {
                if (!event.machineIndex) continue;
                const key = `${event.machineIndex}|${event.itemId}`;
                if (!groups.has(key)) {
                    groups.set(key, {
                        machineIndex: event.machineIndex,
                        itemId: event.itemId,
                        events: [],
                    });
                }
                groups.get(key).events.push(event);
            }
        }
    }
    for (const group of groups.values()) {
        const fullMap = effects.get(group.machineIndex)?.[field];
        const full = fullMap ? (fullMap.get(group.itemId) || 0) : 0;
        const caps = group.events.map((event) => event.capacity);
        const infiniteIndex = caps.findIndex((capacity) => !Number.isFinite(capacity));
        if (infiniteIndex >= 0) {
            group.events.forEach((event, index) => {
                event.fullDemand = index === infiniteIndex ? full : 0;
            });
            continue;
        }
        const total = caps.reduce((sum, capacity) => sum + capacity, 0);
        group.events.forEach((event, index) => {
            event.fullDemand = total > 0 ? full * (caps[index] / total) : 0;
        });
    }
}

// ---------------------------------------------------------------------------
// 迭代求解
// ---------------------------------------------------------------------------

/**
 * 在静态带流外层做物品守恒校正（一次性绝对 caps，不迭代）：
 *  - 先在无 caps 下跑内层固定点求解（各机速率已收敛），统计 produced / consumed / 外供边界；
 *  - consumed > produced + 外供时，按缺口比例给消费机器算绝对 rate 上限；
 *    中间产物产大于耗（无出口堆积）时，同样给产出机器算压到「消耗 + 送塔/仓」的绝对上限；
 *  - 带 caps 重跑一轮内层求解收尾。caps 只算一次、绝不复利迭代——多轮只降的迭代会与
 *    内层公平份额分配相互作用滚雪球：下游被 caps 压低 → 上游「产大于耗」再触发压产出机
 *    → 下游原料再降（112.5 反物质胶囊蓝图实测：无 caps 时满产 112.5/min，迭代 12 轮后被压到 5.0/min）；
 *  - 这是 DAG 逐层传播的守恒兜底，不使用 LP。
 *  - 产大于耗一侧的 wanted 按**需求侧逆拓扑**算：沿物品依赖图从下游向
 *    上游传播目标速率 effRate = min(缺口 caps, 产出侧 caps, 首轮率)；
 *    按首轮消耗锚定会漏掉消费者自身产出侧 caps 的传导而留残差（石墨烯
 *    230↔216），按最终账迭代重算则与内层公平份额预算（预算=实际供给、
 *    权重含速率）耦合产生 >1 增益衰减螺旋（胶囊图实测逐轮收紧 112.5→21）。
 *    caps 与权重都只由首轮账一次算定。
 * @param {Array} order
 * @param {Array} runs
 * @param {Object} events
 * @param {Map} effects
 * @param {Object} graph
 * @param {Array} intakes 有效喷涂机取货点
 * @returns {Object} flow
 */
function solveWithConservation(order, runs, events, effects, graph, intakes = []) {
    const caps = new Map();
    let flow = solveRates(order, runs, events, effects, graph, caps, intakes);
    let changed = false;
    for (const [itemId, consumed] of flow.consumed) {
        if (!(consumed > 1e-9)) continue;
        const available = (flow.produced.get(itemId) || 0) + (flow.externalSupply.get(itemId) || 0);
        if (consumed <= available + 1e-7) continue;
        const factor = Math.max(0, available / consumed);
        for (const machine of graph.machines.values()) {
            const effect = effects.get(machine.index);
            if (!(effect?.fullInputs.get(itemId) > 0)) continue;
            const next = Math.max(0, machine.rate * factor);
            const previous = caps.get(machine.index) ?? 1;
            if (next < previous - 1e-9) {
                caps.set(machine.index, next);
                changed = true;
            }
        }
    }
    // 对偶的一面：中间产物（图内有设备在消耗）产大于耗，多出来的部分没有出口——
    // 传送带末端没有建筑时货物不会消失，只会堆满后把生产者顶停。把生产者压到
    // 「内部消耗 + 送进塔/仓」的量，省下的原料才流得给别的消费者。
    // 只被内部消耗、没有被任何设备消耗的产物不在此列（那是最终产物）。
    //
    // wanted 按需求侧逆拓扑一次算定（见函数头）：沿物品依赖图从下游消费者
    // 向生产者传播目标速率 effRate = min(缺口 caps, 产出侧 caps, 首轮率)。
    // 拓扑序保证算一台机器的产出 caps 时其消费者的目标速率已定稿——按
    // 首轮消耗（或按最终账）锚定都留残差：前者漏掉消费者自身产出侧 caps
    // 的传导（石墨烯 230↔216），后者与公平份额预算（预算=实际供给）耦合
    // 产生 >1 增益衰减螺旋（逐轮按最终账收紧实测胶囊 112.5→110→…→21）。
    // 成环部分（分馏塔回流等）以初始目标速率计、至多一次传播误差。
    const machines = [...graph.machines.values()];
    const firstRates = new Map(machines.map((m) => [m.index, m.rate]));
    const effRate = new Map(machines.map((m) => [m.index, Math.min(caps.get(m.index) ?? 1, m.rate)]));
    const consumersOf = new Map();
    const downstream = new Map(machines.map((m) => [m.index, new Set()]));
    const indegree = new Map(machines.map((m) => [m.index, 0]));
    for (const m of machines) {
        for (const itemId of effects.get(m.index)?.fullInputs.keys() || []) {
            if (!consumersOf.has(itemId)) consumersOf.set(itemId, []);
            consumersOf.get(itemId).push(m.index);
        }
    }
    for (const m of machines) {
        for (const itemId of effects.get(m.index)?.fullOutputs.keys() || []) {
            for (const cIdx of consumersOf.get(itemId) || []) {
                if (cIdx === m.index || downstream.get(m.index).has(cIdx)) continue;
                downstream.get(m.index).add(cIdx);
                indegree.set(cIdx, (indegree.get(cIdx) || 0) + 1);
            }
        }
    }
    const topo = [];
    const queue = machines.filter((m) => (indegree.get(m.index) || 0) === 0).map((m) => m.index);
    while (queue.length > 0) {
        const idx = queue.shift();
        topo.push(idx);
        for (const cIdx of downstream.get(idx)) {
            indegree.set(cIdx, indegree.get(cIdx) - 1);
            if (indegree.get(cIdx) === 0) queue.push(cIdx);
        }
    }
    for (const m of machines) {
        if (!topo.includes(m.index)) topo.push(m.index);
    }
    for (const idx of [...topo].reverse()) {
        const effect = effects.get(idx);
        let cap = caps.get(idx) ?? 1;
        for (const [itemId, fullOut] of effect?.fullOutputs || []) {
            if (!(fullOut > 0)) continue;
            const produced0 = flow.produced.get(itemId) || 0;
            if (!(produced0 > 1e-9)) continue;
            const consumers = consumersOf.get(itemId) || [];
            if (consumers.length === 0) continue;
            const shipped = (flow.stationIn.get(itemId) || 0) + (flow.storageIn.get(itemId) || 0);
            let demanded = 0;
            for (const cIdx of consumers) {
                const full = effects.get(cIdx)?.fullInputs.get(itemId) || 0;
                if (full > 0) demanded += full * (effRate.get(cIdx) || 0);
            }
            const wanted = Math.min(produced0, demanded + shipped);
            if (wanted <= 1e-9 || produced0 <= wanted + 1e-7) continue;
            const next = (firstRates.get(idx) || 0) * (wanted / produced0);
            if (next < cap - 1e-12) cap = next;
        }
        if (cap < (caps.get(idx) ?? 1) - 1e-12) {
            caps.set(idx, cap);
            changed = true;
        }
        effRate.set(idx, Math.min(cap, firstRates.get(idx) || 0));
    }
    if (changed) {
        // 最终求解：初始速率与硬上限用守恒 caps（缺口 + 需求侧产出），公平
        // 份额权重用逆拓扑目标速率 effRate（与 wanted 同口径）。按 caps=1
        // 计权时内层限流消费者虚高权重、预算份额 <1，会把 capBound 消费者
        // 压到需求之下（胶囊图实测掉到 104.17/min）。无 caps 机器以 effRate
        // 计权但不设硬上限——其软限流值作初始速率会收敛到更低不动点
        // （研究站链实测：限流组装机 2/3→0.5333、聚合机 1.0→0.8）；转送/
        // 分流权重另按目标机 effRate 缩放（见 applyFairShares），否则转送
        // 会在源带份额分配中反超目标机。权重在最终求解内固定，不随供给回授。
        flow = solveRates(order, runs, events, effects, graph, caps, intakes, effRate);
    }

    // 带格流量不能超过该物品的系统可用量（内部产出 + 外部边界供料）。
    // 转送目标带/外部头带在求解时可能按容量补料，这里钳住展示与优化用的带流量。
    const availableByItem = new Map();
    for (const [itemId, produced] of flow.produced) {
        availableByItem.set(itemId, (availableByItem.get(itemId) || 0) + produced);
    }
    for (const [itemId, supplied] of flow.externalSupply) {
        availableByItem.set(itemId, (availableByItem.get(itemId) || 0) + supplied);
    }
    for (const cell of flow.beltUsage) {
        const available = availableByItem.get(cell.itemId) || 0;
        if (cell.flow > available + 1e-9) {
            cell.flow = available;
            cell.utilization = cell.capacity > 0 ? available / cell.capacity : 0;
        }
    }
    return flow;
}

function solveRates(order, runs, events, effects, graph, rateCaps = null, intakes = [], weightCaps = null) {
    const machines = [...graph.machines.values()];
    for (const machine of machines) machine.rate = rateCaps?.get(machine.index) ?? 1;

    let pass = null;
    // 上一轮各带格载荷：喷涂机消耗由被喷涂货物的流量决定，取货点读的是上一轮数据
    let loads = null;
    // 上一轮各机器的获得/插入量：机器直连的目标侧需求读的是上一轮数据
    let previous = null;
    for (const link of events.machineLinks) link.lastMoved = 0;
    for (let iteration = 0; iteration < MAX_SOLVE_ITERATIONS; iteration += 1) {
        pass = runPass(order, runs, events, effects, graph, intakes, loads, previous, weightCaps ?? rateCaps);
        previous = pass;
        let maxDelta = 0;
        for (const machine of machines) {
            const effect = effects.get(machine.index);
            const cap = rateCaps?.get(machine.index) ?? 1;
            const newRate = Math.min(cap, computeMachineRate(machine, effect, pass.received, pass.inserted));
            maxDelta = Math.max(maxDelta, Math.abs(newRate - machine.rate));
            machine.rate = newRate;
        }
        let settled = maxDelta < RATE_EPSILON
            && linkDelta(events.machineLinks) < RATE_EPSILON;
        if (intakes.length > 0 || machines.some((machine) => machine.fractionator)) {
            // 带格载荷没稳定之前不能停，否则供料带用的是过期消耗；含分馏塔回流环时
            // 外部补料按上一轮回流量算缺口（见 headFlow），同样必须等载荷稳定
            settled = settled && loadDelta(pass.cellLoads, loads) < LOAD_EPSILON;
            loads = pass.cellLoads;
        }
        if (settled) break;
        if (iteration === MAX_SOLVE_ITERATIONS - 1) {
            throw new AnalysisError(
                ANALYSIS_ERROR.UNSUPPORTED_FLOW,
                `静态带流在 ${MAX_SOLVE_ITERATIONS} 次迭代内没有稳定，可能依赖非静态分配`,
            );
        }
    }

    const produced = new Map();
    const consumed = new Map();
    const launched = new Map();
    for (const machine of machines) {
        const effect = effects.get(machine.index);
        for (const [itemId, full] of effect.fullInputs) {
            consumed.set(itemId, (consumed.get(itemId) || 0) + full * machine.rate);
        }
        for (const [itemId, full] of effect.fullOutputs) {
            produced.set(itemId, (produced.get(itemId) || 0) + full * machine.rate);
        }
        if (machine.launcher) {
            for (const [itemId, full] of effect.fullInputs) {
                launched.set(itemId, (launched.get(itemId) || 0) + full * machine.rate);
            }
        }
    }
    // 输出侧配送器：箱体对应物品的盈余（入箱−出箱）视为已发出，不再作仓储剩余产物
    const dispenserOut = new Map(pass.dispenserTail || []);
    for (const sp of graph.dispensers?.values() || []) {
        if (sp.side !== 'out' || sp.boxIndex === null || !sp.filterItemId) continue;
        const shipped = Math.max(0,
            (pass.storageInByBox.get(sp.boxIndex)?.get(sp.filterItemId) || 0)
            - (pass.storageOutByBox.get(sp.boxIndex)?.get(sp.filterItemId) || 0));
        if (shipped > 0) dispenserOut.set(sp.filterItemId, (dispenserOut.get(sp.filterItemId) || 0) + shipped);
    }

    return {
        produced,
        consumed,
        launched,
        dispenserOut,
        externalSupply: pass.externalSupply,
        supplyAttribution: pass.supplyAttribution,
        groundExit: pass.groundExit,
        stationIn: pass.stationIn,
        stationOut: pass.stationOut,
        storageIn: pass.storageIn,
        storageOut: pass.storageOut,
        sprayerFeed: pass.sprayerFeed,
        bottlenecks: mergePortBottlenecks(collectBottlenecks(pass, runs), events),
        inserterUsage: pass.inserterUsage,
        beltUsage: runs.flatMap((run, runId) => run.cells.map((belt, cellIndex) => {
            const cell = pass.cellLoads[runId][cellIndex];
            const removal = pass.cellRemovals?.[runId]?.[cellIndex];
            const insertion = pass.cellInsertions?.[runId]?.[cellIndex];
            return {
                index: belt.index,
                runId,
                cellIndex,
                itemId: run.itemId,
                flow: cell.load,
                capacity: cell.capacity,
                // 该格出口的喷涂等级（0=未喷涂）：预览据此在货物板侧面画喷涂箭头
                sprayLevel: run.cellStates[cellIndex]?.sprayLevel || 0,
                utilization: cell.capacity > 0 ? cell.load / cell.capacity : 0,
                // 本格实际被取走的量（诊断用：分拣器/喷涂机在这一格搬走多少）
                removed: removal?.removed || 0,
                // 本格实际被放进的量（预览补洞用；镜像 removed）
                inserted: insertion?.inserted || 0,
            };
        })),
        // 需求运力 vs 最大提供运力：优化器判「该不该升级/降级」用，预览的诊断口径用。
        // 与 F/C 的区别：F 是实际流量（已收敛），D 是**设计需求**——机器满负荷时这条带
        // 应该提供多少。两者对「堵」和「空」给出不同信号，必须分别报、不互相替代。
        beltDemand: buildBeltDemand(runs, events),
    };
}

/**
 * 逐格「需求运力 / 供给能力 / 最大提供运力」。
 *
 * 纯派生量，不参与 runPass 迭代，所以不会像 F 那样随收敛抖动。
 *
 * - `demand`：从该格到链尾所有取料事件 `fullDemand` 的**后缀和**——
 *   这一格及其下游一共需要多少。段边界=有取料事件的带格，中间无事件的格需求相同。
 * - `supply`：链首的实际可供量（`headFlow`，由塔/机器/边界决定）。
 * - `capacity`：该格的带容量（带速 × 层数）。
 *
 * @param {Array} runs
 * @param {Object} events buildRunEvents 结果（含 removals，事件上已带 fullDemand）
 * @returns {Array<{index: number, runId: number, cellIndex: number, itemId: number,
 *                  demand: number, supply: number, capacity: number}>}
 */
function buildBeltDemand(runs, events) {
    const out = [];
    for (const run of runs) {
        const cells = run.cells;
        if (cells.length === 0) continue;
        // 后缀和：suffix[i] = 第 i 格及之后所有取料事件的满负荷需求
        const perCell = cells.map(() => 0);
        for (let i = 0; i < cells.length; i += 1) {
            for (const event of events.removals[run.id][i]) {
                if (event.kind === 'machine-input') {
                    perCell[i] += Number.isFinite(event.fullDemand) ? event.fullDemand : 0;
                } else if (event.kind === 'sink-sprayer') {
                    // 喷涂机按实际消耗取货，满负荷口径取它当前的容量
                    perCell[i] += Number.isFinite(event.capacity) ? event.capacity : 0;
                } else {
                    // 塔/仓汇是无限需求：这一段及其上游没有有限需求上限
                    perCell[i] = Infinity;
                }
            }
        }
        const suffix = new Array(cells.length).fill(0);
        let acc = 0;
        let infinite = false;
        for (let i = cells.length - 1; i >= 0; i -= 1) {
            if (perCell[i] === Infinity) infinite = true;
            if (!infinite) acc += perCell[i];
            suffix[i] = infinite ? Infinity : acc;
        }
        const supply = Number.isFinite(run.headFlow) ? run.headFlow : 0;
        for (let i = 0; i < cells.length; i += 1) {
            out.push({
                index: cells[i].index,
                runId: run.id,
                cellIndex: i,
                itemId: run.itemId,
                demand: suffix[i],
                supply,
                capacity: run.cellStates[i]?.capacity || 0,
            });
        }
    }
    return out;
}

function runPass(order, runs, events, effects, graph, intakes = [], loads = null, previous = null, rateCaps = null) {
    const received = new Map();
    const inserted = new Map();
    const remainingInput = new Map();
    const remainingOutput = new Map();
    for (const machine of graph.machines.values()) {
        const effect = effects.get(machine.index);
        const remainingIn = new Map();
        for (const [itemId, full] of effect.fullInputs) remainingIn.set(itemId, full * machine.rate);
        remainingInput.set(machine.index, remainingIn);
        const remainingOut = new Map();
        for (const [itemId, full] of effect.fullOutputs) remainingOut.set(itemId, full * machine.rate);
        remainingOutput.set(machine.index, remainingOut);
        received.set(machine.index, new Map());
        inserted.set(machine.index, new Map());
    }

    const pass = {
        received,
        inserted,
        remainingInput,
        remainingOutput,
        groundExit: new Map(),
        stationIn: new Map(),
        stationOut: new Map(),
        storageIn: new Map(),
        storageOut: new Map(),
        storageInByBox: new Map(),
        storageOutByBox: new Map(),
        dispenserTail: new Map(),
        sprayerFeed: new Map(),
        externalSupply: new Map(),
        // 逐条供带实供归属（originRunId → 被消耗量）：分段扣减时按来源记账，
        // 供分析图外部节点逐带利用率（实供÷运力，非链首流量÷运力）
        supplyAttribution: new Map(),
        cellLoads: runs.map((run) => run.cells.map(() => ({load: 0, capacity: 0, itemId: 0}))),
        /** 每格被取走的量：{removed, capacity}。预览按它打洞，不能用逐格 flow 落差反推 */
        cellRemovals: runs.map((run) => run.cells.map(() => ({removed: 0, capacity: 0}))),
        /** 每格被放进的量：{inserted, capacity}。预览按它补洞（镜像 removals） */
        cellInsertions: runs.map((run) => run.cells.map(() => ({inserted: 0, capacity: 0}))),
        beltCapped: [],
        sorterLimited: new Map(),
        inserterUsage: new Map(),
    };
    for (const run of runs) run.transferOut = new Map();
    const addTo = (map, itemId, amount) => {
        if (!(amount > 0)) return;
        map.set(itemId, (map.get(itemId) || 0) + amount);
    };
    const addToBox = (map, boxIndex, itemId, amount) => {
        if (!(amount > 0) || boxIndex === null || boxIndex === undefined) return;
        let byItem = map.get(boxIndex);
        if (!byItem) { byItem = new Map(); map.set(boxIndex, byItem); }
        byItem.set(itemId, (byItem.get(itemId) || 0) + amount);
    };

    // 机器↔机器直连：搬运量 = min(源产出, 目标需求, 运力)，先于带事件和塔/仓直连结算
    // （塔/仓直连是无限源/汇，不能套用那一套）
    applyMachineLinks(events.machineLinks, effects, remainingOutput, previous);
    // 同一目标的各条直连共用一份需求，逐条扣减
    const linkDemand = new Map();
    const movedByInserter = new Map();
    const saturated = new Set();
    for (const link of events.machineLinks) {
        const inKey = `${link.to}|${link.itemId}`;
        if (!linkDemand.has(inKey)) linkDemand.set(inKey, link.demand);
        const remainingOut = remainingOutput.get(link.from)?.get(link.itemId) || 0;
        const wanted = linkDemand.get(inKey);
        const moved = Math.min(remainingOut, wanted, link.limit);
        link.moved = Math.max(0, moved);
        if (moved <= 0) continue;
        remainingOutput.get(link.from).set(link.itemId, remainingOut - moved);
        const insertedFrom = inserted.get(link.from);
        insertedFrom.set(link.itemId, (insertedFrom.get(link.itemId) || 0) + moved);
        linkDemand.set(inKey, wanted - moved);
        // 目标的带侧取料只能拿“当前执行率的需求 − 直连已给”；本物品是瓶颈时直连会
        // 超过当前需求，剩余记 0
        const targetInput = remainingInput.get(link.to);
        targetInput.set(link.itemId,
            Math.max(0, (targetInput.get(link.itemId) || 0) - moved));
        const receivedBy = received.get(link.to);
        receivedBy.set(link.itemId, (receivedBy.get(link.itemId) || 0) + moved);
        movedByInserter.set(link.inserterIndex,
            (movedByInserter.get(link.inserterIndex) || 0) + moved);
        // 这份运力搬满，源还有货或目标还想要
        if (moved + 1e-9 >= link.capacity
            && (remainingOut - moved > 1e-9 || wanted - moved > 1e-9)) {
            saturated.add(link.inserterIndex);
        }
    }
    // 分拣器利用率按整台分拣器计（多个候选物品共用同一份运力）
    for (const [inserterIndex, moved] of movedByInserter) {
        const capacity = graph.inserters.get(inserterIndex)?.capacityPerMinute;
        noteInserterUsage(pass, {inserterIndexes: [inserterIndex], capacity}, moved);
        if (saturated.has(inserterIndex) && moved + 1e-9 >= capacity) {
            noteSorterLimit(pass, {inserterIndexes: [inserterIndex], capacity}, moved);
        }
    }

    // 无带直连的机器输入/输出
    for (const machine of graph.machines.values()) {
        const inMap = events.directInputs.get(machine.index);
        if (inMap) {
            for (const [itemId, entry] of inMap) {
                const remaining = remainingInput.get(machine.index).get(itemId) || 0;
                const take = Math.min(remaining, entry.capacity);
                if (take > 0) {
                    received.get(machine.index).set(itemId, (received.get(machine.index).get(itemId) || 0) + take);
                    remainingInput.get(machine.index).set(itemId, remaining - take);
                }
            }
        }
        const outMap = events.directOutputs.get(machine.index);
        if (outMap) {
            for (const [itemId, entry] of outMap) {
                const remaining = remainingOutput.get(machine.index).get(itemId) || 0;
                const add = Math.min(remaining, entry.capacity);
                if (add > 0) {
                    inserted.get(machine.index).set(itemId, (inserted.get(machine.index).get(itemId) || 0) + add);
                    remainingOutput.get(machine.index).set(itemId, remaining - add);
                    for (const link of entry.links) {
                        if (link.kind === 'station') addTo(pass.stationIn, itemId, add * (link.capacity / entry.capacity));
                        else if (link.kind === 'storage') {
                            addTo(pass.storageIn, itemId, add * (link.capacity / entry.capacity));
                            addToBox(pass.storageInByBox, link.index, itemId, add * (link.capacity / entry.capacity));
                        }
                        else if (link.kind === 'sprayer') addTo(pass.sprayerFeed, itemId, add * (link.capacity / entry.capacity));
                    }
                }
            }
        }
    }

    // 喷涂机消耗：迭代内用上一轮载荷（滞后一轮），供 runPass 的预算与取料使用。
    applySprayerIntakes(intakes, runs, loads);

    const demands = computeRunDemands(order, runs, events, effects);
    for (const run of order) {
        const headStateInfo = run.cellStates[0];
        let flow = headFlow(run, runs, headStateInfo, demands, graph);
        run.headFlow = flow; // 供 run 图展示：链首入流（输入 run 在首格即被取走时带格载荷全为 0）
        if (!run.hasProducer && run.head.kind === 'external') {
            addTo(pass.externalSupply, run.itemId, flow);
        } else if (run.head.kind === 'station' || run.head.kind === 'storage' || run.head.kind === 'extractor') {
            addTo(pass.externalSupply, run.itemId, flow);
        }
        // 外部来源（塔/仓出带）跟踪：按比例归属被消耗的部分
        if (run.head.kind === 'station') {
            run.externalRemaining = flow;
            run.externalKind = 'station';
        } else if (run.head.kind === 'storage') {
            run.externalRemaining = flow;
            run.externalKind = 'storage';
        } else if (run.head.kind === 'extractor') {
            run.externalRemaining = flow;
            run.externalKind = 'extractor';
        } else if (run.head.kind === 'merge') {
            run.externalRemaining = run.mergePredecessorRuns
                .reduce((sum, id) => sum + (runs[id]?.externalRemaining || 0), 0);
            const kinds = new Set(run.mergePredecessorRuns
                .filter((id) => (runs[id]?.externalRemaining || 0) > 0)
                .map((id) => runs[id].externalKind));
            run.externalKind = kinds.size === 1 ? [...kinds][0] : kinds.size > 1 ? 'mixed' : null;
        } else {
            run.externalRemaining = 0;
            run.externalKind = null;
        }

        // 同一带链上的多个相同机器按需求比例分享可得流量（等价机器对称分配），
        // 避免"第一台先拿光、其余全饿死"的假瓶颈。
        applyOutputShares(run, runs, events, remainingOutput, demands);
        applyFairShares(run, runs, events, remainingInput, remainingOutput, demands, rateCaps);

        // 流量成分分段（按进入顺序：链首来源在前、沿途插入在后；汇合 run 按前驱优先级
        // 顺序拼接各前驱的剩余分段——前驱已在本轮先行处理，其分段已被自身消耗扣减）。
        // 消耗记账按分段顺序扣减（直行支路先扣），externalRemaining 同步为塔/仓分段之和。
        {
            const segments = [];
            const pushSeg = (kind, amount, origin = null) => {
                if (amount > 0 && Number.isFinite(amount)) segments.push({kind, amount, origin});
            };
            if (run.head.kind === 'merge') {
                for (const predId of run.mergePredecessorRuns) {
                    for (const seg of runs[predId]?.flowSegments || []) pushSeg(seg.kind, seg.amount, seg.origin ?? null);
                }
            } else if (run.head.kind === 'station' || run.head.kind === 'storage' || run.head.kind === 'extractor') {
                pushSeg(run.head.kind, flow, run.id);
            } else if (run.head.kind === 'external') {
                pushSeg('external', flow, run.id);
            } else if (run.head.kind === 'transfer') {
                pushSeg('internal', flow);
            }
            let internalInserted = 0;
            for (const cell of events.insertions[run.id]) {
                for (const event of cell) {
                    const cap = event.outputCap ?? event.capacity;
                    if (!(cap > 0) || !Number.isFinite(cap)) continue;
                    if (event.kind === 'machine-output') internalInserted += cap;
                    else if (event.kind === 'external-source' && event.sourceKind === 'station') pushSeg('station', cap);
                    else if (event.kind === 'external-source' && event.sourceKind === 'storage') pushSeg('storage', cap);
                }
            }
            pushSeg('internal', internalInserted);
            run.flowSegments = segments;
            run.externalRemaining = segments.reduce((sum, seg) =>
                sum + ((seg.kind === 'station' || seg.kind === 'storage') ? seg.amount : 0), 0);
        }

        // 格内插入：外源补料（塔/仓出带、带带转送落点）与机器产出共用同一记账，
        // 调用顺序决定同格时序（见下方格循环）
        const applyInsertion = (event, cellIndex, capacityNow, flowNow) => {
            const want = event.kind === 'machine-output'
                ? (remainingOutput.get(event.machineIndex)?.get(event.itemId) || 0)
                : Infinity;
            const room = Math.max(0, capacityNow - flowNow);
            const add = Math.min(want, event.capacity, room, event.outputCap ?? Infinity);
            if (!(add > 0)) return flowNow;
            if (event.kind === 'machine-output') {
                inserted.get(event.machineIndex).set(event.itemId,
                    (inserted.get(event.machineIndex).get(event.itemId) || 0) + add);
                remainingOutput.get(event.machineIndex).set(event.itemId, want - add);
            } else if (event.kind === 'external-source') {
                if (event.sourceKind === 'station') addTo(pass.stationOut, event.itemId, add);
                else if (event.sourceKind === 'storage') { addTo(pass.storageOut, event.itemId, add); addToBox(pass.storageOutByBox, event.index, event.itemId, add); }
            }
            noteInserterUsage(pass, event, add);
            noteInsertion(pass, run.id, cellIndex, event, add);
            if (add + 1e-9 < want && add + 1e-9 >= event.capacity) {
                noteSorterLimit(pass, event, add);
            }
            return flowNow + add;
        };

        for (let cellIndex = 0; cellIndex < run.cells.length; cellIndex += 1) {
            const belt = run.cells[cellIndex];
            const state = run.cellStates[cellIndex];
            const capacity = state.capacity;

            if (flow > capacity) {
                pass.beltCapped.push({
                    beltIndex: belt.index,
                    itemId: run.itemId,
                    flow,
                    capacity,
                    reason: '上游需求超过带容量',
                });
                flow = capacity;
            }

            // 外源补料先入格：补进同一格的货可供该格取料（白抓中段补氢落点与塔的
            // 提取格重合时，补料必须能被同格取走；实测旧顺序下末塔补不上、执行率
            // 与未补时无异）。机器自身产出仍走取料之后入格，不许同格产出同格被吃。
            for (const event of events.insertions[run.id][cellIndex]) {
                if (event.kind !== 'machine-output') flow = applyInsertion(event, cellIndex, capacity, flow);
            }

            // 移除：机器输入 / 汇
            for (const event of events.removals[run.id][cellIndex]) {
                const flowBefore = flow;
                if (event.kind === 'machine-input') {
                    const remaining = remainingInput.get(event.machineIndex)?.get(event.itemId) || 0;
                    const want = Math.min(remaining, event.capacity);
                    const take = Math.min(want, flow, event.takeCap ?? Infinity);
                    if (take > 0) {
                        flow -= take;
                        // 记录本格被谁取走多少：预览的打洞按逐格真实取料挖货
                        noteRemoval(pass, run.id, cellIndex, event, take);
                        received.get(event.machineIndex).set(event.itemId,
                            (received.get(event.machineIndex).get(event.itemId) || 0) + take);
                        remainingInput.get(event.machineIndex).set(event.itemId, remaining - take);
                        noteInserterUsage(pass, event, take);
                        consumeExternal(run, pass, take, flowBefore, event.itemId);
                    }
                    if (take + 1e-9 < remaining && take + 1e-9 >= event.capacity) {
                        noteSorterLimit(pass, event, take);
                    }
                } else {
                    const take = Math.min(event.capacity, flow, event.takeCap ?? Infinity);
                    if (take > 0) {
                        flow -= take;
                        noteRemoval(pass, run.id, cellIndex, event, take);
                        if (event.kind === 'sink-station') addTo(pass.stationIn, event.itemId, take);
                        else if (event.kind === 'sink-storage') { addTo(pass.storageIn, event.itemId, take); addToBox(pass.storageInByBox, event.index, event.itemId, take); }
                        else if (event.kind === 'sink-sprayer') addTo(pass.sprayerFeed, event.itemId, take);
                        noteInserterUsage(pass, event, take);
                        consumeExternal(run, pass, take, flowBefore, event.itemId);
                    }
                    if (take + 1e-9 < Math.min(event.capacity, flowBefore)) {
                        noteSorterLimit(pass, event, take);
                    }
                    if (event.kind === 'sink-transfer' || event.kind === 'sink-splitter') {
                        const key = event.inserterIndexes[0];
                        run.transferOut.set(key, (run.transferOut.get(key) || 0) + take);
                    }
                }
            }

            // 插入：机器输出（外源补料已在取料前入格，见上方）
            for (const event of events.insertions[run.id][cellIndex]) {
                if (event.kind === 'machine-output') flow = applyInsertion(event, cellIndex, capacity, flow);
            }

            pass.cellLoads[run.id][cellIndex] = {
                load: Math.max(flow, pass.cellLoads[run.id][cellIndex].load),
                capacity,
                itemId: run.itemId,
            };
            if (flow < 0) flow = 0;
            if (pass.cellLoads[run.id][cellIndex].load > capacity) {
                pass.cellLoads[run.id][cellIndex].load = capacity;
            }
        }

        run.tailFlow = flow;
        // 沿途插入合计（生产链的货是中段上带的，headFlow 常为 0）
        run.insertedFlow = pass.cellInsertions[run.id]
            .reduce((sum, cell) => sum + (cell.inserted || 0), 0);
        const tail = run.cells[run.cells.length - 1];
        const downstream = tail.downstream;
        // 链尾出口类型：没有下游建筑 = 尽头（堵），否则是能排空的口
        run.tailKind = downstream?.kind || 'none';
        /**
         * 链尾排空能力（件/min），只供预览堵塞仿真用，不参与求解。
         *
         * - 塔/仓：终端接收方，收料无限（`Infinity`）；
         * - 其余一律 0：并带口是「推给主带」不是排空口；机器/喷涂机在游戏里
         *   **不能由传送带直接接入**（只能经分拣器），所以不存在「带尾直连机器」
         *   这种拓扑，不该为它编一个排空速率。
         */
        run.tailCapacity = downstream?.kind === 'station' || downstream?.kind === 'storage'
            || downstream?.kind === 'splitter'
            ? Infinity
            : 0;
        if (!downstream) {
            if (run.hasProducer) {
                addTo(pass.groundExit, run.itemId, flow);
                attributeExternalOutflow(run, pass, run.externalRemaining);
            }
            // 纯输入链（无生产者）末端剩余不是最终产物，视为回压
        } else if (downstream.kind === 'station') {
            addTo(pass.stationIn, run.itemId, flow);
            attributeExternalOutflow(run, pass, run.externalRemaining);
        } else if (downstream.kind === 'storage') {
            addTo(pass.storageIn, run.itemId, flow);
            addToBox(pass.storageInByBox, downstream.index, run.itemId, flow);
            attributeExternalOutflow(run, pass, run.externalRemaining);
        } else if (downstream.kind === 'dispenser') {
            // 带直连配送器（非常规拓扑）：流量计为配送发出
            addTo(pass.dispenserTail, run.itemId, flow);
        } else if (downstream.kind === 'splitter') {
            // 分流器入带：流量由 sink-splitter 事件取走，剩余回压（不算地面出口）
        } else if (downstream.kind === 'machine' || downstream.kind === 'belt'
            || downstream.kind === 'sprayer') {
            // 机器直连在事件里处理；并带由下游 run 汇总。
            // 喷涂机只按消耗从供料格取货（sink-sprayer 事件），末端剩余回压、不算流出
        } else {
            graph.warnings.push({
                code: ANALYSIS_WARNING.UNSUPPORTED_BUILDING,
                message: `带 ${tail.index} 的末端建筑 ${downstream.kind}:${downstream.index} 未建模，剩余流量按地面出口处理`,
                indexes: [tail.index, downstream.index],
            });
            addTo(pass.groundExit, run.itemId, flow);
        }
    }
    return pass;
}

/**
 * 两轮之间带格载荷的最大相对变化；没有上一轮数据时视为未收敛。
 * @param {Array<Array<{load: number}>>} current
 * @param {Array<Array<{load: number}>>|null} previous
 * @returns {number}
 */
function loadDelta(current, previous) {
    if (!previous) return Infinity;
    let maxDelta = 0;
    for (let runId = 0; runId < current.length; runId += 1) {
        const cells = current[runId];
        for (let cellIndex = 0; cellIndex < cells.length; cellIndex += 1) {
            const now = cells[cellIndex].load;
            const before = previous[runId]?.[cellIndex]?.load ?? 0;
            if (!(now > 0) && !(before > 0)) continue;
            maxDelta = Math.max(maxDelta, Math.abs(now - before) / Math.max(1, now, before));
        }
    }
    return maxDelta;
}

/**
 * 两轮之间机器直连搬运量的最大变化，并把本轮搬运量记为上一轮。
 * 份额随两侧的产出/需求变化，稳定之前不能停。
 * @param {Array} machineLinks
 * @returns {number}
 */
function linkDelta(machineLinks) {
    let maxDelta = 0;
    for (const link of machineLinks) {
        const moved = link.moved || 0;
        maxDelta = Math.max(maxDelta, Math.abs(moved - (link.lastMoved || 0)));
        link.lastMoved = moved;
    }
    return maxDelta;
}

/**
 * 按上一轮被喷涂货物的流量刷新每台喷涂机的增产剂消耗，并写进取货事件容量。
 * 第一轮没有上一轮数据，消耗为 0；由 solveRates 的收敛判断保证迭代到稳定。
 * @param {Array} intakes
 * @param {Array} runs
 * @param {Array<Array<{load: number}>>|null} loads 上一轮各带格载荷
 */
function applySprayerIntakes(intakes, runs, loads) {
    for (const intake of intakes) {
        const sprayed = loads ? cargoInflow(loads, runs[intake.cargo.runId], intake.cargo.cellIndex) : 0;
        // 货物进入该格前已被上游喷涂机喷过：同级不再重复消耗
        const incoming = runs[intake.cargo.runId]?.cellInputs[intake.cargo.cellIndex]?.sprayLevel ?? 0;
        intake.itemsPerMinute = incoming > 0 ? 0 : Math.max(0, sprayed);
        intake.feedPerMinute = intake.itemsPerMinute / intake.sprayTimes;
        if (intake.event) intake.event.capacity = intake.feedPerMinute;
    }
}

/**
 * 经过某带格的货物量：带格载荷按「该格取料之后」记录，喷涂机与取料分拣器同格时
 * 出格流量已被扣掉，所以要取上游格出流（或链首入流）与该格出流中的较大者。
 * @param {Array<Array<{load: number}>>} loads 上一轮各带格载荷
 * @param {Object} run
 * @param {number} cellIndex
 * @returns {number}
 */
function cargoInflow(loads, run, cellIndex) {
    const here = loads[run.id]?.[cellIndex]?.load ?? 0;
    const upstream = cellIndex > 0 ? (loads[run.id]?.[cellIndex - 1]?.load ?? 0) : (run.headFlow ?? 0);
    return Math.max(here, upstream);
}

/**
 * 多个生产者往同一条带插入时，按满负荷比例分享带的可用容量，避免迭代初期
 * “先到先得”把后面的生产者永久锁死（生成器一行为 10 台机器，若只让前 6 台
 * 插入，它们会被错误地判成停机）。
 */
function applyOutputShares(run, runs, events, remainingOutput, demands) {
    let machineDemand = 0;
    let externalDemand = 0;
    let producerCount = 0;
    for (const cell of events.insertions[run.id]) {
        for (const event of cell) {
            if (event.kind === 'machine-output') {
                const remaining = remainingOutput.get(event.machineIndex)?.get(event.itemId) || 0;
                machineDemand += Math.min(remaining, event.capacity);
                producerCount += 1;
            } else if (event.kind === 'external-source') {
                externalDemand += event.capacity;
                producerCount += 1;
            }
        }
    }
    if (producerCount === 0 || (machineDemand <= 0 && externalDemand <= 0)) return;

    const capacities = run.cellStates.map((state) => state.capacity);
    const runCapacity = capacities.length > 0 ? Math.min(...capacities) : 0;
    const head = headFlow(run, runs, run.cellStates[0], demands);
    const available = Math.max(0, runCapacity - head);
    // 机器产出优先分享带容量；外源补料（转送/塔仓补给）只填机器产出占不完的余量。
    // 不能同池按额定运力竞争：白抓运力 7200 计入池会把同带机器行份额压到 ~20%，
    // 串联分馏塔回流带上一台白抓补氢即触发上游塔执行率螺旋误降（实测）。
    const machineShare = machineDemand > 0 ? Math.min(1, available / machineDemand) : 0;
    let machineGranted = 0;
    for (const cell of events.insertions[run.id]) {
        for (const event of cell) {
            if (event.kind !== 'machine-output') continue;
            const remaining = remainingOutput.get(event.machineIndex)?.get(event.itemId) || 0;
            event.outputCap = Math.min(remaining, event.capacity) * machineShare;
            machineGranted += event.outputCap;
        }
    }
    const externalShare = externalDemand > 0
        ? Math.min(1, Math.max(0, available - machineGranted) / externalDemand)
        : 0;
    for (const cell of events.insertions[run.id]) {
        for (const event of cell) {
            if (event.kind === 'external-source') {
                event.outputCap = event.capacity * externalShare;
            }
        }
    }
}

/**
 * 按“本 run 可得流量 / 全体消费者需求”的比例给每个取料事件设置上限。
 * 只有多个消费者时才生效；单消费者保持原样。
 *
 * 权重 = 满负荷需求 × 产出侧执行率上限（rateCaps）：产出被拥堵顶住的生产者
 * （例如金刚石炉的下游只吃得下 120/min）要按它实际能跑的量去分上游原料，多出来的
 * 才流得给同一带上的其他消费者——这正是带流回归要解决的问题。
 * rateCaps 来自产出侧/全局守恒，在单轮迭代内固定，不会随本带供给来回摆。
 *
 * 不能直接用「当前剩余需求」：被饿死的消费者权重会随迭代继续下降，共享带上的转送
 * 份额一路倾斜到转送分拣器满容量，形成正反馈（静态带流把共享输出道判成单侧饥饿）。
 */
function applyFairShares(run, runs, events, remainingInput, remainingOutput, demands, rateCaps) {
    const targetScaleCache = new Map();
    const weightOf = (event) => {
        if (event.kind === 'machine-input') {
            const rateCap = rateCaps?.get(event.machineIndex) ?? 1;
            // 权重按「需求侧实际可达量」计：min(fullDemand × rateCap, 分拣器运力)——
            // 与 computeRunDemands 的 local demand 同口径（后者对单个事件取 min(full 份额, 运力)）；
            // 用未截断的 fullDemand 会让运力不足的消费者（如距3 分拣器 30/min 的涡轮线圈需求 45）
            // 以虚高权重抢份额、把同带其他消费者压到预算比例之下。先乘 caps 再截断：
            // 运力先截断再乘 caps 会低估可达量（30×2/3=20 而非 min(45×2/3,30)=30，
            // 螺旋夹具涡轮线圈实测被压到 0.4444）。
            if (Number.isFinite(event.fullDemand)) return Math.min(event.fullDemand * rateCap, event.capacity);
            const remaining = remainingInput.get(event.machineIndex)?.get(event.itemId) || 0;
            return Math.min(remaining, event.capacity);
        }
        // 转送/分流权重 = 目标带链需求 × 目标机有效 caps 加权均值：目标机被
        // caps 压低速率时转送不得按满负荷需求抢份额（其消费者权重已按
        // caps 缩放，转送不缩放会在源带份额分配中反超；研究站链 1104 带
        // 实测：转送取 36 而目标机应取 30）。
        const targetScale = (targetRunId) => {
            if (targetScaleCache.has(targetRunId)) return targetScaleCache.get(targetRunId);
            let num = 0;
            let den = 0;
            for (const cell of events.removals[targetRunId] || []) {
                for (const target of cell) {
                    if (target.kind !== 'machine-input' || !Number.isFinite(target.fullDemand)) continue;
                    const cap = rateCaps?.get(target.machineIndex) ?? 1;
                    num += target.fullDemand * cap;
                    den += target.fullDemand;
                }
            }
            const scale = den > 0 ? num / den : 1;
            targetScaleCache.set(targetRunId, scale);
            return scale;
        };
        if (event.kind === 'sink-transfer') {
            const targetDemand = event.transferTargetRunId !== undefined
                ? demands.get(event.transferTargetRunId)
                : null;
            return Number.isFinite(targetDemand)
                ? targetDemand * targetScale(event.transferTargetRunId)
                : event.capacity;
        }
        if (event.kind === 'sink-splitter') {
            const targetDemand = event.transferTargetRunId !== undefined
                ? demands.get(event.transferTargetRunId)
                : null;
            return Number.isFinite(targetDemand)
                ? targetDemand * targetScale(event.transferTargetRunId)
                : Infinity;
        }
        if (event.kind === 'sink-station'
            || event.kind === 'sink-storage' || event.kind === 'sink-sprayer') {
            return event.capacity;
        }
        return null;
    };
    const weightList = [];
    let finiteSum = 0;
    let infiniteCount = 0;
    for (const cell of events.removals[run.id]) {
        for (const event of cell) {
            const weight = weightOf(event);
            if (weight === null) continue;
            weightList.push({event, weight});
            if (Number.isFinite(weight)) finiteSum += weight;
            else infiniteCount += 1;
        }
    }
    const totalDemand = finiteSum + infiniteCount * 1e18;
    const consumerCount = weightList.length;
    if (consumerCount <= 1 || totalDemand <= 0) {
        for (const cell of events.removals[run.id]) {
            for (const event of cell) delete event.takeCap;
        }
        return;
    }

    let budget = headFlow(run, runs, run.cellStates[0], demands);
    for (let cellIndex = 0; cellIndex < run.cells.length; cellIndex += 1) {
        for (const event of events.insertions[run.id][cellIndex]) {
            if (event.kind === 'machine-output') {
                const remaining = remainingOutput.get(event.machineIndex)?.get(event.itemId) || 0;
                budget += event.outputCap ?? Math.min(remaining, event.capacity);
            } else if (event.kind === 'external-source') {
                budget += event.outputCap ?? event.capacity;
            }
        }
    }
    // 分流器优先口先行填充（与并带直行先行同口径）：优先出口按目标需求顺序拿满，
    // 剩余预算再在其他消费者间按权重比例分配。无优先口时与旧逻辑完全一致。
    // 无限需求（出带无限排空）按有限需求总和封顶权重，避免份额被 ∞ 吞成 0。
    let budgetRemaining = budget;
    for (const {event, weight} of weightList) {
        if (!event.priority) continue;
        const take = Math.min(Number.isFinite(weight) ? weight : Infinity, Math.max(0, budgetRemaining));
        event.takeCap = take;
        budgetRemaining -= take;
    }
    let restFiniteSum = 0;
    let restInfiniteCount = 0;
    for (const {event, weight} of weightList) {
        if (event.priority) continue;
        if (Number.isFinite(weight)) restFiniteSum += weight;
        else restInfiniteCount += 1;
    }
    const infiniteUnit = restFiniteSum > 0 ? restFiniteSum : Math.max(budgetRemaining, 1);
    const effectiveTotal = restFiniteSum + restInfiniteCount * infiniteUnit;
    const share = effectiveTotal > 0 ? Math.min(1, budgetRemaining / effectiveTotal) : 1;
    for (const {event, weight} of weightList) {
        if (event.priority) continue;
        event.takeCap = (Number.isFinite(weight) ? weight : infiniteUnit) * share;
    }
}

/** 逐带实供归属：分段被扣减时按来源供带记账（供分析图逐带利用率） */
function recordSupply(pass, seg, deduct) {
    if (seg.origin == null || !(deduct > 0)) return;
    pass.supplyAttribution.set(seg.origin, (pass.supplyAttribution.get(seg.origin) || 0) + deduct);
}

/**
 * 流量消耗归属：按分段顺序扣减（汇合 run 的分段已按并带优先级排序，直行支路先扣），
 * 塔/仓分段被扣减时记入 stationOut/storageOut（拐弯让直行：外部补给只在内部产出不足时出账）。
 * 无可识别直行支路的汇合 run 回退比例归属（各分段按剩余量比例分摊本次取走量）。
 */
function consumeExternal(run, pass, take, flowBefore, itemId) {
    if (!(take > 0) || !run.flowSegments) return;
    if (run.head?.kind === 'merge' && run.mergeStraightRunId == null && flowBefore > 0) {
        const total = run.flowSegments.reduce((sum, seg) => sum + Math.max(0, seg.amount), 0);
        if (total > 0) {
            for (const seg of run.flowSegments) {
                if (!(seg.amount > 0)) continue;
                const deduct = Math.min(seg.amount, take * (seg.amount / total));
                seg.amount -= deduct;
                recordSupply(pass, seg, deduct);
                if (seg.kind === 'station') {
                    pass.stationOut.set(itemId, (pass.stationOut.get(itemId) || 0) + deduct);
                    run.externalRemaining = Math.max(0, run.externalRemaining - deduct);
                } else if (seg.kind === 'storage') {
                    pass.storageOut.set(itemId, (pass.storageOut.get(itemId) || 0) + deduct);
                    run.externalRemaining = Math.max(0, run.externalRemaining - deduct);
                }
            }
            return;
        }
    }
    let remaining = take;
    for (const seg of run.flowSegments) {
        if (remaining <= 0) break;
        if (!(seg.amount > 0)) continue;
        const deduct = Math.min(seg.amount, remaining);
        seg.amount -= deduct;
        recordSupply(pass, seg, deduct);
        remaining -= deduct;
        if (seg.kind === 'station') {
            pass.stationOut.set(itemId, (pass.stationOut.get(itemId) || 0) + deduct);
            run.externalRemaining = Math.max(0, run.externalRemaining - deduct);
        } else if (seg.kind === 'storage') {
            pass.storageOut.set(itemId, (pass.storageOut.get(itemId) || 0) + deduct);
            run.externalRemaining = Math.max(0, run.externalRemaining - deduct);
            if (run.head?.kind === 'storage') {
                const boxIndex = run.head.storageIndex;
                let byItem = pass.storageOutByBox.get(boxIndex);
                if (!byItem) { byItem = new Map(); pass.storageOutByBox.set(boxIndex, byItem); }
                byItem.set(itemId, (byItem.get(itemId) || 0) + deduct);
            }
        }
    }
}

function attributeExternalOutflow(run, pass, amount) {
    if (!(amount > 0)) return;
    if (run.flowSegments) {
        // 尾部出流按分段顺序归属：amount 为剩余塔/仓量，依次扣减并出账
        let remaining = amount;
        for (const seg of run.flowSegments) {
            if (remaining <= 0) break;
            if (!(seg.amount > 0) || (seg.kind !== 'station' && seg.kind !== 'storage')) continue;
            const deduct = Math.min(seg.amount, remaining);
            seg.amount -= deduct;
            recordSupply(pass, seg, deduct);
            remaining -= deduct;
            if (seg.kind === 'station') {
                pass.stationOut.set(run.itemId, (pass.stationOut.get(run.itemId) || 0) + deduct);
            } else {
                pass.storageOut.set(run.itemId, (pass.storageOut.get(run.itemId) || 0) + deduct);
                if (run.head?.kind === 'storage') {
                    const boxIndex = run.head.storageIndex;
                    let byItem = pass.storageOutByBox.get(boxIndex);
                    if (!byItem) { byItem = new Map(); pass.storageOutByBox.set(boxIndex, byItem); }
                    byItem.set(run.itemId, (byItem.get(run.itemId) || 0) + deduct);
                }
            }
        }
        run.externalRemaining = 0;
        return;
    }
    if (run.externalKind === 'station' || run.externalKind === 'mixed') {
        pass.stationOut.set(run.itemId, (pass.stationOut.get(run.itemId) || 0) + amount);
    } else if (run.externalKind === 'storage') {
        pass.storageOut.set(run.itemId, (pass.storageOut.get(run.itemId) || 0) + amount);
        if (run.head?.kind === 'storage') {
            const boxIndex = run.head.storageIndex;
            let byItem = pass.storageOutByBox.get(boxIndex);
            if (!byItem) { byItem = new Map(); pass.storageOutByBox.set(boxIndex, byItem); }
            byItem.set(run.itemId, (byItem.get(run.itemId) || 0) + amount);
        }
    }
    run.externalRemaining = 0;
}

/**
 * 记录某格被取走的量（机器输入/塔仓汇/喷涂机取货）。
 *
 * 预览的打洞要用这个，而不是逐格 flow 落差：分析里的 flow 是「按下游需求分配到的量」，
 * 塔出带在无人消耗的那一段 flow 就已经低于容量，落差会被误读成取料。
 * 这里记的是 runPass 里真正被 take 掉的量。
 */
function noteRemoval(pass, runId, cellIndex, event, amount) {
    if (!(amount > 0)) return;
    const cells = pass.cellRemovals?.[runId];
    const cell = cells?.[cellIndex];
    if (!cell) return;
    cell.removed += amount;
    if (Number.isFinite(event.capacity) && event.capacity > cell.capacity) {
        cell.capacity = event.capacity;
    }
}

/**
 * 记录逐格补入量（镜像 noteRemoval）。预览的补洞按这个速率走，不能用
 * 「上游流入 − 本格流出」反推：那个差值混了需求分配，不是真实插入。
 */
function noteInsertion(pass, runId, cellIndex, event, amount) {
    if (!(amount > 0)) return;
    const cells = pass.cellInsertions?.[runId];
    const cell = cells?.[cellIndex];
    if (!cell) return;
    cell.inserted += amount;
    if (Number.isFinite(event.capacity) && event.capacity > cell.capacity) {
        cell.capacity = event.capacity;
    }
}

/**
 * 记录分拣器实际搬运量；一个事件可能聚合同机器的多臂，按臂数均分。
 * 优化器用它判断某分拣器是否接近容量。
 */
function noteInserterUsage(pass, event, amount) {
    const indexes = event.inserterIndexes;
    if (!indexes || indexes.length === 0 || !(amount > 0)) return;
    const perInserter = amount / indexes.length;
    const capacityPer = Number.isFinite(event.capacity) ? event.capacity / indexes.length : Infinity;
    for (const index of indexes) {
        const previous = pass.inserterUsage.get(index) || {flow: 0, capacity: 0};
        pass.inserterUsage.set(index, {
            flow: previous.flow + perInserter,
            capacity: Number.isFinite(capacityPer) ? Math.max(previous.capacity, capacityPer) : previous.capacity,
        });
    }
}

function noteSorterLimit(pass, event, actual) {
    if (!Number.isFinite(event.capacity) || event.capacity <= 0) return;
    for (const inserterIndex of event.inserterIndexes) {
        const previous = pass.sorterLimited.get(inserterIndex) || {flow: 0, capacity: event.capacity};
        pass.sorterLimited.set(inserterIndex, {
            flow: Math.max(previous.flow, actual),
            capacity: Math.max(previous.capacity, event.capacity),
        });
    }
}

/**
 * 边界输入按“下游需要多少供多少”计算：需求有限时不得凭空把整条带灌满，
 * 否则输入带利用率与瓶颈会被高估。需求来自本 run 的取料事件（按分拣器容量
 * 分摊机器满负荷需求）以及下游并带 run 的需求份额；塔/仓汇视为无限需求，
 * 喷涂机汇按实际消耗（事件容量 = 被喷涂货物流量 ÷ 喷涂次数）。
 */
function computeRunDemands(order, runs, events, effects) {
    const local = new Map();
    const groups = new Map();
    for (const run of runs) local.set(run.id, 0);

    for (const run of runs) {
        for (const cell of events.removals[run.id]) {
            for (const event of cell) {
                if (event.kind === 'machine-input') {
                    const key = `${event.machineIndex}|${event.itemId}`;
                    if (!groups.has(key)) {
                        groups.set(key, {machineIndex: event.machineIndex, itemId: event.itemId, events: []});
                    }
                    groups.get(key).events.push(event);
                } else if (event.kind === 'sink-sprayer') {
                    // 喷涂机只按消耗取货：供料带的边界供料跟着消耗走，不灌满整条带
                    addLocal(event, event.capacity);
                } else if (event.kind === 'sink-transfer') {
                    // 带↔带转送搬多少由目标带链决定，同样不是无限需求（否则一条只在
                    // 中途分出转送分支的供料带会被整条灌满）。目标为首格的转送经下面的
                    // transferSuccessors 反向传播；落到目标中段的转送没有那条边（目标端
                    // 另有补料事件），按一个分拣器运力计
                    if (event.transferTargetRunId === undefined) addLocal(event, event.capacity);
                } else {
                    local.set(run.id, Infinity);
                }
            }
        }
        const tail = run.cells[run.cells.length - 1];
        const downstream = tail?.downstream;
        if (downstream && (downstream.kind === 'station' ||
            downstream.kind === 'storage')) {
            local.set(run.id, Infinity);
        }
    }

    // 机器输入需求：满负荷量按各分拣器容量比例分摊；容量无限时由该事件独自承担
    for (const group of groups.values()) {
        const full = effects.get(group.machineIndex)?.fullInputs.get(group.itemId) || 0;
        const caps = group.events.map((event) => event.capacity);
        const infiniteIndex = caps.findIndex((capacity) => !Number.isFinite(capacity));
        if (infiniteIndex >= 0) {
            group.events.forEach((event, index) => {
                if (index === infiniteIndex) addLocal(event, full);
            });
        } else {
            const total = caps.reduce((sum, capacity) => sum + capacity, 0);
            if (total > 0) {
                group.events.forEach((event, index) => {
                    addLocal(event, Math.min(full * (caps[index] / total), caps[index]));
                });
            }
        }
    }

    const successorOf = new Map();
    for (const run of runs) {
        if (run.head.kind !== 'merge') continue;
        for (const predecessor of run.mergePredecessorRuns) successorOf.set(predecessor, run.id);
    }

    const availability = new Map();
    const availabilityOf = (run) => {
        if (availability.has(run.id)) return availability.get(run.id);
        let value = 0;
        if (run.head.kind === 'merge') {
            value = run.mergePredecessorRuns.reduce((sum, id) => sum + availabilityOf(runs[id]), 0);
        } else if (run.head.kind === 'station' || run.head.kind === 'storage') {
            value = run.cellStates[0]?.capacity || 0;
        } else if (run.head.kind === 'external' && !run.hasProducer) {
            // 无头原料带：满物理带速 × 1 层（cellStates[0].capacity 已含默认层数）。
            value = run.cellStates[0]?.capacity || 0;
        }
        availability.set(run.id, value);
        return value;
    };

    // 并带各支路的供给潜力（按优先级顺序填充需求时用）：
    // 塔/仓/无头供料带为运力上限；产出/汇合支路为上一轮实际尾流（本轮迭代内收敛）
    const successorPotentialOf = (run) => {
        if (!run) return 0;
        if (run.head.kind === 'station' || run.head.kind === 'storage') return availabilityOf(run);
        if (run.head.kind === 'external' && !run.hasProducer) return availabilityOf(run);
        return Math.max(0, run.tailFlow || 0);
    };
    const successorAllocations = new Map(); // mergeRunId → Map<predId, share>

    const transferSuccessors = new Map();
    const transferIncomingCapacity = new Map();
    for (const run of runs) {
        for (const edge of run.transferHeadEdges || []) {
            if (!transferSuccessors.has(edge.sourceRunId)) transferSuccessors.set(edge.sourceRunId, []);
            transferSuccessors.get(edge.sourceRunId).push({targetRunId: run.id, capacity: edge.capacity, splitter: !!edge.splitter});
            if (Number.isFinite(edge.capacity)) {
                transferIncomingCapacity.set(run.id,
                    (transferIncomingCapacity.get(run.id) || 0) + edge.capacity);
            }
        }
    }

    // 转送目标带链末端直接输出（途中没有消费者）：带端出口是无限需求，
    // 与 headFlow 对 transfer 头的特判同口径——否则源带链不会为它供料
    for (const run of runs) {
        if (run.head.kind === 'transfer' && run.hasProducer
            && !run.cells[run.cells.length - 1]?.downstream
            && local.get(run.id) === 0) {
            local.set(run.id, Infinity);
        }
    }
    const effective = new Map();
    const reverseOrder = [...order].reverse();
    for (const run of reverseOrder) {
        let demand = local.get(run.id) || 0;
        const successorId = successorOf.get(run.id);
        if (successorId !== undefined) {
            const successorDemand = effective.get(successorId);
            if (successorDemand === Infinity) {
                demand = Infinity;
            } else if (successorDemand > 0) {
                // 并带分配：有直行支路时按优先级顺序填充（mergePredecessorRuns 已排序）——
                // 直行支路先以供给潜力满足需求，其余支路按潜力补差（拐弯让直行）；
                // 无可识别直行支路（真实蓝图罕见：游戏并带必有直行槽位）时回退按供给潜力比例分配
                let allocation = successorAllocations.get(successorId);
                if (!allocation) {
                    allocation = new Map();
                    const predecessorIds = runs[successorId].mergePredecessorRuns;
                    if (runs[successorId].mergeStraightRunId == null) {
                        const weights = predecessorIds.map((id) => successorPotentialOf(runs[id]));
                        const total = weights.reduce((sum, w) => sum + w, 0);
                        predecessorIds.forEach((predId, index) => {
                            allocation.set(predId, total > 0 ? successorDemand * (weights[index] / total) : 0);
                        });
                    } else {
                        let remaining = successorDemand;
                        for (const predId of predecessorIds) {
                            const share = Math.min(remaining, successorPotentialOf(runs[predId]));
                            allocation.set(predId, share);
                            remaining -= share;
                        }
                    }
                    successorAllocations.set(successorId, allocation);
                }
                demand += allocation.get(run.id) || 0;
            }
        }
        for (const edge of transferSuccessors.get(run.id) || []) {
            const targetDemand = effective.get(edge.targetRunId);
            if (targetDemand === undefined) continue;
            if (edge.splitter) {
                // 分流器无运力上限：出带需求全量传导回入带
                if (targetDemand === Infinity) demand = Infinity;
                else if (targetDemand > 0) demand += targetDemand;
                continue;
            }
            const totalCapacity = transferIncomingCapacity.get(edge.targetRunId) || 0;
            if (targetDemand === Infinity) {
                demand = Infinity;
            } else if (targetDemand > 0 && totalCapacity > 0) {
                demand += targetDemand * (edge.capacity / totalCapacity);
            }
        }
        effective.set(run.id, demand);
    }
    return effective;

    function addLocal(event, amount) {
        if (!(amount > 0)) return;
        const current = local.get(event.runId) || 0;
        if (current !== Infinity) local.set(event.runId, current + amount);
    }
}

/**
 * 该 run 的货是否源自某台分馏塔的回流口（塔直连出来或经转送边转入）。
 * 直连口以 head.machineIndex 判定；转送口看来源 run 的头（分流器/带带分拣器转入）。
 */
function isFractionatorReturnRun(run, runs, graph) {
    const head = run?.head;
    if (head?.kind === 'machine') return !!graph.machines.get(head.machineIndex)?.fractionator;
    if (head?.kind === 'transfer') {
        return (head.edges || []).some((edge) => {
            const source = runs[edge.sourceRunId];
            return source?.head?.kind === 'machine' && !!graph.machines.get(source.head.machineIndex)?.fractionator;
        });
    }
    return false;
}

function headFlow(run, runs, firstState, demands, graph = null) {
    const head = run.head;
    if (head.kind === 'merge') {
        return run.mergePredecessorRuns.reduce((sum, id) => sum + (runs[id]?.tailFlow || 0), 0);
    }
    if (head.kind === 'machine') return 0;
    if (head.kind === 'splitter') return 0;
    if (head.kind === 'transfer') {
        let available = 0;
        for (const edge of head.edges) {
            const source = runs[edge.sourceRunId];
            available += Math.min(edge.capacity, source?.transferOut?.get(edge.inserterIndex) || 0);
        }
        const demand = demands.get(run.id) || 0;
        if (demand !== Infinity && demand <= 0 && run.hasProducer) {
            const tail = run.cells[run.cells.length - 1];
            if (!tail?.downstream) return available;
        }
        return demand === Infinity ? available : Math.min(available, demand);
    }

    let available;
    if (head.kind === 'station' || head.kind === 'storage' || head.kind === 'extractor') {
        // 塔/仓/采集边界出带：满物理带速 × 头部层数（塔默认 4 层）。
        available = firstState.capacity;
    } else {
        // 无头带：有生产者插入时是收集/连接带，不额外供料；否则按满物理带速 ×1 层。
        available = run.hasProducer ? 0 : firstState.capacity;
    }
    const demand = demands.get(run.id) || 0;
    if (demand === Infinity) return available;
    if (graph) {
        // 分馏塔回流已并入同一汇合带时，外部补料只补回流量之外的缺口（净流量）：
        // 回流量取上一轮带尾流（本轮回流链尚未处理时）或本轮已处理值，迭代后收敛为净补料，
        // 否则新鲜氢带按毛需求量供料、带流量与外部供给记账双双虚高一个循环量。
        const successor = runs.find((candidate) => candidate.head.kind === 'merge'
            && candidate.itemId === run.itemId
            && (candidate.mergePredecessorRuns || []).includes(run.id));
        if (successor) {
            const preds = successor.mergePredecessorRuns;
            const externalPreds = preds.filter((id) => runs[id]?.head?.kind === 'external');
            const returned = preds
                .filter((id) => id !== run.id && isFractionatorReturnRun(runs[id], runs, graph))
                .reduce((sum, id) => sum + (runs[id]?.tailFlow || 0), 0);
            if (externalPreds.length === 1 && returned > 0) {
                return Math.min(available, Math.max(0, demand - returned));
            }
        }
    }
    return Math.min(available, demand);
}

function computeMachineRate(machine, effect, received, inserted) {
    const rec = received.get(machine.index) || new Map();
    const ins = inserted.get(machine.index) || new Map();
    let rate = 1;
    let constrained = false;
    for (const [itemId, full] of effect.fullInputs) {
        if (!(full > 0)) continue;
        constrained = true;
        rate = Math.min(rate, (rec.get(itemId) || 0) / full);
    }
    for (const [itemId, full] of effect.fullOutputs) {
        if (!(full > 0)) continue;
        constrained = true;
        rate = Math.min(rate, (ins.get(itemId) || 0) / full);
    }
    if (!constrained) return 0;
    return Math.max(0, Math.min(1, rate));
}

function collectBottlenecks(pass, runs) {
    const beltEntries = new Map();
    runs.forEach((run, runId) => {
        let best = null;
        pass.cellLoads[runId].forEach((cell, cellIndex) => {
            if (!(cell.capacity > 0) || cell.load <= 0) return;
            const utilization = Math.min(1, cell.load / cell.capacity);
            if (!best || utilization > best.utilization) {
                best = {
                    type: 'belt',
                    index: run.cells[cellIndex].index,
                    itemId: cell.itemId,
                    flow: cell.load,
                    capacity: cell.capacity,
                    utilization,
                };
            }
        });
        if (best && best.utilization >= UTILIZATION_REPORT_THRESHOLD) {
            beltEntries.set(best.index, best);
        }
    });
    // 原生/游戏里实际运走的是容量；上游需求超过容量时单独记录 demandFlow，
    // 不要把 utilization 写成 >100%，否则 UI 会误读为“带负载 195%”。
    for (const capped of pass.beltCapped) {
        if (!(capped.capacity > 0) || capped.flow <= capped.capacity + 1e-9) continue;
        const existing = beltEntries.get(capped.beltIndex);
        const entry = existing || {
            type: 'belt',
            index: capped.beltIndex,
            itemId: capped.itemId,
            flow: capped.capacity,
            capacity: capped.capacity,
            utilization: 1,
        };
        entry.flow = Math.min(entry.flow, capped.capacity);
        entry.utilization = entry.capacity > 0 ? Math.min(1, entry.flow / entry.capacity) : 1;
        entry.requestedFlow = capped.flow;
        entry.demandUtilization = capped.flow / capped.capacity;
        entry.overflow = capped.flow - capped.capacity;
        entry.reason = `${capped.reason}（实际被钳到运力）`;
        beltEntries.set(capped.beltIndex, entry);
    }
    const bottlenecks = [...beltEntries.values()];
    pass.sorterLimited.forEach((value, index) => {
        if (value.capacity > 0 && value.flow / value.capacity >= UTILIZATION_REPORT_THRESHOLD) {
            bottlenecks.push({
                type: 'sorter',
                index,
                itemId: 0,
                flow: value.flow,
                capacity: value.capacity,
                utilization: Math.min(1, value.flow / value.capacity),
            });
        }
    });
    return bottlenecks
        .sort(compareBottlenecks)
        .slice(0, BOTTLENECK_LIMIT);
}

/** 超载带按“需求利用率”优先，其余按实际利用率。 */
function compareBottlenecks(a, b) {
    const av = a.demandUtilization ?? a.utilization;
    const bv = b.demandUtilization ?? b.utilization;
    return bv - av;
}

/**
 * 端口静态瓶颈：分拣器满负荷需求超过自身容量时，即使迭代后机器降速使
 * 实际搬运量恰好等于容量，也应报告该分拣器为瓶颈。
 */
function mergePortBottlenecks(bottlenecks, events) {
    const seen = new Set(bottlenecks
        .filter((entry) => entry.type === 'sorter')
        .map((entry) => entry.index));
    const all = [...events.removals, ...events.insertions];
    for (const cells of all) {
        for (const cell of cells) {
            for (const event of cell) {
                if (!Number.isFinite(event.capacity) || !(event.capacity > 0)) continue;
                if (!(event.fullDemand > event.capacity + 1e-9)) continue;
                const index = event.inserterIndexes[0];
                if (index === undefined || seen.has(index)) continue;
                seen.add(index);
                bottlenecks.push({
                    type: 'sorter',
                    index,
                    itemId: event.itemId,
                    flow: event.capacity,
                    capacity: event.capacity,
                    utilization: 1,
                });
            }
        }
    }
    // 机器↔机器直连：两端满负荷需求超过分拣器运力时同样算静态瓶颈
    for (const link of events.machineLinks || []) {
        if (!(link.capacity > 0) || !(link.fullDemand > link.capacity + 1e-9)) continue;
        if (seen.has(link.inserterIndex)) continue;
        seen.add(link.inserterIndex);
        bottlenecks.push({
            type: 'sorter',
            index: link.inserterIndex,
            itemId: link.itemId,
            flow: link.capacity,
            capacity: link.capacity,
            utilization: 1,
        });
    }
    bottlenecks.sort(compareBottlenecks);
    return bottlenecks.slice(0, BOTTLENECK_LIMIT);
}

function addMachineFlowBottlenecks(flow, graph, effects) {
    for (const machine of graph.machines.values()) {
        if (machine.rate >= 0.999) continue;
        const effect = effects.get(machine.index);
        const [itemId, capacity] = effect.fullOutputs.entries().next().value || [0, 0];
        flow.bottlenecks.push({
            type: 'machine',
            index: machine.index,
            itemId,
            flow: capacity * machine.rate,
            capacity,
            utilization: machine.rate,
        });
    }
    flow.bottlenecks.sort(compareBottlenecks);
    flow.bottlenecks.splice(BOTTLENECK_LIMIT);
}
