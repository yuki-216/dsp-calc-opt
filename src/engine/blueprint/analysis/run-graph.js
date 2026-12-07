/**
 * run 关系图投影（诊断用，纯数据、无 React 依赖）。
 *
 * 把静态带流得到的带链（run）投影成"卡片图"数据：
 *  - 节点 = 一个 run（同物品同链的带格序列），携带物品、头类型、峰值流量/容量/利用率；
 *  - 边 = run 之间的关系，三种：
 *      merge    并带：前驱 run 的末端并入本 run 头部（同物品续流）；
 *      transfer 带转送：带↔带分拣器把源 run 搬到目标 run（含中途落点）；
 *      machine  机器加工：机器的输入端口 run → 输出端口 run，跨机器按 (from,to) 聚合；
 *  - 机器不作为节点：它是 run 之间的转换器，聚合为边上信息（配方/台数）。
 *
 * machine 边可能构成生产回路（如氢循环），分层/布局由展示层做 SCC 处理；
 * merge/transfer 边来自带流方向本身，是 DAG。
 */

/**
 * @param {Object} params
 * @param {Object} params.graph buildAnalysisGraph 结果（取 machines 的 recipeId）
 * @param {Array} params.runs buildRuns 的内部 run 对象（含 transferSources 等）
 * @param {Map} params.specs collectMachinePorts 结果（机器端口 → run 坐标）
 * @param {Object} params.flow solveWithConservation 结果（含 beltUsage 全量带格）
 * @param {Map<number, {Name: string}>|null} params.items 物品表（解析显示名）
 * @returns {{nodes: Array, edges: Array}} 可 JSON 序列化
 */
export function buildRunGraph({graph, runs, specs, flow, items}) {
    const itemNameOf = (itemId) => {
        if (!itemId || itemId <= 0) return '未知物品';
        const name = items?.get?.(itemId)?.Name;
        return name || `#${itemId}`;
    };

    // 每 run 取"利用率最高的带格"作为代表（与瓶颈口径一致）
    const peakByRun = new Map();
    for (const cell of flow?.beltUsage || []) {
        const current = peakByRun.get(cell.runId);
        if (!current || cell.utilization > current.utilization) peakByRun.set(cell.runId, cell);
    }

    // 机器经分拣器供料（链首或中段）时，带记录 inputObjIdx 为空、describeHead 只能
    // 给 external——与分析器 hasProducer 口径一致：有机器插入的 run 归类为 machine 头，
    // 避免"机器产出带链"在图里被误标成原料带。
    const machineFedRuns = new Set();
    for (const spec of specs?.values() || []) {
        for (const entry of spec?.outputs?.values() || []) {
            for (const point of entry.points || []) {
                machineFedRuns.add(point.runId);
            }
        }
    }

    const nodes = runs.map((run) => {
        // 代表格：链首入流 与 各带格下游载荷 中利用率最高者。
        // 输入 run 常在链首/链尾被整段取走，单看"离开带格"的载荷会得到 0，
        // 因此把 run.headFlow（链首入流）一并纳入候选。
        const headCapacity = run.cellStates?.[0]?.capacity || 0;
        const headFlow = run.headFlow || 0;
        const candidates = [];
        if (headCapacity > 0) {
            candidates.push({flow: headFlow, capacity: headCapacity, utilization: headFlow / headCapacity});
        }
        const peak = peakByRun.get(run.id);
        if (peak) candidates.push({flow: peak.flow, capacity: peak.capacity, utilization: peak.utilization});
        candidates.sort((a, b) => (b.utilization - a.utilization) || (b.flow - a.flow));
        const representative = candidates[0] || {flow: 0, capacity: 0, utilization: 0};
        const head = run.head || {};
        const headIndex = head.kind === 'station' ? head.stationIndex
            : head.kind === 'storage' ? head.storageIndex
                : head.kind === 'machine' ? head.machineIndex
                    : head.kind === 'external' ? head.beltIndex
                        : null;
        return {
            id: run.id,
            itemId: run.itemId || 0,
            itemName: itemNameOf(run.itemId),
            headKind: (head.kind || 'external') === 'external' && machineFedRuns.has(run.id)
                ? 'machine'
                : (head.kind || 'external'),
            headIndex,
            flow: representative.flow,
            capacity: representative.capacity,
            utilization: representative.utilization,
            tailFlow: run.tailFlow || 0,
            cells: run.cells?.length || 0,
            hasProducer: !!run.hasProducer,
        };
    });

    const edgeMap = new Map();
    const addEdge = (from, to, kind) => {
        if (!Number.isInteger(from) || !Number.isInteger(to) || from === to) return;
        if (from < 0 || to < 0) return;
        const key = `${kind}:${from}->${to}`;
        let edge = edgeMap.get(key);
        if (!edge) {
            edge = {from, to, kind, count: 0, machines: [], recipes: []};
            edgeMap.set(key, edge);
        }
        edge.count += 1;
        return edge;
    };

    // 并带：前驱 run → 本 run
    for (const run of runs) {
        for (const predecessor of run.mergePredecessorRuns || []) {
            addEdge(predecessor, run.id, 'merge');
        }
    }
    // 带转送：带↔带分拣器（含落入 run 中段的转送）
    for (const run of runs) {
        for (const source of run.transferSources || []) {
            addEdge(source, run.id, 'transfer');
        }
    }
    // 机器的带侧端口 run；directLinks 里 kind 'machine' 是机器↔机器直连（熔炉直连
    // 制造台，不经带）。源机器没有输出带，它经直连喂给的下游机器的输入带链视为
    // 源机器输入的延续——否则这段加工在图里没有出处。
    const beltInputRuns = new Map();
    const beltOutputRuns = new Map();
    const directUpstreams = new Map();
    for (const [machineIndex, spec] of specs || []) {
        const inputRuns = new Set();
        for (const entry of spec?.inputs?.values() || []) {
            for (const point of entry.points || []) inputRuns.add(point.runId);
            for (const link of entry.directLinks || []) {
                if (link.kind !== 'machine') continue;
                if (!directUpstreams.has(machineIndex)) directUpstreams.set(machineIndex, new Set());
                directUpstreams.get(machineIndex).add(link.index);
            }
        }
        beltInputRuns.set(machineIndex, inputRuns);
        const outputRuns = new Set();
        for (const entry of spec?.outputs?.values() || []) {
            for (const point of entry.points || []) outputRuns.add(point.runId);
        }
        beltOutputRuns.set(machineIndex, outputRuns);
    }
    // 机器依赖环已被分析器拒绝，递归到访问过的机器即可停
    const sourceCache = new Map();
    const sourceRunsOf = (machineIndex) => {
        if (sourceCache.has(machineIndex)) return sourceCache.get(machineIndex);
        const runs = new Set(beltInputRuns.get(machineIndex) || []);
        sourceCache.set(machineIndex, runs);
        for (const upstream of directUpstreams.get(machineIndex) || []) {
            for (const runId of sourceRunsOf(upstream)) runs.add(runId);
        }
        return runs;
    };
    // 并入这条边的机器：自身 + 只经直连供货、没有输出带的上游（它们画不出自己的边）
    const chainCache = new Map();
    const chainOf = (machineIndex) => {
        if (chainCache.has(machineIndex)) return chainCache.get(machineIndex);
        const members = [machineIndex];
        chainCache.set(machineIndex, members);
        for (const upstream of directUpstreams.get(machineIndex) || []) {
            if ((beltOutputRuns.get(upstream) || new Set()).size === 0) {
                members.push(...chainOf(upstream));
            }
        }
        return members;
    };

    // 机器加工：输入端口 run → 输出端口 run，按机器聚合后再按 (from,to) 合并
    for (const [machineIndex] of specs || []) {
        const outputRuns = beltOutputRuns.get(machineIndex);
        if (!outputRuns || outputRuns.size === 0) continue;
        const machines = chainOf(machineIndex)
            .map((index) => graph?.machines?.get?.(index))
            .filter(Boolean);
        for (const from of sourceRunsOf(machineIndex)) {
            for (const to of outputRuns) {
                const edge = addEdge(from, to, 'machine');
                if (!edge) continue;
                for (const machine of machines) {
                    if (!edge.machines.includes(machine.index)) edge.machines.push(machine.index);
                    if (machine.recipeId > 0 && !edge.recipes.includes(machine.recipeId)) {
                        edge.recipes.push(machine.recipeId);
                    }
                }
            }
        }
    }

    const edges = [...edgeMap.values()].map((edge) => ({
        from: edge.from,
        to: edge.to,
        kind: edge.kind,
        count: edge.count,
        machines: edge.machines.slice(0, 8),
        recipes: edge.recipes.slice(0, 8),
    }));

    return {nodes, edges};
}
