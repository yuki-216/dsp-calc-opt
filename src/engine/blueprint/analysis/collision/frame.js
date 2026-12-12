/**
 * 碰撞坐标适配：游戏 Unity 局部 → 本项目蓝图平面局部。
 *
 * 源项目/原型数值的局部系：x=right、y=up、z=forward（Unity）。
 * 本项目蓝图局部系：x=东/经向、y=北/纬向、z=高度（+Z 天顶）。
 * 映射：unity(x,y,z) → blueprint(x,z,y)，再把建筑 yaw 作为绕 +Z 的 -yaw 旋转
 * （yaw=0 朝 +Y/北，与生成器 BELT_DIR.PLUS_Y=0 一致）。
 *
 * 该映射保持盒体形状；Unity 局部系与蓝图局部系手性不同，但建造盒关于中心对称，
 * 反射一个轴不改变点集，因此 SAT/距离计算仍成立。
 * 蓝图 localOffset 是网格坐标（1 格≈1.256637 m，z 单位=1.333333 m），
 * 建造盒 pos/ext 是米；这里统一先把建筑原点换算成米，再做区域切平面近似。
 */

import {blueprintPointToMeters} from '../coordinates.js';

const DEG2RAD = Math.PI / 180;

/** @typedef {[number, number, number]} Vec3 */

/**
 * Unity 局部向量 → 蓝图局部轴（未含建筑 yaw）。
 * @param {Vec3} v
 * @returns {Vec3}
 */
export function unityToBlueprint(v) {
    return [v[0], v[2], v[1]];
}

/**
 * 绕 +Z 旋转（右手系；yaw 为游戏角度，旋转 -yaw）。
 * @param {Vec3} v
 * @param {number} degrees
 * @returns {Vec3}
 */
export function rotateYaw(v, degrees) {
    const angle = -degrees * DEG2RAD;
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    return [v[0] * c - v[1] * s, v[0] * s + v[1] * c, v[2]];
}

/**
 * 四元数（Unity 顺序 x,y,z,w）旋转局部向量。
 * @param {Vec3} v
 * @param {[number, number, number, number]} q
 * @returns {Vec3}
 */
export function rotateQuaternion(v, q) {
    const [qx, qy, qz, qw] = q;
    // t = 2 * cross(q.xyz, v); result = v + qw*t + cross(q.xyz, t)
    const tx = 2 * (qy * v[2] - qz * v[1]);
    const ty = 2 * (qz * v[0] - qx * v[2]);
    const tz = 2 * (qx * v[1] - qy * v[0]);
    return [
        v[0] + qw * tx + (qy * tz - qz * ty),
        v[1] + qw * ty + (qz * tx - qx * tz),
        v[2] + qw * tz + (qx * ty - qy * tx),
    ];
}

function add(a, b) {
    return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function dot(a, b) {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function norm(a) {
    return Math.sqrt(dot(a, a));
}

/**
 * 原型建造盒 → 蓝图局部 OBB。
 * @param {{localOffset: {x: number, y: number, z: number}, yaw: number}} building
 * @param {{pos: number[], ext: number[], q: number[]}} collider
 * @returns {{center: Vec3, half: Vec3, axes: [Vec3, Vec3, Vec3]}|null} 几何非法返回 null
 */
export function colliderToLocalBox(building, collider, options = {}) {
    if (!building || !collider || !Array.isArray(collider.pos) || !Array.isArray(collider.ext)) return null;
    const pos = [collider.pos[0] || 0, collider.pos[1] || 0, collider.pos[2] || 0];
    const ext = collider.ext.map(Number);
    if (ext.length !== 3 || !ext.every((value) => Number.isFinite(value) && value > 0)) return null;
    const q = Array.isArray(collider.q) && collider.q.length === 4
        ? collider.q.map(Number)
        : [0, 0, 0, 1];
    const qNorm = Math.hypot(...q);
    if (!Number.isFinite(qNorm) || Math.abs(qNorm - 1) > 1e-4) return null;

    const yaw = Number(building.yaw) || 0;
    const origin = blueprintPointToMeters(building.localOffset || {x: 0, y: 0, z: 0}, options);
    const localPosition = rotateYaw(unityToBlueprint(pos), yaw);
    const center = [
        origin.x + localPosition[0],
        origin.y + localPosition[1],
        origin.z + localPosition[2],
    ];

    const axes = [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
    ].map((axis) => rotateYaw(unityToBlueprint(rotateQuaternion(axis, q)), yaw));

    for (const axis of axes) {
        if (Math.abs(norm(axis) - 1) > 1e-4) return null;
    }
    if (Math.abs(dot(axes[0], axes[1])) > 1e-4 ||
        Math.abs(dot(axes[0], axes[2])) > 1e-4 ||
        Math.abs(dot(axes[1], axes[2])) > 1e-4) {
        return null;
    }
    return {center, half: [ext[0], ext[1], ext[2]], axes};
}

/**
 * 端口/附加区域姿态 → 蓝图局部中心与轴（供喷涂机通道豁免使用）。
 * @param {{localOffset: {x: number, y: number, z: number}, yaw: number}} building
 * @param {{position: number[], rotation: number[]}} pose
 * @returns {{center: Vec3, axes: [Vec3, Vec3, Vec3]}}
 */
export function poseToLocal(building, pose, options = {}) {
    const yaw = Number(building.yaw) || 0;
    const origin = blueprintPointToMeters(building.localOffset || {x: 0, y: 0, z: 0}, options);
    const offset = rotateYaw(unityToBlueprint([pose.position[0], pose.position[1], pose.position[2]]), yaw);
    const center = [origin.x + offset[0], origin.y + offset[1], origin.z + offset[2]];
    const axes = [
        [1, 0, 0], [0, 1, 0], [0, 0, 1],
    ].map((axis) => rotateYaw(unityToBlueprint(rotateQuaternion(axis, pose.rotation || [0, 0, 0, 1])), yaw));
    return {center, axes};
}

/** 蓝图局部“上”方向（区域切平面近似） */
export const LOCAL_UP = [0, 0, 1];

export {add, dot, norm};
