/**
 * 蓝图内部碰撞预检（docs/蓝图分析器.md §10）：静态 OBB + 带节点/胶囊 + 带段距离 + 分拣器跨度。
 *
 * 覆盖口径（与源项目一致，离线近似，不是 Unity Physics）：
 *  - 坐标：蓝图 localOffset_x/y 是经纬网格（1 格≈1.256637 m），z 单位=1.333333 m；
 *    建造盒 pos/ext 是米，先换算再算，否则高纬/大蓝图会产生大量假碰撞；
 *  - 静态建筑：原型 buildColliders 的 15 轴 SAT，8 m 空间哈希宽相位；
 *  - 带节点：半径 0.23 m 球心抬高 0.2 m；两侧都有带邻居时再检查缩短胶囊；
 *  - 带 vs 建筑：节点球与缩短胶囊同时侵入建筑盒才报冲突；带与建筑 3 跳内连接、
 *    喷涂机附加通道、监测器宿主带均豁免；
 *  - 带 vs 带：无连接带段距离 < 0.46 m 只作为“源项目保守告警”，不作为硬冲突（Q16）；
 *  - 分拣器：端点跨度范围（带↔带 0.4–5 m、带↔建筑 0.6–5.5 m、建筑↔建筑 0.9–7.5 m）；
 *    动态拉伸盒已按原生公式复刻；槽位修正/角度/自动匹配已反编译核对，但输入蓝图未逐条检查。
 *
 * 结论只能写“源项目离线模型判定冲突/未发现冲突”，不能写“游戏内必定贴不进去”。
 */

import {ANALYSIS_WARNING} from '../rules.js';
import {blueprintPointToMeters, blueprintPointToMetersArray} from '../coordinates.js';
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
 * @param {{catalog?: Object, includeBelts?: boolean, eastWestMeters?: number,
 *          eastWestAt?: (y:number)=>number}} [options]
 * @returns {Object}
 */
export function analyzeCollision(graph, options = {}) {
    const catalog = options.catalog || getDefaultColliderCatalog();
    const mode = options.mode === 'source-conservative' ? 'source-conservative' : 'native';
    // 东西向格距：eastWestAt(y) 为“按推荐纬度”逐行口径；标量为档内极值/旧调用。
    // 缺省 {} = 赤道 1.256637 m（南北向始终固定）。
    const ew = typeof options.eastWestAt === 'function'
        ? {eastWestAt: options.eastWestAt}
        : (Number.isFinite(options.eastWestMeters) && options.eastWestMeters > 0
            ? {eastWestMeters: options.eastWestMeters}
            : {});
    const conflicts = [];
    const conservative = [];
    const unverified = [];

    const staticObjects = buildStaticBoxes(graph, catalog, unverified, ew);
    checkStaticPairs(staticObjects, conflicts);
    checkBeltBuilding(graph, staticObjects, catalog, conflicts, mode, ew);
    if (options.includeBelts !== false) {
        checkBeltCrossings(graph, conservative, mode, ew, unverified);
    }
    checkInserterGeometry(graph, conflicts, ew);
    checkInserterPairs(graph, catalog, conflicts, unverified, ew);
    const stationWarnings = checkStationSpacing(graph, ew);

    const warnings = [];
    // 带具体对象的警告附 indexes 供面板高亮定位（与其它警告同口径）
    const pairIndexes = (entries) => [...new Set(
        entries.flatMap((entry) => [entry.a, entry.b].filter((v) => Number.isInteger(v))),
    )].sort((a, b) => a - b);
    if (conflicts.length > 0) {
        const first = conflicts[0];
        warnings.push({
            code: ANALYSIS_WARNING.COLLISION_CONFLICT,
            message: `源项目离线模型判定 ${conflicts.length} 处冲突（首个：${first.message}）`,
            indexes: pairIndexes(conflicts),
        });
    }
    warnings.push(...stationWarnings);
    const steepEntries = unverified.filter((entry) => entry.reason === 'belt-too-steep');
    if (steepEntries.length > 0) {
        warnings.push({
            code: ANALYSIS_WARNING.BELT_TOO_STEEP,
            severity: 'hint',
            message: steepEntries.length === 1
                ? '有 1 条带段接近径向爬坡（原生 TooSteep 阈值 dot>0.6）；垂直建造科技满足该建造要求，仅作提示'
                : `有 ${steepEntries.length} 条带段接近径向爬坡（原生 TooSteep 阈值 dot>0.6）；垂直建造科技满足该建造要求，仅作提示`,
            indexes: [...new Set(
                steepEntries.map((entry) => entry.index).filter((v) => Number.isInteger(v)),
            )].sort((a, b) => a - b),
        });
    }
    if (conservative.length > 0 && mode !== 'native') {
        warnings.push({
            code: ANALYSIS_WARNING.COLLISION_CONSERVATIVE,
            message: `源项目保守规则（0.46 m 带段距离）命中 ${conservative.length} 处；Q16 下仅作参考告警`,
            indexes: pairIndexes(conservative),
        });
    }
    // 只有真正缺碰撞盒数据的条目才计入本警告；陡坡（belt-too-steep）与
    // 分拣器共享带格（inserter-shared-belt-output）同在 unverified 数组里，
    // 此前被一并计入，表现为「陡坡几条就报几条缺碰撞数据」的假缺失。
    const missingColliders = unverified.filter((entry) =>
        entry.reason === 'missing-collider-model' ||
        entry.reason === 'invalid-collider-box' ||
        entry.reason === 'no-usable-box');
    if (missingColliders.length > 0) {
        warnings.push({
            code: ANALYSIS_WARNING.COLLISION_UNVERIFIED,
            message: `${missingColliders.length} 个建筑/模型缺少已核对碰撞数据，碰撞检查未覆盖`,
            missing: missingColliders.map((entry) => ({
                index: entry.index,
                itemId: entry.itemId,
                modelIndex: entry.modelIndex,
                reason: entry.reason,
            })),
        });
    }

    return {
        ok: conflicts.length === 0,
        mode,
        catalogVersion: catalog.version,
        buildId: catalog.buildId,
        coordinateSource: 'blueprint-grid-1.256637m-height-1.333333m',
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
        notes: mode === 'native'
            ? [
                'native 模式：对照 BuildTool_BlueprintPaste.CheckBuildConditions',
                '坐标：蓝图 x/y 经纬网格×1.256637 m，z×1.333333 m；建造盒 pos/ext 为米',
                '带：0.23m 节点球（抬高0.2m）对建筑建造盒；同一蓝图内带与带不互撞',
                '建筑：buildColliders OBB；分拣器：只与分拣器互撞（动态拉伸盒）',
                '未覆盖：Unity Physics 其它层、地形、既有世界实体、覆盖替换、科技限制',
                '分拣器槽位修正/自动匹配未在分析输入中逐条检查（生成器预检已检查槽位）',
            ]
            : [
                'source-conservative 模式：源项目离线近似（带节点球+缩短胶囊、0.46m 带段规则）',
                '结论只代表源项目模型，不代表游戏原生粘贴判定',
            ],
    };
}

// ---------------------------------------------------------------------------
// 静态建筑
// ---------------------------------------------------------------------------

function buildStaticBoxes(graph, catalog, unverified, ew = {}) {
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
            const box = colliderToLocalBox(building, collider, ew);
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

function checkBeltBuilding(graph, staticObjects, catalog, conflicts, mode, ew = {}) {
    const {boxes, hash} = staticObjects;
    if (boxes.length === 0) return;
    const reported = new Set();
    for (const belt of [...graph.belts.values()].sort((a, b) => a.index - b.index)) {
        const probe = beltProbe(belt, graph, ew);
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
            if (mode === 'source-conservative') {
                const capsuleHit = segmentDistanceSquared(entry.box, probe.first, probe.second)
                    < BELT_NODE_RADIUS * BELT_NODE_RADIUS - CROSSING_EPSILON;
                if (!capsuleHit) continue;
            }
            if (isLinkedBeltBuilding(belt, entry.owner, graph)) continue;
            if (entry.building.itemId === 2313 &&
                sprayerAllowsBelt(entry.building, blueprintPointToMetersArray(belt.localOffset, ew), belt, graph, catalog, ew)) {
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

function beltProbe(belt, graph, ew = {}) {
    const point = blueprintPointToMetersArray(belt.localOffset, ew);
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
        const pPrev = blueprintPointToMetersArray(prev.localOffset, ew);
        const pNext = blueprintPointToMetersArray(next.localOffset, ew);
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
    // 分馏塔黑盒折叠后直连端点已重定向到簇根，按原始塔归属判定连接豁免
    // （传送带直连分馏塔端口本身合法，节点球侵入端口处建造盒不是冲突）
    if (belt.fractionatorTowerIndex === ownerIndex) return true;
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
function sprayerAllowsBelt(sprayer, point, belt, graph, catalog, ew = {}) {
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
        const otherPoint = blueprintPointToMetersArray(other.localOffset, ew);
        direction = normalize([otherPoint[0] - point[0], otherPoint[1] - point[1], otherPoint[2] - point[2]]);
    }

    for (let i = 0; i < geometry.addonAreaColPoses.length; i += 1) {
        const pose = poseToLocal(sprayer, geometry.addonAreaColPoses[i], ew);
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

function checkBeltCrossings(graph, conservative, mode, ew = {}, unverified) {
    const spans = [];
    for (const belt of [...graph.belts.values()].sort((a, b) => a.index - b.index)) {
        const point = blueprintPointToMetersArray(belt.localOffset, ew);
        const up = LOCAL_UP;
        const first = [point[0] + up[0] * 0.2, point[1] + up[1] * 0.2, point[2] + up[2] * 0.2];
        const next = belt.nextBeltIndex !== null ? graph.belts.get(belt.nextBeltIndex) : null;
        const nextPoint = next ? blueprintPointToMetersArray(next.localOffset, ew) : null;
        const second = nextPoint
            ? [
                nextPoint[0] + up[0] * 0.2,
                nextPoint[1] + up[1] * 0.2,
                nextPoint[2] + up[2] * 0.2,
            ]
            : first;
        // 原生 CheckBuildConditions TooSteep：未解锁垂直建造科技时，
        // |dot(up, dir)| > 0.6 拒绝（up 为该带格径向 = lpos 归一化）。
        // 蓝图不保存绝对粘贴位置、也不把蓝图点当 lpos（点只是相对锚点的
        // 切平面偏移）；与本模块其它检查一致按切平面近似取 up = LOCAL_UP，
        // 即径向分量 |Δz|/|seg|。此前把点向量本身当径向，水平带只要朝远离
        // 锚点方向走就会 dot≈1 被误报陡坡（生成器坡度 0.5 格/层对应 0.469）。
        // 蓝图不含科技信息；垂直建造科技满足该要求，只作提示输出，不作为硬冲突。
        if (nextPoint) {
            const seg = [nextPoint[0] - point[0], nextPoint[1] - point[1], nextPoint[2] - point[2]];
            const segLength = Math.hypot(seg[0], seg[1], seg[2]);
            if (segLength > 1e-9) {
                const radialDot = Math.abs(seg[2]) / segLength;
                if (radialDot > 0.6) {
                    unverified.push({
                        index: belt.index,
                        reason: 'belt-too-steep',
                        radialDot: +radialDot.toFixed(3),
                    });
                }
            }
        }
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
                    rule: mode === 'native' ? 'native-belt-belt-dots-dependent' : 'source-conservative-0.46m',
                    severity: mode === 'native' ? 'unverified' : 'conservative',
                    a: a.indices[0],
                    b: b.indices[0],
                    message: mode === 'native'
                        ? `无连接带段 ${a.indices[0]}→${a.indices[1]} 与 ${b.indices[0]}→${b.indices[1]} 距离 ${Math.sqrt(distance).toFixed(3)} m < 0.46 m；原生同批带在 dotsCursor>1 时豁免，实际取决于粘贴点位数`
                        : `无连接带段 ${a.indices[0]}→${a.indices[1]} 与 ${b.indices[0]}→${b.indices[1]} 距离 ${Math.sqrt(distance).toFixed(3)} m < 0.46 m`,
                });
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 分拣器
// ---------------------------------------------------------------------------

function checkInserterGeometry(graph, conflicts, ew = {}) {
    for (const inserter of [...graph.inserters.values()].sort((a, b) => a.index - b.index)) {
        if (inserter.invalid) continue;
        const p1 = blueprintPointToMeters(inserter.record.localOffset, ew);
        const p2 = blueprintPointToMeters(inserter.record.localOffset2, ew);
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
// 分拣器 vs 分拣器（原生动态拉伸盒）
// ---------------------------------------------------------------------------

/**
 * 复刻 BuildTool_BlueprintPaste.CheckBuildConditions 中的分拣器盒：
 * ext.z = 端点距离/2 + 原型 ext.z − 0.5，带端点各向外 +0.35；中心再乘姿态。
 * 原生只在分拣器之间检查（分拣器与建筑/带互不碰撞）。
 */
function checkInserterPairs(graph, catalog, conflicts, unverified, ew = {}) {
    const boxes = [];
    for (const inserter of [...graph.inserters.values()].sort((a, b) => a.index - b.index)) {
        if (inserter.invalid) continue;
        const model = catalog.resolve(inserter.itemId, inserter.record.modelIndex);
        const base = model?.colliders?.[0];
        if (!base) continue;
        const box = inserterDynamicBox(inserter, base, ew);
        if (box && isValidBox(box)) boxes.push({owner: inserter.index, box, inserter});
    }
    if (boxes.length < 2) return;
    const hash = createSpatialHash(8);
    boxes.forEach((entry, index) => hash.insert(index, boxBounds(entry.box)));
    const reported = new Set();
    for (let i = 0; i < boxes.length; i += 1) {
        for (const j of hash.query(boxBounds(boxes[i].box))) {
            if (j <= i) continue;
            const a = boxes[i];
            const b = boxes[j];
            const pairKey = a.owner < b.owner ? `${a.owner}|${b.owner}` : `${b.owner}|${a.owner}`;
            if (reported.has(pairKey)) continue;
            if (boxesOverlap(a.box, b.box)) {
                reported.add(pairKey);
                // 两个分拣器输出到同一带格（如研究站配对共享出口）：动态盒必然在
                // 带端重叠。游戏允许同一带格多抓并排，这里记为未验证而不是碰撞错误。
                const aOutIdx = a.inserter.record.outputObjIdx;
                const bOutIdx = b.inserter.record.outputObjIdx;
                const aOut = aOutIdx >= 0 ? graph.byIndex.get(aOutIdx) : null;
                const bOut = bOutIdx >= 0 ? graph.byIndex.get(bOutIdx) : null;
                if (aOut && bOut && aOut.index === bOut.index && isBelt(aOut.itemId)) {
                    unverified.push({
                        index: a.owner,
                        reason: 'inserter-shared-belt-output',
                        other: b.owner,
                    });
                    continue;
                }
                conflicts.push({
                    type: 'inserter-inserter',
                    rule: 'inserter-dynamic-box',
                    severity: 'error',
                    a: a.owner,
                    b: b.owner,
                    message: `分拣器 ${a.owner} 与 ${b.owner} 的动态拉伸盒相交`,
                    position: a.box.center,
                });
            }
        }
    }
}

function inserterDynamicBox(inserter, base, ew = {}) {
    const p1 = blueprintPointToMeters(inserter.record.localOffset, ew);
    const p2 = blueprintPointToMeters(inserter.record.localOffset2, ew);
    const start = [p1.x, p1.y, p1.z];
    const end = [p2.x, p2.y, p2.z];
    const delta = [end[0] - start[0], end[1] - start[1], end[2] - start[2]];
    const distance = Math.hypot(delta[0], delta[1], delta[2]);
    if (!(distance > 1e-6)) return null;
    const forward = [delta[0] / distance, delta[1] / distance, delta[2] / distance];
    const upCandidate = LOCAL_UP;
    let side = [
        upCandidate[1] * forward[2] - upCandidate[2] * forward[1],
        upCandidate[2] * forward[0] - upCandidate[0] * forward[2],
        upCandidate[0] * forward[1] - upCandidate[1] * forward[0],
    ];
    let sideLength = Math.hypot(side[0], side[1], side[2]);
    if (sideLength < 1e-6) {
        side = [1, 0, 0];
        sideLength = 1;
    }
    side = [side[0] / sideLength, side[1] / sideLength, side[2] / sideLength];
    const up = [
        forward[1] * side[2] - forward[2] * side[1],
        forward[2] * side[0] - forward[0] * side[2],
        forward[0] * side[1] - forward[1] * side[0],
    ];

    let halfLength = distance * 0.5 + base.ext[2] - 0.5;
    let centerShift = 0;
    const inputBelt = inserter.from.kind === 'belt';
    const outputBelt = inserter.to.kind === 'belt';
    if (inputBelt) {
        halfLength += 0.35;
        centerShift -= 0.35;
    }
    if (outputBelt) {
        halfLength += 0.35;
        centerShift += 0.35;
    }
    if (halfLength < 0.1) halfLength = 0.1;
    const center = [
        (start[0] + end[0]) / 2 + forward[0] * centerShift + up[0] * base.pos[1],
        (start[1] + end[1]) / 2 + forward[1] * centerShift + up[1] * base.pos[1],
        (start[2] + end[2]) / 2 + forward[2] * centerShift + up[2] * base.pos[1],
    ];
    return {
        center,
        half: [base.ext[0], base.ext[1], halfLength],
        axes: [side, up, forward],
    };
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

function isBelt(itemId) {
    return itemId >= 2001 && itemId <= 2003;
}

// ---------------------------------------------------------------------------
// 物流塔间距（与碰撞盒无关的独立规则）
// ---------------------------------------------------------------------------

/**
 * 物流塔专属间距阈值（平方距离，米²）——**不是碰撞盒，是纯距离检查**。
 *
 * 来源：`BuildTool_BlueprintPaste.CheckBuildConditions` 的 `if (desc.isStation)` 分支。
 * 游戏在那里遍历三个来源（世界已有 stationPool / 待建 prebuildPool / 蓝图内 bpPool），
 * 用**平方距离**与阈值比较，命中即 `EBuildCondition.TowerTooClose`：
 *
 * ```
 * float num67 = 225f;    // 15²  普通物流站 ↔ 普通物流站
 * float num68 = 625f;    // 25²  采矿机（大矿机）
 * float num69 = 841f;    // 29²  任一方是星际物流塔
 * float num70 = 14297f;  // ≈119.57²  轨道采集器
 * num69 = (isCollectStation ? num70 : num69);
 * float num72 = ((other.isStellar || self.isStellarStation) ? num69 : num67);
 * if ((otherPos - lpos).sqrMagnitude < num72) → TowerTooClose
 * ```
 *
 * **关键点**：这条规则和 `buildColliders`（OBB/SAT 碰撞）是两套独立机制。
 * 塔的建造盒只有 8×26×5.5 左右，但间距要求是 15/29 m —— 远大于盒子，
 * 所以两个塔"盒子没碰"并不代表游戏认为能放下。
 *
 * 本函数只检查**蓝图内**的塔与塔之间（跨蓝图/世界已有塔需要世界数据，不在范围内）。
 *
 * @returns {Array<{code: string, message: string}>}
 */
export function checkStationSpacing(graph, ew = {}) {
    const warnings = [];
    const stations = [...(graph.stations?.values?.() ?? [])].sort((a, b) => a.index - b.index);
    if (stations.length < 2) return warnings;

    /** 轨道采集器（模型 371）：119.57² 阈值 */
    const COLLECT_STATION = 2107;
    /** 采矿机（大矿机）：25² 阈值 */
    const VEIN_COLLECTOR = 2306;
    /** 星际物流塔：与任何塔都要 29² */
    const STELLAR_STATION = 2104;

    /**
     * 两座塔之间的最小间距平方。对应游戏：
     *   num72 = ((other.isStellar || self.isStellarStation) ? num69 : num67)
     * 其中 num69=841（29²）覆盖"任一方是星际塔"，num67=225（15²）是普通站。
     * 采矿机/轨道采集器各自有独立分支。
     */
    const threshold2 = (itemA, itemB) => {
        if (itemA === COLLECT_STATION || itemB === COLLECT_STATION) return 14297;
        if (itemA === VEIN_COLLECTOR || itemB === VEIN_COLLECTOR) return 625;
        if (itemA === STELLAR_STATION || itemB === STELLAR_STATION) return 841;
        return 225;
    };

    const points = stations.map((s) => ({
        station: s,
        point: blueprintPointToMeters(s.record.localOffset, ew),
    }));

    for (let i = 0; i < points.length; i += 1) {
        for (let j = i + 1; j < points.length; j += 1) {
            const a = points[i];
            const b = points[j];
            if (a.station.record.areaIndex !== b.station.record.areaIndex) continue;
            const dx = a.point.x - b.point.x;
            const dy = a.point.y - b.point.y;
            const dz = a.point.z - b.point.z;
            const distance2 = dx * dx + dy * dy + dz * dz;
            const limit2 = threshold2(a.station.itemId, b.station.itemId);
            if (distance2 >= limit2) continue;
            const distance = Math.sqrt(distance2);
            const minimum = Math.sqrt(limit2);
            warnings.push({
                code: ANALYSIS_WARNING.STATION_TOO_CLOSE,
                message: `物流塔 ${a.station.index} 与 ${b.station.index} 间距 ${distance.toFixed(1)} m，`
                    + `小于游戏要求的 ${minimum} m（原生 TowerTooClose；纯距离检查，与碰撞盒无关）`,
                stations: [a.station.index, b.station.index],
                distance: Math.round(distance * 100) / 100,
                minimum,
            });
        }
    }
    return warnings;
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
