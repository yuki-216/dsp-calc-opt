/**
 * 2201 电力感应塔最小覆盖（共享模块）。
 *
 * 目标：在给定消费者、空闲格、Area 边界、覆盖/连接口径下，选择尽量少的电塔，
 * 覆盖全部消费者并形成一个连通电网。
 *
 * 这是带连通约束的集合覆盖问题（NP-hard）。策略：
 *  1. 围绕每个消费者枚举空闲候选格，及每个候选覆盖的消费者集合；
 *  2. 强制候选（某消费者只有一个候选）→ 贪心最大覆盖上界；
 *  3. 小规模用分支定界求精确解（下界：两两距离 > 2R 的独立集），大规模返回贪心；
 *  4. 覆盖完成后按连接距离桥接连通分量，再逐个尝试删除冗余塔。
 *
 * 返回 optimal=false 表示未证明全局最小；lowerBound 是覆盖下界。
 */

import {
    BLUEPRINT_GRID_METERS, planarToSurfaceChord,
} from './coordinates.js';
import {POWER_NODE_ITEM_ID, POWER_COVER_RADIUS, POWER_CONNECT_DISTANCE} from './power.js';
import {ITEM_MODEL_INDEX} from '../preview/catalog.js';

const EPSILON = 1e-6;
const DEFAULT_NODE_LIMIT = 60000;
const DEFAULT_MAX_CANDIDATES = 20000;
const DEFAULT_MAX_POLES = 400;

export const cellKey = (x, y) => `${x},${y}`;
export const nearestCell = (value) => Math.round(Number(value) || 0);

/**
 * 东西向格距解析：函数按纬向格 y 取逐行实际值，数字为标量（档内极值/旧调用）。
 * @param {number|((y:number)=>number)} eastWestMeters
 * @param {number} y 蓝图局部 y（纬向格）
 * @returns {number}
 */
export function eastWestMetersFor(eastWestMeters, y) {
    if (typeof eastWestMeters === 'function') {
        const value = Number(eastWestMeters(y));
        if (Number.isFinite(value) && value > 0) return value;
    }
    return Number.isFinite(eastWestMeters) && eastWestMeters > 0
        ? eastWestMeters
        : BLUEPRINT_GRID_METERS;
}

/** 给定纬向区间内的最小东西格距（候选枚举步长用，保证不遗漏）。 */
function minEastWestMeters(eastWestMeters, minY, maxY) {
    if (typeof eastWestMeters !== 'function') return eastWestMetersFor(eastWestMeters, minY);
    let min = Infinity;
    for (let y = Math.ceil(minY); y <= Math.floor(maxY); y += 1) {
        min = Math.min(min, eastWestMetersFor(eastWestMeters, y));
    }
    if (!Number.isFinite(min)) min = eastWestMetersFor(eastWestMeters, minY);
    return min;
}

export function powerPoint(localOffset, eastWestMeters) {
    const y = Number(localOffset?.y) || 0;
    return {
        x: (Number(localOffset?.x) || 0) * eastWestMetersFor(eastWestMeters, y),
        y: y * BLUEPRINT_GRID_METERS,
    };
}

export function powerDistance(a, b) {
    const planar = Math.hypot(a.x - b.x, a.y - b.y);
    return planarToSurfaceChord(planar);
}

function pointOfCell(x, y, eastWestMeters) {
    return {x: x * eastWestMetersFor(eastWestMeters, y), y: y * BLUEPRINT_GRID_METERS};
}

function popcount(value) {
    let count = 0;
    let current = value;
    while (current) {
        current &= current - 1n;
        count += 1;
    }
    return count;
}

function independentLowerBound(targets, indices, coverRadius) {
    const chosen = [];
    for (const index of indices) {
        const point = targets[index].point;
        let independent = true;
        for (const other of chosen) {
            if (powerDistance(point, targets[other].point) <= 2 * coverRadius + EPSILON) {
                independent = false;
                break;
            }
        }
        if (independent) chosen.push(index);
    }
    return chosen.length;
}

function componentsOf(points, connectDistance) {
    const parent = points.map((_, index) => index);
    const find = (index) => {
        let root = index;
        while (parent[root] !== root) root = parent[root];
        while (parent[index] !== index) {
            const next = parent[index];
            parent[index] = root;
            index = next;
        }
        return root;
    };
    const union = (a, b) => {
        const ra = find(a);
        const rb = find(b);
        if (ra !== rb) parent[rb] = ra;
    };
    for (let i = 0; i < points.length; i += 1) {
        for (let j = i + 1; j < points.length; j += 1) {
            if (powerDistance(points[i], points[j]) <= connectDistance + EPSILON) union(i, j);
        }
    }
    const groups = new Map();
    for (let index = 0; index < points.length; index += 1) {
        const root = find(index);
        if (!groups.has(root)) groups.set(root, []);
        groups.get(root).push(index);
    }
    return [...groups.values()];
}

/**
 * 枚举候选塔格及覆盖集合。
 * @param {Array<{key?:string,index:number,kind?:string,x:number,y:number,point?:Object}>} targets
 * @param {Set<string>} blocked
 * @param {{minX:number,minY:number,maxX:number,maxY:number}} bounds
 * @param {number|((y:number)=>number)} eastWestMeters 东西格距（标量或逐行函数）
 * @param {number} coverRadius
 * @param {number} [maxCandidates]
 */
export function buildCandidateCoverage(targets, blocked, bounds, eastWestMeters, coverRadius, maxCandidates = DEFAULT_MAX_CANDIDATES) {
    const cells = new Set();
    const maxStepX = Math.ceil(coverRadius / minEastWestMeters(eastWestMeters, bounds.minY, bounds.maxY)) + 1;
    const maxStepY = Math.ceil(coverRadius / BLUEPRINT_GRID_METERS) + 1;
    for (const target of targets) {
        const cx = nearestCell(target.x);
        const cy = nearestCell(target.y);
        for (let dx = -maxStepX; dx <= maxStepX; dx += 1) {
            for (let dy = -maxStepY; dy <= maxStepY; dy += 1) {
                const x = cx + dx;
                const y = cy + dy;
                if (x < bounds.minX || x > bounds.maxX || y < bounds.minY || y > bounds.maxY) continue;
                const key = cellKey(x, y);
                if (blocked.has(key)) continue;
                cells.add(key);
            }
        }
        if (cells.size > maxCandidates * 2) break;
    }
    const candidates = [];
    for (const key of[...cells].sort()) {
        const [x, y] = key.split(',').map(Number);
        const point = pointOfCell(x, y, eastWestMeters);
        const covers = new Set();
        for (let index = 0; index < targets.length; index += 1) {
            if (powerDistance(point, targets[index].point) <= coverRadius + EPSILON) covers.add(index);
        }
        if (covers.size > 0) candidates.push({key, x, y, point, covers});
        if (candidates.length >= maxCandidates) break;
    }
    return candidates;
}

/**
 * 最小集合覆盖（覆盖阶段，不含连通）。
 * @param {Array} candidates
 * @param {Array} targets
 * @param {Object} options {coverRadius, nodeLimit}
 */
export function minimumSetCover(candidates, targets, options = {}) {
    const coverRadius = options.coverRadius || POWER_COVER_RADIUS;
    const nodeLimit = Number.isInteger(options.nodeLimit) ? options.nodeLimit : DEFAULT_NODE_LIMIT;
    const targetCount = targets.length;
    if (targetCount === 0) {
        return {selected: [], optimal: true, lowerBound: 0, aborted: false, candidateCount: candidates.length};
    }
    if (candidates.length === 0) {
        return {selected: null, optimal: false, lowerBound: 1, aborted: false, candidateCount: 0};
    }

    const maxCover = Math.max(...candidates.map((candidate) => candidate.covers.size));
    const lowerBound = Math.max(
        Math.ceil(targetCount / Math.max(1, maxCover)),
        independentLowerBound(targets, targets.map((_, index) => index), coverRadius),
    );

    // n 较小时用 BigInt 分支定界；否则贪心。
    if (targetCount > 100 || candidates.length > 2000) {
        const indices = greedyCover(candidates, targetCount);
        const selected = indices ? indices.map((index) => candidates[index]) : null;
        return {
            selected,
            optimal: selected !== null && selected.length <= lowerBound,
            lowerBound,
            aborted: false,
            candidateCount: candidates.length,
        };
    }

    const masks = candidates.map((candidate) => {
        let mask = 0n;
        for (const index of candidate.covers) mask |= 1n << BigInt(index);
        return mask;
    });
    const full = (1n << BigInt(targetCount)) - 1n;
    const owners = Array.from({length: targetCount}, () => []);
    candidates.forEach((candidate, candidateIndex) => {
        for (const target of candidate.covers) owners[target].push(candidateIndex);
    });
    if (owners.some((list) => list.length === 0)) {
        return {selected: null, optimal: false, lowerBound, aborted: false, candidateCount: candidates.length};
    }

    const forced = new Set();
    let covered = 0n;
    let changed = true;
    while (changed) {
        changed = false;
        for (let target = 0; target < targetCount; target += 1) {
            if (covered & (1n << BigInt(target))) continue;
            const available = owners[target].filter((index) => !forced.has(index));
            if (available.length === 1) {
                forced.add(available[0]);
                covered |= masks[available[0]];
                changed = true;
            }
        }
    }

    const greedy = greedyCover(candidates, targetCount, forced, covered);
    let best = greedy === null ? null : greedy;
    let aborted = false;
    let nodes = 0;
    const seen = new Map();
    const selected = [...forced];
    let bestSelected = best;

    const remainingLowerBound = (currentCovered) => {
        const uncovered = [];
        let count = 0;
        for (let target = 0; target < targetCount; target += 1) {
            if (!(currentCovered & (1n << BigInt(target)))) {
                uncovered.push(target);
                count += 1;
            }
        }
        if (count === 0) return 0;
        return Math.max(
            Math.ceil(count / Math.max(1, maxCover)),
            independentLowerBound(targets, uncovered, coverRadius),
        );
    };

    const search = (currentCovered, currentSelected) => {
        if (aborted) return;
        nodes += 1;
        if (nodes > nodeLimit) {
            aborted = true;
            return;
        }
        if (currentCovered === full) {
            if (!bestSelected || currentSelected.length < bestSelected.length) {
                bestSelected = [...currentSelected];
            }
            return;
        }
        const key = currentCovered.toString();
        const previous = seen.get(key);
        if (previous !== undefined && previous <= currentSelected.length) return;
        seen.set(key, currentSelected.length);
        if (bestSelected && currentSelected.length + remainingLowerBound(currentCovered) >= bestSelected.length) return;

        let target = -1;
        let options = null;
        for (let index = 0; index < targetCount; index += 1) {
            if (currentCovered & (1n << BigInt(index))) continue;
            const candidatesForTarget = owners[index].filter((candidate) => !currentSelected.includes(candidate));
            if (candidatesForTarget.length === 0) return;
            if (!options || candidatesForTarget.length < options.length) {
                target = index;
                options = candidatesForTarget;
            }
        }
        if (target < 0 || !options) return;
        options.sort((a, b) => popcount(masks[b] & ~currentCovered) - popcount(masks[a] & ~currentCovered)
            || candidates[a].key.localeCompare(candidates[b].key));
        for (const candidate of options) {
            if (currentSelected.includes(candidate)) continue;
            search(currentCovered | masks[candidate], [...currentSelected, candidate]);
            if (aborted) return;
        }
    };

    search(covered, selected);
    if (!bestSelected) {
        return {selected: null, optimal: false, lowerBound, aborted, candidateCount: candidates.length};
    }
    const result = bestSelected.map((index) => candidates[index]);
    const optimal = !aborted;
    return {selected: result, optimal, lowerBound, aborted, candidateCount: candidates.length};
}

function greedyCover(candidates, targetCount, initialSelected = new Set(), initialCovered = 0n) {
    const full = (1n << BigInt(targetCount)) - 1n;
    let covered = initialCovered;
    const selected = [...initialSelected];
    while (covered !== full) {
        let best = null;
        let bestGain = 0;
        for (let index = 0; index < candidates.length; index += 1) {
            if (selected.includes(index)) continue;
            let gain = 0;
            for (const target of candidates[index].covers) {
                if (!(covered & (1n << BigInt(target)))) gain += 1;
            }
            if (gain > bestGain || (gain === bestGain && best !== null
                && candidates[index].key.localeCompare(candidates[best].key) < 0)) {
                best = index;
                bestGain = gain;
            }
        }
        if (!best || bestGain === 0) return null;
        selected.push(best);
        for (const target of candidates[best].covers) covered |= 1n << BigInt(target);
    }
    return selected;
}

function coversAll(selected, targets, coverRadius) {
    if (targets.length === 0) return true;
    for (const target of targets) {
        let covered = false;
        for (const candidate of selected) {
            if (powerDistance(candidate.point, target.point) <= coverRadius + EPSILON) {
                covered = true;
                break;
            }
        }
        if (!covered) return false;
    }
    return true;
}

function networkConnected(selected, existingPoles, connectDistance) {
    const points = [
        ...existingPoles.map((pole) => pole.point),
        ...selected.map((candidate) => candidate.point),
    ];
    if (points.length <= 1) return true;
    return componentsOf(points, connectDistance).length <= 1;
}

function bridgeSelection(selected, existingPoles, blocked, bounds, eastWestMeters, connectDistance, coverRadius, targets, maxPoles) {
    const used = new Set(selected.map((candidate) => candidate.key));
    for (const pole of existingPoles) used.add(cellKey(nearestCell(pole.x), nearestCell(pole.y)));
    const freeCell = (x, y) => {
        if (x < bounds.minX || x > bounds.maxX || y < bounds.minY || y > bounds.maxY) return false;
        const key = cellKey(x, y);
        return !blocked.has(key) && !used.has(key);
    };
    const makeCandidate = (x, y) => {
        const point = pointOfCell(x, y, eastWestMeters);
        const covers = new Set();
        for (let index = 0; index < targets.length; index += 1) {
            if (powerDistance(point, targets[index].point) <= coverRadius + EPSILON) covers.add(index);
        }
        return {key: cellKey(x, y), x, y, point, covers};
    };
    let addedBridges = 0;
    let guard = 0;
    while (guard < maxPoles) {
        guard += 1;
        const points = [
            ...existingPoles.map((pole) => pole.point),
            ...selected.map((candidate) => candidate.point),
        ];
        if (points.length <= 1) break;
        const components = componentsOf(points, connectDistance);
        if (components.length <= 1) break;
        let bestPair = null;
        for (let i = 0; i < components.length; i += 1) {
            for (let j = i + 1; j < components.length; j += 1) {
                for (const ai of components[i]) {
                    for (const bj of components[j]) {
                        const distance = powerDistance(points[ai], points[bj]);
                        if (!bestPair || distance < bestPair.distance) {
                            bestPair = {a: points[ai], b: points[bj], distance};
                        }
                    }
                }
            }
        }
        if (!bestPair) break;
        const steps = Math.max(1, Math.ceil(bestPair.distance / (connectDistance * 0.8)));
        const offsets = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [2, 0], [-2, 0], [0, 2], [0, -2]];
        let added = 0;
        for (let step = 1; step < steps; step += 1) {
            const ratio = step / steps;
            const px = bestPair.a.x + (bestPair.b.x - bestPair.a.x) * ratio;
            const py = bestPair.a.y + (bestPair.b.y - bestPair.a.y) * ratio;
            let placed = false;
            for (const [dx, dy] of offsets) {
                const y = nearestCell(py / BLUEPRINT_GRID_METERS) + dy;
                const x = nearestCell(px / eastWestMetersFor(eastWestMeters, y)) + dx;
                if (!freeCell(x, y)) continue;
                const candidate = makeCandidate(x, y);
                selected.push(candidate);
                used.add(candidate.key);
                added += 1;
                addedBridges += 1;
                placed = true;
                break;
            }
            if (!placed) break;
        }
        if (added === 0) break;
    }
    return addedBridges;
}

/**
 * 选择电力塔：覆盖 + 连通 + 去冗余。
 * @param {Object} options
 * @param {Array} options.targets
 * @param {Set<string>} options.blocked
 * @param {{minX,minY,maxX,maxY}} options.bounds
 * @param {number|((y:number)=>number)} options.eastWestMeters
 * @param {number} [options.coverRadius]
 * @param {number} [options.connectDistance]
 * @param {Array} [options.existingPoles] {x,y,point}
 * @param {number} [options.nodeLimit]
 * @param {number} [options.maxCandidates]
 * @param {number} [options.maxPoles]
 */
export function selectPowerPoles(options) {
    const {
        targets,
        blocked,
        bounds,
        eastWestMeters,
        existingPoles = [],
        coverRadius = POWER_COVER_RADIUS,
        connectDistance = POWER_CONNECT_DISTANCE,
        nodeLimit = DEFAULT_NODE_LIMIT,
        maxCandidates = DEFAULT_MAX_CANDIDATES,
        maxPoles = DEFAULT_MAX_POLES,
    } = options;
    if (targets.length === 0) {
        const connected = networkConnected([], existingPoles, connectDistance);
        return {
            selected: [], optimal: true, lowerBound: 0, bridged: 0, pruned: 0,
            candidateCount: 0, connected,
        };
    }
    const candidates = buildCandidateCoverage(targets, blocked, bounds, eastWestMeters, coverRadius, maxCandidates);
    if (candidates.length === 0) {
        return {
            selected: null, optimal: false, lowerBound: 1, bridged: 0, pruned: 0,
            candidateCount: 0, connected: false,
        };
    }
    const cover = minimumSetCover(candidates, targets, {coverRadius, nodeLimit});
    if (!cover.selected) return {...cover, bridged: 0, pruned: 0, connected: false};

    let selected = cover.selected.map((candidate) => ({...candidate}));
    const bridged = bridgeSelection(
        selected, existingPoles, blocked, bounds, eastWestMeters,
        connectDistance, coverRadius, targets, maxPoles,
    );
    let pruned = 0;
    for (let index = selected.length - 1; index >= 0; index -= 1) {
        const trial = selected.filter((_, current) => current !== index);
        if (!coversAll(trial, targets, coverRadius)) continue;
        if (!networkConnected(trial, existingPoles, connectDistance)) continue;
        selected = trial;
        pruned += 1;
    }
    const connected = networkConnected(selected, existingPoles, connectDistance);
    const optimal = cover.optimal && bridged === 0 && pruned === 0;
    return {
        selected,
        optimal,
        lowerBound: cover.lowerBound,
        bridged,
        pruned,
        candidateCount: cover.candidateCount,
        connected,
    };
}

export function makePoleRecord(index, x, y, areaIndex = 0) {
    return {
        num: -102,
        recordLayout: 'v2',
        index,
        itemId: POWER_NODE_ITEM_ID,
        modelIndex: ITEM_MODEL_INDEX[POWER_NODE_ITEM_ID] ?? 44,
        areaIndex,
        localOffset: {x, y, z: 0},
        yaw: 0,
        tilt: 0,
        pitch: 0,
        localOffset2: {x, y, z: 0},
        yaw2: 0,
        tilt2: 0,
        pitch2: 0,
        outputObjIdx: -1,
        inputObjIdx: -1,
        outputToSlot: 0,
        inputFromSlot: 0,
        outputFromSlot: 0,
        inputToSlot: 0,
        outputOffset: 0,
        inputOffset: 0,
        recipeId: 0,
        filterId: 0,
        parameters: [],
        content: '',
    };
}
