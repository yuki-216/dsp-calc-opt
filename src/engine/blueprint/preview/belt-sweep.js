/**
 * 沿连续路径扫掠游戏传送带截面（对齐 dsp2b 的 belts.ts sweep）。
 *
 * 与 dsp2b 一致的做法：
 * - 截面用游戏 GLB 的**原始 16 顶点 / 8 三角形**拓扑（不是简化轮廓），
 *   所以贴图 UV 布局和游戏一模一样（上下边缘的橙色灯带位置正确）；
 * - 每条链只扫掠一次 → 没有断缝；
 * - 每圈的位姿由路径切线决定，转弯自然扭转；
 * - 贴图 u 沿弧长推进（u = 弧长 / 1.02），中间轨道单独滚动。
 */

import {
    BELT_SECTION_VERTS,
    BELT_SECTION_INDICES,
    BELT_THICKNESS_GAME,
    BELT_WIDTH_GAME,
    METERS_PER_TEX_REPEAT,
} from './belt-section.js';

const EPSILON = 1e-5;

const sub = (a, b) => ({x: a.x - b.x, y: a.y - b.y, z: a.z - b.z});
const scaled = (a, s) => ({x: a.x * s, y: a.y * s, z: a.z * s});
const cross = (a, b) => ({x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x});
const lengthOf = (a) => Math.hypot(a.x, a.y, a.z);
const normalized = (a) => {
    const l = lengthOf(a);
    return l > EPSILON ? scaled(a, 1 / l) : {x: 0, y: 0, z: 0};
};

export {METERS_PER_TEX_REPEAT};

/**
 * 为每个路径点构造截面基（side / up），用于把 2D 截面摆到 3D。
 * @param {Array<{pos: {x,y,z}, t: number}>} points
 * @param {(p: {x,y,z}) => {x,y,z}} radialAt "朝上"取值（球面用径向，平面用 +Z）
 */
export function buildRings(points, radialAt) {
    const rings = [];
    const n = points.length;
    for (let i = 0; i < n; i += 1) {
        const p = points[i].pos;
        const prevP = points[Math.max(0, i - 1)].pos;
        const nextP = points[Math.min(n - 1, i + 1)].pos;
        let tangent = sub(nextP, prevP);
        if (lengthOf(tangent) < EPSILON) {
            tangent = i > 0 ? sub(p, points[i - 1].pos) : sub(points[Math.min(1, n - 1)].pos, p);
        }
        tangent = normalized(tangent);
        const radial = normalized(radialAt ? radialAt(p) : {x: 0, y: 0, z: 1});
        let side = cross(tangent, radial);
        if (lengthOf(side) < EPSILON) {
            side = cross(tangent, {x: 0, y: 1, z: 0});
            if (lengthOf(side) < EPSILON) side = {x: 1, y: 0, z: 0};
        }
        side = normalized(side);
        const up = normalized(cross(side, tangent));
        rings.push({pos: p, t: points[i].t ?? 0, side, up, tangent, radial});
    }
    return rings;
}

/** 相邻两圈切线夹角超过此值（弧度）时必须保留，保证转弯平滑 */
const CURVE_KEEP_RAD = 0.06;

/**
 * 抽稀环：直段只留首尾，转弯处按角度保留。
 *
 * 为什么必须抽稀：路径按 0.06 m 采样（游戏路径点间距，货物定位要用），
 * 一条 493 m 的链有 8000+ 点。若每个点都扫一圈截面（48 三角形/圈对），
 * 5360 节带会变成 742 万三角形——实测占整个场景 79%，大蓝图直接卡死。
 * 而带体是直棱柱：直段上任意多圈都是共面的，纯属浪费。
 *
 * 规则：首尾必留；切线转过的角度 > CURVE_KEEP_RAD 时保留当前圈。
 * 转弯处 0.06 m 一点、每点约 3.4° 的采样下，这等价于"弯道几乎全留、直道只留端点"，
 * 与 dsp2b（每节带 2 圈）的三角形量级一致。
 *
 * @param {Array} rings buildRings 的输出
 * @returns {Array} 抽稀后的环（首尾保留）
 */
export function decimateRings(rings) {
    if (rings.length <= 2) return rings;
    const out = [rings[0]];
    for (let i = 1; i < rings.length - 1; i += 1) {
        const prevKept = out[out.length - 1];
        const cur = rings[i];
        const d = prevKept.tangent.x * cur.tangent.x
            + prevKept.tangent.y * cur.tangent.y
            + prevKept.tangent.z * cur.tangent.z;
        // d = cos(夹角)；夹角 > 阈值时保留
        if (d < Math.cos(CURVE_KEEP_RAD)) out.push(cur);
    }
    out.push(rings[rings.length - 1]);
    return out;
}

/**
 * 沿 rings 扫掠游戏截面，结果追加到 builder。
 *
 * 顶点布局：每个环 16 个顶点（游戏原始截面），相邻环之间按 BELT_SECTION_INDICES
 * 逐三角形连接。这样贴图的 v 坐标完全沿用游戏数据，边缘灯带位置正确。
 *
 * @param {object} builder
 * @param {Array} rings
 * @param {object} opts {tier, speed, phase, frequency, capEnds, decimate}
 */
export function sweepBelt(builder, rings, opts) {
    const {
        tier = 0, speed = 1, phase = 0, frequency = 1,
        capEnds = false, decimate = true,
    } = opts;
    if (rings.length < 2) return 0;
    // 带体抽稀：直段只留端点（见 decimateRings 注释，742 万 → 51 万三角形的关键）
    if (decimate) rings = decimateRings(rings);

    const sectionCount = BELT_SECTION_VERTS.length;
    const triCount = BELT_SECTION_INDICES.length / 3;
    const base = builder.positions.length / 3;
    const ringVertCount = sectionCount;

    for (let i = 0; i < rings.length; i += 1) {
        const ring = rings[i];
        const u = ring.t / METERS_PER_TEX_REPEAT;
        for (let k = 0; k < sectionCount; k += 1) {
            const vert = BELT_SECTION_VERTS[k];
            const wx = ring.pos.x + ring.side.x * vert.x + ring.up.x * vert.y;
            const wy = ring.pos.y + ring.side.y * vert.x + ring.up.y * vert.y;
            const wz = ring.pos.z + ring.side.z * vert.x + ring.up.z * vert.y;
            builder.positions.push(wx, wy, wz);
            builder.normals.push(ring.up.x, ring.up.y, ring.up.z);
            // uv = (沿程, 横向)——与游戏 GLB 的 TEXCOORD_0 同布局
            builder.uvs.push(u, vert.v);
            // 供着色器用的辅助属性
            builder.flows.push(phase, frequency);
            builder.spans.push(ring.t);
            builder.colors.push(tier);
            builder.speeds.push(speed);
        }
    }

    // 相邻环：把每个截面三角形沿路径"拉伸"成一个三棱柱侧壁。
    // 截面三角形 (i0,i1,i2) → 3 条边 (i0→i1, i1→i2, i2→i0)，每条边拉成 2 个三角形。
    // 共 8 × 3 × 2 = 48 个三角形/环对；这是完整封闭扫掠的最小拓扑
    // （比"只沿轮廓扫掠"多，但能保证带体是封闭实体、贴图 UV 与游戏一致）。
    for (let i = 0; i < rings.length - 1; i += 1) {
        const a = base + i * ringVertCount;
        const b = base + (i + 1) * ringVertCount;
        for (let t = 0; t < triCount; t += 1) {
            const i0 = BELT_SECTION_INDICES[t * 3];
            const i1 = BELT_SECTION_INDICES[t * 3 + 1];
            const i2 = BELT_SECTION_INDICES[t * 3 + 2];
            const edges = [[i0, i1], [i1, i2], [i2, i0]];
            for (const [ea, eb] of edges) {
                builder.indices.push(a + ea, a + eb, b + eb);
                builder.indices.push(a + ea, b + eb, b + ea);
            }
        }
    }

    // 首尾封口（可选）：把端面三角形补上
    if (capEnds) {
        const first = base;
        const last = base + (rings.length - 1) * ringVertCount;
        for (let t = 0; t < triCount; t += 1) {
            const i0 = BELT_SECTION_INDICES[t * 3];
            const i1 = BELT_SECTION_INDICES[t * 3 + 1];
            const i2 = BELT_SECTION_INDICES[t * 3 + 2];
            builder.indices.push(first + i0, first + i2, first + i1);
            builder.indices.push(last + i0, last + i1, last + i2);
        }
    }
    return rings.length * ringVertCount;
}

/** 带宽/厚常量再导出（渲染端算拾取盒用） */
export {BELT_WIDTH_GAME, BELT_THICKNESS_GAME};
