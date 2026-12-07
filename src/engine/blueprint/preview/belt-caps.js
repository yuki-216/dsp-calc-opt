/**
 * 端帽（对齐 dsp2b belts.ts 的 capPlacements）。
 *
 * 游戏端帽是 GLB 里的两个独立网格（`head-short` / `head-long`），按路径端点的位姿摆放：
 *   - 起点端帽额外转 180°（朝外）
 *   - 终点端帽顺路径朝向
 *   - 整条带只有一节时用 head-short，否则 head-long
 *
 * 坐标系（关键，容易搞错）：
 * dsp2b 的「建筑本地空间」约定是 **z 朝上、y 朝正前方、x 朝右**，
 * 而我们的路径环给的是 side(右) / up(上) / tangent(前)。
 * 所以本地基必须按 **(side, tangent, up)** 排列 —— 即本地 y = 前、本地 z = 上。
 * 早期版本错写成 (side, up, tangent)，导致端帽的"上"被当成"前"，出现进低出高。
 */

/**
 * glTF 空间 → 本地空间：(x, y, z) → (−x, z, y)。
 * 即本地 x = −gltf x、本地 y = gltf z（前）、本地 z = gltf y（上）。
 */
export const GLTF_TO_LOCAL = [
    -1, 0, 0, 0,
    0, 0, 1, 0,
    0, 1, 0, 0,
    0, 0, 0, 1,
];

/**
 * 起点的 180° 掉头：绕**本地 Z 轴（朝上）**旋转，即 (x,y,z) → (−x,−y,z)。
 * 注意不是绕 glTF 的 Z（那是"前"轴，会把端帽翻成上下颠倒）。
 */
export const FLIP_LOCAL_Z = [
    -1, 0, 0, 0,
    0, -1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
];

/** 兼容旧命名 */
export const FLIP_Z = FLIP_LOCAL_Z;

/**
 * 端帽类型判定：整条带只有一节（游戏 pathLength ≤ 10 视为单节）用 head-short，否则 head-long。
 * @param {{startCap: boolean, endCap: boolean, buildingIndices: number[]}} path
 */
export function capKindOf(path) {
    return path.startCap && path.endCap && path.buildingIndices.length <= 1
        ? 'head-short'
        : 'head-long';
}

/**
 * 端帽实例：返回 [{kind, matrix: number[16], building}]。
 * matrix 直接把 GLB 端帽网格顶点变换到世界空间（列主序，与 THREE.Matrix4.elements 一致）。
 *
 * @param {{startCap, endCap, buildingIndices, points: Array<{pos, rot?}>}} path
 * @param {Array<{pos: {x,y,z}, t: number, side, up, tangent}>} rings 该路径的环（有完整基向量）
 * @returns {Array<{kind: 'head-short'|'head-long', matrix: number[], building: number, atStart: boolean}>}
 */
export function capPlacements(path, rings) {
    const out = [];
    if (!rings || rings.length < 2) return out;
    const kind = capKindOf(path);
    const make = (ringIndex, flip, building, atStart) => {
        // 本地基：本地 x = 右、本地 y = 前、本地 z = 上（见上方坐标系说明）
        const ring = rings[ringIndex];
        const basis = [
            ring.side.x, ring.side.y, ring.side.z, 0,
            ring.tangent.x, ring.tangent.y, ring.tangent.z, 0,
            ring.up.x, ring.up.y, ring.up.z, 0,
            ring.pos.x, ring.pos.y, ring.pos.z, 1,
        ];
        // matrix = basis × (flip ? FLIP_LOCAL_Z : I) × GLTF_TO_LOCAL
        let m = flip ? multiply4(basis, FLIP_LOCAL_Z) : basis;
        m = multiply4(m, GLTF_TO_LOCAL);
        out.push({kind, matrix: m, building, atStart});
    };
    if (path.startCap) make(0, true, path.buildingIndices[0], true);
    if (path.endCap) make(rings.length - 1, false, path.buildingIndices[path.buildingIndices.length - 1], false);
    return out;
}

/** 4×4 列主序矩阵相乘 a × b */
function multiply4(a, b) {
    const out = new Array(16);
    for (let col = 0; col < 4; col += 1) {
        for (let row = 0; row < 4; row += 1) {
            let sum = 0;
            for (let k = 0; k < 4; k += 1) {
                sum += a[k * 4 + row] * b[col * 4 + k];
            }
            out[col * 4 + row] = sum;
        }
    }
    return out;
}
