/**
 * 生成后原生预检（阶段 D 后续）：用反编译得到的粘贴边界检查生成蓝图。
 *
 * 检查项：
 *  - 0.2 m 桶同 PrefabDesc 重叠合并候选（ArrangeOverlapBP）→ 拒绝；
 *  - 静态 OBB / 带节点球 / 分拣器动态盒冲突（native 模式）→ 拒绝；
 *  - 带→带距离 >√5.3、带→非带 >4 m（采油机 28 m²）→ 拒绝；
 *  - 分拣器机器端槽位修正/横向偏差超限 → 拒绝；
 *  - 2201 覆盖/单电网 → 拒绝（生成器默认包含电杆）。
 *
 * 这是生成器自检，不替代游戏内粘贴验收；未覆盖地形/既有世界/Unity Physics。
 */

import {createAnalysisContext} from '../analysis/analyze.js';
import {blueprintPointToMeters} from '../analysis/coordinates.js';
import {buildAnalysisGraph} from '../analysis/graph.js';
import {findDenseMergeCandidates} from '../analysis/dense-candidates.js';
import {analyzeCollision} from '../analysis/collision/analyze-collision.js';
import {getDefaultColliderCatalog} from '../analysis/collision/catalog.js';
import {poseToLocal} from '../analysis/collision/frame.js';
import {analyzePower} from '../analysis/power.js';

/**
 * @param {Object} doc encodeBlueprint 前的 Document
 * @param {Object} rawData data/<源>.json
 * @param {{catalog?: Object, checkPower?: boolean, eastWestMeters?: number}} [options]
 *   eastWestMeters：按推荐基准纬度的东西格距（“按推荐基准生成”模块）；
 *   缺省固定 1.256637 m（整档保守口径）。
 * @returns {{ok: true, stats: Object, warnings: Array} | {ok: false, code: string, message: string, details: Object}}
 */
export function nativePreflight(doc, rawData, options = {}) {
    const ctx = createAnalysisContext(rawData);
    const catalog = options.catalog || getDefaultColliderCatalog();
    const ewOptions = Number.isFinite(options.eastWestMeters) && options.eastWestMeters > 0
        ? {eastWestMeters: options.eastWestMeters}
        : {};
    let graph;
    try {
        graph = buildAnalysisGraph(doc, ctx);
    } catch (err) {
        return {
            ok: false,
            code: 'GEN_E_PREFLIGHT',
            message: `分析图构建失败：${err?.message || err}`,
            details: {cause: err?.code || null},
        };
    }

    const dense = findDenseMergeCandidates(graph, ewOptions);
    if (dense.candidates.length > 0) {
        const first = dense.candidates[0];
        return {
            ok: false,
            code: 'GEN_E_DENSITY_MERGE',
            message: `粘贴期重叠合并候选 ${dense.candidates.length} 处（首个：${first.kind} ${first.a}/${first.b}）`,
            details: {candidates: dense.candidates.slice(0, 50)},
        };
    }

    const collision = analyzeCollision(graph, {catalog, mode: 'native', ...ewOptions});
    if (!collision.ok) {
        const first = collision.conflicts[0];
        return {
            ok: false,
            code: 'GEN_E_COLLISION',
            message: `原生离线碰撞 ${collision.conflicts.length} 处（首个：${first.message}）`,
            details: {conflicts: collision.conflicts.slice(0, 50)},
        };
    }

    const beltViolation = checkBeltSpans(graph, ewOptions);
    if (beltViolation) {
        return {ok: false, code: 'GEN_E_BELT_SPAN', message: beltViolation.message, details: beltViolation};
    }

    const inserterViolation = checkInserterSlots(graph, catalog, ewOptions);
    if (inserterViolation) {
        return {
            ok: false,
            code: 'GEN_E_INSERTER_GEOMETRY',
            message: inserterViolation.message,
            details: inserterViolation,
        };
    }

    if (options.checkPower !== false) {
        const power = analyzePower(graph, ewOptions);
        if (!power.ok) {
            return {
                ok: false,
                code: 'GEN_E_POWER',
                message: `供电预检失败：${power.uncovered.length} 未覆盖 / ${power.networks} 电网`,
                details: {
                    uncovered: power.uncovered.slice(0, 50),
                    networks: power.networks,
                    poles: power.poles,
                },
            };
        }
    }

    return {
        ok: true,
        stats: {
            buildings: graph.buildings.length,
            belts: graph.belts.size,
            inserters: graph.inserters.size,
            denseCandidates: 0,
            collisionConflicts: 0,
            collisionConservative: collision.conservative.length,
        },
        warnings: collision.conservative.length > 0
            ? [`带带距离 <0.46 m 共 ${collision.conservative.length} 处（dotsCursor 相关，未验证）`]
            : [],
    };
}

/**
 * 原生带距离：带→带 >5.3 m²，带→非带 >16 m²（采油机 2307 为 28 m²）。
 * @param {Object} graph
 * @returns {{message: string, belt: number, target: number, distanceSquared: number}|null}
 */
function checkBeltSpans(graph, ewOptions = {}) {
    const byIndex = graph.byIndex;
    for (const belt of graph.belts.values()) {
        const outIndex = belt.record.outputObjIdx;
        if (outIndex < 0) continue;
        const out = byIndex.get(outIndex);
        if (!out) continue;
        const a = blueprintPointToMeters(belt.localOffset, ewOptions);
        const b = blueprintPointToMeters(out.localOffset, ewOptions);
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dz = b.z - a.z;
        const distanceSquared = dx * dx + dy * dy + dz * dz;
        if (out.itemId >= 2001 && out.itemId <= 2003) {
            if (distanceSquared > 5.3 + 1e-6) {
                return {
                    message: `带 ${belt.index}→带 ${out.index} 距离平方 ${distanceSquared.toFixed(2)} > 5.3`,
                    belt: belt.index,
                    target: out.index,
                    distanceSquared,
                };
            }
        } else if (out.itemId !== 2307 && distanceSquared > 16 + 1e-6) {
            return {
                message: `带 ${belt.index}→建筑 ${out.index} 距离平方 ${distanceSquared.toFixed(2)} > 16`,
                belt: belt.index,
                target: out.index,
                distanceSquared,
            };
        }
    }
    return null;
}

/**
 * 分拣器机器端槽位修正；端点取离槽位更近的一端（生成器 base/head 与原生方向可能相反）。
 * @param {Object} graph
 * @param {Object} catalog
 * @returns {{message: string, inserter: number, target: number, slot: number, correction: number, lateral: number}|null}
 */
function checkInserterSlots(graph, catalog, ewOptions = {}) {
    for (const inserter of graph.inserters.values()) {
        if (inserter.invalid) continue;
        const checks = [];
        if (inserter.to.kind === 'machine') {
            checks.push({target: inserter.to.index, slot: inserter.record.outputToSlot});
        }
        if (inserter.from.kind === 'machine') {
            checks.push({target: inserter.from.index, slot: inserter.record.inputFromSlot});
        }
        for (const check of checks) {
            const target = graph.byIndex.get(check.target);
            if (!target) continue;
            const model = catalog.resolve(target.itemId, target.modelIndex);
            const slot = model?.geometry?.slotPoses?.[check.slot];
            if (!slot) continue;
            const pose = poseToLocal(target, slot, ewOptions);
            const p1 = blueprintPointToMeters(inserter.record.localOffset, ewOptions);
            const p2 = blueprintPointToMeters(inserter.record.localOffset2, ewOptions);
            const d1 = Math.hypot(p1.x - pose.center[0], p1.y - pose.center[1], p1.z - pose.center[2]);
            const d2 = Math.hypot(p2.x - pose.center[0], p2.y - pose.center[1], p2.z - pose.center[2]);
            const endpoint = d1 <= d2 ? p1 : p2;
            const dx = endpoint.x - pose.center[0];
            const dy = endpoint.y - pose.center[1];
            const dz = endpoint.z - pose.center[2];
            const correction = Math.hypot(dx, dy, dz);
            const lateral = Math.abs(dx * pose.axes[0][0] + dy * pose.axes[0][1] + dz * pose.axes[0][2]);
            const limit = lateral < 0.1 ? 1.6 : 0.8;
            if (correction > limit + 1e-4 || lateral > 0.5 + 1e-4) {
                return {
                    message: `分拣器 ${inserter.index} 机器端槽位修正 ${correction.toFixed(2)}/横向 ${lateral.toFixed(2)} 超限`,
                    inserter: inserter.index,
                    target: target.index,
                    slot: check.slot,
                    correction,
                    lateral,
                };
            }
        }
    }
    return null;
}
