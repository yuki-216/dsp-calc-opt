/**
 * 密铺可选模块：机器行小数节距压缩（fractionalPitch）。
 *
 * 依据（dspbox 参考蓝图 + 反编译 0.10.35.29151 核对）：
 *  - 参考蓝图"所有生产机器首端 XY 至少一项偏离整数"——机器中心可用非整数格；
 *    原生建造碰撞用 buildColliders 的 OBB（米），机器间不重叠的真实约束是
 *    碰撞盒沿行宽度 + 间距，而不是整数占格；
 *  - ArrangeOverlapBP 的 0.2 m 合并桶只在"同桶 + 同 PrefabDesc"时合并：
 *    相邻机器中心距 > 0.2 m 即无合并候选；
 *  - 单排行的分拣器是带格 → 机器南/北缘的垂直直连（端点 x 相同），机器中心
 *    分数化后跨距/容量不变；同车道相邻分拣器中心距 = 节距本身，
 *    分拣器动态盒沿 x 仅 0.52 m，节距 ≥ 2.3 格时远大于盒宽。
 *
 * 压缩量按碰撞目录解析求出（同向 yaw 的 OBB 沿行总宽 + 余量），解析式、无搜索；
 * 只作用于单排行（双排几何另行处理）；最终合法性由 nativePreflight 全量判定，
 * 生成器在预检失败时整体回退标准节距。
 */

import {colliderToLocalBox} from '../../analysis/collision/frame.js';
import {BLUEPRINT_GRID_METERS} from '../../analysis/coordinates.js';

/** 机器间安全余量（米）：碰撞盒紧贴易受 float32 粘贴取整影响 */
const PITCH_MARGIN_METERS = 0.22;
/** 节距最多压缩多少格（防止一次性过度压缩撞上分拣器/槽位未知约束） */
const MAX_COMPRESSION_CELLS = 2.5;
/** 压缩后必须仍是真实压缩（至少省 0.25 格才值得做） */
const MIN_SAVING_CELLS = 0.25;
/** 分拣器动态盒沿 x 宽（catalog 2011 base ext[0]×2 = 0.52 m）+ 余量 */
const SORTER_CLEARANCE_METERS = 0.52 + 0.15;
/** 相邻机器带锚点最小间距（格）：>0.2 m 合并桶 + 带节点可辨识的绝对下限 */
const MIN_SPACING_CELLS = 2.05;

/**
 * 机器在指定 yaw 下沿行方向（蓝图 X）的总碰撞宽度（米）。
 * 取所有 collider 旋转后 center±extX 的包络。
 * @returns {number|null} 无可用碰撞数据时 null
 */
export function machineRowExtentMeters(catalog, itemId, modelIndex, yaw) {
    const model = catalog?.resolve?.(itemId, modelIndex);
    const colliders = model?.colliders;
    if (!Array.isArray(colliders) || colliders.length === 0) return null;
    const probe = {itemId, modelIndex, localOffset: {x: 0, y: 0, z: 0}, yaw};
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (const collider of colliders) {
        const box = colliderToLocalBox(probe, collider);
        if (!box) continue;
        const extX = Math.abs(box.axes[0][0]) * box.half[0]
            + Math.abs(box.axes[1][0]) * box.half[1]
            + Math.abs(box.axes[2][0]) * box.half[2];
        min = Math.min(min, box.center[0] - extX);
        max = Math.max(max, box.center[0] + extX);
    }
    if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return null;
    return max - min;
}

/**
 * 计算一行的压缩节距（格）。
 * 约束（全部取最严）：
 *  - 机器碰撞盒：同 yaw 沿行总宽/格 + 余量；
 *  - 同车道相邻分拣器中心距 = 节距（单排垂直臂，端点 x 相同）→ 节距 ≥ 分拣器盒宽；
 *  - 相邻机器不同车道分拣器最贴近时 Δx = 节距 − (车道数−1) → 节距 ≥ 车道数−1 + 盒宽格数；
 *  - 带锚点/合并桶绝对下限。
 * @param {Object} plan 行计划（{spacing, size, geo, count, inLanes, outLanes}）
 * @param {{catalog: Object, itemId: number, modelIndex: number}} context
 * @returns {{spacing:number, rowSpan:number, laneEnd:number}|null} null = 不压缩
 */
export function compressRowPitch(plan, {catalog, itemId, modelIndex}) {
    const extent = machineRowExtentMeters(catalog, itemId, modelIndex, plan.geo.yaw);
    if (!Number.isFinite(extent)) return null;
    const minPitch = extent / BLUEPRINT_GRID_METERS + PITCH_MARGIN_METERS / BLUEPRINT_GRID_METERS;
    if (minPitch >= plan.spacing - MIN_SAVING_CELLS) return null;

    const sorterWidthCells = SORTER_CLEARANCE_METERS / BLUEPRINT_GRID_METERS;
    const arms = Math.max(plan.inLanes?.length ?? 0, plan.outLanes?.length ?? 0);
    const sorterFloor = arms > 1 ? (arms - 1) + sorterWidthCells : 0;
    const floor = Math.max(MIN_SPACING_CELLS, sorterFloor);

    // 目标节距：现行节距 − 省距；不被 floor 顶回（顶回即无收益 → 不压缩）
    const target = Math.max(floor, plan.spacing - MAX_COMPRESSION_CELLS);
    const spacing = Math.min(plan.spacing - MIN_SAVING_CELLS, Math.max(target, minPitch));
    if (!(plan.spacing - spacing >= MIN_SAVING_CELLS)) return null;
    const rowSpan = (plan.count - 1) * spacing + plan.size.along;
    const laneEnd = (plan.count - 1) * spacing + 1 + Math.floor(plan.size.along / 2);
    return {
        spacing: Math.round(spacing * 1000) / 1000,
        rowSpan,
        laneEnd,
    };
}
