/**
 * run 卡片图布局（纯函数，无 React 依赖）
 *
 * 输入是 run-graph 的 {nodes, edges}（节点=带链卡片，边=机器加工/并带/带转送）。
 *
 * 分层：machine 边可能构成生产回路（如氢循环），不能直接 Kahn——
 * 先 Tarjan SCC 缩点，回路组内节点共用一层，再对缩点 DAG 做 Kahn 分层。
 * 这与物品依赖图"忽略特定副产边"的做法不同：run 图的回路是任意的，
 * 不能靠枚举边名排除，必须真缩点（该处理不丢失任何边，渲染照常画回边）。
 *
 * 层内排序：重心法两遍（先按前驱、再按后继的平均 cross 排序），与依赖图同思路。
 * 坐标：规范坐标 cross/along → 复用 dependency-graph-orientation 的方向变换。
 */

import {is_horizontal_direction, transform_canvas_point} from './dependency-graph-orientation.js';

export const RUN_GRAPH_CARD = {w: 168, h: 76};
const RUN_GRAPH_PAD = 48;

/**
 * Tarjan SCC（迭代式，防止深链爆栈）
 * @returns {Array<Array<number>>} SCC 分组（每组为节点下标数组）
 */
function tarjanSccByIndex(nodeCount, adjacency) {
    const index = new Array(nodeCount).fill(-1);
    const low = new Array(nodeCount).fill(0);
    const onStack = new Array(nodeCount).fill(false);
    const stack = [];
    const groups = [];
    let counter = 0;
    for (let root = 0; root < nodeCount; root += 1) {
        if (index[root] !== -1) continue;
        const callStack = [[root, 0]];
        while (callStack.length > 0) {
            const frame = callStack[callStack.length - 1];
            const node = frame[0];
            if (frame[1] === 0) {
                index[node] = counter;
                low[node] = counter;
                counter += 1;
                stack.push(node);
                onStack[node] = true;
            }
            if (frame[1] < adjacency[node].length) {
                const next = adjacency[node][frame[1]];
                frame[1] += 1;
                if (index[next] === -1) {
                    callStack.push([next, 0]);
                } else if (onStack[next]) {
                    low[node] = Math.min(low[node], index[next]);
                }
                continue;
            }
            if (low[node] === index[node]) {
                const group = [];
                for (;;) {
                    const member = stack.pop();
                    onStack[member] = false;
                    group.push(member);
                    if (member === node) break;
                }
                groups.push(group);
            }
            callStack.pop();
            const parent = callStack[callStack.length - 1];
            if (parent) low[parent[0]] = Math.min(low[parent[0]], low[node]);
        }
    }
    return groups;
}

/**
 * 分层：SCC 缩点 + Kahn。
 * @param {Array<{id: number}>} nodes
 * @param {Array<{from: number, to: number}>} edges
 * @returns {{layerOf: Map<number, number>, cycleGroups: Array<Array<number>>}}
 *          layerOf: runId → 层；cycleGroups: size>1 的回路组（runId 列表）
 */
export function assignRunGraphLayers(nodes, edges) {
    const indexOf = new Map(nodes.map((node, index) => [node.id, index]));
    const adjacency = nodes.map(() => []);
    const condensedEdges = new Set();
    for (const edge of edges) {
        const from = indexOf.get(edge.from);
        const to = indexOf.get(edge.to);
        if (from === undefined || to === undefined || from === to) continue;
        adjacency[from].push(to);
        condensedEdges.add(from * nodes.length + to);
    }

    const groups = tarjanSccByIndex(nodes.length, adjacency);
    const sccOf = new Array(nodes.length).fill(0);
    const cycleGroups = [];
    groups.forEach((group, groupIndex) => {
        for (const member of group) sccOf[member] = groupIndex;
        if (group.length > 1) cycleGroups.push(group.map((member) => nodes[member].id));
    });

    // 缩点 DAG 的 Kahn 分层（层 = 1 + max(前驱层)，无前驱为 0）
    const sccChildren = groups.map(() => []);
    const sccInDegree = groups.map(() => 0);
    for (const packed of condensedEdges) {
        const from = Math.floor(packed / nodes.length);
        const to = packed % nodes.length;
        if (sccOf[from] === sccOf[to]) continue;
        sccChildren[sccOf[from]].push(sccOf[to]);
        sccInDegree[sccOf[to]] += 1;
    }
    const sccLayer = groups.map(() => 0);
    let frontier = groups.map((_, groupIndex) => groupIndex).filter((groupIndex) => sccInDegree[groupIndex] === 0);
    while (frontier.length > 0) {
        const next = [];
        for (const groupIndex of frontier) {
            for (const child of sccChildren[groupIndex]) {
                sccLayer[child] = Math.max(sccLayer[child], sccLayer[groupIndex] + 1);
                sccInDegree[child] -= 1;
                if (sccInDegree[child] === 0) next.push(child);
            }
        }
        frontier = next;
    }

    const layerOf = new Map();
    for (const [index, node] of nodes.entries()) {
        layerOf.set(node.id, sccLayer[sccOf[index]]);
    }
    return {layerOf, cycleGroups};
}

/**
 * 层内重心排序：两遍扫描（前驱均值 → 后继均值），确定性（平局按 runId）。
 * 无邻居的节点保持上一轮层内位置，而不是被当成无穷大推到层尾。
 * @returns {Map<number, number>} runId → 层内序号 0..n-1
 */
export function assignRunGraphCrossOrder(nodes, edges, layerOf) {
    const ids = nodes.map((node) => node.id);
    const cross = new Map(ids.map((id) => [id, id])); // 初始顺序 = runId，保证确定性
    const predecessors = new Map(ids.map((id) => [id, []]));
    const successors = new Map(ids.map((id) => [id, []]));
    for (const edge of edges) {
        if (!layerOf.has(edge.from) || !layerOf.has(edge.to) || edge.from === edge.to) continue;
        successors.get(edge.from).push(edge.to);
        predecessors.get(edge.to).push(edge.from);
    }
    const layerIds = new Map();
    for (const id of ids) {
        const layer = layerOf.get(id);
        if (!layerIds.has(layer)) layerIds.set(layer, []);
        layerIds.get(layer).push(id);
    }
    const sortedLayers = [...layerIds.keys()].sort((a, b) => a - b);
    const mean = (map, id) => avg(cross, map.get(id), cross.get(id));

    for (let round = 0; round < 2; round += 1) {
        for (const layer of sortedLayers) {
            layerIds.get(layer).sort((a, b) =>
                (mean(predecessors, a) - mean(predecessors, b)) || (a - b));
            layerIds.get(layer).forEach((id, index) => cross.set(id, index));
        }
        for (const layer of sortedLayers.slice().reverse()) {
            layerIds.get(layer).sort((a, b) =>
                (mean(successors, a) - mean(successors, b)) || (a - b));
            layerIds.get(layer).forEach((id, index) => cross.set(id, index));
        }
    }
    return cross;
}

function avg(cross, ids, fallback) {
    if (!ids || ids.length === 0) return fallback; // 无邻居保持原位，避免被推到层尾
    return ids.reduce((sum, id) => sum + cross.get(id), 0) / ids.length;
}

/**
 * 完整布局：分层 + 重心排序 + 方向变换。
 * @param {Array} nodes run-graph nodes
 * @param {Array} edges run-graph edges
 * @param {{direction?: string, layerGap?: number, cardGap?: number}} options
 * @returns {{positions: Map<number, {x: number, y: number}>, width: number, height: number,
 *            layerOf: Map<number, number>, cycleGroups: Array<Array<number>>}}
 *          positions 为画布坐标（卡片左上角，已含 PAD 边距）
 */
export function layoutRunGraph(nodes, edges, options = {}) {
    const direction = options.direction || 'TB';
    const horizontal = is_horizontal_direction(direction);
    // 卡片是 168×76 的矩形：层间距看“沿层轴”的卡片尺寸，层内间距看“横向轴”的尺寸。
    // 之前两个方向都用 190/194，横向布局会沿 x 挤在一起、沿 y 又空得离谱。
    const layerGap = options.layerGap || (horizontal ? 220 : 150);
    const cardGap = options.cardGap || (horizontal ? 32 : 26);
    const {w: cardW, h: cardH} = RUN_GRAPH_CARD;
    if (nodes.length === 0) {
        return {positions: new Map(), width: 0, height: 0, layerOf: new Map(), cycleGroups: []};
    }

    const {layerOf, cycleGroups} = assignRunGraphLayers(nodes, edges);
    const cross = assignRunGraphCrossOrder(nodes, edges, layerOf);

    const layerIds = new Map();
    for (const node of nodes) {
        const layer = layerOf.get(node.id);
        if (!layerIds.has(layer)) layerIds.set(layer, []);
        layerIds.get(layer).push(node.id);
    }
    const maxLayer = Math.max(...layerIds.keys());
    const cardSpan = (horizontal ? cardH : cardW) + cardGap;

    const canonical = new Map(); // runId → 规范坐标（中心点）
    for (const [layer, ids] of layerIds) {
        ids.sort((a, b) => cross.get(a) - cross.get(b));
        ids.forEach((id, index) => {
            const crossValue = (index - (ids.length - 1) / 2) * cardSpan;
            canonical.set(id, {cross: crossValue, along: layer * layerGap});
        });
    }

    const maxAlong = maxLayer * layerGap;
    const positions = new Map();
    for (const node of nodes) {
        const point = canonical.get(node.id);
        const canvas = transform_canvas_point(point.cross, point.along, direction, maxAlong);
        positions.set(node.id, {x: canvas.x, y: canvas.y});
    }

    // 归一化：最小值平移到 PAD，输出内容包围盒
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const position of positions.values()) {
        minX = Math.min(minX, position.x);
        minY = Math.min(minY, position.y);
        maxX = Math.max(maxX, position.x);
        maxY = Math.max(maxY, position.y);
    }
    for (const position of positions.values()) {
        // 位移量包含半张卡片，保证边缘卡片完整落在包围盒内（中心归一化会裁掉半宽）
        position.x = position.x - minX + cardW / 2 + RUN_GRAPH_PAD;
        position.y = position.y - minY + cardH / 2 + RUN_GRAPH_PAD;
    }
    return {
        positions,
        width: (maxX - minX) + cardW + RUN_GRAPH_PAD * 2,
        height: (maxY - minY) + cardH + RUN_GRAPH_PAD * 2,
        layerOf,
        cycleGroups,
    };
}
