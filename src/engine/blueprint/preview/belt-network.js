/**
 * 传送带网络（移植 dsp2b 的 beltPath.ts 思路，球面适配）。
 *
 * 与旧实现的本质区别：
 * 旧版「每个节点一段直线 + 斜接」，节点之间必然留下接缝；
 * 新版先按游戏规则把整条链拼成**一条连续路径**（采样点 + 每点朝向），
 * 沿整条路径一次性扫掠游戏截面，因此转弯是连续贝塞尔弧、没有断缝。
 *
 * 规则来源（都是游戏代码，不是美术调参）：
 * - 转弯曲率：`CargoTraffic.GetBezierArc`，控制点系数 k 随夹角从 0.55192（直角）
 *   到 0.66667（直线）线性插值；
 * - 采样间距 0.06 m（游戏路径点间距），单段上限 170 点；
 * - 主输入判定：`CargoTraffic.AlterBeltConnections` 的 back/left/right；
 * - 主输入判定：`CargoTraffic.AlterBeltConnections` 的 back/left/right；
 * - 并带入尾：`GetBezierArc` 的 `hasExt` 分支——支带带体伸到接收带的**中点**
 *   （`pointPos[segIndex + segPivotOffset]`），末端 5 个重复锚点、采样上限 170；
 *   游戏并带口不画端帽（`AlterPathRenderer` 只在 `outputPath == null` 时补尾帽），
 *   所以看起来是两条带融在一起；
 * - 等级变化处拆成多条路径（不同等级不能共用一条带体）。
 *
 * 球面适配：节点位置在半径 ~200 的球面上；"朝上"用节点径向。
 *
 * 纯数学模块（不依赖 three），便于单测。
 */

export const BELT_THICKNESS = 0.2;
export const BELT_WIDTH = 0.66;
/** 每蓝图格的箭头周期数（沿用旧值与 dsp2b 的 BELT_FLOW_FREQUENCY 同量级） */
export const BELT_FLOW_FREQUENCY = 0.85;
const LINK_MAX = 6;
const EPSILON = 1e-5;
/** 带体相对节点基点的径向抬升 */
const SURFACE_LIFT = 0.02;

// —— 贝塞尔弧（游戏 CargoTraffic.GetBezierArc 常数）——
const BEZIER_K_RIGHT_ANGLE = 0.55192;
const BEZIER_K_STRAIGHT = 0.66667;
/** 采样间距（米）：游戏路径点间距 0.06 */
export const ARC_STEP = 0.06;
/** 单段采样上限 */
const ARC_MAX_SAMPLES = 170;
/** 悬空端补的半格长度 */
const LONE_HALF = 0.3;
// —— 并带入尾（游戏 `GetBezierArc` 的 hasExt 分支）——
/** 末端 5 个重复锚点：游戏只为给最后一段定朝向，落地时不产生几何 */
const MERGE_TAIL_SKIP = 5;
/** 入尾采样上限（游戏 num17 上限 170） */
const MERGE_TAIL_MAX = 170;

// —— 向量工具 ——
const add = (a, b) => ({x: a.x + b.x, y: a.y + b.y, z: a.z + b.z});
const sub = (a, b) => ({x: a.x - b.x, y: a.y - b.y, z: a.z - b.z});
const scaled = (a, s) => ({x: a.x * s, y: a.y * s, z: a.z * s});
const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
const cross = (a, b) => ({x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x});
const lengthOf = (a) => Math.hypot(a.x, a.y, a.z);
const distance = (a, b) => Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
const normalized = (a) => {
    const l = lengthOf(a);
    return l > EPSILON ? scaled(a, 1 / l) : {x: 0, y: 0, z: 0};
};
const wrap = (phase) => ((phase % 1) + 1) % 1;
const lerp = (a, b, t) => a + (b - a) * Math.min(1, Math.max(0, t));

/** 折线总长（米） */
function arcLengthOf(points) {
    let total = 0;
    for (let i = 1; i < points.length; i += 1) total += distance(points[i - 1], points[i]);
    return total;
}

/** 三次贝塞尔求值 */
function bezier(a, b, c, d, s) {
    const u = 1 - s;
    return {
        x: a.x * u * u * u + b.x * 3 * u * u * s + c.x * 3 * u * s * s + d.x * s * s * s,
        y: a.y * u * u * u + b.y * 3 * u * u * s + c.y * 3 * u * s * s + d.y * s * s * s,
        z: a.z * u * u * u + b.z * 3 * u * u * s + c.z * 3 * u * s * s + d.z * s * s * s,
    };
}

/** 两向量夹角（度） */
function angleDeg(a, b) {
    const d = Math.sqrt(dot(a, a) * dot(b, b));
    if (d < 1e-15) return 0;
    return (Math.acos(Math.min(1, Math.max(-1, dot(a, b) / d))) * 180) / Math.PI;
}

/**
 * 建筑前向（局部 +X）的世界方向。姿态约定 Euler(-lat, lon, -yaw·π/180, 'YXZ')
 * （见 surface-mapping.js 头注释）。
 */
export function beltHeading(lat, lon, yaw) {
    const ya = (yaw * Math.PI) / 180;
    const cosYaw = Math.cos(ya);
    const sinYaw = Math.sin(ya);
    const cosLat = Math.cos(lat);
    const sinLat = Math.sin(lat);
    const cosLon = Math.cos(lon);
    const sinLon = Math.sin(lon);
    return {
        x: cosYaw * cosLon + sinYaw * sinLat * sinLon,
        y: -sinYaw * cosLat,
        z: -cosYaw * sinLon + sinYaw * sinLat * cosLon,
    };
}

/**
 * 单节贝塞尔的控制数据：端点半程点 m1/m2、控制柄 c1/c2、弧中点 mid。
 * 游戏 `GetBezierArc` 的等价物；`bezierArc` 和并带尾段（需要 m2）共用。
 */
function arcControls(center, prev, next, radial) {
    const hasPrev = Boolean(prev);
    const hasNext = Boolean(next);
    let p = prev ?? center;
    let n = next ?? center;
    // 缺一侧时沿地面（垂直于径向）镜像出虚拟邻点
    if (!hasPrev) {
        const v = sub(center, n);
        p = add(center, add(v, scaled(radial, -dot(v, radial))));
    }
    if (!hasNext) {
        const v = sub(center, p);
        n = add(center, add(v, scaled(radial, -dot(v, radial))));
    }
    const k = lerp(BEZIER_K_RIGHT_ANGLE, BEZIER_K_STRAIGHT, (angleDeg(sub(p, center), sub(n, center)) - 90) / 90);
    const m1 = scaled(add(p, center), 0.5);
    const m2 = scaled(add(n, center), 0.5);
    const c1 = add(scaled(m1, 1 - k), scaled(center, k));
    const c2 = add(scaled(m2, 1 - k), scaled(center, k));
    return {hasPrev, hasNext, m1, m2, c1, c2, mid: bezier(m1, c1, c2, m2, 0.5)};
}

/**
 * 把 `arcControls` 的结果展开成采样点列（游戏 posTmp 的填充顺序）。
 * @param {{hasPrev,hasNext,m1,m2,c1,c2,mid}} arc
 * @param {boolean} trimStart 不画 center 之前那半段
 * @param {boolean} trimEnd 不画 center 之后那半段
 * @returns {Array<{x,y,z}>}
 */
function arcPoints(arc, trimStart = false, trimEnd = false) {
    const {hasPrev, hasNext, m1, m2, c1, c2, mid} = arc;
    const countTo = (from) => Math.min(
        ARC_MAX_SAMPLES,
        Math.max(1, Math.round(distance(from, mid) / ARC_STEP)),
    );
    const nPrev = hasPrev && !trimStart ? countTo(m1) : 0;
    const nNext = hasNext && !trimEnd ? countTo(m2) : 0;

    const points = [];
    for (let i = nPrev; i >= 1; i -= 1) {
        points.push(bezier(m1, c1, c2, m2, 0.5 - (i * 0.5) / (nPrev + 0.5)));
    }
    points.push(mid);
    for (let j = 1; j <= nNext; j += 1) {
        points.push(bezier(m1, c1, c2, m2, 0.5 + (j * 0.5) / (nNext + 0.5)));
    }
    return points;
}

/**
 * 游戏 `CargoTraffic.GetBezierArc` 的移植：以 center 为控制角点，
 * 从 (prev+center)/2 到 (next+center)/2 的三次贝塞尔。
 *
 * @param {{x,y,z}} center
 * @param {{x,y,z}|null} prev 上游节点位置（无则沿地面镜像）
 * @param {{x,y,z}|null} next 下游节点位置（无则沿地面镜像）
 * @param {{x,y,z}} radial center 处径向（球面镜像用）
 * @param {boolean} trimStart 不画 center 之前那半段
 * @param {boolean} trimEnd 不画 center 之后那半段
 * @returns {Array<{x,y,z}>}
 */
export function bezierArc(center, prev, next, radial, trimStart = false, trimEnd = false) {
    return arcPoints(arcControls(center, prev, next, radial), trimStart, trimEnd);
}

/**
 * 并带入尾：支带带体伸到接收带中点（游戏 `CargoTraffic.GetBezierArc` 的 `hasExt` 分支）。
 *
 * 前置（`CargoTraffic.GeneratePathGeometry`）：接收带的扩展点
 *   - `ext`    = 接收路径 `pointPos[segIndex + segPivotOffset]`，即它自己贝塞尔的 mid；
 *   - `extrot` = 该点朝向；`extdot` = 接收路径只有 ≤1 节带。
 *
 * 游戏的 `-0.15` 下沉与函数末尾统一的 `+0.15` 抬升互相抵消（`CargoTraffic.cs:3007` vs `:3067`），
 * 所以尾端落在和接收带**同一个高度**上：并带口靠末端重合 + 不画端帽实现无缝，
 * 不是靠把支带埋进主带。
 *
 * @param {{center: {x,y,z}, m2: {x,y,z}}} arc 支带自己的贝塞尔控制数据
 * @param {{x,y,z}} receiverMid 接收带中点（同一 lift 空间）
 * @param {{x,y,z}} receiverRight 接收带中点处的右向
 * @param {boolean} extdot 接收路径只有一节带 → 尾段直伸
 * @returns {Array<{x,y,z}>} m2 之后的点（不含 m2）
 */
function mergeTailPoints(arc, receiverMid, receiverRight, extdot) {
    const {center, m2} = arc;
    const span = sub(receiverMid, m2);
    const magnitude = lengthOf(span);
    if (magnitude < EPSILON) return [];
    const dir = normalized(span);
    const count = Math.min(MERGE_TAIL_MAX, Math.round(magnitude / ARC_STEP));
    // 游戏只采样前 num19 = num17-5 个点，后 5 个点重复（仅用于给末段定朝向）
    const active = Math.max(1, count - MERGE_TAIL_SKIP);
    const end = add(m2, scaled(dir, (magnitude * active) / Math.max(count, 1)));
    const handle = distance(m2, end) / 3;
    const outward = normalized(sub(m2, center));
    const ctrl1 = add(m2, scaled(outward, handle));
    const side = dot(sub(m2, end), receiverRight) >= 0 ? 1 : -1;
    const ctrl2 = extdot
        ? add(end, scaled(outward, handle))
        : add(end, scaled(receiverRight, side * handle));
    const points = [];
    for (let k = 0; k < active; k += 1) {
        points.push(bezier(m2, ctrl1, ctrl2, end, (k + 1) / active));
    }
    return points;
}

/**
 * 计算整张带网络，输出**按链分组的连续路径**。
 *
 * @param {Array<{index: number, position: {x,y,z}, lat: number, lon: number, yaw: number,
 *                outputIndex: number, modelIndex: number}>} nodes
 * @param {{flatUp?: boolean}} [options]
 * @returns {{
 *   paths: Array<BeltPath>,
 *   flows: Map<number, {phase: number, frequency: number}>,
 *   span: (index: number) => number,
 *   shapes: Map<number, object>,
 * }}
 */
export function computeBeltNetwork(nodes, {flatUp = false} = {}) {
    const byIndex = new Map();
    for (const node of nodes) byIndex.set(node.index, node);

    const FLAT_UP = {x: 0, y: 0, z: 1};
    const radialOf = flatUp ? () => FLAT_UP : (node) => normalized(node.position);

    /** 有效下游：必须是带节点、非自身、距离 ∈ (ε, 6] */
    const outputOf = (node) => {
        const next = node.outputIndex >= 0 ? byIndex.get(node.outputIndex) : undefined;
        if (!next || next === node) return undefined;
        const d = distance(node.position, next.position);
        return d > EPSILON && d <= LINK_MAX ? next : undefined;
    };

    const inputs = new Map();
    for (const node of nodes) {
        const next = outputOf(node);
        if (!next) continue;
        if (!inputs.has(next.index)) inputs.set(next.index, []);
        inputs.get(next.index).push(node);
    }

    // —— 相位 ——
    const flows = new Map();
    const pending = new Set(nodes);
    const assign = (node, flow) => {
        flows.set(node.index, flow);
        pending.delete(node);
    };
    while (pending.size) {
        const first = pending.values().next().value;
        const path = [];
        const visited = new Map();
        let node = first;
        let anchor;
        for (;;) {
            const cycle = visited.get(node);
            if (cycle !== undefined) {
                const loop = path.slice(cycle);
                let len = 0;
                for (const item of loop) len += distance(item.position, outputOf(item).position);
                const phase = flows.get(node.index)?.phase ?? 0;
                anchor = {phase, frequency: Math.max(1, Math.round(len * BELT_FLOW_FREQUENCY)) / Math.max(len, EPSILON)};
                break;
            }
            const cached = flows.get(node.index);
            visited.set(node, path.length);
            path.push(node);
            const next = outputOf(node);
            if (next) {
                node = next;
                continue;
            }
            let phase = cached ? cached.phase : 0;
            if (!cached) {
                for (const previous of inputs.get(node.index) ?? []) {
                    const prior = flows.get(previous.index);
                    if (prior && outputOf(previous) === node) {
                        phase = wrap(prior.phase + distance(previous.position, node.position) * BELT_FLOW_FREQUENCY);
                        break;
                    }
                }
            }
            anchor = {phase, frequency: BELT_FLOW_FREQUENCY};
            path.pop();
            assign(node, anchor);
            break;
        }
        for (let i = path.length - 1; i >= 0; i -= 1) {
            const item = path[i];
            const next = outputOf(item);
            anchor = {
                phase: wrap(anchor.phase - distance(item.position, next.position) * anchor.frequency),
                frequency: anchor.frequency,
            };
            assign(item, anchor);
        }
    }

    /** 主输入判定（游戏 AlterBeltConnections 的 back/left/right） */
    const mainInputOf = (node, out, ins) => {
        if (ins.length === 0) return null;
        if (ins.length === 1) return ins[0];
        const n = normalized(node.position);
        if (out) {
            const flat = (p) => {
                const v = sub(p.position, node.position);
                // 球面：把位移投影到切平面（去掉径向分量）
                return normalized(add(v, scaled(n, -0.8 * dot(v, n))));
            };
            const fwd = flat(out);
            const side = cross(n, fwd);
            if (ins.length === 2) {
                const [a, b] = ins.map(flat);
                const sa = dot(side, a);
                const sb = dot(side, b);
                const fa = dot(fwd, a);
                const fb = dot(fwd, b);
                if (sa * sb <= -0.001 && Math.min(fa, fb) > -0.5) return null;
                return fa < fb ? ins[0] : ins[1];
            }
            const ang = ins.slice(0, 3).map((i) => {
                const v = flat(i);
                const r = Math.atan2(dot(side, v), dot(fwd, v));
                return r < 0 ? r + 2 * Math.PI : r;
            });
            const [a0, a1, a2] = ang;
            if (a0 <= a1 && a0 <= a2) return a1 > a2 ? ins[2] : ins[1];
            if (a1 <= a0 && a1 <= a2) return a0 > a2 ? ins[2] : ins[0];
            return a0 > a1 ? ins[1] : ins[0];
        }
        const dirs = ins.slice(0, 3).map((i) => normalized(sub(i.position, node.position)));
        if (ins.length === 2) {
            if (angleDeg(dirs[0], dirs[1]) >= 120) return null;
            return ins[0];
        }
        const a01 = angleDeg(dirs[0], dirs[1]);
        const a12 = angleDeg(dirs[1], dirs[2]);
        const a02 = angleDeg(dirs[0], dirs[2]);
        if (a01 >= a02 && a01 >= a12) return ins[2];
        if (a12 >= a02 && a12 >= a01) return ins[0];
        return ins[1];
    };

    const outBelt = new Map();
    for (const node of nodes) {
        const next = outputOf(node);
        if (next) outBelt.set(node.index, next);
    }
    const mainInput = new Map();
    for (const node of nodes) {
        const main = mainInputOf(node, outBelt.get(node.index) ?? null, inputs.get(node.index) ?? []);
        if (main) mainInput.set(node.index, main);
    }
    const succ = (node) => {
        const out = outBelt.get(node.index);
        return out && mainInput.get(out.index) === node ? out : null;
    };

    // —— 分链：从没有主输入的节点出发，剩下的都在环里 ——
    const chains = [];
    const chainOf = new Map();
    const walk = (start) => {
        const list = [];
        for (let n = start; n && !chainOf.has(n.index); n = succ(n)) {
            list.push(n);
            chainOf.set(n.index, list);
        }
        return list;
    };
    for (const node of nodes) {
        if (!mainInput.has(node.index)) chains.push({nodes: walk(node), closed: false});
    }
    for (const node of nodes) {
        if (!chainOf.has(node.index)) chains.push({nodes: walk(node), closed: true});
    }

    // —— 每节点贝塞尔弧 ——
    // 分两步：先算所有节点的控制数据（并带尾段需要接收带的 mid，即游戏 pivot），再展开采样。
    const arcs = new Map();
    for (const node of nodes) {
        const prev = mainInput.get(node.index) ?? null;
        const next = succ(node) ?? outBelt.get(node.index) ?? null;
        const radial = radialOf(node);
        const lifted = (p) => add(p, scaled(radial, SURFACE_LIFT));
        const center = lifted(node.position);
        arcs.set(node.index, {
            node,
            prev,
            next,
            radial,
            center,
            arc: arcControls(
                center,
                prev ? add(prev.position, scaled(radialOf(prev), SURFACE_LIFT)) : null,
                next ? add(next.position, scaled(radialOf(next), SURFACE_LIFT)) : null,
                radial,
            ),
        });
    }

    const samples = new Map();
    for (const node of nodes) {
        const entry = arcs.get(node.index);
        const {prev, next, arc} = entry;
        const pts = arcPoints(arc, !prev, !next);
        // 并带支带的尾巴：我是支带（有下游带、但不是它的主输入）→ 带体伸到接收带中点。
        // 游戏里由 GetBezierArc 的 hasExt 分支生成：ext = 接收带 pointPos[segIndex+pivot]。
        const receiver = succ(node) ? null : outBelt.get(node.index);
        if (receiver && pts.length > 0) {
            const rec = arcs.get(receiver.index);
            if (rec) {
                // 接收带在 pivot 处的右向：用 (center→m2) 当切向，与径向叉积得到侧向
                const tangent = normalized(sub(rec.arc.m2, rec.center));
                const right = normalized(cross(rec.radial, tangent));
                // extdot = 接收路径只有一节带：既无主输入也无主导下游 → 链上仅此一节
                const oneDot = !rec.prev && !rec.next;
                pts.push(...mergeTailPoints({center: entry.center, m2: arc.m2}, rec.arc.mid, right, oneDot));
            }
        }
        // 孤立单节点：补一个假下游，保证有长度
        if (pts.length < 2) {
            const heading = beltHeading(node.lat, node.lon, node.yaw);
            pts.push(add(pts[0], scaled(heading, LONE_HALF * 2)));
        }
        samples.set(node.index, pts);
    }

    // —— 拼成连续路径（等级变化处拆分）——
    const paths = [];
    for (const chain of chains) {
        let group = null;
        for (let i = 0; i < chain.nodes.length; i += 1) {
            const node = chain.nodes[i];
            const tier = tierOfModel(node.modelIndex);
            if (!group || group.tier !== tier) {
                group = {
                    tier,
                    points: [],
                    buildingIndices: [],
                    startCap: i === 0 && !chain.closed,
                    endCap: false,
                    closed: chain.closed,
                };
                paths.push(group);
            }
            group.buildingIndices.push(node.index);
            const list = samples.get(node.index);
            for (const p of list) {
                const prev = group.points[group.points.length - 1];
                group.points.push({
                    pos: p,
                    t: prev ? prev.t + distance(prev.pos, p) : 0,
                    // 这一圈属于哪节传送带：货物流按它决定货物上画哪个物品图标
                    building: node.index,
                });
            }
        }
        if (group) {
            // 闭环：末点接回首点
            if (chain.closed && group.points.length > 1) {
                const first = group.points[0].pos;
                const last = group.points[group.points.length - 1];
                group.points.push({pos: first, t: last.t + distance(last.pos, first), building: chain.nodes[0].index});
                group.startCap = false;
                group.endCap = false;
            } else {
                const lastNode = chain.nodes[chain.nodes.length - 1];
                group.endCap = outBelt.get(lastNode.index) === undefined;
            }
        }
    }

    // 过滤掉点太少的路径
    const validPaths = paths.filter((p) => p.points.length >= 2);

    // —— 兼容旧接口：每个节点的单段 shape（供拾取盒/货物流用）——
    const shapes = new Map();
    const spans = new Map();
    for (const node of nodes) {
        const pts = samples.get(node.index);
        const a = pts[0];
        const b = pts[pts.length - 1];
        // 货物流需要 direction/side/up：用首尾与径向构造
        const radial = radialOf(node);
        const dir = normalized(sub(b, a));
        let side = cross(dir, radial);
        if (lengthOf(side) < EPSILON) side = {x: 1, y: 0, z: 0};
        side = normalized(side);
        const up = normalized(cross(side, dir));
        shapes.set(node.index, {
            start: a,
            end: b,
            points: pts,
            direction: dir,
            side,
            up,
            length: Math.max(distance(a, b), EPSILON),
            arcLength: Math.max(arcLengthOf(pts), EPSILON),
            head: mainInput.has(node.index) ? 0 : LONE_HALF,
        });
        const next = outputOf(node);
        spans.set(node.index, next ? distance(node.position, next.position) : 0.5);
    }

    return {
        paths: validPaths,
        shapes,
        flows,
        span: (index) => spans.get(index) ?? 0.5,
    };
}

/** 模型序号 → 带级（1/2/3），非带返回 0 */
function tierOfModel(modelIndex) {
    if (modelIndex === 35) return 1;
    if (modelIndex === 36) return 2;
    if (modelIndex === 37) return 3;
    return 0;
}
