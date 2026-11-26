/**
 * 3D 直角 A*（蓝图局部网格）。
 *
 * 坐标：x/y 为蓝图整数格，z 为半格（0 / 0.5 / 1.0 / ...）。
 * 移动：4 邻域水平移动，允许同格 z 不变或 ±0.5（每格最大坡 0.5 z，
 * 径向 dot≈0.469，低于原生 TooSteep 0.6）；不允许原地升降。
 * 代价：水平 1/格 + 1.5·|Δz| + 0.4·转弯；启发式 Manhattan + 1.5·|Δz|。
 *
 * 纯数学模块：不依赖 SolidWorks/three/DOM，便于单测。
 */

const DIRECTIONS = [
    {dx: 0, dy: 1},   // 北
    {dx: 1, dy: 0},   // 东
    {dx: 0, dy: -1},  // 南
    {dx: -1, dy: 0},  // 西
];

const EPS = 1e-9;

class MinHeap {
    constructor() {
        this.items = [];
        this.seq = 0;
    }

    get size() {
        return this.items.length;
    }

    push(item) {
        item.seq = this.seq++;
        this.items.push(item);
        this.#bubbleUp(this.items.length - 1);
    }

    pop() {
        if (this.items.length === 0) return null;
        const top = this.items[0];
        const last = this.items.pop();
        if (this.items.length > 0) {
            this.items[0] = last;
            this.#sinkDown(0);
        }
        return top;
    }

    #less(a, b) {
        if (a.f < b.f - EPS) return true;
        if (a.f > b.f + EPS) return false;
        if (a.h < b.h - EPS) return true;
        if (a.h > b.h + EPS) return false;
        return a.seq < b.seq;
    }

    #bubbleUp(index) {
        let i = index;
        while (i > 0) {
            const parent = (i - 1) >> 1;
            if (!this.#less(this.items[i], this.items[parent])) break;
            [this.items[i], this.items[parent]] = [this.items[parent], this.items[i]];
            i = parent;
        }
    }

    #sinkDown(index) {
        let i = index;
        for (;;) {
            const left = i * 2 + 1;
            const right = left + 1;
            let best = i;
            if (left < this.items.length && this.#less(this.items[left], this.items[best])) best = left;
            if (right < this.items.length && this.#less(this.items[right], this.items[best])) best = right;
            if (best === i) break;
            [this.items[i], this.items[best]] = [this.items[best], this.items[i]];
            i = best;
        }
    }
}

const zLevelOf = (z) => Math.round(z * 2);
const zOfLevel = (level) => level * 0.5;

/**
 * @param {Object} options
 * @param {{x:number,y:number,z:number}} options.start 起点（x/y 整数，z 半格）
 * @param {{x:number,y:number,z:number}} options.goal 终点
 * @param {(x:number,y:number,z:number)=>boolean} options.blocked 障碍回调（z 为实际半格值）
 * @param {{minX:number,maxX:number,minY:number,maxY:number}} options.bounds
 * @param {number} [options.maxZ=2] 最大抬高（z 实际值）
 * @param {number} [options.turnPenalty=0.4]
 * @param {number} [options.heightPenalty=1.5]
 * @param {number} [options.maxExpansions=200000]
 * @returns {{points:Array<{x:number,y:number,z:number}>, cost:number, expanded:number,
 *            elevatedCells:number, maxZ:number}|null}
 */
export function findOrthogonalPath({
    start,
    goal,
    blocked,
    bounds,
    maxZ = 2,
    turnPenalty = 0.4,
    heightPenalty = 1.5,
    maxExpansions = 200000,
}) {
    if (!start || !goal || !blocked || !bounds) return null;
    if (![start.x, start.y, goal.x, goal.y].every(Number.isInteger)) return null;
    const startZ = zLevelOf(start.z);
    const goalZ = zLevelOf(goal.z);
    if (Math.abs(startZ * 0.5 - start.z) > 1e-6 || Math.abs(goalZ * 0.5 - goal.z) > 1e-6) return null;
    const maxZLevel = Math.max(0, Math.round(maxZ * 2));
    if (startZ < 0 || goalZ < 0 || startZ > maxZLevel || goalZ > maxZLevel) return null;
    if (start.x < bounds.minX || start.x > bounds.maxX || start.y < bounds.minY || start.y > bounds.maxY) return null;
    if (goal.x < bounds.minX || goal.x > bounds.maxX || goal.y < bounds.minY || goal.y > bounds.maxY) return null;

    const isGoal = (x, y, zLevel) => x === goal.x && y === goal.y && zLevel === goalZ;
    const keyOf = (x, y, zLevel, dir) => (
        (((x - bounds.minX) * (bounds.maxY - bounds.minY + 1) + (y - bounds.minY))
            * (maxZLevel + 1) + zLevel) * 5 + (dir + 1)
    );
    const heuristic = (x, y, zLevel) => (
        Math.abs(x - goal.x) + Math.abs(y - goal.y) + heightPenalty * Math.abs(zLevel - goalZ) * 0.5
    );

    const heap = new MinHeap();
    const best = new Map();
    const nodes = new Map();
    const closed = new Set();

    const startKey = keyOf(start.x, start.y, startZ, 4);
    const startNode = {
        key: startKey, x: start.x, y: start.y, zLevel: startZ, dir: 4,
        g: 0, h: heuristic(start.x, start.y, startZ), f: 0, parent: null,
    };
    startNode.f = startNode.h;
    best.set(startKey, 0);
    nodes.set(startKey, startNode);
    heap.push(startNode);

    let expanded = 0;
    let goalKey = null;
    while (heap.size > 0) {
        const current = heap.pop();
        if (!current || closed.has(current.key)) continue;
        closed.add(current.key);
        expanded += 1;
        if (expanded > maxExpansions) return null;
        if (isGoal(current.x, current.y, current.zLevel)) {
            goalKey = current.key;
            break;
        }
        for (let dir = 0; dir < DIRECTIONS.length; dir += 1) {
            const {dx, dy} = DIRECTIONS[dir];
            const nx = current.x + dx;
            const ny = current.y + dy;
            if (nx < bounds.minX || nx > bounds.maxX || ny < bounds.minY || ny > bounds.maxY) continue;
            const turn = current.dir === 4 || current.dir === dir ? 0 : turnPenalty;
            // 先试平走，再试上坡，最后下坡；坡道每格最多 0.5 z。
            for (const dzLevel of [0, 1, -1]) {
                const nzLevel = current.zLevel + dzLevel;
                if (nzLevel < 0 || nzLevel > maxZLevel) continue;
                if (blocked(nx, ny, zOfLevel(nzLevel)) && !isGoal(nx, ny, nzLevel)) continue;
                const step = 1 + heightPenalty * Math.abs(dzLevel) * 0.5 + turn;
                const g = current.g + step;
                const key = keyOf(nx, ny, nzLevel, dir);
                if (closed.has(key)) continue;
                const previous = best.get(key);
                if (previous !== undefined && previous <= g + EPS) continue;
                const h = heuristic(nx, ny, nzLevel);
                const node = {
                    key, x: nx, y: ny, zLevel: nzLevel, dir,
                    g, h, f: g + h, parent: current.key,
                };
                best.set(key, g);
                nodes.set(key, node);
                heap.push(node);
            }
        }
    }

    if (goalKey === null) return null;
    const path = [];
    let key = goalKey;
    const guard = new Set();
    while (key !== null && !guard.has(key)) {
        guard.add(key);
        const node = nodes.get(key);
        if (!node) break;
        path.push({x: node.x, y: node.y, z: zOfLevel(node.zLevel)});
        key = node.parent;
    }
    path.reverse();
    if (path.length === 0) return null;
    const elevatedCells = path.filter((point) => point.z > 0).length;
    const maxPathZ = path.reduce((max, point) => Math.max(max, point.z), 0);
    return {
        points: path,
        cost: nodes.get(goalKey)?.g ?? 0,
        expanded,
        elevatedCells,
        maxZ: maxPathZ,
    };
}
