/**
 * v2 布局候选打包器（docs/蓝图生成与布局.md §4.4 v2）。
 *
 * 目标（用户口径）：排列组合首要最小占地面积、宽高相近；块分布/组合由打包确定，
 * 之后传送带方向由路由端口侧选择决定（row-layout 的 4 组合端口 A*）。
 *
 * 模型：
 *  - 每个机器行是一个候选"块"（水平条带，含南北带道），近似的 {W, H} 由
 *    行距/占格/道数推出（单排模板；研究站配对行按 6 格距/13 高近似）；
 *  - 排列 = 流图 DAG 的一个拓扑序；组合 = 把序内相邻行切成若干"列"，
 *    列内行竖向堆叠、列间从左到右排开（列间留带道间隙）；
 *  - 打分 score = W·H + 3·|W−H|（面积优先，宽高相近次之）；
 *    超出纬带（H > band.height 或 W > band.C）的候选直接淘汰；
 *  - 枚举上限：拓扑序 × 列分区 各自封顶，避免组合爆炸。
 *
 * 纯数学模块：不依赖 three/DOM；精确几何仍由 layoutRows 落地并用 nativePreflight 验收。
 */

import {MACHINE_SIZE, rowSpacing} from '../geometry.js';

const COLUMN_GAP = 5;      // 列间带道间隙（格）：容纳端口/竖直连接
const ROW_GAP = 2;         // 同列行间间隙（格）
const MAX_ORDERS = 6;      // 拓扑序枚举上限
const MAX_PARTITIONS = 10; // 列分区枚举上限（2^(n-1) 截断）
const MAX_CANDIDATES = 64; // 候选池截断
const LAB_PAIR_HEIGHT = 13;

/** 流图 → 行依赖 DAG（production→production 非环边；返回每个行的前置行） */
function buildRowDag(flow, rowCount) {
    const deps = Array.from({length: rowCount}, () => []);
    for (const edge of flow.edges) {
        if (edge.from?.kind === 'production' && edge.to?.kind === 'production' && !edge.inCycle) {
            deps[edge.to.row].push(edge.from.row);
        }
    }
    return deps;
}

/** 枚举拓扑序（确定性 DFS，封顶） */
export function topologicalOrders(deps, cap = MAX_ORDERS) {
    const n = deps.length;
    const orders = [];
    const used = new Array(n).fill(false);
    const remain = new Array(n).fill(0);
    for (let i = 0; i < n; i += 1) {
        remain[i] = deps[i].length;
    }
    const dependents = deps.map((_, row) => deps.reduce((acc, depList, idx) => {
        if (depList.includes(row)) acc.push(idx);
        return acc;
    }, []));
    const order = [];
    const visit = () => {
        if (orders.length >= cap) return;
        if (order.length === n) {
            orders.push([...order]);
            return;
        }
        for (let i = 0; i < n; i += 1) {
            if (used[i] || remain[i] > 0) continue;
            used[i] = true;
            for (const dependent of dependents[i]) remain[dependent] -= 1;
            order.push(i);
            visit();
            order.pop();
            for (const dependent of dependents[i]) remain[dependent] += 1;
            used[i] = false;
        }
    };
    visit();
    return orders;
}

/** 连续列分区：n 行切成 1..n 列，bitmask 枚举（截断） */
export function consecutivePartitions(n, cap = MAX_PARTITIONS) {
    const out = [];
    const total = 1 << Math.max(0, n - 1);
    for (let mask = 0; mask < total && out.length < cap; mask += 1) {
        const groups = [];
        let start = 0;
        for (let i = 0; i < n - 1; i += 1) {
            if (mask & (1 << i)) {
                groups.push(i + 1 - start);
                start = i + 1;
            }
        }
        groups.push(n - start);
        out.push(groups);
    }
    return out;
}

/**
 * 行近似外框（单排模板；研究站配对行按 6 格距/13 高近似）。
 * @param {Object} row buildMachineRows 的行
 * @param {number} rowIdx 行下标（flow.rowOrder 语义）
 * @param {Object} flow buildFlowGraph 的结果
 * @returns {{w:number, h:number, labPair:boolean}}
 */
export function rowBox(row, rowIdx, flow) {
    const kind = row.kind;
    const size = MACHINE_SIZE[kind];
    const halfAcross = Math.floor((size.across % 2 === 0 ? size.across + 1 : size.across) / 2);
    let nIn = 0;
    let nOut = 0;
    for (const edge of flow.edges) {
        if (edge.from?.kind === 'production' && edge.to?.kind === 'production' && !edge.inCycle) {
            if (edge.to.row === rowIdx) nIn += 1;
            if (edge.from.row === rowIdx) nOut += 1;
        } else if (edge.to?.kind === 'production' && edge.to.row === rowIdx) {
            nIn += 1;
        } else if (edge.from?.kind === 'production' && edge.from.row === rowIdx) {
            nOut += 1;
        }
    }
    if (row.labSpecial) {
        const spacing = Math.max(6, rowSpacing(kind));
        return {
            w: (row.count - 1) * spacing + size.along,
            h: LAB_PAIR_HEIGHT,
            labPair: true,
        };
    }
    const spacing = rowSpacing(kind);
    return {
        w: (row.count - 1) * spacing + size.along,
        h: 2 * halfAcross + nIn + nOut + 1,
        labPair: false,
    };
}

/**
 * 枚举 v2 布局候选（列打包），按 score 升序。
 * @param {Object} params
 * @param {Array} params.rows buildMachineRows 的行（下标即 flow.rowOrder 语义）
 * @param {Object} params.flow buildFlowGraph 的结果
 * @param {{height:number, C:number}} params.band 纬带约束（tierBands()[tier-1]）
 * @returns {Array<{placements: Map<number, {x0:number, y0:number}>, W:number, H:number, score:number}>}
 */
export function planV2Candidates({rows, flow, band}) {
    const deps = buildRowDag(flow, rows.length);
    const boxes = rows.map((row, idx) => rowBox(row, idx, flow));

    const orders = topologicalOrders(deps);
    const candidates = [];
    for (const order of orders) {
        const partitions = consecutivePartitions(order.length);
        for (const groups of partitions) {
            const columns = [];
            let cursor = 0;
            for (const size of groups) {
                columns.push(order.slice(cursor, cursor + size));
                cursor += size;
            }
            const colWidths = [];
            const colHeights = [];
            let feasible = true;
            for (const column of columns) {
                let width = 0;
                let height = 0;
                for (const rowIdx of column) {
                    const box = boxes[rowIdx];
                    width = Math.max(width, box.w);
                    height += box.h + ROW_GAP;
                }
                if (height > 0) height -= ROW_GAP;
                if (height > band.height || width > band.C) {
                    feasible = false;
                    break;
                }
                colWidths.push(width);
                colHeights.push(height);
            }
            if (!feasible) continue;
            const W = colWidths.reduce((sum, w) => sum + w, 0) + COLUMN_GAP * (columns.length - 1);
            const H = Math.max(0, ...colHeights);
            if (H > band.height || W > band.C) continue;
            const area = W * H;
            const aspect = Math.abs(W - H);
            candidates.push({columns, colWidths, W, H, score: area + aspect * 3});
        }
        if (candidates.length > MAX_CANDIDATES) break;
    }

    candidates.sort((a, b) => a.score - b.score);
    // 展开成 placements：列从左到右 x0（西缘留端口余量）；列内按 order 自下而上堆叠。
    return candidates.map((candidate) => {
        const placements = new Map();
        let x0 = 4;
        candidate.columns.forEach((column, colIdx) => {
            let y0 = 4;
            for (const rowIdx of column) {
                placements.set(rowIdx, {x0, y0});
                y0 += boxes[rowIdx].h + ROW_GAP;
            }
            x0 += candidate.colWidths[colIdx] + COLUMN_GAP;
        });
        return {placements, W: candidate.W, H: candidate.H, score: candidate.score};
    });
}
