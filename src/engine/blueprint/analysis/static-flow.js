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
    const order = topoOrder(runs);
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
        runGraph: buildRunGraph({graph, flow, items: options.items || null, effects}),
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
            run.mergePredecessorRuns = [...new Set(run.head.upstreamBelts.map((index) => runIdOfBelt.get(index)))];
        }
        for (const belt of run.cells) {
            if (belt.headSource?.kind === 'machine') run.hasProducer = true;
        }
    }
    for (const ins of graph.inserters.values()) {
        if (ins.invalid) continue;
        if (ins.from.kind === 'machine' && ins.to.kind === 'belt') {
            const runId = runIdOfBelt.get(ins.to.index);
            if (runId !== undefined) runs[runId].hasProducer = true;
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
    if (source.kind === 'machine') return {kind: 'machine', machineIndex: source.index};
    if (source.kind === 'splitter') return {kind: 'splitter', splitterIndex: source.index};
    if (source.kind === 'dispenser') return {kind: 'dispenser', dispenserIndex: source.index};
    return {kind: 'external', beltIndex: belt.index};
}

function topoOrder(runs) {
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
        for (const predecessor of run.mergePredecessorRuns) visit(runs[predecessor]);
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
 * 机器全负荷速率与喷涂效果；sprayed 依据输入端口所在带格的喷涂状态。
 */
function prepareMachineRates(graph, specs, sprayInfo, runs) {
    const effects = new Map();
    for (const machine of graph.machines.values()) {
        const spec = specs.get(machine.index) || {inputs: new Map(), outputs: new Map()};
        let sprayed = machine.baseInputs.length > 0;
        for (const entry of machine.baseInputs) {
            const port = spec.inputs.get(entry.itemId);
            if (!port || port.points.length === 0) {
                sprayed = false;
                break;
            }
            for (const point of port.points) {
                const state = runs[point.runId]?.cellStates[point.cellIndex];
                if (!state || state.sprayLevel <= 0) {
                    sprayed = false;
                    break;
                }
            }
            if (!sprayed) break;
        }

        const mode = machine.productionMode;
        let speedMultiplier = 1;
        let productMultiplier = 1;
        let effectApplied = false;
        // 原料全部被喷涂才有增产等级（游戏取所有原料增产等级的最小值）；
        // 模式只有加速/额外产出两种，没有“未启用”
        if (sprayed && sprayInfo.level > 0) {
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
        effects.set(machine.index, {fullInputs, fullOutputs, sprayEffected: effectApplied});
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

    const edges = new Map();
    for (const [component, producerSet] of producers) {
        const consumerSet = consumers.get(component);
        if (!consumerSet) continue;
        for (const producer of producerSet) {
            for (const consumer of consumerSet) {
                if (producer === consumer) {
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
    const visit = (node) => {
        color.set(node, 1);
        for (const next of edges.get(node) || []) {
            if (color.get(next) === 1) {
                throw new AnalysisError(
                    ANALYSIS_ERROR.UNSUPPORTED_FLOW,
                    `机器依赖存在环：${node} → ${next}`,
                    {machines: [node, next]},
                );
            }
            if (!color.get(next)) visit(next);
        }
        color.set(node, 2);
    };
    for (const machine of graph.machines.keys()) {
        if (!color.get(machine)) visit(machine);
    }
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
        if (fromBelt && toBelt) {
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
        const position = runOfBelt.get(belt.index);
        if (!position) continue;
        const run = runs[position.runId];
        const isHead = position.cellIndex === 0;
        const isTail = position.cellIndex === run.cells.length - 1;
        if (isHead && belt.headSource?.kind === 'machine') {
            const machine = graph.machines.get(belt.headSource.index);
            if (machine) {
                push(insertions, belt, {
                    kind: 'machine-output',
                    machineIndex: machine.index,
                    itemId: beltItems.get(belt.index) || 0,
                    capacity: Infinity,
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
    }

    assignEventFullDemand(removals, effects, 'fullInputs');
    assignEventFullDemand(insertions, effects, 'fullOutputs');
    assignLinkFullDemand(machineLinks, effects);

    const sortEvents = (list) => list.sort((a, b) =>
        (a.inserterIndexes[0] ?? 0) - (b.inserterIndexes[0] ?? 0));
    removals.forEach((run) => run.forEach(sortEvents));
    insertions.forEach((run) => run.forEach(sortEvents));
    // 分流器：入带按每个出带口各建一个 sink-splitter 取料事件（无运力上限，份额按出带需求在公平分配时定）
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
                });
            }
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
 * 在静态带流外层做物品守恒校正：
 *  - 机器率求解仍用现有 run/事件/分拣器容量；
 *  - 每轮统计 produced / consumed / 外供边界；
 *  - consumed > produced + 外供时，按缺口比例收紧消费机器的 rate 上限，再重跑；
 *  - 这是 DAG 逐层传播的守恒兜底，不使用 LP。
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
    let flow = null;
    for (let round = 0; round < 12; round += 1) {
        flow = solveRates(order, runs, events, effects, graph, caps, intakes);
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
        for (const [itemId, produced] of flow.produced) {
            const consumed = flow.consumed.get(itemId) || 0;
            if (!(consumed > 1e-9) || produced <= consumed + 1e-7) continue;
            const shipped = (flow.stationIn.get(itemId) || 0) + (flow.storageIn.get(itemId) || 0);
            const wanted = Math.min(produced, consumed + shipped);
            if (wanted <= 1e-9 || produced <= wanted + 1e-7) continue;
            const factor = wanted / produced;
            for (const machine of graph.machines.values()) {
                if (!(effects.get(machine.index)?.fullOutputs.get(itemId) > 0)) continue;
                const next = machine.rate * factor;
                const previous = caps.get(machine.index) ?? 1;
                if (next < previous - 1e-9) {
                    caps.set(machine.index, next);
                    changed = true;
                }
            }
        }
        if (!changed) break;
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

function solveRates(order, runs, events, effects, graph, rateCaps = null, intakes = []) {
    const machines = [...graph.machines.values()];
    for (const machine of machines) machine.rate = rateCaps?.get(machine.index) ?? 1;

    let pass = null;
    // 上一轮各带格载荷：喷涂机消耗由被喷涂货物的流量决定，取货点读的是上一轮数据
    let loads = null;
    // 上一轮各机器的获得/插入量：机器直连的目标侧需求读的是上一轮数据
    let previous = null;
    for (const link of events.machineLinks) link.lastMoved = 0;
    for (let iteration = 0; iteration < MAX_SOLVE_ITERATIONS; iteration += 1) {
        pass = runPass(order, runs, events, effects, graph, intakes, loads, previous, rateCaps);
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
        if (intakes.length > 0) {
            // 带格载荷没稳定之前不能停，否则供料带用的是过期消耗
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
        let flow = headFlow(run, runs, headStateInfo, demands);
        run.headFlow = flow; // 供 run 图展示：链首入流（输入 run 在首格即被取走时带格载荷全为 0）
        if (!run.hasProducer && run.head.kind === 'external') {
            addTo(pass.externalSupply, run.itemId, flow);
        } else if (run.head.kind === 'station' || run.head.kind === 'storage') {
            addTo(pass.externalSupply, run.itemId, flow);
        }
        // 外部来源（塔/仓出带）跟踪：按比例归属被消耗的部分
        if (run.head.kind === 'station') {
            run.externalRemaining = flow;
            run.externalKind = 'station';
        } else if (run.head.kind === 'storage') {
            run.externalRemaining = flow;
            run.externalKind = 'storage';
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

            // 插入：机器输出 / 塔仓补料
            for (const event of events.insertions[run.id][cellIndex]) {
                let want;
                if (event.kind === 'machine-output') {
                    want = remainingOutput.get(event.machineIndex)?.get(event.itemId) || 0;
                } else {
                    want = Infinity;
                }
                const room = Math.max(0, capacity - flow);
                const add = Math.min(want, event.capacity, room, event.outputCap ?? Infinity);
                if (add > 0) {
                    flow += add;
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
                }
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
    let totalDemand = 0;
    let producerCount = 0;
    for (const cell of events.insertions[run.id]) {
        for (const event of cell) {
            if (event.kind === 'machine-output') {
                const remaining = remainingOutput.get(event.machineIndex)?.get(event.itemId) || 0;
                totalDemand += Math.min(remaining, event.capacity);
                producerCount += 1;
            } else if (event.kind === 'external-source') {
                totalDemand += event.capacity;
                producerCount += 1;
            }
        }
    }
    if (producerCount === 0 || totalDemand <= 0) return;

    const capacities = run.cellStates.map((state) => state.capacity);
    const runCapacity = capacities.length > 0 ? Math.min(...capacities) : 0;
    const head = headFlow(run, runs, run.cellStates[0], demands);
    const available = Math.max(0, runCapacity - head);
    const share = Math.min(1, available / totalDemand);
    for (const cell of events.insertions[run.id]) {
        for (const event of cell) {
            if (event.kind === 'machine-output') {
                const remaining = remainingOutput.get(event.machineIndex)?.get(event.itemId) || 0;
                event.outputCap = Math.min(remaining, event.capacity) * share;
            } else if (event.kind === 'external-source') {
                event.outputCap = event.capacity * share;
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
    const weightOf = (event) => {
        if (event.kind === 'machine-input') {
            const rateCap = rateCaps?.get(event.machineIndex) ?? 1;
            if (Number.isFinite(event.fullDemand)) return event.fullDemand * rateCap;
            const remaining = remainingInput.get(event.machineIndex)?.get(event.itemId) || 0;
            return Math.min(remaining, event.capacity);
        }
        if (event.kind === 'sink-transfer') {
            const targetDemand = event.transferTargetRunId !== undefined
                ? demands.get(event.transferTargetRunId)
                : null;
            return Number.isFinite(targetDemand) ? targetDemand : event.capacity;
        }
        if (event.kind === 'sink-splitter') {
            const targetDemand = event.transferTargetRunId !== undefined
                ? demands.get(event.transferTargetRunId)
                : null;
            return Number.isFinite(targetDemand) ? targetDemand : Infinity;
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
    // 无限需求（出带无限排空）按有限需求总和封顶权重，避免份额被 ∞ 吞成 0
    const infiniteUnit = finiteSum > 0 ? finiteSum : Math.max(budget, 1);
    const effectiveTotal = finiteSum + infiniteCount * infiniteUnit;
    const share = effectiveTotal > 0 ? Math.min(1, budget / effectiveTotal) : 1;
    for (const {event, weight} of weightList) {
        event.takeCap = (Number.isFinite(weight) ? weight : infiniteUnit) * share;
    }
}

/**
 * 输入来源（塔/仓出带）的流量被消耗时，按比例记入 stationOut/storageOut。
 */
function consumeExternal(run, pass, take, flowBefore, itemId) {
    if (!(run.externalRemaining > 0) || !(flowBefore > 0) || !(take > 0)) return;
    const externalShare = Math.min(run.externalRemaining, take * (run.externalRemaining / flowBefore));
    run.externalRemaining -= externalShare;
    if (run.externalKind === 'station' || run.externalKind === 'mixed') {
        pass.stationOut.set(itemId, (pass.stationOut.get(itemId) || 0) + externalShare);
    } else if (run.externalKind === 'storage') {
        pass.storageOut.set(itemId, (pass.storageOut.get(itemId) || 0) + externalShare);
        if (run.head?.kind === 'storage') {
            const boxIndex = run.head.storageIndex;
            let byItem = pass.storageOutByBox.get(boxIndex);
            if (!byItem) { byItem = new Map(); pass.storageOutByBox.set(boxIndex, byItem); }
            byItem.set(itemId, (byItem.get(itemId) || 0) + externalShare);
        }
    }
}

function attributeExternalOutflow(run, pass, amount) {
    if (!(amount > 0)) return;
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
                const predecessorIds = runs[successorId].mergePredecessorRuns;
                const weights = predecessorIds.map((id) => availabilityOf(runs[id]));
                const total = weights.reduce((sum, weight) => sum + weight, 0);
                const index = predecessorIds.indexOf(run.id);
                if (total > 0) demand += successorDemand * (weights[index] / total);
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

function headFlow(run, runs, firstState, demands) {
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
    if (head.kind === 'station' || head.kind === 'storage') {
        // 塔/仓出带：满物理带速 × 头部层数（塔默认 4 层）。
        available = firstState.capacity;
    } else {
        // 无头带：有生产者插入时是收集/连接带，不额外供料；否则按满物理带速 ×1 层。
        available = run.hasProducer ? 0 : firstState.capacity;
    }
    const demand = demands.get(run.id) || 0;
    if (demand === Infinity) return available;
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
