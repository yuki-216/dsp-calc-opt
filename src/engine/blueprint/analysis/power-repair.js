/**
 * 电力补塔/重建：用 2201 电力感应塔补充覆盖不足，或删除后按最小覆盖重建。
 *
 * 目标：
 *  - 'warning'：修 uncoveredWarning，并要求窄口径单电网；
 *  - 'hint'：warning+hint 全修，并要求宽口径单电网。
 *
 * 补漏用保守 2D 占位网格 + 贪心覆盖/连通；重建用共享 power-cover 的最小集合覆盖。
 * 最后追加/替换 2201 并跑完整 analyzeBlueprint 验证；只返回通过验证的结果。
 */

import {analyzeBlueprint} from './analyze.js';
import {POWER_NODE_ITEM_ID, POWER_COVER_RADIUS, POWER_CONNECT_DISTANCE} from './power.js';
import {
    BLUEPRINT_GRID_METERS, planarToSurfaceChord,
} from './coordinates.js';
import {getDefaultColliderCatalog} from './collision/catalog.js';
import {colliderToLocalBox} from './collision/frame.js';
import {ITEM_MODEL_INDEX} from '../preview/catalog.js';
import {cloneDoc, productionPreserved} from './optimize-utils.js';
import {
    selectPowerPoles, makePoleRecord, powerPoint as coverPoint,
} from './power-cover.js';

const POWER_MODEL_INDEX = ITEM_MODEL_INDEX[2201] ?? 44;
const EPSILON = 1e-6;
const MAX_POLES = 400;

const cellKey = (x, y) => `${x},${y}`;
const nearestCell = (value) => Math.round(Number(value) || 0);

function powerPoint(localOffset, eastWestMeters) {
    return {
        x: (Number(localOffset?.x) || 0) * eastWestMeters,
        y: (Number(localOffset?.y) || 0) * BLUEPRINT_GRID_METERS,
    };
}

function powerDistance(a, b) {
    const planar = Math.hypot(a.x - b.x, a.y - b.y);
    return planarToSurfaceChord(planar);
}

function summarizePower(power) {
    if (!power) return null;
    return {
        poles: power.poles,
        ok: power.ok,
        uncoveredWarning: power.uncoveredWarning?.length ?? 0,
        uncoveredHint: power.uncoveredHint?.length ?? 0,
        networks: power.networks,
        networksWide: power.networksWide,
    };
}

function targetMet(power, mode) {
    if (!power) return false;
    if (power.consumers === 0) return true;
    if (mode === 'warning') {
        return (power.uncoveredWarning?.length ?? 0) === 0 && power.networksNarrow === 1;
    }
    return (power.uncovered?.length ?? 0) === 0 && power.networksWide === 1;
}

function buildBlockedCells(doc) {
    const blocked = new Set();
    const catalog = getDefaultColliderCatalog();
    const mark = (x, y, margin = 1) => {
        for (let dx = -margin; dx <= margin; dx += 1) {
            for (let dy = -margin; dy <= margin; dy += 1) {
                blocked.add(cellKey(x + dx, y + dy));
            }
        }
    };
    for (const building of doc.buildings) {
        if (building.itemId >= 2001 && building.itemId <= 2003) {
            mark(nearestCell(building.localOffset.x), nearestCell(building.localOffset.y), 1);
            continue;
        }
        if (building.itemId >= 2011 && building.itemId <= 2014) {
            const x1 = nearestCell(building.localOffset.x);
            const y1 = nearestCell(building.localOffset.y);
            const x2 = nearestCell(building.localOffset2?.x ?? building.localOffset.x);
            const y2 = nearestCell(building.localOffset2?.y ?? building.localOffset.y);
            const steps = Math.abs(x2 - x1) + Math.abs(y2 - y1);
            for (let step = 0; step <= steps; step += 1) {
                const t = steps > 0 ? step / steps : 0;
                mark(Math.round(x1 + (x2 - x1) * t), Math.round(y1 + (y2 - y1) * t), 1);
            }
            continue;
        }
        const model = catalog.resolve(building.itemId, building.modelIndex);
        const colliders = model?.colliders?.length
            ? model.colliders
            : (model?.buildEnvelope ? [model.buildEnvelope] : []);
        let marked = false;
        for (const collider of colliders) {
            const box = colliderToLocalBox(building, collider);
            if (!box) continue;
            const halfX = Math.abs(box.axes[0][0]) * box.half[0]
                + Math.abs(box.axes[1][0]) * box.half[1]
                + Math.abs(box.axes[2][0]) * box.half[2];
            const halfY = Math.abs(box.axes[0][1]) * box.half[0]
                + Math.abs(box.axes[1][1]) * box.half[1]
                + Math.abs(box.axes[2][1]) * box.half[2];
            const cx = box.center[0] / BLUEPRINT_GRID_METERS;
            const cy = box.center[1] / BLUEPRINT_GRID_METERS;
            const rx = halfX / BLUEPRINT_GRID_METERS;
            const ry = halfY / BLUEPRINT_GRID_METERS;
            for (let x = Math.floor(cx - rx) - 1; x <= Math.ceil(cx + rx) + 1; x += 1) {
                for (let y = Math.floor(cy - ry) - 1; y <= Math.ceil(cy + ry) + 1; y += 1) {
                    blocked.add(cellKey(x, y));
                }
            }
            marked = true;
        }
        if (!marked) mark(nearestCell(building.localOffset.x), nearestCell(building.localOffset.y), 2);
    }
    return blocked;
}

function candidateBounds(doc, margins = 3) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const building of doc.buildings) {
        minX = Math.min(minX, Math.floor(building.localOffset.x));
        minY = Math.min(minY, Math.floor(building.localOffset.y));
        maxX = Math.max(maxX, Math.ceil(building.localOffset.x));
        maxY = Math.max(maxY, Math.ceil(building.localOffset.y));
    }
    const area = doc.areas?.[0];
    if (area && area.width > 0 && area.height > 0) {
        minX = Math.max(0, Math.min(minX, 0));
        minY = Math.max(0, Math.min(minY, 0));
        maxX = Math.min(area.width - 1, Math.max(maxX, area.width - 1));
        maxY = Math.min(area.height - 1, Math.max(maxY, area.height - 1));
    }
    return {minX: minX - margins, minY: minY - margins, maxX: maxX + margins, maxY: maxY + margins};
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
    const map = new Map();
    for (let index = 0; index < points.length; index += 1) {
        const root = find(index);
        if (!map.has(root)) map.set(root, []);
        map.get(root).push(index);
    }
    return [...map.values()];
}

function nearestPoint(point, points) {
    let best = null;
    let bestDistance = Infinity;
    for (const candidate of points) {
        const distance = powerDistance(point, candidate);
        if (distance < bestDistance) {
            bestDistance = distance;
            best = candidate;
        }
    }
    return {point: best, distance: bestDistance};
}

/**
 * @param {Object} doc
 * @param {Object} report baseline analysis
 * @param {Object} ctx
 * @param {Map<number, number>} baselineFinals
 * @param {{powerRepair?: 'warning'|'hint'}} options
 */
export function repairPowerCoverage(doc, report, ctx, baselineFinals, options = {}) {
    const mode = options.powerRepair;
    if (mode !== 'warning' && mode !== 'hint') return null;
    const power = report.power;
    if (!power) return null;
    if (power.consumers === 0) return null;
    if (power.placement?.mode !== 'single-area-wide-narrow') {
        return {doc: null, added: 0, iterations: 0, warnings: ['多 Area/纬带未匹配，跳过电力补塔']};
    }
    const eastWestMeters = mode === 'hint'
        ? (power.placement.eastWestMetersWide || BLUEPRINT_GRID_METERS)
        : (power.placement.eastWestMetersNarrow || BLUEPRINT_GRID_METERS);
    const coverRadius = power.coverRadius || POWER_COVER_RADIUS;
    const connectDistance = power.connectDistance || POWER_CONNECT_DISTANCE;
    const byIndex = new Map(doc.buildings.map((building) => [building.index, building]));

    const targetList = mode === 'hint'
        ? [...(power.uncovered || [])]
        : [...(power.uncoveredWarning || [])];
    const targets = [];
    for (const entry of targetList) {
        const building = byIndex.get(entry.index);
        if (!building) continue;
        const point = powerPoint(building.localOffset, eastWestMeters);
        targets.push({index: entry.index, x: building.localOffset.x, y: building.localOffset.y, point});
    }
    const existingPoles = doc.buildings
        .filter((building) => building.itemId === POWER_NODE_ITEM_ID)
        .map((building) => ({
            x: building.localOffset.x,
            y: building.localOffset.y,
            point: powerPoint(building.localOffset, eastWestMeters),
        }));
    const needsNetworkRepair = mode === 'warning'
        ? power.networksNarrow > 1
        : power.networksWide > 1;
    if (targets.length === 0 && !needsNetworkRepair) return null;

    const blockedBase = buildBlockedCells(doc);
    const bounds = candidateBounds(doc);
    const areaIndex = doc.areas?.[0]?.index ?? 0;
    const maxStepX = Math.ceil(coverRadius / eastWestMeters) + 1;
    const maxStepY = Math.ceil(coverRadius / BLUEPRINT_GRID_METERS) + 1;
    const extraBlocked = new Set();
    let iterations = 0;
    const warnings = [];

    const buildSelection = () => {
        const blocked = new Set([...blockedBase, ...extraBlocked]);
        const candidates = new Map();
        const addCandidate = (x, y) => {
            const key = cellKey(x, y);
            if (blocked.has(key)) return;
            if (x < bounds.minX || x > bounds.maxX || y < bounds.minY || y > bounds.maxY) return;
            if (!candidates.has(key)) candidates.set(key, {x, y, key, covers: new Set()});
            const entry = candidates.get(key);
            const point = {x: x * eastWestMeters, y: y * BLUEPRINT_GRID_METERS};
            for (const target of targets) {
                if (powerDistance(point, target.point) <= coverRadius + EPSILON) entry.covers.add(target.index);
            }
        };
        for (const target of targets) {
            const cx = nearestCell(target.x);
            const cy = nearestCell(target.y);
            for (let dx = -maxStepX; dx <= maxStepX; dx += 1) {
                for (let dy = -maxStepY; dy <= maxStepY; dy += 1) {
                    addCandidate(cx + dx, cy + dy);
                }
            }
        }
        const pool = [...candidates.values()].filter((entry) => entry.covers.size > 0);
        const selected = [];
        const selectedKeys = new Set();
        const coverage = new Set();
        const points = [...existingPoles.map((pole) => pole.point)];
        let guard = 0;
        while (coverage.size < targets.length && guard < MAX_POLES) {
            guard += 1;
            const uncovered = targets.filter((target) => !coverage.has(target.index));
            let best = null;
            for (const candidate of pool) {
                if (selectedKeys.has(candidate.key)) continue;
                const newCover = [...candidate.covers].filter((index) => !coverage.has(index));
                if (newCover.length === 0) continue;
                const point = {x: candidate.x * eastWestMeters, y: candidate.y * BLUEPRINT_GRID_METERS};
                let connectDistanceToNetwork = 0;
                if (points.length > 0) {
                    const nearest = nearestPoint(point, points);
                    connectDistanceToNetwork = nearest.distance;
                    if (connectDistanceToNetwork > connectDistance + EPSILON) continue;
                }
                const nearestTarget = nearestPoint(point, uncovered.map((target) => target.point)).distance;
                const score = newCover.length * 1000 - connectDistanceToNetwork * 0.5 - nearestTarget * 0.1;
                if (!best || score > best.score) {
                    best = {candidate, point, score, newCover};
                }
            }
            if (best) {
                selected.push(best.candidate);
                selectedKeys.add(best.candidate.key);
                points.push(best.point);
                best.newCover.forEach((index) => coverage.add(index));
                continue;
            }
            // 没有能覆盖目标的候选：沿最近电网→目标方向补继电器。
            let relay = null;
            for (const target of uncovered) {
                if (points.length === 0) break;
                const nearest = nearestPoint(target.point, points);
                if (!nearest.point || nearest.distance <= EPSILON) continue;
                const ratio = Math.min(0.85, (connectDistance * 0.85) / nearest.distance);
                for (const offset of [0, 0.5, -0.5, 1, -1]) {
                    const px = target.point.x + (nearest.point.x - target.point.x) * ratio;
                    const py = target.point.y + (nearest.point.y - target.point.y) * ratio;
                    const x = nearestCell(px / eastWestMeters + offset);
                    const y = nearestCell(py / BLUEPRINT_GRID_METERS);
                    const key = cellKey(x, y);
                    if (blocked.has(key) || selectedKeys.has(key)) continue;
                    if (x < bounds.minX || x > bounds.maxX || y < bounds.minY || y > bounds.maxY) continue;
                    const point = {x: x * eastWestMeters, y: y * BLUEPRINT_GRID_METERS};
                    if (powerDistance(point, nearest.point) > connectDistance + EPSILON) continue;
                    relay = {x, y, key, covers: new Set()};
                    break;
                }
                if (relay) break;
            }
            if (!relay) break;
            selected.push(relay);
            selectedKeys.add(relay.key);
            points.push({x: relay.x * eastWestMeters, y: relay.y * BLUEPRINT_GRID_METERS});
        }

        // 把已有/新增电塔接成一张网。
        let allPoints = [
            ...existingPoles.map((pole) => ({x: pole.x, y: pole.y, point: pole.point})),
            ...selected.map((entry) => ({
                x: entry.x, y: entry.y,
                point: {x: entry.x * eastWestMeters, y: entry.y * BLUEPRINT_GRID_METERS},
            })),
        ];
        let guardBridge = 0;
        while (allPoints.length > 1 && guardBridge < MAX_POLES) {
            guardBridge += 1;
            const components = componentsOf(allPoints.map((entry) => entry.point), connectDistance);
            if (components.length <= 1) break;
            let bestPair = null;
            for (let i = 0; i < components.length; i += 1) {
                for (let j = i + 1; j < components.length; j += 1) {
                    for (const ai of components[i]) {
                        for (const bj of components[j]) {
                            const distance = powerDistance(allPoints[ai].point, allPoints[bj].point);
                            if (!bestPair || distance < bestPair.distance) {
                                bestPair = {a: allPoints[ai], b: allPoints[bj], distance};
                            }
                        }
                    }
                }
            }
            if (!bestPair) break;
            const steps = Math.max(1, Math.ceil(bestPair.distance / (connectDistance * 0.8)));
            let added = 0;
            for (let step = 1; step < steps; step += 1) {
                const ratio = step / steps;
                const px = bestPair.a.point.x + (bestPair.b.point.x - bestPair.a.point.x) * ratio;
                const py = bestPair.a.point.y + (bestPair.b.point.y - bestPair.a.point.y) * ratio;
                for (const offset of [0, 0.5, -0.5, 1, -1]) {
                    const x = nearestCell(px / eastWestMeters + offset);
                    const y = nearestCell(py / BLUEPRINT_GRID_METERS);
                    const key = cellKey(x, y);
                    if (blocked.has(key) || selectedKeys.has(key)) continue;
                    if (x < bounds.minX || x > bounds.maxX || y < bounds.minY || y > bounds.maxY) continue;
                    const entry = {
                        x, y, key, covers: new Set(),
                    };
                    selected.push(entry);
                    selectedKeys.add(key);
                    allPoints.push({
                        x, y,
                        point: {x: x * eastWestMeters, y: y * BLUEPRINT_GRID_METERS},
                    });
                    added += 1;
                    break;
                }
            }
            if (added === 0) break;
        }
        return selected;
    };

    for (let attempt = 0; attempt < 3; attempt += 1) {
        const selected = buildSelection();
        if (selected.length === 0) {
            warnings.push('找不到可用的电塔候选位置');
            break;
        }
        const trial = cloneDoc(doc);
        const startIndex = Math.max(0, ...doc.buildings.map((building) => building.index)) + 1;
        selected.forEach((entry, index) => {
            trial.buildings.push(makePole(startIndex + index, entry.x, entry.y, areaIndex));
        });
        iterations += 1;
        const trialReport = analyzeBlueprint(trial, {...ctx, collision: true});
        if (!trialReport.ok || !productionPreserved(baselineFinals, trialReport)) {
            warnings.push('电力补塔后分析失败或产物下降');
            break;
        }
        if (!targetMet(trialReport.power, mode)) {
            warnings.push('电力补塔后仍未达到目标覆盖/单网');
            break;
        }
        const poleIndexes = new Set(selected.map((_, index) => startIndex + index));
        const conflicts = (trialReport.collision?.conflicts || []).filter((conflict) =>
            poleIndexes.has(conflict.a) || poleIndexes.has(conflict.b));
        if (conflicts.length === 0) {
            return {
                doc: trial,
                report: trialReport,
                added: selected.length,
                iterations,
                before: summarizePower(power),
                after: summarizePower(trialReport.power),
                warnings,
            };
        }
        // 把冲突塔所在格加入黑名单，重新选位。
        for (const conflict of conflicts) {
            const poleIndex = poleIndexes.has(conflict.a) ? conflict.a : conflict.b;
            const pole = trial.buildings.find((building) => building.index === poleIndex);
            if (!pole) continue;
            extraBlocked.add(cellKey(nearestCell(pole.localOffset.x), nearestCell(pole.localOffset.y)));
        }
        warnings.push('补塔候选与建筑/带冲突，已换位重试');
    }
    return {doc: null, added: 0, iterations, warnings};
}

function makePole(index, x, y, areaIndex) {
    return {
        num: -102,
        recordLayout: 'v2',
        index,
        itemId: POWER_NODE_ITEM_ID,
        modelIndex: POWER_MODEL_INDEX,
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


/**
 * 删除全部现有 2201，用最小覆盖重新生成电力塔。
 * 口径：warning=窄格距（默认），hint=宽格距。
 */
export function regeneratePowerCoverage(doc, report, ctx, baselineFinals, options = {}) {
    const mode = options.powerRepair;
    if (mode !== 'warning' && mode !== 'hint') return null;
    if (!report?.power) return null;
    if (report.power.placement?.mode !== 'single-area-wide-narrow') {
        return {doc: null, added: 0, removed: 0, iterations: 0, warnings: ['多 Area/纬带未匹配，跳过电力重建']};
    }
    const oldPoles = doc.buildings.filter((building) => building.itemId === POWER_NODE_ITEM_ID);
    const removedIndexes = new Set(oldPoles.map((building) => building.index));
    const base = cloneDoc(doc);
    base.buildings = base.buildings.filter((building) => building.itemId !== POWER_NODE_ITEM_ID);
    if (base.buildings.some((building) =>
        removedIndexes.has(building.inputObjIdx) || removedIndexes.has(building.outputObjIdx))) {
        return {doc: null, added: 0, removed: 0, iterations: 0, warnings: ['旧电塔仍被连接引用，拒绝重建']};
    }
    const nextIndex = Math.max(0, ...doc.buildings.map((building) => building.index)) + 1;
    const areaIndex = base.areas?.[0]?.index ?? 0;
    const eastWestMeters = mode === 'hint'
        ? (report.power.placement.eastWestMetersWide || BLUEPRINT_GRID_METERS)
        : (report.power.placement.eastWestMetersNarrow || BLUEPRINT_GRID_METERS);
    const coverRadius = report.power.coverRadius || POWER_COVER_RADIUS;
    const connectDistance = report.power.connectDistance || POWER_CONNECT_DISTANCE;

    const baseReport = analyzeBlueprint(base, {...ctx, collision: false});
    if (!baseReport.ok || !baseReport.power) {
        return {doc: null, added: 0, removed: 0, iterations: 1, warnings: ['删除旧电塔后分析失败，拒绝重建']};
    }
    const targetList = mode === 'hint'
        ? [...(baseReport.power.uncovered || [])]
        : [...(baseReport.power.uncoveredWarning || [])];
    const byIndex = new Map(base.buildings.map((building) => [building.index, building]));
    const targets = [];
    for (const entry of targetList) {
        const building = byIndex.get(entry.index);
        if (!building) continue;
        targets.push({
            key: `${entry.kind || 'consumer'}|${entry.index}`,
            index: entry.index,
            kind: entry.kind,
            x: building.localOffset.x,
            y: building.localOffset.y,
            point: coverPoint(building.localOffset, eastWestMeters),
        });
    }
    const area = base.areas?.[0];
    const bounds = (() => {
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const building of base.buildings) {
            minX = Math.min(minX, building.localOffset.x);
            minY = Math.min(minY, building.localOffset.y);
            maxX = Math.max(maxX, building.localOffset.x);
            maxY = Math.max(maxY, building.localOffset.y);
        }
        const margin = 3;
        let result = {
            minX: Math.floor(minX) - margin,
            minY: Math.floor(minY) - margin,
            maxX: Math.ceil(maxX) + margin,
            maxY: Math.ceil(maxY) + margin,
        };
        if (area && area.width > 0 && area.height > 0) {
            result = {
                minX: Math.min(result.minX, 0),
                minY: Math.min(result.minY, 0),
                maxX: Math.max(result.maxX, area.width - 1),
                maxY: Math.max(result.maxY, area.height - 1),
            };
        }
        return result;
    })();
    const blocked = buildBlockedCells(base);
    let iterations = 1;
    const warnings = [];
    const oldKeys = oldPoles.map((building) =>
        `${nearestCell(building.localOffset.x)},${nearestCell(building.localOffset.y)}`).sort();
    const oldSummary = summarizePower(report.power);

    for (let attempt = 0; attempt < 3; attempt += 1) {
        const selection = selectPowerPoles({
            targets,
            blocked,
            bounds,
            eastWestMeters,
            coverRadius,
            connectDistance,
            existingPoles: [],
        });
        if (!selection.selected) {
            warnings.push('找不到可用的电塔候选位置');
            break;
        }
        const newKeys = selection.selected.map((entry) => entry.key).sort();
        if (oldKeys.length === newKeys.length && oldKeys.every((key, index) => key === newKeys[index])) {
            return {
                doc: null, added: 0, removed: 0, iterations,
                optimal: selection.optimal, lowerBound: selection.lowerBound,
                before: oldSummary, after: oldSummary, warnings,
            };
        }
        const trial = cloneDoc(base);
        selection.selected.forEach((entry, index) => {
            trial.buildings.push(makePoleRecord(nextIndex + index, entry.x, entry.y, areaIndex));
        });
        iterations += 1;
        const trialReport = analyzeBlueprint(trial, {...ctx, collision: true});
        if (!trialReport.ok || !productionPreserved(baselineFinals, trialReport)) {
            warnings.push('电力重建后分析失败或产物下降');
            break;
        }
        if (!targetMet(trialReport.power, mode)) {
            warnings.push('电力重建后仍未达到目标覆盖/单网');
            break;
        }
        const poleIndexes = new Set(selection.selected.map((_, index) => nextIndex + index));
        const conflicts = (trialReport.collision?.conflicts || []).filter((conflict) =>
            poleIndexes.has(conflict.a) || poleIndexes.has(conflict.b));
        if (conflicts.length === 0) {
            return {
                doc: trial,
                report: trialReport,
                added: selection.selected.length,
                removed: oldPoles.length,
                iterations,
                optimal: selection.optimal,
                lowerBound: selection.lowerBound,
                before: oldSummary,
                after: summarizePower(trialReport.power),
                warnings,
            };
        }
        for (const conflict of conflicts) {
            const poleIndex = poleIndexes.has(conflict.a) ? conflict.a : conflict.b;
            const pole = trial.buildings.find((building) => building.index === poleIndex);
            if (!pole) continue;
            blocked.add(`${nearestCell(pole.localOffset.x)},${nearestCell(pole.localOffset.y)}`);
        }
        warnings.push('重建候选与建筑/带冲突，已换位重试');
    }
    return {doc: null, added: 0, removed: 0, iterations, warnings};
}
