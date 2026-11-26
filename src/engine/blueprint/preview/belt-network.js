/**
 * 传送带网络（参考项目 algorithm-viz 的 belts.ts 忠实移植 + 球面适配）。
 *
 * 源规则（belts.ts 头注释同源）：
 * 1. 路径 = 节点 → outputObjIdx 下游带节点的直线段；无曲线几何，弯与爬坡由相邻段
 *    共享的斜接截面（miter）表达；
 * 2. 箭头相位按下游约束反推，链尾为相位锚点 0，沿链向上游回推，跨段无缝；
 *    闭环把频率取整为 round(周长×FREQUENCY)/周长，箭头周期在闭合缝处对齐；
 * 3. 纯竖直段没有水平横向轴，沿连接链继承最近水平段的横向轴，避免升降交界扭转 90°。
 *
 * 球面适配（本项目唯一改动）：源项目是平面空间（全局 UP=(0,1,0)），本查看器建筑
 * 分布在半径 200 的球面上——"朝上"改为节点径向单位向量，带体抬升 0.02 沿径向；
 * 相邻节点约 1 格，曲率可忽略，斜接/相位逻辑不变。
 * 平面模式（flatUp）：传入平面坐标（z=0 平面、+Z 天顶）+ flatUp 时径向退化为常量
 * (0,0,1)，逻辑与源 belts.ts 的全局 UP 完全同构；节点 lat/lon 传 0 即可。
 *
 * 纯数学模块（不依赖 three），便于单测与复用。
 */

export const BELT_THICKNESS = 0.2;
export const BELT_WIDTH = 0.66;
/** 每蓝图格的箭头周期数（belts.ts FREQUENCY） */
export const BELT_FLOW_FREQUENCY = 0.85;
const LINK_MAX = 6;
const EPSILON = 1e-5;
/** 带体相对节点基点的径向抬升（源项目 pose.y + 0.02） */
const SURFACE_LIFT = 0.02;

// —— 纯 {x,y,z} 向量小工具 ——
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

/**
 * 建筑前向（局部 +X）的世界方向。姿态约定 Euler(-lat, lon, -yaw·π/180, 'YXZ')
 * （见 surface-mapping.js 头注释），R = Ry(lon)·Rx(-lat)·Rz(-yaw) 作用于 (1,0,0) 的闭式解。
 * @param {number} lat - 纬度（弧度）
 * @param {number} lon - 经度（弧度）
 * @param {number} yaw - 偏航（度）
 * @returns {{x: number, y: number, z: number}}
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
 * 计算整张带网络：每节点的箭头相位 + 渲染形状（含斜接端截面）。
 * @param {Array<{index: number, position: {x,y,z}, lat: number, lon: number, yaw: number,
 *                outputIndex: number}>} nodes - 全部传送带节点（index 为 Building.index）
 * @param {{flatUp?: boolean}} [options] - flatUp：平面模式，"朝上"用常量 (0,0,1) 而非节点径向
 * @returns {{shapes: Map<number, BeltShape>, flows: Map<number, {phase: number, frequency: number}>,
 *            span: (index: number) => number}}
 *   span：本节点到下游的跨度（无下游为 0.5，链首补半格用）
 */

/**
 * @typedef {object} BeltShape
 * @property {{x,y,z}} start - 段起点（链首向后补半格）
 * @property {{x,y,z}} end   - 段终点（无下游时向前延伸 0.5 的端帽）
 * @property {{x,y,z}} startSide - 起点斜接截面横向轴（已乘带宽）
 * @property {{x,y,z}} startUp   - 起点斜接截面纵向轴（已乘带厚）
 * @property {{x,y,z}} endSide   - 终点斜接截面横向轴（已乘带宽）
 * @property {{x,y,z}} endUp     - 终点斜接截面纵向轴（已乘带厚）
 * @property {{x,y,z}} direction - 本段流向（单位）
 * @property {{x,y,z}} side      - 本段自身横向轴（单位）
 * @property {{x,y,z}} up        - 本段自身纵向轴（单位）
 * @property {number} length - 段长（≥ EPSILON）
 * @property {number} head   - 链首向后补的半格长度（0 或 0.5）
 */
export function computeBeltNetwork(nodes, {flatUp = false} = {}) {
    const byIndex = new Map();
    for (const node of nodes) byIndex.set(node.index, node);

    const FLAT_UP = {x: 0, y: 0, z: 1};
    const radialOf = flatUp ? () => FLAT_UP : (node) => normalized(node.position);

    /** 有效下游：必须是带节点、非自身、距离 ∈ (ε, 6]（belts.ts output()） */
    const outputOf = (node) => {
        const next = node.outputIndex >= 0 ? byIndex.get(node.outputIndex) : undefined;
        if (!next || next === node) return undefined;
        const d = distance(node.position, next.position);
        return d > EPSILON && d <= LINK_MAX ? next : undefined;
    };

    // 输入表：target index → 指向它的节点（相位回推与"最直上游"用）
    const inputs = new Map();
    for (const node of nodes) {
        const next = outputOf(node);
        if (!next) continue;
        if (!inputs.has(next.index)) inputs.set(next.index, []);
        inputs.get(next.index).push(node);
    }

    // —— 相位（BeltFlow 一次性构建版：全部节点入场，无需脏传播）——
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
                // 闭环：周长取整成整数个箭头周期，闭合缝处相位自然对齐
                const loop = path.slice(cycle);
                let length = 0;
                for (const item of loop) length += distance(item.position, outputOf(item).position);
                const phase = flows.get(node.index)?.phase ?? 0;
                anchor = {phase, frequency: Math.max(1, Math.round(length * BELT_FLOW_FREQUENCY)) / length};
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
            // 链尾为锚点（相位 0）；极端情况下若上游已算过则续接上游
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
        for (let i = path.length - 1; i >= 0; i--) {
            const item = path[i];
            const next = outputOf(item);
            anchor = {phase: wrap(anchor.phase - distance(item.position, next.position) * anchor.frequency), frequency: anchor.frequency};
            assign(item, anchor);
        }
    }

    // —— 几何（BeltGeometry：帧缓存 + 斜接截面）——
    const frames = new Map();
    const sections = new Map();

    /**
     * 末端（无下游）的来向：优先用上一格 → 本格的向量，而不是本格 yaw。
     * 转弯末端的 yaw 可能指向下一格（不存在），直接当端帽方向会伸出一小截垂直“尾巴”。
     */
    const incomingDirectionOf = (node) => {
        const heading = beltHeading(node.lat, node.lon, node.yaw);
        let best = null;
        let bestScore = -Infinity;
        for (const candidate of inputs.get(node.index) ?? []) {
            if (outputOf(candidate) !== node) continue;
            const delta = sub(node.position, candidate.position);
            const l = lengthOf(delta);
            if (l <= EPSILON) continue;
            const direction = scaled(delta, 1 / l);
            const score = dot(direction, heading);
            if (score > bestScore) {
                best = direction;
                bestScore = score;
            }
        }
        return best;
    };

    const directionOf = (node) => {
        const next = outputOf(node);
        const heading = beltHeading(node.lat, node.lon, node.yaw);
        const direction = next
            ? sub(next.position, node.position)
            : (incomingDirectionOf(node) || heading);
        const l = lengthOf(direction);
        return l * l > EPSILON * EPSILON ? scaled(direction, 1 / l) : heading;
    };

    /** 汇流时优先延续最直的输入（belts.ts previous()） */
    const previousOf = (node) => {
        const direction = directionOf(node);
        let best;
        let score = -Infinity;
        for (const candidate of inputs.get(node.index) ?? []) {
            if (outputOf(candidate) !== node) continue;
            const d = dot(directionOf(candidate), direction);
            if (d > score) {
                best = candidate;
                score = d;
            }
        }
        return best;
    };

    /** 帧基：side = 流向 × 径向；纯竖直段沿连接链继承最近水平段的横向轴 */
    const frameOf = (node) => {
        const cached = frames.get(node.index);
        if (cached) return cached;
        const radial = radialOf(node);
        const direction = directionOf(node);
        let side = cross(direction, radial);
        if (dot(side, side) < EPSILON) {
            // 纯竖直带没有径向 × 流向的横向轴，沿连接查找水平段，避免升降交界突然扭转
            const visited = new Set([node.index]);
            let other = previousOf(node);
            while (other && !visited.has(other.index)) {
                visited.add(other.index);
                side = cross(directionOf(other), radialOf(other));
                if (dot(side, side) >= EPSILON) break;
                other = previousOf(other);
            }
            if (dot(side, side) < EPSILON) {
                other = outputOf(node);
                while (other && !visited.has(other.index)) {
                    visited.add(other.index);
                    side = cross(directionOf(other), radialOf(other));
                    if (dot(side, side) >= EPSILON) break;
                    other = outputOf(other);
                }
            }
            if (dot(side, side) < EPSILON) {
                // 整条链全竖直：退化取东向切线，极点退化为 +X
                side = cross({x: 0, y: 1, z: 0}, radial);
                if (dot(side, side) < EPSILON) side = {x: 1, y: 0, z: 0};
            }
        }
        side = normalized(side);
        const frame = {direction, side, up: normalized(cross(side, direction))};
        frames.set(node.index, frame);
        return frame;
    };

    /** 斜接向量在两侧带面上的投影均为原宽度；接近折返时限制伸长，避免尖刺 */
    const miter = (a, b) => {
        const denominator = 1 + dot(a, b);
        return denominator > 0.25 ? scaled(add(a, b), 1 / denominator) : b;
    };

    /** 节点截面：相邻段共享（两侧带面用同一组顶点，接缝天然闭合） */
    const sectionOf = (node) => {
        const cached = sections.get(node.index);
        if (cached) return cached;
        const current = frameOf(node);
        const previous = previousOf(node);
        const incoming = previous ? frameOf(previous) : current;
        const section = {
            side: scaled(miter(incoming.side, current.side), BELT_WIDTH),
            up: scaled(miter(incoming.up, current.up), BELT_THICKNESS),
        };
        sections.set(node.index, section);
        return section;
    };

    const shapes = new Map();
    const spans = new Map();
    for (const node of nodes) {
        const frame = frameOf(node);
        const next = outputOf(node);
        // 带体基点 = 节点位置 + 径向 0.02（源项目 pose.y + 0.02 的球面版）
        let start = add(node.position, scaled(radialOf(node), SURFACE_LIFT));
        const end = next ? add(next.position, scaled(radialOf(next), SURFACE_LIFT)) : add(start, scaled(frame.direction, 0.5));
        const head = previousOf(node) ? 0 : 0.5;
        start = add(start, scaled(frame.direction, -head));
        const a = sectionOf(node);
        const b = next ? sectionOf(next) : a;
        shapes.set(node.index, {
            start,
            end,
            startSide: a.side,
            startUp: a.up,
            endSide: b.side,
            endUp: b.up,
            direction: frame.direction,
            side: frame.side,
            up: frame.up,
            length: Math.max(distance(start, end), EPSILON),
            head,
        });
        spans.set(node.index, next ? distance(node.position, next.position) : 0.5);
    }

    return {
        shapes,
        flows,
        span: (index) => spans.get(index) ?? 0.5,
    };
}
