/**
 * 蓝图内部碰撞预检（实施计划 B2）：静态 OBB + 带节点/胶囊 + 带段距离 + 分拣器跨度。
 *
 * 覆盖口径（与源项目一致，离线近似，不是 Unity Physics）：
 *  - 静态建筑：原型 buildColliders 的 15 轴 SAT，8 m 空间哈希宽相位；
 *  - 带节点：半径 0.23 m 球心抬高 0.2 m；两侧都有带邻居时再检查缩短胶囊；
 *  - 带 vs 建筑：节点球与缩短胶囊同时侵入建筑盒才报冲突；带与建筑 3 跳内连接、
 *    喷涂机附加通道、监测器宿主带均豁免；
 *  - 带 vs 带：无连接带段距离 < 0.46 m 只作为“源项目保守告警”，不作为硬冲突（Q16）；
 *  - 分拣器：端点跨度范围（带↔带 0.4–5 m、带↔建筑 0.6–5.5 m、建筑↔建筑 0.9–7.5 m）；
 *    数量/网格/角度的完整游戏限制标为未验证。
 *
 * 结论只能写“源项目离线模型判定冲突/未发现冲突”，不能写“游戏内必定贴不进去”。
 */

import {ANALYSIS_WARNING} from '../rules.js';
import {getDefaultColliderCatalog} from './catalog.js';
import {colliderToLocalBox, poseToLocal, rotateYaw, unityToBlueprint, LOCAL_UP} from './frame.js';
import {
    boxesOverlap, boxBounds, isValidBox, segmentDistanceSquared, segmentSegmentDistanceSquared,
} from './obb.js';
import {createSpatialHash, pointBounds, segmentBounds} from './spatial-hash.js';

const BELT_NODE_RADIUS = 0.23;
const BELT_CROSSING_LIMIT = 2 * BELT_NODE_RADIUS;
const CROSSING_EPSILON = 1e-6;

/**
 * @param {Object} graph
 * @param {{catalog?: Object, includeBelts?: boolean}} [options]
 * @returns {Object}
 */
export function analyzeCollision(graph, options = {}) {
    const catalog = options.catalog || getDefaultColliderCatalog();
    const conflicts = [];
    const conservative = [];
    const unverified = [];

    const staticObjects = buildStaticBoxes(graph, catalog, unverified);
    checkStaticPairs(staticObjects, conflicts);
    checkBeltBuilding(graph, staticObjects, catalog, conflicts);
    if (options.includeBelts !== false) {
        checkBeltCrossings(graph, conservative);
    }
    checkInserterGeometry(graph, conflicts);

    const warnings = [];
    if (conflicts.length > 0) {
        const first = conflicts[0];
        warnings.push({
            code: ANALYSIS_WARNING.COLLISION_CONFLICT,
            message: `源项目离线模型判定 ${conflicts.length} 处冲突（首个：${first.message}）`,
        });
    }
    if (conservative.length > 0) {
        warnings.push({
            code: ANALYSIS_WARNING.COLLISION_CONSERVATIVE,
            message: `源项目保守规则（0.46 m 带段距离）命中 ${conservative.length} 处；Q16 下仅作参考告警`,
        });
    }
    if (unverified.length > 0) {
        warnings.push({
            code: ANALYSIS_WARNING.COLLISION_UNVERIFIED,
            message: `${unverified.length} 个建筑/模型缺少已核对碰撞数据，碰撞检查未覆盖`,
        });
    }

    return {
        ok: conflicts.length === 0,
        catalogVersion: catalog.version,
        buildId: catalog.buildId,
        checked: {
            staticBuildings: staticObjects.buildings,
            staticBoxes: staticObjects.boxes.length,
            beltNodes: graph.belts.size,
            inserters: graph.inserters.size,
        },
        conflicts,
        conservative,
        unverified,
        warnings,
        notes: [
            '离线近似：静态盒来自游戏资源数值，SAT/空间哈希为源项目自写实现',
            '未覆盖：Unity Physics、地形、既有世界实体、建造顺序、科技限制',
            '分拣器角度/网格修正未量化，仅检查端点跨度',
        ],
    };
}

// ---------------------------------------------------------------------------
// 静态建筑
// ---------------------------------------------------------------------------

function buildStaticBoxes(graph, catalog, unverified) {
    const boxes = [];
    let buildings = 0;
    for (const building of graph.buildings) {
        if (isBelt(building.itemId) || isInserter(building.itemId)) continue;
        buildings += 1;
        const model = catalog.resolve(building.itemId, building.modelIndex);
        if (!model || !Array.isArray(model.colliders) || model.colliders.length === 0) {
            unverified.push({
                index: building.index,
                itemId: building.itemId,
                modelIndex: building.modelIndex,
                reason: 'missing-collider-model',
            });
            continue;
        }
        let added = 0;
        for (const collider of model.colliders) {
            const box = colliderToLocalBox(building, collider);
            if (!box || !isValidBox(box)) {
                unverified.push({
                    index: building.index,
                    itemId: building.itemId,
                    modelIndex: building.modelIndex,
                    reason: 'invalid-collider-box',
                });
                continue;
            }
            boxes.push({owner: building.index, building, box, modelId: model.modelId});
            added += 1;
        }
        if (added === 0 && !unverified.some((entry) => entry.index === building.index)) {
            unverified.push({
                index: building.index,
                itemId: building.itemId,
                modelIndex: building.modelIndex,
                reason: 'no-usable-box',
            });
        }
    }
    const hash = createSpatialHash(8);
    boxes.forEach((entry, index) => hash.insert(index, boxBounds(entry.box)));
    return {boxes, hash, buildings};
}

function checkStaticPairs(staticObjects, conflicts) {
    const {boxes, hash} = staticObjects;
    const reported = new Set();
    for (let i = 0; i < boxes.length; i += 1) {
        const candidates = hash.query(boxBounds(boxes[i].box));
        for (const j of candidates) {
            if (j <= i) continue;
            const a = boxes[i];
            const b = boxes[j];
            if (a.owner === b.owner) continue;
            const pairKey = a.owner < b.owner ? `${a.owner}|${b.owner}` : `${b.owner}|${a.owner}`;
            if (reported.has(pairKey)) continue;
            if (boxesOverlap(a.box, b.box)) {
                reported.add(pairKey);
                conflicts.push({
                    type: 'static',
                    rule: 'static-build-collider',
                    severity: 'error',
                    a: a.owner,
                    b: b.owner,
                    message: `建筑 ${a.owner}（${a.building.itemId}）与建筑 ${b.owner}（${b.building.itemId}）静态建造盒相交`,
                    position: centerOfPair(a.box, b.box),
                });
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 带 vs 建筑
// ---------------------------------------------------------------------------

function checkBeltBuilding(graph, staticObjects, catalog, conflicts) {
    const {boxes, hash} = staticObjects;
    if (boxes.length === 0) return;
    const reported = new Set();
    for (const belt of [...graph.belts.values()].sort((a, b) => a.index - b.index)) {
        const probe = beltProbe(belt, graph);
        const queryBounds = mergeBounds(
            pointBounds(probe.center, BELT_NODE_RADIUS),
            segmentBounds(probe.first, probe.second, BELT_NODE_RADIUS),
        );
        const candidates = hash.query(queryBounds);
        const seen = new Set();
        for (const index of candidates) {
            if (seen.has(index)) continue;
            seen.add(index);
            const entry = boxes[index];
            const sphereHit = segmentDistanceSquared(entry.box, probe.center, probe.center)
                < BELT_NODE_RADIUS * BELT_NODE_RADIUS - CROSSING_EPSILON;
            if (!sphereHit) continue;
            const capsuleHit = segmentDistanceSquared(entry.box, probe.first, probe.second)
                < BELT_NODE_RADIUS * BELT_NODE_RADIUS - CROSSING_EPSILON;
            if (!capsuleHit) continue;
            if (isLinkedBeltBuilding(belt, entry.owner, graph)) continue;
            if (entry.building.itemId === 2313 &&
                sprayerAllowsBelt(entry.building, [belt.localOffset.x, belt.localOffset.y, belt.localOffset.z], belt, graph, catalog)) {
                continue;
            }
            const key = `${belt.index}|${entry.owner}`;
            if (reported.has(key)) continue;
            reported.add(key);
            conflicts.push({
                type: 'belt-building',
                rule: 'belt-node-capsule-vs-static',
                severity: 'error',
                a: belt.index,
                b: entry.owner,
                message: `传送带 ${belt.index} 的节点球/胶囊侵占建筑 ${entry.owner}（物品 ${entry.building.itemId}）的建造盒且无连接/附加通道豁免`,
                position: probe.center,
            });
        }
    }
}

function beltProbe(belt, graph) {
    const point = [belt.localOffset.x, belt.localOffset.y, belt.localOffset.z];
    const up = LOCAL_UP;
    const center = [
        point[0] + up[0] * 0.2,
        point[1] + up[1] * 0.2,
        point[2] + up[2] * 0.2,
    ];
    const prev = belt.upstreamBelts.length > 0 ? graph.belts.get(belt.upstreamBelts[0]) : null;
    const next = belt.nextBeltIndex !== null ? graph.belts.get(belt.nextBeltIndex) : null;
    const through = Boolean(prev && next);
    let first = center;
    let second = center;
    if (through) {
        const pPrev = [prev.localOffset.x, prev.localOffset.y, prev.localOffset.z];
        const pNext = [next.localOffset.x, next.localOffset.y, next.localOffset.z];
        const a = [
            point[0] + (pPrev[0] - point[0]) * 0.65,
            point[1] + (pPrev[1] - point[1]) * 0.65,
            point[2] + (pPrev[2] - point[2]) * 0.65,
        ];
        const b = [
            point[0] + (pNext[0] - point[0]) * 0.65,
            point[1] + (pNext[1] - point[1]) * 0.65,
            point[2] + (pNext[2] - point[2]) * 0.65,
        ];
        const delta = [(b[0] - a[0]) * 0.45, (b[1] - a[1]) * 0.45, (b[2] - a[2]) * 0.45];
        first = [a[0] + delta[0] + up[0] * 0.2, a[1] + delta[1] + up[1] * 0.2, a[2] + delta[2] + up[2] * 0.2];
        second = [b[0] - delta[0] + up[0] * 0.2, b[1] - delta[1] + up[1] * 0.2, b[2] - delta[2] + up[2] * 0.2];
    }
    return {center, first, second, through};
}

/**
 * 带与建筑 3 跳内连接豁免（沿输入或输出同向追溯），外加监测器宿主带。
 */
function isLinkedBeltBuilding(belt, ownerIndex, graph) {
    const owner = graph.byIndex.get(ownerIndex);
    if (!owner) return false;
    if (owner.itemId === 2030) {
        if (belt.areaIndex !== owner.areaIndex) return false;
        const samePosition = Math.abs(belt.localOffset.x - owner.localOffset.x) < 1e-3 &&
            Math.abs(belt.localOffset.y - owner.localOffset.y) < 1e-3 &&
            Math.abs(belt.localOffset.z - owner.localOffset.z) < 1e-3;
        const remainder = Math.abs(((owner.yaw - belt.record.yaw) % 360 + 540) % 360 - 180);
        return samePosition && remainder < 0.01;
    }
    if (hasInserterLink(belt, ownerIndex, graph)) return true;
    for (const direction of ['input', 'output']) {
        let current = belt;
        for (let hop = 1; hop <= 3; hop += 1) {
            let next = null;
            if (direction === 'input') {
                next = current.upstreamBelts.length > 0 ? graph.belts.get(current.upstreamBelts[0]) : null;
                if (!next && current.headSource) {
                    return current.headSource.index === ownerIndex;
                }
            } else {
                next = current.nextBeltIndex !== null ? graph.belts.get(current.nextBeltIndex) : null;
                if (!next && current.downstream) {
                    return current.downstream.index === ownerIndex;
                }
            }
            if (!next) break;
            if (next.index === ownerIndex) return true;
            current = next;
            if (hasInserterLink(current, ownerIndex, graph)) return true;
        }
    }
    return false;
}

/** 带与建筑之间有分拣器直接相连（任一端点） */
function hasInserterLink(belt, ownerIndex, graph) {
    for (const inserter of graph.inserters.values()) {
        if (inserter.invalid) continue;
        const touchesBelt = (inserter.from.kind === 'belt' && inserter.from.index === belt.index) ||
            (inserter.to.kind === 'belt' && inserter.to.index === belt.index);
        if (!touchesBelt) continue;
        const touchesOwner = (inserter.from.kind === 'machine' && inserter.from.index === ownerIndex) ||
            (inserter.to.kind === 'machine' && inserter.to.index === ownerIndex) ||
            (inserter.from.kind === 'station' && inserter.from.index === ownerIndex) ||
            (inserter.to.kind === 'station' && inserter.to.index === ownerIndex) ||
            (inserter.from.kind === 'storage' && inserter.from.index === ownerIndex) ||
            (inserter.to.kind === 'storage' && inserter.to.index === ownerIndex);
        if (touchesOwner) return true;
    }
    return false;
}

/**
 * 喷涂机附加通道豁免（移植源项目 surfaceAddonBeltPass 的平面版）。
 */
function sprayerAllowsBelt(sprayer, point, belt, graph, catalog) {
    const model = catalog.resolve(sprayer.itemId, sprayer.modelIndex);
    const geometry = model?.geometry;
    if (!geometry || !Array.isArray(geometry.addonAreaColPoses) ||
        !Array.isArray(geometry.addonAreaSize) || geometry.addonAreaColPoses.length === 0 ||
        geometry.addonAreaColPoses.length !== geometry.addonAreaSize.length) {
        return false;
    }
    const prev = belt.upstreamBelts.length > 0 ? graph.belts.get(belt.upstreamBelts[0]) : null;
    const next = belt.nextBeltIndex !== null ? graph.belts.get(belt.nextBeltIndex) : null;
    const terminal = Boolean(prev) !== Boolean(next);
    let direction = null;
    if (terminal) {
        const other = prev || next;
        direction = normalize([other.localOffset.x - point[0], other.localOffset.y - point[1], other.localOffset.z - point[2]]);
    }

    for (let i = 0; i < geometry.addonAreaColPoses.length; i += 1) {
        const pose = poseToLocal(sprayer, geometry.addonAreaColPoses[i]);
        const forward = pose.axes[2];
        const length = Number(geometry.addonAreaSize[i][2]) * 3;
        const a = [
            pose.center[0] - forward[0] * length,
            pose.center[1] - forward[1] * length,
            pose.center[2] - forward[2] * length,
        ];
        const b = [
            pose.center[0] + forward[0] * length,
            pose.center[1] + forward[1] * length,
            pose.center[2] + forward[2] * length,
        ];
        const logical = poseToLocal(sprayer, {
            position: geometry.addonAreaPoses?.[i]?.position || [0, 0, 0],
            rotation: [0, 0, 0, 1],
        }).center;
        const delta = [logical[0] - point[0], logical[1] - point[1], logical[2] - point[2]];
        const nearLogical = delta[0] * delta[0] + delta[1] * delta[1] + delta[2] * delta[2] < 0.05;
        const nearSpan = segmentSegmentDistanceSquared(point, point, a, b) < 0.09;
        if (!nearLogical && !nearSpan) continue;
        if (terminal && direction && Math.abs(dot(direction, forward)) <= 0.95) continue;
        return true;
    }
    return false;
}

// ---------------------------------------------------------------------------
// 带 vs 带（保守告警）
// ---------------------------------------------------------------------------

function checkBeltCrossings(graph, conservative) {
    const spans = [];
    for (const belt of [...graph.belts.values()].sort((a, b) => a.index - b.index)) {
        const point = [belt.localOffset.x, belt.localOffset.y, belt.localOffset.z];
        const up = LOCAL_UP;
        const first = [point[0] + up[0] * 0.2, point[1] + up[1] * 0.2, point[2] + up[2] * 0.2];
        const next = belt.nextBeltIndex !== null ? graph.belts.get(belt.nextBeltIndex) : null;
        const second = next
            ? [
                next.localOffset.x + up[0] * 0.2,
                next.localOffset.y + up[1] * 0.2,
                next.localOffset.z + up[2] * 0.2,
            ]
            : first;
        spans.push({indices: [belt.index, next ? next.index : belt.index], ends: [first, second]});
    }

    const hash = createSpatialHash(8);
    spans.forEach((span, index) => hash.insert(index, segmentBounds(span.ends[0], span.ends[1], BELT_NODE_RADIUS)));
    const reported = new Set();
    for (let i = 0; i < spans.length; i += 1) {
        const candidates = hash.query(segmentBounds(spans[i].ends[0], spans[i].ends[1], BELT_NODE_RADIUS));
        for (const j of candidates) {
            if (j <= i) continue;
            const a = spans[i];
            const b = spans[j];
            if (a.indices[0] === b.indices[0] || a.indices[0] === b.indices[1] ||
                a.indices[1] === b.indices[0] || a.indices[1] === b.indices[1]) {
                continue;
            }
            const key = a.indices[0] < b.indices[0]
                ? `${a.indices[0]}|${a.indices[1]}|${b.indices[0]}|${b.indices[1]}`
                : `${b.indices[0]}|${b.indices[1]}|${a.indices[0]}|${a.indices[1]}`;
            if (reported.has(key)) continue;
            const distance = segmentSegmentDistanceSquared(a.ends[0], a.ends[1], b.ends[0], b.ends[1]);
            if (distance < BELT_CROSSING_LIMIT * BELT_CROSSING_LIMIT - CROSSING_EPSILON) {
                reported.add(key);
                conservative.push({
                    type: 'belt-crossing',
                    rule: 'source-conservative-0.46m',
                    severity: 'conservative',
                    a: a.indices[0],
                    b: b.indices[0],
                    message: `无连接带段 ${a.indices[0]}→${a.indices[1]} 与 ${b.indices[0]}→${b.indices[1]} 距离 ${Math.sqrt(distance).toFixed(3)} m < 0.46 m`,
                });
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 分拣器
// ---------------------------------------------------------------------------

function checkInserterGeometry(graph, conflicts) {
    for (const inserter of [...graph.inserters.values()].sort((a, b) => a.index - b.index)) {
        if (inserter.invalid) continue;
        const p1 = inserter.record.localOffset;
        const p2 = inserter.record.localOffset2;
        const length = Math.sqrt(
            (p1.x - p2.x) ** 2 + (p1.y - p2.y) ** 2 + (p1.z - p2.z) ** 2,
        );
        const beltFrom = inserter.from.kind === 'belt';
        const beltTo = inserter.to.kind === 'belt';
        let minimum = 0.6;
        let maximum = 5.5;
        if (beltFrom && beltTo) {
            minimum = 0.4;
            maximum = 5;
        } else if (!beltFrom && !beltTo) {
            minimum = 0.9;
            maximum = 7.5;
        }
        if (!(length >= minimum - 1e-4 && length <= maximum + 1e-4)) {
            conflicts.push({
                type: 'inserter',
                rule: 'inserter-span-length',
                severity: 'error',
                a: inserter.index,
                b: null,
                message: `分拣器 ${inserter.index} 端点距离 ${length.toFixed(3)} m 超出 ${minimum}–${maximum} m`,
                position: [p1.x, p1.y, p1.z],
            });
        }
    }
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

function isBelt(itemId) {
    return itemId >= 2001 && itemId <= 2003;
}

function isInserter(itemId) {
    return itemId >= 2011 && itemId <= 2014;
}

function mergeBounds(a, b) {
    return {
        min: [Math.min(a.min[0], b.min[0]), Math.min(a.min[1], b.min[1]), Math.min(a.min[2], b.min[2])],
        max: [Math.max(a.max[0], b.max[0]), Math.max(a.max[1], b.max[1]), Math.max(a.max[2], b.max[2])],
    };
}

function centerOfPair(a, b) {
    return [
        (a.center[0] + b.center[0]) / 2,
        (a.center[1] + b.center[1]) / 2,
        (a.center[2] + b.center[2]) / 2,
    ];
}

function normalize(v) {
    const length = Math.hypot(v[0], v[1], v[2]);
    return length > 1e-9 ? [v[0] / length, v[1] / length, v[2] / length] : [0, 0, 0];
}

function dot(a, b) {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export {BELT_NODE_RADIUS, rotateYaw, unityToBlueprint};
