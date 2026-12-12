/**
 * 三维定向盒（OBB）几何：15 轴 SAT、线段到盒最近距离、AABB。
 * 逐行移植源项目 helper/blueprint/build/placement/box.go（MIT），保持同一判定口径：
 * 相切不算正体积交叠（分离轴投影 >= 半径即分离）。
 */

/**
 * @typedef {[number, number, number]} Vec3
 * @typedef {{center: Vec3, half: Vec3, axes: [Vec3, Vec3, Vec3]}} Obb
 */

const EPSILON_AXIS = 1e-20;
const EPSILON_DISTANCE = 1e-6;

function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function add(a, b) { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; }
function scale(a, s) { return [a[0] * s, a[1] * s, a[2] * s]; }
function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
function cross(a, b) {
    return [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ];
}

/**
 * 盒体是否几何有效。
 * @param {Obb} box
 * @returns {boolean}
 */
export function isValidBox(box) {
    for (let i = 0; i < 3; i += 1) {
        if (!Number.isFinite(box.center[i]) || !Number.isFinite(box.half[i]) || box.half[i] <= 0) return false;
        if (!Number.isFinite(dot(box.axes[i], box.axes[i])) || Math.abs(dot(box.axes[i], box.axes[i]) - 1) > 1e-4) {
            return false;
        }
        for (let j = 0; j < i; j += 1) {
            if (Math.abs(dot(box.axes[i], box.axes[j])) > 1e-4) return false;
        }
    }
    return true;
}

/**
 * 世界轴对齐包围盒。
 * @param {Obb} box
 * @returns {{min: Vec3, max: Vec3}}
 */
export function boxBounds(box) {
    const radius = [0, 0, 0];
    for (let i = 0; i < 3; i += 1) {
        for (let d = 0; d < 3; d += 1) {
            radius[d] += Math.abs(box.axes[i][d]) * box.half[i];
        }
    }
    return {
        min: [box.center[0] - radius[0], box.center[1] - radius[1], box.center[2] - radius[2]],
        max: [box.center[0] + radius[0], box.center[1] + radius[1], box.center[2] + radius[2]],
    };
}

/**
 * 15 轴 SAT；相切不算交叠。
 * @param {Obb} a
 * @param {Obb} b
 * @returns {boolean}
 */
export function boxesOverlap(a, b) {
    const delta = sub(b.center, a.center);
    const separated = (axis) => {
        if (dot(axis, axis) < EPSILON_AXIS) return false;
        let radius = 0;
        for (let i = 0; i < 3; i += 1) {
            radius += Math.abs(dot(axis, a.axes[i])) * a.half[i];
            radius += Math.abs(dot(axis, b.axes[i])) * b.half[i];
        }
        return Math.abs(dot(delta, axis)) >= radius;
    };
    for (let i = 0; i < 3; i += 1) {
        if (separated(a.axes[i]) || separated(b.axes[i])) return false;
        for (let j = 0; j < 3; j += 1) {
            if (separated(cross(a.axes[i], b.axes[j]))) return false;
        }
    }
    return true;
}

/**
 * 闭线段到定向盒的最近距离平方（盒内为 0）。
 * 端口自源项目：按三个轴把线段切成单调区间，再求每段的最小值。
 *
 * @param {Obb} box
 * @param {Vec3} first
 * @param {Vec3} second
 * @returns {number}
 */
export function segmentDistanceSquared(box, first, second) {
    if (first[0] === second[0] && first[1] === second[1] && first[2] === second[2]) {
        const relative = sub(first, box.center);
        let total = 0;
        for (let axis = 0; axis < 3; axis += 1) {
            const gap = Math.max(0, Math.abs(dot(relative, box.axes[axis])) - box.half[axis]);
            total += gap * gap;
        }
        return total;
    }

    const relative = sub(first, box.center);
    const displacement = sub(second, first);
    const origin = [0, 0, 0];
    const direction = [0, 0, 0];
    const breaks = [0, 1];
    for (let axis = 0; axis < 3; axis += 1) {
        origin[axis] = dot(relative, box.axes[axis]);
        direction[axis] = dot(displacement, box.axes[axis]);
        if (Math.abs(direction[axis]) > 1e-12) {
            for (const edge of [-box.half[axis], box.half[axis]]) {
                const t = (edge - origin[axis]) / direction[axis];
                if (t > 0 && t < 1) breaks.push(t);
            }
        }
    }
    breaks.sort((a, b) => a - b);

    const distanceAt = (t) => {
        let total = 0;
        for (let axis = 0; axis < 3; axis += 1) {
            const gap = Math.max(0, Math.abs(origin[axis] + direction[axis] * t) - box.half[axis]);
            total += gap * gap;
        }
        return total;
    };

    let minimum = Infinity;
    for (let i = 1; i < breaks.length; i += 1) {
        const low = breaks[i - 1];
        const high = breaks[i];
        if (high - low < 1e-15) continue;
        const middle = (low + high) * 0.5;
        let slope = 0;
        let constant = 0;
        for (let axis = 0; axis < 3; axis += 1) {
            const value = origin[axis] + direction[axis] * middle;
            if (Math.abs(value) > box.half[axis]) {
                const edge = Math.sign(value) * box.half[axis];
                slope += direction[axis] * direction[axis];
                constant += direction[axis] * (origin[axis] - edge);
            }
        }
        let candidate = low;
        if (slope > 1e-20) {
            candidate = Math.max(low, Math.min(high, -constant / slope));
        }
        minimum = Math.min(minimum, distanceAt(candidate), distanceAt(low), distanceAt(high));
    }
    return minimum;
}

/**
 * 两闭线段最近距离平方（共面/异面都适用）。
 * @param {Vec3} a0
 * @param {Vec3} a1
 * @param {Vec3} b0
 * @param {Vec3} b1
 * @returns {number}
 */
export function segmentSegmentDistanceSquared(a0, a1, b0, b1) {
    const u = sub(a1, a0);
    const v = sub(b1, b0);
    const w = sub(a0, b0);
    const aa = dot(u, u);
    const bb = dot(v, v);
    const ab = dot(u, v);
    const aw = dot(u, w);
    const bw = dot(v, w);
    let s = 0;
    let t = 0;
    if (aa < 1e-12 && bb < 1e-12) return dot(w, w);
    if (aa < 1e-12) {
        t = Math.max(0, Math.min(1, bw / bb));
    } else if (bb < 1e-12) {
        s = Math.max(0, Math.min(1, -aw / aa));
    } else {
        const denominator = aa * bb - ab * ab;
        if (denominator > 1e-12) {
            s = Math.max(0, Math.min(1, (ab * bw - aw * bb) / denominator));
        }
        t = (ab * s + bw) / bb;
        if (t < 0) {
            t = 0;
            s = Math.max(0, Math.min(1, -aw / aa));
        } else if (t > 1) {
            t = 1;
            s = Math.max(0, Math.min(1, (ab - aw) / aa));
        }
    }
    const delta = sub(add(w, scale(u, s)), scale(v, t));
    return dot(delta, delta);
}

export {add, sub, dot, scale, cross, EPSILON_DISTANCE};
