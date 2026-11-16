/**
 * 蓝图局部坐标 → 物理米。
 *
 * 反编译依据（0.10.35.29151）：
 *  - BlueprintBuilding.localOffset_x/y 是**经纬网格数**，不是米；
 *    BlueprintUtils 用 `(longitudeRad - areaAnchor.x) / longitudeRadPerGrid` 和
 *    `(latitudeRad - areaAnchor.y) / latitudeRadPerGrid` 生成；
 *  - localOffset_z 是高度单位，粘贴时 `lpos = dir * (z * 1.3333333 + 0.2 + realRadius)`；
 *  - 星球 `latitudeRadPerGrid = 2π/(segment*5)`，而 `segment=(int)(radius/4+0.1)*4`，
 *    因此一个网格的物理边长约为 `realRadius * 2π/(segment*5) = 2π/5 = 1.256637 m`
 *    （半径量级变化时 segment 同比变化，边长基本不变）；
 *  - 高纬经度网格角变大、但 cos(lat) 同比变小，东西向物理格距仍约 1.256637 m；
 *  - 蓝图不保存绝对粘贴经纬度，分析只能做切平面近似。
 *
 * 碰撞盒（buildColliders）的 pos/ext 是**米**，所以所有 OBB/带节点/分拣器计算
 * 必须先把蓝图网格坐标换算成米，否则会把建筑摆在过近的位置（本蓝图曾因此产生
 * 数千条假碰撞）。电力覆盖则在原生 PowerSystem 中把节点/消费者按自身 alt 归一化
 * 到同一球面，再做三维弦长比较；因此高度 z 不参与覆盖距离，只保留水平网格距离。
 */

/** 一个水平网格的物理边长（米） */
export const BLUEPRINT_GRID_METERS = (2 * Math.PI) / 5;
/** 一个 z 单位的物理高度（米） */
export const BLUEPRINT_HEIGHT_METERS = 4 / 3;
/** 原生 PowerSystem 归一化后的球面半径：realRadius + 0.2（Vanilla 半径 200） */
export const POWER_SURFACE_RADIUS = 200.2;

/**
 * 蓝图局部点 → 物理米。
 * @param {{x?: number, y?: number, z?: number}} point
 * @param {{includeHeight?: boolean, eastWestMeters?: number}} [options]
 *   eastWestMeters：东西向格距覆盖（按粘贴基准纬度的 cos(lat) 格距）；
 *   缺省固定 1.256637 m（南北向始终固定）。
 * @returns {{x: number, y: number, z: number}}
 */
export function blueprintPointToMeters(point, options = {}) {
    const includeHeight = options.includeHeight !== false;
    const eastWest = Number.isFinite(options.eastWestMeters) && options.eastWestMeters > 0
        ? options.eastWestMeters
        : BLUEPRINT_GRID_METERS;
    return {
        x: (Number(point?.x) || 0) * eastWest,
        y: (Number(point?.y) || 0) * BLUEPRINT_GRID_METERS,
        z: includeHeight ? (Number(point?.z) || 0) * BLUEPRINT_HEIGHT_METERS : 0,
    };
}

/**
 * 蓝图局部点 → 物理米数组。
 * @param {{x?: number, y?: number, z?: number}} point
 * @param {{includeHeight?: boolean, eastWestMeters?: number}} [options]
 * @returns {[number, number, number]}
 */
export function blueprintPointToMetersArray(point, options = {}) {
    const value = blueprintPointToMeters(point, options);
    return [value.x, value.y, value.z];
}

/**
 * 切平面距离 → 同半径球面上的弦长（原生 PowerSystem 用弦长平方比较）。
 * @param {number} planarDistance
 * @returns {number}
 */
export function planarToSurfaceChord(planarDistance) {
    const distance = Math.abs(Number(planarDistance) || 0);
    if (!(distance > 0)) return 0;
    const angle = Math.min(Math.PI, distance / POWER_SURFACE_RADIUS);
    return 2 * POWER_SURFACE_RADIUS * Math.sin(angle / 2);
}

/**
 * 两个蓝图局部点的球面弦长（忽略 z，按原生归一化到地表）。
 * @param {{x?: number, y?: number, z?: number}} a
 * @param {{x?: number, y?: number, z?: number}} b
 * @returns {number}
 */
export function blueprintSurfaceDistance(a, b) {
    const pa = blueprintPointToMeters(a, {includeHeight: false});
    const pb = blueprintPointToMeters(b, {includeHeight: false});
    const planar = Math.hypot(pa.x - pb.x, pa.y - pb.y);
    return planarToSurfaceChord(planar);
}
