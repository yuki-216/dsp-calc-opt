/**
 * 蓝图粘贴期“重叠节点合并”候选检测（docs/蓝图分析器.md §12）。
 *
 * 依据反编译 `BuildTool_BlueprintPaste.ArrangeOverlapBP`（游戏 0.10.35.29151）：
 *  - 两组固定位移 + 0.200001234567891 m 位置桶（hash_one/hash_two）；
 *  - 桶内比较 `PrefabDesc`（本分析用 modelIndex 作为等价键）；
 *  - 带：先按 input/output 邻居做 0.7*center + 0.15*(left+right) 平滑，
 *    同桶且平滑位置距离平方 < 0.25 才合并；
 *  - 非带（含分拣器/建筑）：同桶且同 desc 直接合并，不再做距离判断；
 *    分拣器节点位置为 lpos*(71/81) + lpos2*1.4234567。
 *
 * 任一候选都意味着游戏粘贴会改写节点/连接，按现行分析口径整图拒绝。
 * 边界：本项目用区域局部坐标；原生使用行星世界坐标。跨区域候选可能漏检，
 * 同区域内的桶判定与原生一致；不冒充完整 Unity Physics 或粘贴验收。
 */

import {ANALYSIS_WARNING} from './rules.js';
import {blueprintPointToMeters} from './coordinates.js';

const MERGE_CELL_SIZE = 0.200001234567891;
const MERGE_DISTANCE_SQUARED = 0.25;
const POSITION_SHIFTS = [
    [0.10123456789101112, 0.11234567891011121, 0.12345678910111212],
    [0.013579111315171921, 0.01987654321234568, 0.012357111317192328],
];

/** Go/游戏 fast_round：四舍五入远离 0（C# int 截断） */
function fastRound(value) {
    return value > 0 ? Math.trunc(value + 0.5) : Math.trunc(value - 0.5);
}

function bucketKey(point, pass, areaIndex) {
    const shift = POSITION_SHIFTS[pass];
    const axes = [point.x, point.y, point.z];
    let key = `${areaIndex}|`;
    for (let axis = 0; axis < 3; axis += 1) {
        const raw = fastRound((axes[axis] + shift[axis]) / MERGE_CELL_SIZE) + 1048576;
        key += `${raw & 0x1fffff},`;
    }
    return key;
}

/** 带节点平滑位置（原生 float32 运算近似） */
function beltMergePoint(belt, graph, ew = {}) {
    const position = blueprintPointToMeters(belt.record.localOffset, ew);
    const input = belt.upstreamBelts.length > 0 ? graph.belts.get(belt.upstreamBelts[0]) : null;
    const output = belt.nextBeltIndex !== null ? graph.belts.get(belt.nextBeltIndex) : null;
    if (!input || !output) return position;
    const smooth = (center, left, right) => Math.fround(
        Math.fround(0.7) * Math.fround(center) +
        Math.fround(0.15) * Math.fround(Math.fround(left) + Math.fround(right)),
    );
    const inputPoint = blueprintPointToMeters(input.record.localOffset, ew);
    const outputPoint = blueprintPointToMeters(output.record.localOffset, ew);
    return {
        x: smooth(position.x, inputPoint.x, outputPoint.x),
        y: smooth(position.y, inputPoint.y, outputPoint.y),
        z: smooth(position.z, inputPoint.z, outputPoint.z),
    };
}

/** 分拣器节点位置：lpos*(71/81) + lpos2*1.4234567 */
function inserterMergePoint(record, ew = {}) {
    const a = blueprintPointToMeters(record.localOffset, ew);
    const b = blueprintPointToMeters(record.localOffset2, ew);
    return {
        x: a.x * (71 / 81) + b.x * 1.4234567,
        y: a.y * (71 / 81) + b.y * 1.4234567,
        z: a.z * (71 / 81) + b.z * 1.4234567,
    };
}

/**
 * @param {Object} graph
 * @param {{eastWestMeters?: number, eastWestAt?: (y:number)=>number}} [options]
 * @returns {{candidates: Array, unverifiedBelts: Array}}
 */
export function findDenseMergeCandidates(graph, options = {}) {
    // 东西向格距：eastWestAt(y) 为逐行口径；标量为档内极值/旧调用。
    const ew = typeof options.eastWestAt === 'function'
        ? {eastWestAt: options.eastWestAt}
        : (Number.isFinite(options.eastWestMeters) && options.eastWestMeters > 0
            ? {eastWestMeters: options.eastWestMeters}
            : {});
    const candidates = [];
    const unverifiedBelts = [];
    const buckets = [new Map(), new Map()];
    const records = [...graph.buildings].sort((a, b) => a.index - b.index);

    for (const record of records) {
        const belt = graph.belts.get(record.index);
        let point;
        let isBelt = false;
        if (belt) {
            isBelt = true;
            point = beltMergePoint(belt, graph, ew);
            if (record.modelIndex !== record.itemId - 1966) {
                unverifiedBelts.push({
                    index: record.index,
                    itemId: record.itemId,
                    modelIndex: record.modelIndex,
                });
            }
        } else if (graph.inserters.has(record.index)) {
            point = inserterMergePoint(record, ew);
        } else {
            point = blueprintPointToMeters(record.localOffset, ew);
        }
        // PrefabDesc 等价键：优先 modelIndex（prefab），缺失时退回 itemId
        const descKey = record.modelIndex > 0 ? `m${record.modelIndex}` : `i${record.itemId}`;

        for (let pass = 0; pass < 2; pass += 1) {
            const key = bucketKey(point, pass, record.areaIndex);
            const previousIndex = buckets[pass].get(key);
            if (previousIndex === undefined) {
                buckets[pass].set(key, record.index);
                continue;
            }
            const previous = graph.byIndex.get(previousIndex);
            if (!previous) {
                buckets[pass].set(key, record.index);
                continue;
            }
            const previousDesc = previous.modelIndex > 0
                ? `m${previous.modelIndex}`
                : `i${previous.itemId}`;
            if (previousDesc !== descKey) {
                // 原生：desc 不同不覆盖桶，当前记录本轮不进入该桶
                continue;
            }
            buckets[pass].set(key, record.index);
            if (isBelt) {
                const previousBelt = graph.belts.get(previous.index);
                if (!previousBelt) continue;
                const a = point;
                const c = beltMergePoint(previousBelt, graph, ew);
                const distanceSquared = (a.x - c.x) ** 2 + (a.y - c.y) ** 2 + (a.z - c.z) ** 2;
                if (distanceSquared < MERGE_DISTANCE_SQUARED) {
                    candidates.push({
                        a: record.index,
                        b: previous.index,
                        areaIndex: record.areaIndex,
                        kind: 'belt',
                        distance: Math.sqrt(distanceSquared),
                        positionA: {...record.localOffset},
                        positionB: {...previous.localOffset},
                    });
                }
            } else {
                candidates.push({
                    a: record.index,
                    b: previous.index,
                    areaIndex: record.areaIndex,
                    kind: graph.inserters.has(record.index) ? 'inserter' : 'building',
                    itemId: record.itemId,
                    modelIndex: record.modelIndex,
                    positionA: {...record.localOffset},
                    positionB: {...previous.localOffset},
                });
            }
        }
    }
    return {candidates, unverifiedBelts};
}

/**
 * @param {{unverifiedBelts: Array}} result
 * @returns {Array<{code: string, message: string}>}
 */
export function denseWarnings(result) {
    if (!result.unverifiedBelts.length) return [];
    return [{
        code: ANALYSIS_WARNING.DENSE_UNVERIFIED,
        message: `有 ${result.unverifiedBelts.length} 条传送带的模型序号与 itemId 不匹配，碰撞盒解析可能未验证`,
        indexes: result.unverifiedBelts.map((entry) => entry.index),
    }];
}

export {MERGE_CELL_SIZE};
