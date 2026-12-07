/**
 * 从模型顶点生成**分层拾取盒**（镂空结构的关键）。
 *
 * 为什么不能用一个包围盒：
 * 物流塔是典型的「大伞 + 细柱」结构——伞盖半径 14 m、悬在 27 m 高处，
 * 伞下半径 2.5 m 以外完全是空气。若拾取盒取整个模型包围盒（8×26×8 实心），
 * 从斜上方看射线必然先打到这个外扩的空间，**塔下方的建筑就永远点不到**。
 *
 * 做法（视觉直觉对齐）：
 * - 沿局部 y（模型高度轴）切成若干层，每层只看**落在该层里的顶点**；
 * - 每层取该层顶点的最大水平半径 R：
 *     R 小 → 单个方盒（细柱）；
 *     R 大 → 网格逼近圆盘（方盒对角会外扩 41%，从斜上看又把伞下占回去）；
 * - 该层顶点太少（相对相邻层）→ 视为真空，不建盒（射线直接穿过）。
 *
 * 关键：**不能按"几何体跨度"判实体**。物流塔的 GLB 只有一个 mesh 覆盖
 * 整个高度，按跨度算会让每层半径都等于 14.3（伞盖），柱身层全被并掉，
 * 等于回到原来的大盒子。必须按顶点实际落在哪一层来判。
 *
 * 纯函数（只依赖 three），便于单测。
 */

import * as THREE from 'three';

/** 默认分层数：太高会拖慢 BVH，太低会切掉伞盖边缘 */
export const PICK_LAYERS = 16;
/** 每层盒的最小水平半径（米）：细柱也要有可点面积 */
export const MIN_RADIUS = 0.5;
/** 超过这个半径的层改用网格逼近圆盘（方盒对角外扩太明显） */
const DISC_RADIUS = 5;
/** 圆盘逼近的格子边长（米）：格子小会让盒数增长很快 */
const DISC_CELL = 7;
/** 某层顶点数低于「相邻层中位数的这个比例」时视为真空 */
const EMPTY_RATIO = 0.06;

/**
 * 从几何体顶点生成分层拾取盒。
 *
 * @param {Array<THREE.BufferGeometry>} geometries 同一建筑的所有部件几何（glTF 局部坐标，y 向上）
 * @param {{layers?: number}} [options]
 * @returns {THREE.Box3[]} 局部空间的盒列表（可直接喂给 BuildingPicker 的 localBoxes）
 */
export function layeredPickBoxes(geometries, {layers = PICK_LAYERS} = {}) {
    // 1) 收集全部顶点
    const xs = [];
    const ys = [];
    const zs = [];
    const v = new THREE.Vector3();
    for (const geometry of geometries) {
        const pos = geometry?.getAttribute?.('position');
        if (!pos || !pos.count) continue;
        for (let i = 0; i < pos.count; i += 1) {
            v.fromBufferAttribute(pos, i);
            xs.push(v.x);
            ys.push(v.y);
            zs.push(v.z);
        }
    }
    if (!ys.length) return [];
    let yMin = Infinity;
    let yMax = -Infinity;
    for (const y of ys) {
        if (y < yMin) yMin = y;
        if (y > yMax) yMax = y;
    }
    if (!(yMax > yMin)) return [];

    // 2) 按顶点落点分层：每层统计顶点数与最大半径
    const n = Math.max(1, layers);
    const span = yMax - yMin;
    const counts = new Array(n).fill(0);
    const radii = new Array(n).fill(0);
    for (let i = 0; i < ys.length; i += 1) {
        let k = Math.floor(((ys[i] - yMin) / span) * n);
        if (k < 0) k = 0;
        if (k >= n) k = n - 1;
        counts[k] += 1;
        const r = Math.hypot(xs[i], zs[i]);
        if (r > radii[k]) radii[k] = r;
    }

    // 3) 真空判定：顶点数明显偏少的层视为空（相对有内容层的中位数）
    const nonZero = counts.filter((c) => c > 0).sort((a, b) => a - b);
    const median = nonZero.length ? nonZero[Math.floor(nonZero.length / 2)] : 0;
    const minCount = Math.max(3, median * EMPTY_RATIO);

    // 4) 生成盒：细层单盒，粗层（伞盖）网格逼近圆盘。
    //    伞盖的连续层合并成一个大区间，避免每层都切一次网格。
    const boxes = [];
    let canopyLo = Infinity;
    let canopyHi = -Infinity;
    let canopyR = 0;
    for (let k = 0; k < n; k += 1) {
        if (counts[k] < minCount) continue;   // 真空层：射线直接穿过
        const lo = yMin + (span * k) / n;
        const hi = yMin + (span * (k + 1)) / n;
        const r = Math.max(MIN_RADIUS, radii[k]);
        if (r > DISC_RADIUS) {
            if (lo < canopyLo) canopyLo = lo;
            if (hi > canopyHi) canopyHi = hi;
            if (r > canopyR) canopyR = r;
            continue;
        }
        boxes.push(new THREE.Box3(
            new THREE.Vector3(-r, lo, -r),
            new THREE.Vector3(r, hi, r),
        ));
    }
    if (canopyR > 0) {
        const r = canopyR;
        const cells = Math.max(1, Math.ceil((r * 2) / DISC_CELL));
        const cellSize = (r * 2) / cells;
        const half = cellSize / 2;
        for (let gx = 0; gx < cells; gx += 1) {
            for (let gz = 0; gz < cells; gz += 1) {
                const cx = -r + cellSize * gx + half;
                const cz = -r + cellSize * gz + half;
                if (Math.hypot(cx, cz) > r + half * 0.5) continue;
                boxes.push(new THREE.Box3(
                    new THREE.Vector3(cx - half, canopyLo, cz - half),
                    new THREE.Vector3(cx + half, canopyHi, cz + half),
                ));
            }
        }
    }
    // 5) 一层都没建成（极端退化）：退回整体包围盒
    if (!boxes.length) {
        let radius = MIN_RADIUS;
        for (let i = 0; i < ys.length; i += 1) {
            const r = Math.hypot(xs[i], zs[i]);
            if (r > radius) radius = r;
        }
        boxes.push(new THREE.Box3(
            new THREE.Vector3(-radius, yMin, -radius),
            new THREE.Vector3(radius, yMax, radius),
        ));
    }
    return boxes;
}
