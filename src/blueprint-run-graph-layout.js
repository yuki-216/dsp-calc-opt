/**
 * 物品产量图布局（纯函数，无 React 依赖）
 *
 * 输入是 run-graph 的 {nodes, edges}（节点=一种物品，边=配方关系）。
 *
 * 分层：配方边可能构成生产回路（如氢循环），不能直接 Kahn——
 * 先 Tarjan SCC 缩点，回路组内节点共用一层，再对缩点 DAG 做 Kahn 分层 + 下移优化。
 * 层内先重心排序，再按前驱/后继均值连续对齐，冲突簇按均值居中强制最小中心距；
 * 任意层都可用 options.layerOrders（{层秩: [id...]}）指定槽位顺序（界面拖动换位的持久化结果）；
 * options.firstLayerOrder 为旧版兼容写法（等同 rank 0）。
 * 引线在规范坐标里分段贝塞尔绕卡生成（routeEdgeCanonical），输出 edgePaths 与边一一对应。
 * 坐标：规范坐标 cross/along → 复用 dependency-graph-orientation 的方向变换。
 */

import {is_horizontal_direction, transform_canvas_point, transform_path_d} from './dependency-graph-orientation.js';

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

    // 下移优化（依赖图 layout_graph 第 6 步同思路）：按层从高到低，把 SCC 尽量往
    // 后继侧下移（到「后继层 - 1」），拉开与后继的距离、缩短跨层长边；
    // 回退机制：原本 layer 0 的组若只能下移 1 层则保持 0（避免首层被推走）。
    const sccByLayerDesc = groups.map((_, groupIndex) => groupIndex)
        .sort((a, b) => sccLayer[b] - sccLayer[a]);
    for (const groupIndex of sccByLayerDesc) {
        const children = sccChildren[groupIndex];
        if (children.length === 0) continue;
        const allowed = Math.min(...children.map((child) => sccLayer[child])) - 1;
        if (allowed > sccLayer[groupIndex]
            && !(sccLayer[groupIndex] === 0 && allowed === 1)) {
            sccLayer[groupIndex] = allowed;
        }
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
                (mean(predecessors, a) - mean(predecessors, b)) || (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0));
            layerIds.get(layer).forEach((id, index) => cross.set(id, index));
        }
        for (const layer of sortedLayers.slice().reverse()) {
            layerIds.get(layer).sort((a, b) =>
                (mean(successors, a) - mean(successors, b)) || (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0));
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
        return {positions: new Map(), width: 0, height: 0, layerOf: new Map(), cycleGroups: [], firstLayerIds: [], layersByRank: [], rankOf: new Map()};
    }

    const {layerOf, cycleGroups} = assignRunGraphLayers(nodes, edges);
    const cross = assignRunGraphCrossOrder(nodes, edges, layerOf);

    // 下移后可能出现空层：把实际出现的层压成连续秩，避免画布留整条空带
    const layerIds = new Map();
    for (const node of nodes) {
        const layer = layerOf.get(node.id);
        if (!layerIds.has(layer)) layerIds.set(layer, []);
        layerIds.get(layer).push(node.id);
    }
    const sortedLayers = [...layerIds.keys()].sort((a, b) => a - b);
    const rankOf = new Map(sortedLayers.map((layer, rank) => [layer, rank]));
    const cardSpan = (horizontal ? cardH : cardW) + cardGap;

    // 各层自定义顺序：列入名单的节点按名单占槽位并在对齐时钉住（不被均值拉走）；
    // layerOrders 以层秩（压缩后的连续层序）为键，firstLayerOrder 等同 rank 0（旧版兼容）
    const layerOrders = {...(options.layerOrders || {})};
    if (options.firstLayerOrder?.length && !layerOrders[0]) layerOrders[0] = options.firstLayerOrder;
    const orderIndexByRank = new Map(Object.entries(layerOrders).map(([rank, order]) => [
        Number(rank), new Map((order || []).map((id, index) => [id, index])),
    ]));
    const firstLayerIds = layerIds.get(sortedLayers[0]) || [];
    const pinnedIds = new Set();
    for (const [rank, layer] of sortedLayers.entries()) {
        const orderIndex = orderIndexByRank.get(rank);
        if (!orderIndex) continue;
        for (const id of layerIds.get(layer)) {
            if (orderIndex.has(id)) pinnedIds.add(id);
        }
    }

    const canonical = new Map(); // id → 规范坐标（中心点）
    for (const layer of sortedLayers) {
        const ids = layerIds.get(layer).sort((a, b) => {
            const orderIndex = orderIndexByRank.get(rankOf.get(layer));
            if (orderIndex && (orderIndex.has(a) || orderIndex.has(b))) {
                return ((orderIndex.get(a) ?? Infinity) - (orderIndex.get(b) ?? Infinity)) || (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0);
            }
            return (cross.get(a) - cross.get(b)) || (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0);
        });
        ids.forEach((id, index) => {
            canonical.set(id, {
                cross: (index - (ids.length - 1) / 2) * cardSpan,
                along: rankOf.get(layer) * layerGap,
            });
        });
    }

    // 连续对齐（依赖图 assign_positions_by_barycenter 同思路）：各层独立居中的槽位
    // 会让节点对不齐上下游、引线长斜打结；改为按前驱/后继 cross 均值平移连续坐标，
    // 同层按理想位置排序后强制最小中心距（repack），往返两轮。
    const predecessors = new Map(nodes.map((node) => [node.id, []]));
    const successors = new Map(nodes.map((node) => [node.id, []]));
    for (const edge of edges) {
        if (!canonical.has(edge.from) || !canonical.has(edge.to) || edge.from === edge.to) continue;
        successors.get(edge.from).push(edge.to);
        predecessors.get(edge.to).push(edge.from);
    }
    // 最小中心距：按理想位置聚类，簇内以均值居中铺开（单向推挤会让整层下漂、
    // 与上下游对不齐）；含单个钉住节点时以其为锚铺开，多个钉住则原样保留。
    const spreadLayer = (ids) => {
        ids.sort((a, b) => (canonical.get(a).cross - canonical.get(b).cross) || (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0));
        for (let iter = 0; iter < 10; iter += 1) {
            const clusters = [];
            let cluster = [ids[0]];
            for (let i = 1; i < ids.length; i += 1) {
                if (canonical.get(ids[i]).cross - canonical.get(ids[i - 1]).cross < cardSpan) cluster.push(ids[i]);
                else { clusters.push(cluster); cluster = [ids[i]]; }
            }
            clusters.push(cluster);
            let changed = false;
            for (const members of clusters) {
                if (members.length === 1) continue;
                const pinnedIndexes = members.map((id, i) => (pinnedIds.has(id) ? i : -1)).filter((i) => i >= 0);
                if (pinnedIndexes.length > 1) continue;
                const anchorIndex = pinnedIndexes.length === 1 ? pinnedIndexes[0] : -1;
                const center = anchorIndex >= 0
                    ? canonical.get(members[anchorIndex]).cross
                    : members.reduce((sum, id) => sum + canonical.get(id).cross, 0) / members.length;
                members.forEach((id, i) => {
                    const offsetIndex = anchorIndex >= 0 ? i - anchorIndex : i - (members.length - 1) / 2;
                    const target = center + offsetIndex * cardSpan;
                    if (canonical.get(id).cross !== target) { canonical.get(id).cross = target; changed = true; }
                });
            }
            if (!changed) break;
            ids.sort((a, b) => (canonical.get(a).cross - canonical.get(b).cross) || (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0));
        }
    };
    const alignTo = (ids, neighborsOf) => {
        for (const id of ids) {
            if (pinnedIds.has(id)) continue;
            const neighbors = neighborsOf(id);
            if (neighbors.length === 0) continue;
            canonical.get(id).cross = neighbors.reduce((sum, nb) => sum + canonical.get(nb).cross, 0) / neighbors.length;
        }
        spreadLayer(ids);
    };
    for (let round = 0; round < 2; round += 1) {
        for (const layer of sortedLayers) {
            alignTo(layerIds.get(layer), (id) => predecessors.get(id).filter((p) => layerOf.get(p) < layerOf.get(id)));
        }
        for (const layer of [...sortedLayers].reverse()) {
            alignTo(layerIds.get(layer), (id) => successors.get(id).filter((s) => layerOf.get(s) > layerOf.get(id)));
        }
    }

    const maxAlong = (sortedLayers.length - 1) * layerGap;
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
    // 位移量包含半张卡片，保证边缘卡片完整落在包围盒内（中心归一化会裁掉半宽）
    const shiftX = -minX + cardW / 2 + RUN_GRAPH_PAD;
    const shiftY = -minY + cardH / 2 + RUN_GRAPH_PAD;
    for (const position of positions.values()) {
        position.x += shiftX;
        position.y += shiftY;
    }

    // 引线绕行（依赖图 generate_simple_path + 碰撞检测同思路，阻挡物改为卡片矩形）：
    // 在规范坐标逐边生成分段贝塞尔，撞到别的卡片就绕到其侧面、沿侧面走过再回正，
    // 再按方向变换并施加与节点相同的归一化平移；与输入 edges 一一对应（无端点为 null）。
    const edgePaths = edges.map((edge) => {
        const source = canonical.get(edge.from);
        const target = canonical.get(edge.to);
        if (!source || !target || edge.from === edge.to) return null;
        const canonicalD = routeEdgeCanonical(edge.from, edge.to, source, target, canonical, horizontal);
        const canvasD = transform_path_d(canonicalD, direction, maxAlong);
        return translatePathD(canvasD, shiftX, shiftY);
    });

    return {
        positions,
        edgePaths,
        firstLayerIds,
        // 每秩一层（排序后的 id 数组）与 id→秩，供界面对任意层做拖动换位
        layersByRank: sortedLayers.map((layer) => [...layerIds.get(layer)]),
        rankOf: new Map(nodes.map((node) => [node.id, rankOf.get(layerOf.get(node.id))])),
        width: (maxX - minX) + cardW + RUN_GRAPH_PAD * 2,
        height: (maxY - minY) + cardH + RUN_GRAPH_PAD * 2,
        layerOf,
        cycleGroups,
    };
}

/** 把 path 里所有坐标对平移（d 只含 M/C 坐标对），数值保留一位小数 */
function translatePathD(d, dx, dy) {
    return d.replace(/(-?\d+(?:\.\d+)?)[ ,]+(-?\d+(?:\.\d+)?)/g, (_match, xs, ys) =>
        `${Math.round((Number(xs) + dx) * 10) / 10} ${Math.round((Number(ys) + dy) * 10) / 10}`);
}

/** 绕行时卡片侧向留白（进入阻挡判定与航点都用它） */
const ROUTE_MARGIN_LATERAL = 16;

/**
 * 在规范坐标里为一条边生成绕行路径（M + 若干 C，坐标对为 cross/along）。
 * 主轴按端点位置选：目标层在后走 along 轴出入卡片上下沿，同层走 cross 轴出入左右沿；
 * 直线段撞到第三张卡（展开侧向留白后）时，在其侧面插入两个航点绕行，迭代至多 10 次，
 * 同一张卡只绕一次。控制点沿主轴偏移，与依赖图 generate_simple_path 同式。
 */
function routeEdgeCanonical(sourceId, targetId, source, target, canonical, horizontal) {
    const {w: cardW, h: cardH} = RUN_GRAPH_CARD;
    const alongHalf = (horizontal ? cardW : cardH) / 2;
    const crossHalf = (horizontal ? cardH : cardW) / 2;
    let mode;
    let sign;
    let start;
    let end;
    if (target.along > source.along + 1) {
        mode = 'along'; sign = 1;
        start = {cross: source.cross, along: source.along + alongHalf};
        end = {cross: target.cross, along: target.along - alongHalf};
    } else if (target.along < source.along - 1) {
        mode = 'along'; sign = -1;
        start = {cross: source.cross, along: source.along - alongHalf};
        end = {cross: target.cross, along: target.along + alongHalf};
    } else {
        mode = 'cross'; sign = target.cross >= source.cross ? 1 : -1;
        start = {cross: source.cross + sign * crossHalf, along: source.along};
        end = {cross: target.cross - sign * crossHalf, along: target.along};
    }
    const prim = (p) => (mode === 'along' ? p.along : p.cross);
    const lat = (p) => (mode === 'along' ? p.cross : p.along);
    const point = (pr, la) => (mode === 'along' ? {cross: la, along: pr} : {cross: pr, along: la});
    const rects = [];
    for (const [id, p] of canonical) {
        const primCenter = mode === 'along' ? p.along : p.cross;
        const latCenter = mode === 'along' ? p.cross : p.along;
        const primHalf = mode === 'along' ? alongHalf : crossHalf;
        const latHalf = mode === 'along' ? crossHalf : alongHalf;
        rects.push({
            id,
            p0: primCenter - primHalf, p1: primCenter + primHalf,
            l0: latCenter - latHalf, l1: latCenter + latHalf,
        });
    }
    const avoided = new Set([sourceId, targetId]);
    const findHit = (from) => {
        const fp = prim(from);
        const fl = lat(from);
        const dp = prim(end) - fp;
        const dl = lat(end) - fl;
        let best = null;
        for (const rect of rects) {
            if (avoided.has(rect.id)) continue;
            let t0 = 0;
            let t1 = 1;
            let outside = false;
            // 主轴板条（用卡片原边界，不外扩，避免同层相邻卡被误判）
            if (Math.abs(dp) < 1e-9) { if (fp < rect.p0 || fp > rect.p1) outside = true; } else {
                let ta = (rect.p0 - fp) / dp;
                let tb = (rect.p1 - fp) / dp;
                if (ta > tb) [ta, tb] = [tb, ta];
                t0 = Math.max(t0, ta); t1 = Math.min(t1, tb);
            }
            // 侧向板条（带留白：线从卡边 16px 内擦过也算撞）
            const l0 = rect.l0 - ROUTE_MARGIN_LATERAL;
            const l1 = rect.l1 + ROUTE_MARGIN_LATERAL;
            if (Math.abs(dl) < 1e-9) { if (fl < l0 || fl > l1) outside = true; } else {
                let ta = (l0 - fl) / dl;
                let tb = (l1 - fl) / dl;
                if (ta > tb) [ta, tb] = [tb, ta];
                t0 = Math.max(t0, ta); t1 = Math.min(t1, tb);
            }
            if (outside || t0 > t1 || t0 <= 1e-6 || t0 >= 1) continue;
            if (!best || t0 < best.t) best = {t: t0, rect, hitPrim: fp + dp * t0, hitLat: fl + dl * t0};
        }
        return best;
    };
    const points = [start];
    let current = start;
    for (let i = 0; i < 10; i += 1) {
        const hit = findHit(current);
        if (!hit) break;
        avoided.add(hit.rect.id);
        const centerLat = (hit.rect.l0 + hit.rect.l1) / 2;
        const avoidLat = hit.hitLat <= centerLat
            ? hit.rect.l0 - ROUTE_MARGIN_LATERAL : hit.rect.l1 + ROUTE_MARGIN_LATERAL;
        // 航点 1 在撞入点的主轴位置、侧面留白处；航点 2 沿侧面越过卡片远面再回正
        points.push(point(hit.hitPrim, avoidLat));
        points.push(point(sign > 0 ? hit.rect.p1 + 26 : hit.rect.p0 - 26, avoidLat));
        current = points[points.length - 1];
    }
    points.push(end);
    const fmt = (value) => Math.round(value * 10) / 10;
    const offsetPrim = (p, delta) => (mode === 'along'
        ? {cross: p.cross, along: p.along + delta}
        : {cross: p.cross + delta, along: p.along});
    const segment = (p0, p1) => {
        const controlDist = Math.min(50, Math.abs(prim(p1) - prim(p0)) / 2);
        const c1 = offsetPrim(p0, sign * controlDist);
        const c2 = offsetPrim(p1, -sign * controlDist);
        return `C ${fmt(c1.cross)} ${fmt(c1.along)}, ${fmt(c2.cross)} ${fmt(c2.along)}, ${fmt(p1.cross)} ${fmt(p1.along)}`;
    };
    let d = `M ${fmt(points[0].cross)} ${fmt(points[0].along)}`;
    for (let i = 1; i < points.length; i += 1) d += ` ${segment(points[i - 1], points[i])}`;
    return d;
}
