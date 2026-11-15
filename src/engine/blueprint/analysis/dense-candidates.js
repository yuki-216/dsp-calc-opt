/**
 * 密铺候选节点合并检测（实施计划 A1/Q18）。
 *
 * 移植源项目 helper/blueprint/build/algorithm/dense_belt_collision.go：
 *  - 两组原版位移 + 0.200001234567891 m 位置桶；
 *  - 节点位置先按邻接加权平滑（前后都是带时 0.7*center + 0.15*(left+right)，float32）；
 *  - 同桶同模型序号的节点，平滑位置距离平方 < 0.25 即视为会被游戏粘贴期合并的候选。
 *
 * 边界：本项目的 localOffset 是区域局部坐标；检测只在同一区域（areaIndex）内进行，
 * 不做球面世界坐标映射（跨区域候选可能漏检，报告里通过 unverified/limitation 标注）。
 * 这不是游戏原生算法，只是源项目离线近似的复刻；任一候选都按 Q18 整图拒绝。
 */

import {ANALYSIS_WARNING} from './rules.js';

const MERGE_CELL_SIZE = 0.200001234567891;
const MERGE_DISTANCE_SQUARED = 0.25;
const POSITION_SHIFTS = [
    [0.10123456789101112, 0.11234567891011121, 0.12345678910111212],
    [0.013579111315171921, 0.01987654321234568, 0.012357111317192328],
];

/** Go math.Round：half away from zero */
function goRound(value) {
    return value >= 0 ? Math.floor(value + 0.5) : Math.ceil(value - 0.5);
}

/** float32 精度收敛（复刻源项目返回值） */
function f32(value) {
    return Math.fround(value);
}

/**
 * @param {{x: number, y: number, z: number}} point
 * @param {number} pass 0/1
 * @returns {string}
 */
function bucketKey(point, pass, areaIndex) {
    const shift = POSITION_SHIFTS[pass];
    const axes = [point.x, point.y, point.z];
    let key = `${areaIndex}|`;
    for (let axis = 0; axis < 3; axis += 1) {
        const raw = goRound((axes[axis] + shift[axis]) / MERGE_CELL_SIZE) + 1048576;
        key += `${raw & 0x1fffff},`;
    }
    return key;
}

/**
 * 邻接加权平滑位置；前后不是带时返回原位置。
 * @param {number} index
 * @param {Object} graph
 * @returns {{x: number, y: number, z: number}}
 */
function mergePointOf(index, graph) {
    const belt = graph.belts.get(index);
    const position = belt.record.localOffset;
    const inputBelt = graph.belts.get(findUpstreamBeltIndex(belt, graph));
    const outputBelt = graph.belts.get(belt.nextBeltIndex);
    if (!inputBelt || !outputBelt) return position;
    const smooth = (center, left, right) => {
        const center32 = f32(center);
        const sum32 = f32(f32(left) + f32(right));
        return f32(f32(f32(0.7) * center32) + f32(f32(0.15) * sum32));
    };
    return {
        x: smooth(position.x, inputBelt.record.localOffset.x, outputBelt.record.localOffset.x),
        y: smooth(position.y, inputBelt.record.localOffset.y, outputBelt.record.localOffset.y),
        z: smooth(position.z, inputBelt.record.localOffset.z, outputBelt.record.localOffset.z),
    };
}

/**
 * 上游带：优先 inputObjIdx（原生记录的带→带反向字段），否则取 outputObjIdx 指向本带的上游。
 * @param {Object} belt
 * @param {Object} graph
 * @returns {number}
 */
function findUpstreamBeltIndex(belt, graph) {
    if (belt.record.inputObjIdx >= 0 && graph.belts.has(belt.record.inputObjIdx)) {
        return belt.record.inputObjIdx;
    }
    return belt.upstreamBelts.length > 0 ? belt.upstreamBelts[0] : -1;
}

/**
 * 检测候选节点合并。
 * @param {Object} graph buildAnalysisGraph 结果
 * @returns {{candidates: Array, unverifiedBelts: Array}}
 */
export function findDenseMergeCandidates(graph) {
    const candidates = [];
    const unverifiedBelts = [];
    const buckets = [new Map(), new Map()];
    const belts = [...graph.belts.values()].sort((a, b) => a.index - b.index);

    for (const belt of belts) {
        if (belt.record.modelIndex !== belt.itemId - 1966) {
            unverifiedBelts.push({index: belt.index, itemId: belt.itemId, modelIndex: belt.record.modelIndex});
            continue;
        }
        const point = mergePointOf(belt.index, graph);
        for (let pass = 0; pass < 2; pass += 1) {
            const key = bucketKey(point, pass, belt.areaIndex);
            const previousIndex = buckets[pass].get(key);
            if (previousIndex === undefined) {
                buckets[pass].set(key, belt.index);
                continue;
            }
            const previous = graph.belts.get(previousIndex);
            if (previous.record.modelIndex !== belt.record.modelIndex) {
                buckets[pass].set(key, belt.index);
                continue;
            }
            buckets[pass].set(key, belt.index);
            const a = mergePointOf(belt.index, graph);
            const c = mergePointOf(previous.index, graph);
            const dx = a.x - c.x;
            const dy = a.y - c.y;
            const dz = a.z - c.z;
            const distanceSquared = dx * dx + dy * dy + dz * dz;
            if (distanceSquared < MERGE_DISTANCE_SQUARED) {
                candidates.push({
                    a: belt.index,
                    b: previous.index,
                    areaIndex: belt.areaIndex,
                    distance: Math.sqrt(distanceSquared),
                    positionA: {...belt.record.localOffset},
                    positionB: {...previous.record.localOffset},
                });
            }
        }
    }
    return {candidates, unverifiedBelts};
}

/**
 * 候选检测摘要 → 警告列表（unverified 不致死，只标注）。
 * @param {{unverifiedBelts: Array}} result
 * @returns {Array<{code: string, message: string}>}
 */
export function denseWarnings(result) {
    if (!result.unverifiedBelts.length) return [];
    return [{
        code: ANALYSIS_WARNING.DENSE_UNVERIFIED,
        message: `有 ${result.unverifiedBelts.length} 条传送带的模型序号与 itemId 不匹配，密铺候选检测已跳过这些带`,
    }];
}

export {MERGE_CELL_SIZE};
