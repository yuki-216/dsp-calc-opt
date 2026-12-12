/**
 * 分拣器姿态（移植 dsp2b 的 sorterPose.ts，纯函数可测）。
 *
 * 约定（与游戏 InserterRenderer 一致）：
 * - A 端 = 取货端（blueprint localOffset[0]），B 端 = 放货端（localOffset2）；
 * - 每端一个坐标系：+Y 向上、+Z 朝 A→B（glTF 轴向）；
 * - t1 = 1 表示取货端连着建筑（不是传送带），t2 = 1 表示放货端连着建筑；
 * - ATop = A + up + fwdA·1.03·t1，BTop = B + up − fwdB·1.03·t2；
 * - 抓手沿折线 [A+up, ATop, BTop, B+up] 按弧长往返运动，朝向跟 A 端。
 *
 * 关键坐标系转换：游戏的端点朝向 = 球面朝向 × Quaternion.Euler(pitch, yaw, tilt)（Unity Y·X·Z），
 * 换到我们的右手系要 (qx,qy,qz,qw) → (−qx,−qz,−qy,qw)，再乘 GLTF_TO_LOCAL。
 */

import * as THREE from 'three';

const DEG = Math.PI / 180;
/** 连着建筑时顶梁向内侧缩进的距离（米，游戏 InserterRenderer） */
export const TOP_REACH = 1.03;
/** 模型烘焙默认姿态下 ATop / BTop（glTF 坐标，A 端为原点） */
const BAKED_A_TOP = new THREE.Vector3(0, 1, TOP_REACH);
const BAKED_B_TOP = new THREE.Vector3(0, 1, 2 - TOP_REACH);
/** 动画停止时抓手相位（A→B 途中一半，带着货物） */
export const PARKED_PHASE = 0.25;

/** glTF 空间 → 本项目本地：(x,y,z) → (−x, z, y)，与传送带端帽同一约定 */
export const GLTF_TO_LOCAL = new THREE.Matrix4().set(
    -1, 0, 0, 0,
    0, 0, 1, 0,
    0, 1, 0, 0,
    0, 0, 0, 1,
);

const AXIS_Z = new THREE.Vector3(0, 0, 1);
const euler = new THREE.Euler();
const qUnity = new THREE.Quaternion();
const qLocal = new THREE.Quaternion();
const qYaw = new THREE.Quaternion();
const mSurface = new THREE.Matrix4();
const mLocal = new THREE.Matrix4();

/**
 * 分拣器一端的 glTF 轴向世界矩阵。
 * @param {THREE.Matrix4} transform 该端的世界变换（位置 + 球面朝向 + 绕本地 z 的 −yaw）
 * @param {number} yawDeg @param {number} tiltDeg @param {number} pitchDeg 角度制
 * @returns {THREE.Matrix4}
 */
export function endFrame(transform, yawDeg, tiltDeg, pitchDeg) {
    euler.set(pitchDeg * DEG, yawDeg * DEG, tiltDeg * DEG, 'YXZ');
    qUnity.setFromEuler(euler);
    qLocal.set(-qUnity.x, -qUnity.z, -qUnity.y, qUnity.w);
    // 去掉 transform 里已有的 −yaw，换成完整的 pitch/yaw/tilt
    qYaw.setFromAxisAngle(AXIS_Z, yawDeg * DEG);
    mSurface.copy(transform).multiply(mLocal.makeRotationFromQuaternion(qYaw));
    return mSurface.clone()
        .multiply(mLocal.makeRotationFromQuaternion(qLocal))
        .multiply(GLTF_TO_LOCAL);
}

/** 这一端连着建筑（不是传送带/悬空）时为 1 */
export function connectsToBuilding(objIdx, slot, targetIsBelt) {
    return objIdx >= 0 && slot >= 0 && !targetIsBelt ? 1 : 0;
}

/** 抓手一个往返时长（秒）：inserterSTT 单程时间量，每 tick 前进 10000，60 tick/s */
export function cycleSeconds(inserterSTT) {
    return (2 * inserterSTT) / 10000 / 60;
}

/** 动画相位 [0,1)：0 在 A、0.5 在 B */
export function grabberPhase(timeSeconds, cycle, offset = 0) {
    const p = (timeSeconds / cycle + offset) % 1;
    return p < 0 ? p + 1 : p;
}

/** 抓手在折线上的弧长比例：1−2|frac(phase)−0.5|，A→B 再 B→A */
export function grabberS(phase) {
    const f = phase - Math.floor(phase);
    return 1 - 2 * Math.abs(f - 0.5);
}

/** A→B 途中（带货）为 true，回程为空 */
export function isLoaded(phase) {
    const f = phase - Math.floor(phase);
    return f < 0.5;
}

/** 折线上按弧长比例 s（0..1）取点 */
export function pointAlong(points, s, out = new THREE.Vector3()) {
    let total = 0;
    for (let i = 1; i < points.length; i += 1) total += points[i].distanceTo(points[i - 1]);
    if (!(total > 0)) return out.copy(points[0]);
    let left = Math.min(Math.max(s, 0), 1) * total;
    for (let i = 1; i < points.length; i += 1) {
        const len = points[i].distanceTo(points[i - 1]);
        if (left <= len || i === points.length - 1) {
            return out.lerpVectors(points[i - 1], points[i], len > 0 ? Math.min(left / len, 1) : 0);
        }
        left -= len;
    }
    return out.copy(points[points.length - 1]);
}

function stretchMatrix(top, frame, baked) {
    const rot = new THREE.Matrix4().extractRotation(frame);
    return new THREE.Matrix4()
        .makeTranslation(top.x, top.y, top.z)
        .multiply(rot)
        .multiply(new THREE.Matrix4().makeTranslation(-baked.x, -baked.y, -baked.z));
}

/**
 * 与相位无关的部分：端点、护轨、顶梁/箭头拉伸、抓手折线。
 * @param {THREE.Matrix4} a A 端坐标系 @param {THREE.Matrix4} b B 端坐标系
 * @param {0|1} t1 @param {0|1} t2
 */
export function sorterShape(a, b, t1, t2) {
    const rotA = new THREE.Matrix4().extractRotation(a);
    const rotB = new THREE.Matrix4().extractRotation(b);
    const posA = new THREE.Vector3().setFromMatrixPosition(a);
    const posB = new THREE.Vector3().setFromMatrixPosition(b);
    const upA = new THREE.Vector3(0, 1, 0).applyMatrix4(rotA);
    const upB = new THREE.Vector3(0, 1, 0).applyMatrix4(rotB);
    const fwdA = new THREE.Vector3(0, 0, 1).applyMatrix4(rotA);
    const fwdB = new THREE.Vector3(0, 0, 1).applyMatrix4(rotB);
    const aTop = posA.clone().add(upA).addScaledVector(fwdA, TOP_REACH * t1);
    const bTop = posB.clone().add(upB).addScaledVector(fwdB, -TOP_REACH * t2);
    return {
        aFrame: a.clone(),
        bFrame: b.clone(),
        aTop,
        bTop,
        aRail: t1 === 1,
        bRail: t2 === 1,
        stretch: [stretchMatrix(aTop, a, BAKED_A_TOP), stretchMatrix(bTop, b, BAKED_B_TOP)],
        arrowLength: aTop.distanceTo(bTop) + 1,
        polyline: [posA.clone().add(upA), aTop.clone(), bTop.clone(), posB.clone().add(upB)],
    };
}

const point = new THREE.Vector3();
const quat = new THREE.Quaternion();
const ONE = new THREE.Vector3(1, 1, 1);

/** 某相位时抓手的世界矩阵写入 out，返回是否带货 */
export function grabberAt(shape, phase, out) {
    pointAlong(shape.polyline, grabberS(phase), point);
    const rot = new THREE.Matrix4().extractRotation(shape.aFrame);
    quat.setFromRotationMatrix(rot);
    out.compose(point, quat, ONE);
    return isLoaded(phase);
}

/** 烘焙的顶梁/箭头顶点按所属端（_FRAME）拉伸后的世界位置 */
export function stretchVertex(shape, frame, v, out = new THREE.Vector3()) {
    return out.copy(v).applyMatrix4(shape.stretch[frame]);
}

/** 部件名（与 GLB 的 mesh 名一致） */
export const SORTER_PARTS = ['ACap', 'ARail', 'BCap', 'BRail', 'grabber', 'grabberLoaded'];

/** 分拣器建筑序号 → 等级（Mk.I..Mk.IV） */
export const SORTER_TIER_OF_MODEL = {41: 1, 42: 2, 43: 3, 483: 4};
/** 各等级的 inserterSTT（游戏 PrefabDesc，缺省值） */
export const DEFAULT_STT = {1: 200000, 2: 100000, 3: 50000, 4: 30000};
