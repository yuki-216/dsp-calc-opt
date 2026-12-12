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
import {BLUEPRINT_GRID_METERS, blueprintPointToMeters} from '../analysis/coordinates.js';
import {buildAnalysisGraph} from '../analysis/graph.js';
import {findDenseMergeCandidates} from '../analysis/dense-candidates.js';
import {analyzeCollision} from '../analysis/collision/analyze-collision.js';
import {getDefaultColliderCatalog} from '../analysis/collision/catalog.js';
import {poseToLocal} from '../analysis/collision/frame.js';
import {analyzePower} from '../analysis/power.js';

/**
 * @param {Object} doc encodeBlueprint 前的 Document
 * @param {Object} rawData data/<源>.json
 * @param {{catalog?: Object, checkPower?: boolean, eastWestMeters?: number,
 *          collisionEastWestAt?: (y:number)=>number,
 *          powerEastWestAt?: (y:number)=>number}} [options]
 *   collisionEastWestAt / powerEastWestAt：“按推荐纬度生成”的逐行东西格距；
 *   未勾选时由 generate.js 传入档内最窄（碰撞）/最宽（电力）常量函数。
 *   eastWestMeters：旧的单标量口径，两者共用（兼容测试）。
 * @returns {{ok: true, stats: Object, warnings: Array} | {ok: false, code: string, message: string, details: Object}}
 */
export function nativePreflight(doc, rawData, options = {}) {
    const ctx = createAnalysisContext(rawData);
    const catalog = options.catalog || getDefaultColliderCatalog();
    const legacyEastWest = Number.isFinite(options.eastWestMeters) && options.eastWestMeters > 0
        ? options.eastWestMeters
        : null;
    const collisionOptions = typeof options.collisionEastWestAt === 'function'
        ? {eastWestAt: options.collisionEastWestAt}
        : (legacyEastWest ? {eastWestMeters: legacyEastWest} : {});
    const powerOptions = typeof options.powerEastWestAt === 'function'
        ? {eastWestAt: options.powerEastWestAt}
        : (legacyEastWest ? {eastWestMeters: legacyEastWest} : {});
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

    const dense = findDenseMergeCandidates(graph, collisionOptions);
    if (dense.candidates.length > 0) {
        const first = dense.candidates[0];
        return {
            ok: false,
            code: 'GEN_E_DENSITY_MERGE',
            message: `粘贴期重叠合并候选 ${dense.candidates.length} 处（首个：${first.kind} ${first.a}/${first.b}）`,
            details: {candidates: dense.candidates.slice(0, 50)},
        };
    }

    const collision = analyzeCollision(graph, {catalog, mode: 'native', ...collisionOptions});
    if (!collision.ok) {
        const first = collision.conflicts[0];
        return {
            ok: false,
            code: 'GEN_E_COLLISION',
            message: `原生离线碰撞 ${collision.conflicts.length} 处（首个：${first.message}）`,
            details: {conflicts: collision.conflicts.slice(0, 50)},
        };
    }

    const beltViolation = checkBeltSpans(graph, collisionOptions);
    if (beltViolation) {
        return {ok: false, code: 'GEN_E_BELT_SPAN', message: beltViolation.message, details: beltViolation};
    }

    const inserterViolation = checkInserterSlots(graph, catalog, collisionOptions);
    if (inserterViolation) {
        return {
            ok: false,
            code: 'GEN_E_INSERTER_GEOMETRY',
            message: inserterViolation.message,
            details: inserterViolation,
        };
    }

    if (options.checkPower !== false) {
        const power = analyzePower(graph, powerOptions);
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
        const p1 = blueprintPointToMeters(inserter.record.localOffset, ewOptions);
        const p2 = blueprintPointToMeters(inserter.record.localOffset2, ewOptions);
        // 游戏跨度参数 = 端点水平跨格的偶数舍入（参考原生校验）；ceil 会把
        // 1.17/2.17 格写成 2/3，游戏报“距离太近”。
        const reach = Number(inserter.record.parameters?.[0]);
        const observedReach = Math.round(
            Math.hypot(p1.x - p2.x, p1.y - p2.y) / BLUEPRINT_GRID_METERS,
        );
        if (!(reach >= 1 && reach <= 3) || reach !== observedReach) {
            return {
                message: `分拣器 ${inserter.index} 跨度参数 ${reach} 与实际 ${observedReach} 不一致`,
                inserter: inserter.index,
                reach,
                observedReach,
            };
        }
        // 游戏以 InputObjIdx 端为 localOffset、OutputObjIdx 端为 localOffset2，
        // 并对每端检查“指向另一端”的方向与槽位朝向一致；输出抓反写会被判数据错误。
        const fromNode = graph.byIndex.get(inserter.from.index);
        const toNode = graph.byIndex.get(inserter.to.index);
        const endpointGap = (p, node, kind, slotIndex) => {
            if (!node) return Infinity;
            if (kind === 'machine') {
                const model = catalog.resolve(node.itemId, node.modelIndex);
                const slot = model?.geometry?.slotPoses?.[slotIndex];
                if (slot) {
                    const pose = poseToLocal(node, slot, ewOptions);
                    return Math.hypot(p.x - pose.center[0], p.y - pose.center[1], p.z - pose.center[2]);
                }
            }
            const q = blueprintPointToMeters(node.localOffset, ewOptions);
            return Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z);
        };
        if (inserter.from.kind !== inserter.to.kind) {
            const from1 = endpointGap(p1, fromNode, inserter.from.kind, inserter.record.inputFromSlot);
            const from2 = endpointGap(p2, fromNode, inserter.from.kind, inserter.record.inputFromSlot);
            const to1 = endpointGap(p1, toNode, inserter.to.kind, inserter.record.outputToSlot);
            const to2 = endpointGap(p2, toNode, inserter.to.kind, inserter.record.outputToSlot);
            if (from1 > from2 + 0.05 || to2 > to1 + 0.05) {
                return {
                    message: `分拣器 ${inserter.index} 端点顺序反了（localOffset 应在输入侧）`,
                    inserter: inserter.index,
                    from1,
                    from2,
                    to1,
                    to2,
                };
            }
        }
        const expectedYaw = (Math.atan2(p2.x - p1.x, p2.y - p1.y) * 180) / Math.PI;
        const yawGap = (value) => {
            const diff = (((value - expectedYaw) % 360) + 360) % 360;
            return Math.min(diff, 360 - diff);
        };
        if (yawGap(Number(inserter.record.yaw) || 0) > 1.0 || yawGap(Number(inserter.record.yaw2) || 0) > 1.0) {
            return {
                message: `分拣器 ${inserter.index} yaw ${inserter.record.yaw}/${inserter.record.yaw2} 与端点方向 ${expectedYaw.toFixed(2)}° 不一致`,
                inserter: inserter.index,
                expectedYaw,
            };
        }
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
