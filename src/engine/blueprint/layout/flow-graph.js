/**
 * 守恒流重建（M2 ③）：机器行净流 → 行间物流边。
 *
 * 算法照搬参考项目 quant/flow.go：单物品双指针贪心配对（每次至少耗尽一端，
 * 避免.all-to-all 碎边）；供给无主 → leftover（带端出口），需求无源 → source
 * （带端入口；'电力' 一律为电网外部源，不布带）。行间环路由 Tarjan SCC 检出，
 * 环内边不自动布线（v1 留显式出口，docs/蓝图生成与布局.md §4.3）。
 *
 * 输入行已剔除不入图建筑（采矿/分馏塔等）——它们的产物缺口自动落为 source、
 * 消费过剩自动落为 leftover，守恒无需特判。
 */

export const GRID_ITEM = '电力';

/**
 * @param {Array} rows buildMachineRows 的行（inputs/outputs 为净流 件/min）
 * @param {Object} [opts]
 * @param {Set<string>} [opts.sourceItems] 视为原矿/外部供给的物品（mineralize_list 等）——
 *        仅影响语义标记，不影响配对结果
 * @returns {{edges: Array, rowOrder: number[], cycleEdges: Set<number>, sourceItems: Set<string>, leftoverItems: Set<string>}}
 *   edge: {id, item, rate, from:{kind:'production'|'source'|'grid', row?}, to:{kind:'production'|'leftover', row?}, inCycle:boolean}
 *   rowOrder: 行下标布行顺序（生产者在前；SCC 组内保持原序）
 */
export function buildFlowGraph(rows, {sourceItems = new Set()} = {}) {
    const offers = new Map();  // item -> [{row, rate}]
    const needs = new Map();
    rows.forEach((row, rowIdx) => {
        for (const [item, rate] of Object.entries(row.outputs)) {
            if (rate <= 0) continue;
            if (!offers.has(item)) offers.set(item, []);
            offers.get(item).push({row: rowIdx, rate});
        }
        for (const [item, rate] of Object.entries(row.inputs)) {
            if (rate <= 0) continue;
            if (!needs.has(item)) needs.set(item, []);
            needs.get(item).push({row: rowIdx, rate});
        }
    });

    const items = new Set([...offers.keys(), ...needs.keys()]);
    const edges = [];
    const adj = new Map();  // rowIdx -> [{to, edgeIdx}]（仅行间边，供 SCC）

    // 单物品按稳定行序配对（生产端先于边界，行序即构建序）
    for (const item of [...items].sort()) {
        const os = (offers.get(item) || []).slice();
        const ns = (needs.get(item) || []).slice();
        let oi = 0, ni = 0;
        while (oi < os.length && ni < ns.length) {
            const rate = Math.min(os[oi].rate, ns[ni].rate);
            if (rate > 1e-9) {
                const edge = {
                    id: `${item}:${os[oi].row}>${ns[ni].row}`,
                    item,
                    rate,
                    from: {kind: 'production', row: os[oi].row},
                    to: {kind: 'production', row: ns[ni].row},
                    inCycle: false,
                };
                const edgeIdx = edges.length;
                edges.push(edge);
                if (!adj.has(os[oi].row)) adj.set(os[oi].row, []);
                adj.get(os[oi].row).push({to: ns[ni].row, edgeIdx});
            }
            os[oi].rate -= rate;
            ns[ni].rate -= rate;
            if (os[oi].rate <= 1e-9) oi += 1;
            if (ns[ni].rate <= 1e-9) ni += 1;
        }
        // 供给无主 → leftover（电力剩余并入电网，不留带端）
        for (; oi < os.length; oi += 1) {
            if (os[oi].rate <= 1e-9) continue;
            if (item === GRID_ITEM) continue;
            edges.push({
                id: `leftover:${item}:${os[oi].row}`,
                item, rate: os[oi].rate,
                from: {kind: 'production', row: os[oi].row},
                to: {kind: 'leftover', item},
                inCycle: false,
            });
        }
        // 需求无源 → source（电力为电网）
        for (; ni < ns.length; ni += 1) {
            if (ns[ni].rate <= 1e-9) continue;
            edges.push({
                id: `source:${item}:${ns[ni].row}`,
                item, rate: ns[ni].rate,
                from: item === GRID_ITEM ? {kind: 'grid', item} : {kind: 'source', item},
                to: {kind: 'production', row: ns[ni].row},
                inCycle: false,
            });
        }
    }

    // Tarjan SCC（迭代实现）：环内边不自动布线
    const sccOf = tarjanScc(rows.length, adj);
    const cycleEdges = new Set();
    edges.forEach((edge, idx) => {
        if (edge.from.kind === 'production' && edge.to.kind === 'production'
            && sccOf[edge.from.row] === sccOf[edge.to.row]) {
            edge.inCycle = true;
            cycleEdges.add(idx);
        }
    });

    // 布行顺序：SCC 收缩图拓扑序（Tarjan 逆序 = 生产者在前），组内保持行序
    const sccCount = Math.max(...sccOf, -1) + 1;
    const rowOrder = [];
    for (let s = sccCount - 1; s >= 0; s -= 1) {
        for (let r = 0; r < rows.length; r += 1) {
            if (sccOf[r] === s) rowOrder.push(r);
        }
    }

    return {
        edges,
        rowOrder,
        cycleEdges,
        sourceItems: new Set([...items].filter(it =>
            !offers.has(it) || sourceItems.has(it))),
        leftoverItems: new Set(),
    };
}

/** 迭代 Tarjan：返回每行所属 SCC 编号（按完成序，汇优先） */
function tarjanScc(n, adj) {
    const index = new Array(n).fill(-1);
    const low = new Array(n).fill(0);
    const onStack = new Array(n).fill(false);
    const sccOf = new Array(n).fill(-1);
    const stack = [];
    let counter = 0;
    let sccCounter = 0;

    const frame = [];
    for (let root = 0; root < n; root += 1) {
        if (index[root] !== -1) continue;
        frame.push({node: root, edgePtr: 0});
        while (frame.length > 0) {
            const top = frame[frame.length - 1];
            if (top.edgePtr === 0) {
                index[top.node] = counter;
                low[top.node] = counter;
                counter += 1;
                stack.push(top.node);
                onStack[top.node] = true;
            }
            const neighbors = adj.get(top.node) || [];
            let descended = false;
            while (top.edgePtr < neighbors.length) {
                const next = neighbors[top.edgePtr];
                top.edgePtr += 1;
                if (index[next.to] === -1) {
                    frame.push({node: next.to, edgePtr: 0});
                    descended = true;
                    break;
                } else if (onStack[next.to]) {
                    low[top.node] = Math.min(low[top.node], index[next.to]);
                }
            }
            if (descended) continue;
            // 回溯：用子节点 low 更新自身，然后弹出
            frame.pop();
            if (frame.length > 0) {
                const parent = frame[frame.length - 1];
                low[parent.node] = Math.min(low[parent.node], low[top.node]);
            }
            if (low[top.node] === index[top.node]) {
                for (;;) {
                    const member = stack.pop();
                    onStack[member] = false;
                    sccOf[member] = sccCounter;
                    if (member === top.node) break;
                }
                sccCounter += 1;
            }
        }
    }
    return sccOf;
}
