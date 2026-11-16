/**
 * 静态带流：带链 run、端口事件、机器/分拣器/带容量与瓶颈。
 *
 * 模型边界（docs/蓝图分析器.md §5）：
 *  - 只支持有序、流向确定的图：带链由 outputObjIdx 方向确定，并带由多个上游汇入；
 *  - 环路（带环或机器依赖环）→ AN_E_UNSUPPORTED_FLOW，不使用 LP 兜底；
 *  - 同一带链有多个消费者时按带位上游优先分配（游戏里上游端口先拿到物品），
 *    不静默均分；多个不同配方消费者共享且供给不足时给出 AN_W_UNSORTED_FLOW；
 *  - 机器执行率迭代到稳定；不收敛视为不支持。
 *
 * 口径：原料边界按满物理带速 × 头部层数供料（无头带 1 层、物流塔出带 4 层）；
 * 不读取带 parameters[1] 的标记代号/速率。机器执行率受输入可得量、
 * 分拣器运力、输出带容量与输出分拣器运力共同约束；最终产物/塔仓剩余由 final-products 汇总。
 */

import {
    ANALYSIS_ERROR, ANALYSIS_WARNING, AnalysisError,
    PRODUCTION_MODE, PROLIFERATOR_EFFECTS,
} from './rules.js';
import {advanceCell, headState, indexBeltDevices} from './stacking.js';
import {buildRunGraph} from './run-graph.js';

const MAX_SOLVE_ITERATIONS = 80;
const RATE_EPSILON = 1e-7;
const BOTTLENECK_LIMIT = 100;
const UTILIZATION_REPORT_THRESHOLD = 0.9;

/**
 * 静态带流求解。
 * @param {Object} graph
 * @param {Map<number, number>} beltItems
 * @param {{level: number, sources: Array}} sprayInfo
 * @returns {Object}
 */
export function solveStaticFlow(graph, beltItems, sprayInfo, options = {}) {
    const runs = buildRuns(graph, beltItems);
    if (runs.length === 0 && graph.belts.size > 0) {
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
    computeCellStates(order, runs, devices);

    const specs = collectMachinePorts(graph, beltItems, runOfBelt);
    const effects = prepareMachineRates(graph, specs, sprayInfo, runs);
    detectMachineCycles(graph);
    const events = buildRunEvents(graph, beltItems, runOfBelt, runs, specs, effects);
    warnUnsortedConsumers(runs, events, graph);

    const flow = solveWithConservation(order, runs, events, effects, graph);
    addMachineFlowBottlenecks(flow, graph, effects);

    return {
        runs: runs.map((run) => ({
            id: run.id,
            head: run.head,
            belts: run.cells.map((belt) => belt.index),
            itemId: run.itemId,
            tailFlow: run.tailFlow,
            hasProducer: run.hasProducer,
        })),
        runGraph: buildRunGraph({graph, runs, specs, flow, items: options.items || null}),
        machineRates: [...graph.machines.values()].map((machine) => {
            const effect = effects.get(machine.index);
            return {
                index: machine.index,
                recipeId: machine.recipeId,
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
        bottlenecks: flow.bottlenecks,
        produced: flow.produced,
        consumed: flow.consumed,
        groundExit: flow.groundExit,
        stationIn: flow.stationIn,
        stationOut: flow.stationOut,
        storageIn: flow.storageIn,
        storageOut: flow.storageOut,
        sprayerFeed: flow.sprayerFeed,
        beltUsage: flow.beltUsage,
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
    const belts = [...graph.belts.values()].sort((a, b) => a.index - b.index);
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

    if (assigned.size !== graph.belts.size) {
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

function computeCellStates(order, runs, devices) {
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
        }
        let state = headState(first, {
            upstreamLayers,
            upstreamSprayLevels,
        });
        run.cellStates = [];
        for (const belt of run.cells) {
            state = advanceCell(belt, state, devices);
            run.cellStates.push(state);
        }
        run.tailState = state;
    }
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
            const machine = graph.machines.get(other.index);
            if (!machine) continue;
            const spec = ensure(machine);
            const beltToMachine = ins.from.kind === 'belt';
            const itemId = ins.filterId || beltItem;
            if (!itemId) {
                graph.warnings.push({
                    code: ANALYSIS_WARNING.UNSORTED_FLOW,
                    message: `分拣器 ${ins.index} 连接机器 ${machine.index} 但物品未知，已忽略`,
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
        if (sprayed && sprayInfo.level > 0 && mode !== PRODUCTION_MODE.NONE) {
            const effect = PROLIFERATOR_EFFECTS[sprayInfo.level];
            if (mode === PRODUCTION_MODE.SPEED) {
                speedMultiplier = effect.speed;
                effectApplied = true;
            } else if (mode === PRODUCTION_MODE.PRODUCT) {
                productMultiplier = effect.product;
                effectApplied = true;
            } else if (mode === PRODUCTION_MODE.LENS) {
                graph.warnings.push({
                    code: ANALYSIS_WARNING.LENS_UNSUPPORTED,
                    message: `机器 ${machine.index} 使用透镜增产模式，分析按无效果处理`,
                });
            }
        }

        const fullInputs = new Map();
        const fullOutputs = new Map();
        for (const entry of machine.baseInputs) {
            const rate = entry.perCraft * machine.craftsPerMinute * speedMultiplier;
            if (rate > 0) fullInputs.set(entry.itemId, (fullInputs.get(entry.itemId) || 0) + rate);
        }
        for (const entry of machine.baseOutputs) {
            const rate = entry.perCraft * machine.craftsPerMinute * productMultiplier;
            if (rate > 0) fullOutputs.set(entry.itemId, (fullOutputs.get(entry.itemId) || 0) + rate);
        }
        effects.set(machine.index, {fullInputs, fullOutputs, sprayEffected: effectApplied});
    }
    return effects;
}

/**
 * 机器依赖环：输出带链 → 同带链上的输入机器。塔/仓是边界，不在此连边。
 */
function detectMachineCycles(graph) {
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

function buildRunEvents(graph, beltItems, runOfBelt, runs, specs, effects) {
    const removals = runs.map((run) => run.cells.map(() => []));
    const insertions = runs.map((run) => run.cells.map(() => []));
    const directInputs = new Map();
    const directOutputs = new Map();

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
            push(removals, fromBelt, {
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
            push(removals, fromBelt, {
                kind: 'sink-sprayer',
                index: ins.to.index,
                itemId: ins.filterId || itemFromBelt(fromBelt),
                capacity: ins.capacityPerMinute,
                inserterIndexes: [ins.index],
            });
        }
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

    const sortEvents = (list) => list.sort((a, b) =>
        (a.inserterIndexes[0] ?? 0) - (b.inserterIndexes[0] ?? 0));
    removals.forEach((run) => run.forEach(sortEvents));
    insertions.forEach((run) => run.forEach(sortEvents));
    return {removals, insertions, directInputs, directOutputs};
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

/**
 * 同一带链多个不同配方消费者：按带位上游优先是模型选择，给出警告。
 */
function warnUnsortedConsumers(runs, events, graph) {
    for (const run of runs) {
        const recipes = new Set();
        let consumerCount = 0;
        for (const cell of events.removals[run.id]) {
            for (const event of cell) {
                if (event.kind !== 'machine-input') continue;
                consumerCount += 1;
                const machine = graph.machines.get(event.machineIndex);
                if (machine) recipes.add(machine.recipeId);
            }
        }
        if (consumerCount > 1 && recipes.size > 1) {
            graph.warnings.push({
                code: ANALYSIS_WARNING.UNSORTED_FLOW,
                message: `带链（${run.cells.map((belt) => belt.index).join(',')}）有多个不同配方的消费者，按带位上游优先分配`,
            });
        }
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
 * @returns {Object} flow
 */
function solveWithConservation(order, runs, events, effects, graph) {
    const caps = new Map();
    let flow = null;
    for (let round = 0; round < 12; round += 1) {
        flow = solveRates(order, runs, events, effects, graph, caps);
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

function solveRates(order, runs, events, effects, graph, rateCaps = null) {
    const machines = [...graph.machines.values()];
    for (const machine of machines) machine.rate = rateCaps?.get(machine.index) ?? 1;

    let pass = null;
    for (let iteration = 0; iteration < MAX_SOLVE_ITERATIONS; iteration += 1) {
        pass = runPass(order, runs, events, effects, graph);
        let maxDelta = 0;
        for (const machine of machines) {
            const effect = effects.get(machine.index);
            const cap = rateCaps?.get(machine.index) ?? 1;
            const newRate = Math.min(cap, computeMachineRate(machine, effect, pass.received, pass.inserted));
            maxDelta = Math.max(maxDelta, Math.abs(newRate - machine.rate));
            machine.rate = newRate;
        }
        if (maxDelta < RATE_EPSILON) break;
        if (iteration === MAX_SOLVE_ITERATIONS - 1) {
            throw new AnalysisError(
                ANALYSIS_ERROR.UNSUPPORTED_FLOW,
                `静态带流在 ${MAX_SOLVE_ITERATIONS} 次迭代内没有稳定，可能依赖非静态分配`,
            );
        }
    }

    const produced = new Map();
    const consumed = new Map();
    for (const machine of machines) {
        const effect = effects.get(machine.index);
        for (const [itemId, full] of effect.fullInputs) {
            consumed.set(itemId, (consumed.get(itemId) || 0) + full * machine.rate);
        }
        for (const [itemId, full] of effect.fullOutputs) {
            produced.set(itemId, (produced.get(itemId) || 0) + full * machine.rate);
        }
    }

    return {
        produced,
        consumed,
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
            return {
                index: belt.index,
                runId,
                cellIndex,
                itemId: run.itemId,
                flow: cell.load,
                capacity: cell.capacity,
                utilization: cell.capacity > 0 ? cell.load / cell.capacity : 0,
            };
        })),
    };
}

function runPass(order, runs, events, effects, graph) {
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
        sprayerFeed: new Map(),
        externalSupply: new Map(),
        cellLoads: runs.map((run) => run.cells.map(() => ({load: 0, capacity: 0, itemId: 0}))),
        beltCapped: [],
        sorterLimited: new Map(),
        inserterUsage: new Map(),
    };
    for (const run of runs) run.transferOut = new Map();
    const addTo = (map, itemId, amount) => {
        if (!(amount > 0)) return;
        map.set(itemId, (map.get(itemId) || 0) + amount);
    };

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
                        else if (link.kind === 'storage') addTo(pass.storageIn, itemId, add * (link.capacity / entry.capacity));
                        else if (link.kind === 'sprayer') addTo(pass.sprayerFeed, itemId, add * (link.capacity / entry.capacity));
                    }
                }
            }
        }
    }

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
        applyFairShares(run, runs, events, remainingInput, remainingOutput, demands);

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
                        if (event.kind === 'sink-station') addTo(pass.stationIn, event.itemId, take);
                        else if (event.kind === 'sink-storage') addTo(pass.storageIn, event.itemId, take);
                        else if (event.kind === 'sink-sprayer') addTo(pass.sprayerFeed, event.itemId, take);
                        noteInserterUsage(pass, event, take);
                        consumeExternal(run, pass, take, flowBefore, event.itemId);
                    }
                    if (take + 1e-9 < Math.min(event.capacity, flowBefore)) {
                        noteSorterLimit(pass, event, take);
                    }
                    if (event.kind === 'sink-transfer') {
                        run.transferOut.set(event.inserterIndexes[0], take);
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
                        else if (event.sourceKind === 'storage') addTo(pass.storageOut, event.itemId, add);
                    }
                    noteInserterUsage(pass, event, add);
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
        const tail = run.cells[run.cells.length - 1];
        const downstream = tail.downstream;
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
            attributeExternalOutflow(run, pass, run.externalRemaining);
        } else if (downstream.kind === 'sprayer') {
            addTo(pass.sprayerFeed, run.itemId, flow);
            attributeExternalOutflow(run, pass, run.externalRemaining);
        } else if (downstream.kind === 'machine' || downstream.kind === 'belt') {
            // 机器直连在事件里处理；并带由下游 run 汇总
        } else {
            graph.warnings.push({
                code: ANALYSIS_WARNING.UNSUPPORTED_BUILDING,
                message: `带 ${tail.index} 的末端建筑 ${downstream.kind}:${downstream.index} 未建模，剩余流量按地面出口处理`,
            });
            addTo(pass.groundExit, run.itemId, flow);
        }
    }
    return pass;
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
 * 按“本 run 可得流量 / 全体机器输入需求”的比例给每个机器输入事件设置取料上限。
 * 只有多个消费者时才生效；单消费者保持原样。
 */
function applyFairShares(run, runs, events, remainingInput, remainingOutput, demands) {
    let totalDemand = 0;
    let consumerCount = 0;
    for (const cell of events.removals[run.id]) {
        for (const event of cell) {
            if (event.kind === 'machine-input') {
                const remaining = remainingInput.get(event.machineIndex)?.get(event.itemId) || 0;
                totalDemand += Math.min(remaining, event.capacity);
            } else if (event.kind === 'sink-transfer') {
                const targetDemand = event.transferTargetRunId !== undefined
                    ? demands.get(event.transferTargetRunId)
                    : null;
                totalDemand += Number.isFinite(targetDemand) ? targetDemand : event.capacity;
            } else if (event.kind === 'sink-station' ||
                event.kind === 'sink-storage' || event.kind === 'sink-sprayer') {
                totalDemand += event.capacity;
            } else {
                continue;
            }
            consumerCount += 1;
        }
    }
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
    const share = Math.min(1, budget / totalDemand);
    for (const cell of events.removals[run.id]) {
        for (const event of cell) {
            let weight = 0;
            if (event.kind === 'machine-input') {
                const remaining = remainingInput.get(event.machineIndex)?.get(event.itemId) || 0;
                weight = Math.min(remaining, event.capacity);
            } else if (event.kind === 'sink-transfer') {
                const targetDemand = event.transferTargetRunId !== undefined
                    ? demands.get(event.transferTargetRunId)
                    : null;
                weight = Number.isFinite(targetDemand) ? targetDemand : event.capacity;
            } else if (event.kind === 'sink-station' ||
                event.kind === 'sink-storage' || event.kind === 'sink-sprayer') {
                weight = event.capacity;
            } else {
                continue;
            }
            event.takeCap = weight * share;
        }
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
    }
}

function attributeExternalOutflow(run, pass, amount) {
    if (!(amount > 0)) return;
    if (run.externalKind === 'station' || run.externalKind === 'mixed') {
        pass.stationOut.set(run.itemId, (pass.stationOut.get(run.itemId) || 0) + amount);
    } else if (run.externalKind === 'storage') {
        pass.storageOut.set(run.itemId, (pass.storageOut.get(run.itemId) || 0) + amount);
    }
    run.externalRemaining = 0;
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
 * 分摊机器满负荷需求）以及下游并带 run 的需求份额；汇（塔/仓/喷涂机）视为无限需求。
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
                } else {
                    local.set(run.id, Infinity);
                }
            }
        }
        const tail = run.cells[run.cells.length - 1];
        const downstream = tail?.downstream;
        if (downstream && (downstream.kind === 'station' ||
            downstream.kind === 'storage' || downstream.kind === 'sprayer')) {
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
            transferSuccessors.get(edge.sourceRunId).push({targetRunId: run.id, capacity: edge.capacity});
            transferIncomingCapacity.set(run.id,
                (transferIncomingCapacity.get(run.id) || 0) + edge.capacity);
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
