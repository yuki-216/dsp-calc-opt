/**
 * 行装配与布线（M2 ⑤⑥⑦）：机器行 → 块内建筑布置 + 行间传送带。
 *
 * 布局拓扑（v1，docs/蓝图生成与布局.md §4.4）：
 *  - 机器行沿 X（经向）排布，行按流图拓扑序（rowOrder）沿 Y（纬向）自下而上堆叠；
 *  - 每行的输入带道在机器南侧、输出道在北侧，每条流边独占一条道（单道，并行带后置），
 *    道的带级按流量自动升级（升级带口径；>1800/min 报错）；
 *  - 行间连接统一走"块外走廊"：生产者输出道东行出块 → 南下走廊轨道 → 西行 →
 *    北上消费者输入道 → 东行横贯消费行。单条折线带链，无 A*；
 *  - 无交叉路由（各段结论的依据）：
 *      · 西列：消费行自下而上分配列块，行内 k 越大道列越靠东（竖直进给只穿过
 *        更低/更西起点的道，永不与同列相交）；
 *      · 东列：生产行自下而上分配，行内 k 越大道列越靠东；轨道深度随西列递增
 *        （越西越深）→ "出口列随轨道深度严格递增"是无交叉充要条件，
 *        违约边（交叉连接）降级为出/入两个带端 stub；
 *      · 行的水平道自西/东端点起均止于本行列号 → 上行竖直进给必在下行道终点以东；
 *  - 副产物 leftover / 外部原料 source / 循环回路（inCycle 拆两端）均为带端 stub：
 *    道本体直接从块外列起（source）/止于块外列（leftover），不占走廊轨道；
 *    电力边不布带（电杆并网）；
 *  - 电杆不在行布局阶段生成；布局完成后由最终电力最小覆盖阶段统一追加 2201。
 *
 * 占格约定：机器/带实体占格互斥（take 校验）；分拣器两端点分别落在带格与
 * 机器格上（与实体共格，符合游戏规则），不参与占格分配。
 *
 * 坐标：布局原点任意，返回前整体平移到 min=(0,0)。
 */

import {
    MACHINE_SIZE, ROW_GEOMETRY, rowSpacing,
    beltCapacityPerMinute, BELT_ITEM_ID,
    planSingleInserterArm, inserterSlotForOffset, INSERTER_ITEM_ID, MAX_LANES_PER_SIDE,
    BELT_DIR, beltYaw, DEFAULT_SLOTS,
} from './geometry.js';
import {arrangeMachineLevels, allocateMachineUnits} from './machine-levels.js';
import {selectDensityPlan} from './density/index.js';
import {ITEM_MODEL_INDEX} from '../preview/catalog.js';
import {getDefaultColliderCatalog} from '../analysis/collision/catalog.js';
import {poseToLocal} from '../analysis/collision/frame.js';
import {BLUEPRINT_GRID_METERS} from '../analysis/coordinates.js';

export {arrangeMachineLevels, allocateMachineUnits};

const ERROR = (code, message) => ({ok: false, code, message});
const fmt = n => Math.round(n * 100) / 100;

/** 流量 → 最低够用带级；超过极速带（并行带后置）返回 null */
function beltLevelForRate(rate) {
    for (let lv = 1; lv <= 3; lv += 1) {
        if (rate <= beltCapacityPerMinute(lv) + 1e-9) return lv;
    }
    return null;
}

/** 行内设备规格：生成器行自带混合等级；测试/旧数据退回同等级单台。 */
function machineSpecsOf(row) {
    if (Array.isArray(row.machineSpecs) && row.machineSpecs.length === row.count) {
        return row.machineSpecs;
    }
    return Array.from({length: row.count}, () => ({
        levelIndex: row.levelIndex ?? 0,
        capacity: 1,
        itemId: row.machineItemId,
    }));
}

/**
 * @param {Array} rows buildMachineRows 的行
 * @param {Object} flow buildFlowGraph 的结果
 * @param {Object} opts {beltLv, inserterLv, itemIdByName?: Map<string,number>,
 *        density?: {doubleRow?: boolean, doubleRowLink?: boolean}}
 * @returns {{ok:true, buildings:Array, width:number, height:number, stats:Object, warnings:string[]}
 *          | {ok:false, code:string, message:string}}
 *   building: {type:'machine'|'belt'|'inserter', itemId, x, y, z, yaw, ...连接与槽位,
 *              x2/y2/yaw2(分拣器), beltLevel, stub?, productionIndex?(机器)}
 */
export function layoutRows(rows, flow, {beltLv, inserterLv, itemIdByName = new Map(), density = {}}) {
    if (!rows.length) return ERROR('GEN_E_EMPTY', '没有可布局的产线');
    if (![1, 2, 3].includes(beltLv)) return ERROR('GEN_E_BELT_LV', `传送带等级 ${beltLv} 无效`);
    if (![1, 2, 3, 4].includes(inserterLv)) return ERROR('GEN_E_INSERTER_LV', `分拣器等级 ${inserterLv} 无效`);

    // ---- 1. 行的物流边分组 ----
    const westEdges = rows.map(() => []); // {edgeIdx, item, rate, mode:'link'|'source'}
    const eastEdges = rows.map(() => []); // {edgeIdx, item, rate, mode:'link'|'leftover'}
    flow.edges.forEach((edge, edgeIdx) => {
        if (edge.from.kind === 'grid') return; // 电网不布带
        if (edge.from.kind === 'production' && edge.to.kind === 'production') {
            if (edge.inCycle) {
                westEdges[edge.to.row].push({edgeIdx, item: edge.item, rate: edge.rate, mode: 'source'});
                eastEdges[edge.from.row].push({edgeIdx, item: edge.item, rate: edge.rate, mode: 'leftover'});
            } else {
                westEdges[edge.to.row].push({edgeIdx, item: edge.item, rate: edge.rate, mode: 'link'});
                eastEdges[edge.from.row].push({edgeIdx, item: edge.item, rate: edge.rate, mode: 'link'});
            }
        } else if (edge.to.kind === 'production') {
            westEdges[edge.to.row].push({edgeIdx, item: edge.item, rate: edge.rate, mode: 'source'});
        } else if (edge.from.kind === 'production') {
            eastEdges[edge.from.row].push({edgeIdx, item: edge.item, rate: edge.rate, mode: 'leftover'});
        }
    });

    // ---- 2. 行内几何规划（单排基础 → 尝试密度模块）----
    const densityCatalog = getDefaultColliderCatalog();
    const rowPlans = [];
    let pitchCompressedRows = 0;
    let pitchMinSpacing = Number.POSITIVE_INFINITY;
    let cursorY = 0;
    for (const r of flow.rowOrder) {
        const row = rows[r];
        const geo = ROW_GEOMETRY[row.kind];
        const size = MACHINE_SIZE[row.kind];
        const nominalAcross = size.across % 2 === 0 ? size.across + 1 : size.across; // 偶占格按奇数名义（整数中心）
        const nIn = westEdges[r].length;
        const nOut = eastEdges[r].length;
        if (nIn > MAX_LANES_PER_SIDE || nOut > MAX_LANES_PER_SIDE) {
            return ERROR('GEN_E_LANES',
                `${row.mainItem}:单侧带道数 ${Math.max(nIn, nOut)} 超过 3（分拣器可达限制），请拆分产线`);
        }
        if (row.count < 1) return ERROR('GEN_E_COUNT', `${row.mainItem}:机器行台数为 0`);
        const halfAcross = Math.floor(nominalAcross / 2);
        const mY = cursorY + nIn + halfAcross + 1;
        const spacing = rowSpacing(row.kind);
        const rowSpan = (row.count - 1) * spacing + size.along;
        const laneEnd = (row.count - 1) * spacing + 1 + Math.floor(size.along / 2); // 末台最外端口
        // 道按流量降序取 k（流量最大者离机器最近）；k 升序 = 离机器渐远
        const sortedIn = [...westEdges[r]].sort((a, b) => b.rate - a.rate);
        const sortedOut = [...eastEdges[r]].sort((a, b) => b.rate - a.rate);
        const makeLane = (e, k, y, slotIndex) => {
            const level = beltLevelForRate(e.rate);
            if (level === null) {
                return ERROR('GEN_E_BELT_OVERFLOW',
                    `${row.mainItem} 的 ${e.item} 流量 ${fmt(e.rate)}/min 超过极速传送带 1800/min，请拆分产线（并行带为后续版本）`);
            }
            return {...e, k, y, dist: k + 1, level, slotIndex};
        };
        const inLanes = [];
        for (let k = 0; k < nIn; k += 1) {
            const lane = makeLane(sortedIn[k], k, mY - halfAcross - 1 - k, geo.slots[k] ?? geo.slots[0]);
            if (lane.code) return lane;
            inLanes.push(lane);
        }
        const outLanes = [];
        for (let k = 0; k < nOut; k += 1) {
            const lane = makeLane(sortedOut[k], k, mY + halfAcross + 1 + k, geo.slots[3 + k] ?? geo.slots[3]);
            if (lane.code) return lane;
            outLanes.push(lane);
        }

        const specs = machineSpecsOf(row);
        const installedCapacity = Number.isFinite(row.installedCapacity)
            ? row.installedCapacity
            : specs.reduce((sum, spec) => sum + spec.capacity, 0);
        const actualUnits = Number.isFinite(row.actualUnits) ? row.actualUnits : row.count;
        const baseRatio = installedCapacity > 0 ? Math.min(1, actualUnits / installedCapacity) : 1;
        const plan = {
            row: r, geo, size, nominalAcross, halfAcross, spacing, count: row.count,
            rowSpan, laneEnd, mY,
            outputStartX: Math.min(0, 1 - Math.floor(size.along / 2)),
            yMin: nIn > 0 ? mY - halfAcross - nIn : mY - halfAcross - 1,
            yMax: nOut > 0 ? mY + halfAcross + nOut : mY + halfAcross + 1,
            inLanes, outLanes,
            specs, installedCapacity, actualUnits, baseRatio,
            double: null,
        };

        // 密度模块：满足双排条件就把行计划替换为上下两排；否则按模块开关压缩单排节距。
        const densityPlan = selectDensityPlan(row, plan, {
            specs, actualUnits, density,
            catalog: densityCatalog,
            getItemId: (r) => r.machineItemId,
            getModelIndex: (r) => ITEM_MODEL_INDEX[r.machineItemId] ?? 0,
        });
        if (densityPlan) {
            plan.double = densityPlan;
            plan.rowSpan = densityPlan.rowSpan;
            plan.laneEnd = densityPlan.laneEnd;
            plan.mYUpper = densityPlan.mYUpper;
            plan.yMin = densityPlan.yMin;
            plan.yMax = densityPlan.yMax;
            plan.inLanes = densityPlan.inputs;
            plan.outLanes = densityPlan.outputs;
        } else if (plan.pitchCompressed) {
            pitchCompressedRows += 1;
            pitchMinSpacing = Math.min(pitchMinSpacing, plan.spacing);
        }
        rowPlans[r] = plan;
        cursorY = plan.yMax + 2; // 行间 1 格空隙（最终电力布杆/走廊空间）
    }

    const maxX = Math.max(...rowPlans.map(p => p.rowSpan));

    // ---- 2b. 混合等级调换 + 每台设备实际占流权重 ----
    // 单排：按物理东西端供应率调换；双排：density plan 已按 U 形路线排好等级/权重。
    const rowMachinePlans = new Map();
    for (const r of flow.rowOrder) {
        const row = rows[r];
        const plan = rowPlans[r];
        if (plan.double) {
            rowMachinePlans.set(r, {double: plan.double, machines: plan.double.machines});
            continue;
        }

        const sideRatios = new Map();
        for (const lane of plan.inLanes) {
            const side = lane.entrySide || row.entrySide || 'west';
            const ratio = Number.isFinite(lane.supplyRatio) ? lane.supplyRatio : plan.baseRatio;
            sideRatios.set(side, Math.min(sideRatios.get(side) ?? 1, ratio));
        }
        const arranged = arrangeMachineLevels(plan.specs, {
            westRatio: sideRatios.has('west') ? sideRatios.get('west') : null,
            eastRatio: sideRatios.has('east') ? sideRatios.get('east') : null,
        });

        // 哪一端欠载就从哪一端开始喂满：欠载端的最远一台拿到残余流量。
        let sourceSide = row.entrySide || 'west';
        if (sideRatios.has('west') && sideRatios.has('east')) {
            sourceSide = sideRatios.get('west') <= sideRatios.get('east') ? 'west' : 'east';
        } else if (sideRatios.has('east')) {
            sourceSide = 'east';
        }
        rowMachinePlans.set(r, {
            specs: arranged,
            weights: allocateMachineUnits(arranged, plan.actualUnits, sourceSide),
        });
    }

    // ---- 3. 走廊列分配 ----
    // 西列：消费行自下而上；行内列号随 k 递增（k=0 道最靠西）→ 道起点覆盖本行以西全部
    // 东列：生产行自下而上，行内列号随 k 递增
    // 双排 U 桥占用最靠块的 −1..−nIn 列；西走廊列从它外侧开始。
    const westCol = new Map();  // laneKey → 列 x（负值区）
    const eastCol = new Map();
    const laneKey = (r, dir, edgeIdx) => `${r}:${dir}:${edgeIdx}`;
    const doubleInputWidth = Math.max(0, ...rowPlans.map((plan) =>
        plan.double ? plan.inLanes.length : 0));
    let westCounter = Math.max(2, doubleInputWidth + 1);
    let eastCounter = 1;
    const rowOrderByY = [...flow.rowOrder].sort((a, b) => rowPlans[a].yMin - rowPlans[b].yMin);
    for (const r of rowOrderByY) {
        const nIn = rowPlans[r].inLanes.length;
        for (const lane of [...rowPlans[r].inLanes].sort((a, b) => a.k - b.k)) {
            westCol.set(laneKey(r, 'in', lane.edgeIdx), -(westCounter + (nIn - 1 - lane.k)));
        }
        westCounter += nIn;
        for (const lane of [...rowPlans[r].outLanes].sort((a, b) => a.k - b.k)) {
            eastCol.set(laneKey(r, 'out', lane.edgeIdx), maxX + eastCounter);
            eastCounter += 1;
        }
    }
    const maxEastCol = maxX + eastCounter - 1;

    // ---- 4. 走廊轨道深度（仅连接边；y=−1−idx，西列越小越深）+ 东列单调性降级 ----
    const linkWestList = [];
    for (const r of rowOrderByY) {
        for (const lane of rowPlans[r].inLanes) {
            if (lane.mode === 'link') {
                linkWestList.push({r, lane, col: westCol.get(laneKey(r, 'in', lane.edgeIdx))});
            }
        }
    }
    linkWestList.sort((a, b) => b.col - a.col); // 列大（近块）→ 浅 → idx 小
    const trackIdxOf = new Map();
    linkWestList.forEach((e, idx) => trackIdxOf.set(laneKey(e.r, 'in', e.lane.edgeIdx), idx));

    const stubbedEdges = new Set();
    for (;;) {
        let maxPrevExit = -Infinity;
        let violator = -1;
        for (const e of linkWestList) {
            if (stubbedEdges.has(e.lane.edgeIdx)) continue;
            const producerRow = flow.edges[e.lane.edgeIdx].from.row;
            const exit = eastCol.get(laneKey(producerRow, 'out', e.lane.edgeIdx));
            if (exit <= maxPrevExit) {
                violator = e.lane.edgeIdx;
                break;
            }
            maxPrevExit = Math.max(maxPrevExit, exit);
        }
        if (violator === -1) break;
        stubbedEdges.add(violator);
        for (const r of rowOrderByY) {
            for (const lane of rowPlans[r].inLanes) {
                if (lane.edgeIdx === violator) lane.mode = 'source';
            }
            for (const lane of rowPlans[r].outLanes) {
                if (lane.edgeIdx === violator) lane.mode = 'leftover';
            }
        }
    }

    // 双排 link 输入的东侧 feeder 列：在所有输出出口列以东；轨道越深列越靠东，
    // 保证 feeder 的竖直段不会与更浅轨道的水平段相交。
    const doubleLinkLanes = [];
    for (const r of rowOrderByY) {
        if (!rowPlans[r].double) continue;
        for (const lane of rowPlans[r].inLanes) {
            if (lane.mode !== 'link') continue;
            const trackIdx = trackIdxOf.get(laneKey(r, 'in', lane.edgeIdx));
            if (trackIdx === undefined) continue;
            doubleLinkLanes.push({r, lane, trackIdx});
        }
    }
    doubleLinkLanes.sort((a, b) => a.trackIdx - b.trackIdx);
    const feedColOf = new Map();
    doubleLinkLanes.forEach((entry, rank) => {
        feedColOf.set(laneKey(entry.r, 'in', entry.lane.edgeIdx), maxEastCol + 1 + rank);
    });

    // ---- 5. 建筑布置 ----
    const buildings = [];
    const occupied = new Map(); // "x,y" → 占用者描述（诊断用）
    const pathInfo = new Map();
    const describePath = (label) => {
        const match = /^belt path#(\d+)$/.exec(label || '');
        if (!match) return label;
        const info = pathInfo.get(Number(match[1]));
        if (!info) return label;
        return `${label}(${info.marker?.item || '?'} L${info.level} ${info.points.map(p => `${p.x},${p.y}`).join('→')})`;
    };
    const take = (x, y, what) => {
        const key = `${x},${y}`;
        if (occupied.has(key)) {
            throw new Error(`内部布局碰撞 @(${x},${y}): ${describePath(what)} 与 ${describePath(occupied.get(key))}`);
        }
        occupied.set(key, what);
    };
    const beltAt = new Map(); // "x,y" → belt building（分拣器端点引用）
    let beltPathSeq = 0;
    const warnings = [];
    const escalationKeys = new Set();
    const stats = {
        machines: 0, belts: 0, inserters: 0, poles: 0, links: 0,
        degraded: stubbedEdges.size, stubs: [],
        doubleRows: 0, singleRows: 0, pairedMachines: 0, inserterEscalations: 0,
        pitchCompressedRows, pitchMinSpacing: Number.isFinite(pitchMinSpacing) ? pitchMinSpacing : null,
    };

    /** 单臂自动突破提示：同一产线同一物料只提示一次。 */
    const noteInserterEscalation = (row, item, arm) => {
        if (!arm.escalated) return;
        stats.inserterEscalations += 1;
        const key = `${row.mainItem}:${item}`;
        if (escalationKeys.has(key)) return;
        escalationKeys.add(key);
        const detail = arm.overCapacity
            ? `模型运力 ${arm.capacity.toFixed(0)}/min 仍低于需求 ${arm.required.toFixed(0)}/min，按白抓单臂生成`
            : `单臂在所选上限内不足，自动升到集装级`;
        warnings.push(`${row.mainItem}:${item} ${detail}`);
    };

    /** 轴对齐折线 → 逐格带链；每条路径起点写物品标记（分析器据此确定带物品） */
    function layBeltPath(points, level, stub, marker = null) {
        const cells = fractionalLanes ? polyCellsFractional(points) : polyCells(points);
        pathInfo.set(beltPathSeq, {points, level, marker});
        const markerItemId = marker ? (itemIdByName.get(marker.item) || 0) : 0;
        cells.forEach((c, i) => {
            take(c.x, c.y, `belt path#${beltPathSeq}`);
            const b = {
                type: 'belt',
                itemId: BELT_ITEM_ID[level],
                beltLevel: level,
                x: c.x, y: c.y, z: 0, yaw: 0,
                outputObjKey: null,
                outputToSlot: 0,
                pathId: beltPathSeq,
                key: `belt:${beltPathSeq}:${i}`,
                stub: i === 0 && stub ? {...stub} : null,
                // 只写物品标记；parameters[1] 固定 0（分析器不读取标记代号）
                parameters: i === 0 && markerItemId ? [markerItemId, 0] : [],
            };
            if (i < cells.length - 1) {
                const n = cells[i + 1];
                b.yaw = beltYaw(n.x > c.x ? BELT_DIR.PLUS_X : n.x < c.x ? BELT_DIR.MINUS_X
                    : n.y > c.y ? BELT_DIR.PLUS_Y : BELT_DIR.MINUS_Y);
                b.outputObjKey = `belt:${beltPathSeq}:${i + 1}`;
                b.outputToSlot = DEFAULT_SLOTS.outputToSlot;
            } else if (cells.length > 1) {
                const p = cells[i - 1];
                b.yaw = beltYaw(c.x > p.x ? BELT_DIR.PLUS_X : c.x < p.x ? BELT_DIR.MINUS_X
                    : c.y > p.y ? BELT_DIR.PLUS_Y : BELT_DIR.MINUS_Y);
            }
            buildings.push(b);
            beltAt.set(`${c.x},${c.y}`, b);
            stats.belts += 1;
        });
        beltPathSeq += 1;
    }

    const machineKeyOf = (r, side, i) => side ? `m:${r}:${side}:${i}` : `m:${r}:${i}`;

    // 单排机器槽位精确端点（原生 slotPoses）：key `${r}:${i}:${slotIndex}` → {x,y}（格，分数）。
    // 精炼厂等"槽位不在机器缘格"的机型（yaw270 槽位在 ±0.88 格）依赖它，否则
    // checkInserterSlots 槽位修正 1.6+ 格超限 → GEN_E_INSERTER_GEOMETRY。
    // 无碰撞目录/无 slotPoses 时返回 null（调用方退回机器缘格旧端点）。
    const slotPointOf = new Map();
    const machineSlotPoint = (plan, row, i, slotIndex) => {
        const key = `${plan.row}:${i}:${slotIndex}`;
        const cached = slotPointOf.get(key);
        if (cached !== undefined) return cached;
        let value = null;
        const itemId = row.machineItemId;
        const modelIndex = ITEM_MODEL_INDEX[itemId] ?? 0;
        const model = densityCatalog.resolve(itemId, modelIndex);
        const pose = model?.geometry?.slotPoses?.[slotIndex];
        if (pose) {
            const mx = 1 + i * plan.spacing;
            const local = poseToLocal(
                {itemId, modelIndex, localOffset: {x: mx, y: plan.mY, z: 0}, yaw: plan.geo.yaw},
                pose,
            );
            value = {
                x: local.center[0] / BLUEPRINT_GRID_METERS,
                y: local.center[1] / BLUEPRINT_GRID_METERS,
            };
        }
        slotPointOf.set(key, value);
        return value;
    };

    /**
     * 单排行某条车道上、分拣器带端锚点（每台机器一个，分数 x）。
     * px 与 5c 的 inserter 端点 x 完全一致（槽位精确 x，退回机器缘格公式）。
     */
    const laneArmAnchors = (plan, lane) => {
        const xs = [];
        for (let i = 0; i < plan.count; i += 1) {
            const slotPt = machineSlotPoint(plan, rows[plan.row], i, lane.slotIndex);
            xs.push(slotPt ? slotPt.x : 1 + i * plan.spacing - Math.floor(plan.size.along / 2) + lane.k);
        }
        return xs;
    };

    /** 把锚点 x 升序插进同一 y 的水平段（仅分数车道时调用）。
     *  端点与相邻锚点 <0.3 格时并入锚点：极近的双带格会撞 0.2 m 合并桶，
     *  且 polyCellsFractional 的 minStep 去重会吞掉分拣器锚点。 */
    const horizontalWithAnchors = (x0, x1, y, anchors) => {
        const lo = Math.min(x0, x1);
        const hi = Math.max(x0, x1);
        const pts = anchors
            .filter((x) => x >= lo - 1e-9 && x <= hi + 1e-9)
            .sort((a, b) => a - b);
        let start = x0;
        let end = x1;
        if (pts.length > 0) {
            const forward = x1 >= x0;
            const first = forward ? pts[0] : pts[pts.length - 1];
            const last = forward ? pts[pts.length - 1] : pts[0];
            if (Math.abs(start - first) < 0.3) start = first;
            if (Math.abs(end - last) < 0.3) end = last;
        }
        const xs = [...new Set([start, end, ...pts])]
            .filter((x) => x >= Math.min(start, end) - 1e-9 && x <= Math.max(start, end) + 1e-9)
            .sort((a, b) => a - b);
        return xs.map((x) => ({x, y}));
    };
    // 带道锚点出现分数坐标（小数节距压缩，或槽位精确端点偏离旧整数公式）→
    // 全局改用分数车道生成器；纯整数布局保持原 polyCells 逐格路径，产物字节不变。
    const fractionalLanes = pitchCompressedRows > 0 || rowPlans.some((plan) => {
        if (plan.double) return false;
        const row = rows[plan.row];
        return [...plan.inLanes, ...plan.outLanes].some((lane) => {
            for (let i = 0; i < plan.count; i += 1) {
                const slotPt = machineSlotPoint(plan, row, i, lane.slotIndex);
                if (!slotPt) continue;
                const legacy = 1 + i * plan.spacing - Math.floor(plan.size.along / 2) + lane.k;
                if (Math.abs(slotPt.x - legacy) > 1e-9) return true;
            }
            return false;
        });
    });

    // 5a. 机器
    for (const r of rowOrderByY) {
        const plan = rowPlans[r];
        const row = rows[r];
        const machinePlan = rowMachinePlans.get(r);
        if (plan.double) {
            stats.doubleRows += 1;
            stats.pairedMachines += plan.count;
            for (const entry of machinePlan.machines) {
                for (let ox = -Math.floor(plan.size.along / 2); ox <= Math.floor(plan.size.along / 2); ox += 1) {
                    for (let oy = -plan.halfAcross; oy <= plan.halfAcross; oy += 1) {
                        take(entry.x + ox, entry.y + oy, `machine ${row.mainItem}#${entry.side}${entry.i}`);
                    }
                }
                buildings.push({
                    type: 'machine',
                    itemId: entry.spec.itemId ?? row.machineItemId,
                    x: entry.x, y: entry.y, z: 0,
                    yaw: entry.yaw,
                    recipeId: row.gameRecipeId,
                    productionIndex: row.productionIndex,
                    inputObjIdx: -1, outputObjIdx: -1,
                    inputToSlot: DEFAULT_SLOTS.inputToSlot,
                    key: machineKeyOf(r, entry.side, entry.i),
                });
                stats.machines += 1;
            }
            continue;
        }

        stats.singleRows += 1;
        for (let i = 0; i < plan.count; i += 1) {
            const mx = 1 + i * plan.spacing;
            for (let ox = -Math.floor(plan.size.along / 2); ox <= Math.floor(plan.size.along / 2); ox += 1) {
                for (let oy = -plan.halfAcross; oy <= plan.halfAcross; oy += 1) {
                    take(mx + ox, plan.mY + oy, `machine ${row.mainItem}#${i}`);
                }
            }
            buildings.push({
                type: 'machine',
                itemId: machinePlan.specs[i].itemId ?? row.machineItemId,
                x: mx, y: plan.mY, z: 0,
                yaw: plan.geo.yaw,
                recipeId: row.gameRecipeId,
                productionIndex: row.productionIndex,
                inputObjIdx: -1, outputObjIdx: -1,
                inputToSlot: DEFAULT_SLOTS.inputToSlot,
                key: machineKeyOf(r, null, i),
            });
            stats.machines += 1;
        }
    }

    // 5b. 带链（先于分拣器，供其引用带格）
    for (const r of rowOrderByY) {
        const plan = rowPlans[r];
        const row = rows[r];
        for (const lane of plan.outLanes) {
            const exit = eastCol.get(laneKey(r, 'out', lane.edgeIdx));
            if (lane.mode === 'link') {
                const cr = flow.edges[lane.edgeIdx].to.row;
                const cPlan = rowPlans[cr];
                const cLane = cPlan.inLanes.find(l => l.edgeIdx === lane.edgeIdx);
                if (cPlan.double && cLane?.mode === 'link') {
                    // 双排消费者的输入路径从生产者输出道起点一路铺到 U 形带回程，
                    // 这里不能再单独铺一条到西入口的旧链路。
                    continue;
                }
                const entry = westCol.get(laneKey(cr, 'in', lane.edgeIdx));
                const trackY = -1 - trackIdxOf.get(laneKey(cr, 'in', lane.edgeIdx));
                const producerRun = fractionalLanes && !plan.double
                    ? horizontalWithAnchors(plan.outputStartX, exit, lane.y, laneArmAnchors(plan, lane))
                    : [{x: plan.outputStartX, y: lane.y}, {x: exit, y: lane.y}];
                const consumerRun = fractionalLanes
                    ? horizontalWithAnchors(entry, cPlan.laneEnd, cLane.y, laneArmAnchors(cPlan, cLane))
                    : [{x: entry, y: cLane.y}, {x: cPlan.laneEnd, y: cLane.y}];
                layBeltPath([
                    ...producerRun,
                    {x: exit, y: trackY},
                    {x: entry, y: trackY},
                    ...consumerRun,
                ], lane.level, null, {item: lane.item});
                stats.links += 1;
            } else {
                // leftover stub：道东行出块即止（带头 = 首格）
                const outRun = fractionalLanes && !plan.double
                    ? horizontalWithAnchors(plan.outputStartX, exit, lane.y, laneArmAnchors(plan, lane))
                    : [{x: plan.outputStartX, y: lane.y}, {x: exit, y: lane.y}];
                layBeltPath(outRun, lane.level, {item: lane.item, rate: lane.rate, side: 'out'}, {item: lane.item});
                stats.stubs.push({kind: 'out', item: lane.item, rate: lane.rate});
            }
        }

        if (plan.double) {
            for (const lane of plan.inLanes) {
                const uPath = [
                    {x: plan.laneEnd, y: lane.lowerY},
                    {x: 0, y: lane.lowerY},
                    {x: lane.uCol, y: lane.lowerY},
                    {x: lane.uCol, y: lane.upperY},
                    {x: plan.laneEnd, y: lane.upperY},
                ];
                if (lane.mode === 'link') {
                    const edge = flow.edges[lane.edgeIdx];
                    const producerRow = edge.from.row;
                    const producerPlan = rowPlans[producerRow];
                    const producerLane = producerPlan.outLanes.find(l => l.edgeIdx === lane.edgeIdx);
                    const exit = eastCol.get(laneKey(producerRow, 'out', lane.edgeIdx));
                    const trackIdx = trackIdxOf.get(laneKey(r, 'in', lane.edgeIdx));
                    const feedCol = feedColOf.get(laneKey(r, 'in', lane.edgeIdx));
                    if (!producerLane || exit === undefined || trackIdx === undefined || feedCol === undefined) {
                        throw new Error(`内部双排 link 输入缺少走廊列：${row.mainItem}:${lane.item}`);
                    }
                    const trackY = -1 - trackIdx;
                    const producerRun = fractionalLanes && !producerPlan.double
                        ? horizontalWithAnchors(producerPlan.outputStartX, exit, producerLane.y,
                            laneArmAnchors(producerPlan, producerLane))
                        : [{x: producerPlan.outputStartX, y: producerLane.y}, {x: exit, y: producerLane.y}];
                    layBeltPath([
                        ...producerRun,
                        {x: exit, y: trackY},
                        {x: feedCol, y: trackY},
                        {x: feedCol, y: lane.lowerY},
                        ...uPath,
                    ], lane.level, null, {item: lane.item});
                    stats.links += 1;
                } else {
                    layBeltPath(uPath, lane.level, {item: lane.item, rate: lane.rate, side: 'in'},
                        {item: lane.item});
                    stats.stubs.push({kind: 'in', item: lane.item, rate: lane.rate});
                }
            }
            continue;
        }

        for (const lane of plan.inLanes) {
            if (lane.mode !== 'source') continue;
            const entry = westCol.get(laneKey(r, 'in', lane.edgeIdx));
            // source stub：带头 = 道西端第一格
            const inRun = fractionalLanes
                ? [{x: entry, y: lane.y}, ...horizontalWithAnchors(entry, plan.laneEnd, lane.y, laneArmAnchors(plan, lane)).filter((p) => p.x > entry + 1e-9)]
                : [{x: entry, y: lane.y}, {x: plan.laneEnd, y: lane.y}];
            layBeltPath(inRun, lane.level, {item: lane.item, rate: lane.rate, side: 'in'}, {item: lane.item});
            stats.stubs.push({kind: 'in', item: lane.item, rate: lane.rate});
        }
    }

    // 5c. 分拣器（端点与带格/机器格共格，不占格）
    for (const r of rowOrderByY) {
        const plan = rowPlans[r];
        const row = rows[r];
        const slots = plan.geo.slots;
        const multiOutput = Object.keys(row.outputs).length > 1;
        const machinePlan = rowMachinePlans.get(r);
        const requireBelt = (px, y, lane, side, machineLabel) => {
            const cell = beltAt.get(`${px},${y}`);
            if (!cell) {
                throw new Error(
                    `内部带格缺失 @(${px},${y})：${row.mainItem}:${lane.item} ${side} 机器${machineLabel}`);
            }
            return cell;
        };

        if (plan.double) {
            for (const entry of machinePlan.machines) {
                const machineKey = machineKeyOf(r, entry.side, entry.i);
                const lower = entry.side === 'lower';
                for (const [k, lane] of plan.inLanes.entries()) {
                    const dist = k + 1;
                    const share = lane.rate * entry.weight;
                    const arm = planSingleInserterArm(share, dist, inserterLv);
                    noteInserterEscalation(row, lane.item, arm);
                    if (!arm.level) continue;
                    const px = entry.x + lane.armOffset;
                    const baseY = lower ? lane.lowerY : lane.upperY;
                    const headY = lower ? plan.mY - plan.halfAcross : plan.mYUpper + plan.halfAcross;
                    const beltCell = requireBelt(px, baseY, lane, entry.side, entry.i);
                    buildings.push({
                        type: 'inserter',
                        itemId: INSERTER_ITEM_ID[arm.level],
                        x: px, y: baseY, z: 0,
                        x2: px, y2: headY,
                        yaw: 0, yaw2: 0,
                        inputObjKey: beltCell ? beltCell.key : null,
                        outputObjKey: machineKey,
                        inputFromSlot: DEFAULT_SLOTS.inserterInputFromSlot,
                        outputToSlot: inserterSlotForOffset(slots, 'input', lane.armOffset, entry.mirrored),
                        parameters: [dist],
                        filterId: 0,
                    });
                    stats.inserters += 1;
                }
                for (const lane of plan.outLanes) {
                    const dist = lower ? lane.lowerDist : lane.upperDist;
                    const share = lane.rate * entry.weight;
                    const arm = planSingleInserterArm(share, dist, inserterLv);
                    noteInserterEscalation(row, lane.item, arm);
                    if (!arm.level) continue;
                    const offset = lower ? lane.lowerOffset : lane.upperOffset;
                    const px = entry.x + offset;
                    const headY = lower ? plan.mY + plan.halfAcross : plan.mYUpper - plan.halfAcross;
                    const beltCell = requireBelt(px, lane.y, lane, `${entry.side}-out`, entry.i);
                    buildings.push({
                        type: 'inserter',
                        itemId: INSERTER_ITEM_ID[arm.level],
                        x: px, y: lane.y, z: 0,
                        x2: px, y2: headY,
                        yaw: 0, yaw2: 0,
                        inputObjKey: machineKey,
                        outputObjKey: beltCell ? beltCell.key : null,
                        inputFromSlot: inserterSlotForOffset(slots, 'output', offset, entry.mirrored),
                        outputToSlot: DEFAULT_SLOTS.inserterOutputToSlot,
                        parameters: [dist],
                        filterId: multiOutput ? (itemIdByName.get(lane.item) || 0) : 0,
                    });
                    stats.inserters += 1;
                }
            }
            continue;
        }

        for (const [k, lane] of plan.inLanes.entries()) {
            for (let i = 0; i < plan.count; i += 1) {
                const mx = 1 + i * plan.spacing;
                const share = lane.rate * (machinePlan.weights[i] ?? 1 / plan.count);
                const slotIndex = lane.slotIndex ?? slots[k] ?? slots[0];
                const slotPt = machineSlotPoint(plan, row, i, slotIndex);
                const px = slotPt ? slotPt.x : mx - Math.floor(plan.size.along / 2) + k;
                const headY = slotPt ? slotPt.y : plan.mY - plan.halfAcross; // 机器南缘格
                // 跨度按带格到槽位的实际距离取整（上限 3），容量按该跨度选型
                const dist = slotPt
                    ? Math.min(3, Math.max(1, Math.ceil(Math.abs(lane.y - slotPt.y) - 1e-9)))
                    : lane.dist;
                const arm = planSingleInserterArm(share, dist, inserterLv);
                noteInserterEscalation(row, lane.item, arm);
                if (!arm.level) continue;
                const beltCell = requireBelt(px, lane.y, lane, 'single-in', i);
                buildings.push({
                    type: 'inserter',
                    itemId: INSERTER_ITEM_ID[arm.level],
                    x: px, y: lane.y, z: 0,
                    x2: px, y2: headY,
                    yaw: 0, yaw2: 0,
                    inputObjKey: beltCell ? beltCell.key : null,
                    outputObjKey: machineKeyOf(r, null, i),
                    inputFromSlot: DEFAULT_SLOTS.inserterInputFromSlot,
                    outputToSlot: slotIndex,
                    parameters: [dist],
                    filterId: 0,
                });
                stats.inserters += 1;
            }
        }
        for (const [k, lane] of plan.outLanes.entries()) {
            for (let i = 0; i < plan.count; i += 1) {
                const mx = 1 + i * plan.spacing;
                const share = lane.rate * (machinePlan.weights[i] ?? 1 / plan.count);
                const slotIndex = lane.slotIndex ?? slots[3 + k] ?? slots[0];
                const slotPt = machineSlotPoint(plan, row, i, slotIndex);
                const px = slotPt ? slotPt.x : mx - Math.floor(plan.size.along / 2) + k;
                const headY = slotPt ? slotPt.y : plan.mY + plan.halfAcross; // 机器北缘格
                const dist = slotPt
                    ? Math.min(3, Math.max(1, Math.ceil(Math.abs(lane.y - slotPt.y) - 1e-9)))
                    : lane.dist;
                const arm = planSingleInserterArm(share, dist, inserterLv);
                noteInserterEscalation(row, lane.item, arm);
                if (!arm.level) continue;
                const beltCell = requireBelt(px, lane.y, lane, 'single-out', i);
                buildings.push({
                    type: 'inserter',
                    itemId: INSERTER_ITEM_ID[arm.level],
                    x: px, y: lane.y, z: 0,
                    x2: px, y2: headY,
                    yaw: 0, yaw2: 0,
                    inputObjKey: machineKeyOf(r, null, i),
                    outputObjKey: beltCell ? beltCell.key : null,
                    inputFromSlot: slotIndex,
                    outputToSlot: DEFAULT_SLOTS.inserterOutputToSlot,
                    parameters: [dist],
                    filterId: multiOutput ? (itemIdByName.get(lane.item) || 0) : 0,
                });
                stats.inserters += 1;
            }
        }
    }

    // 5d. 电杆不在行布局阶段生成；由 generate.js 的最终电力最小覆盖阶段统一处理。

    // ---- 6. 接线（key → 下标）----
    const keyToIdx = new Map();
    buildings.forEach((b, i) => {
        if (b.key) keyToIdx.set(b.key, i);
    });
    for (const b of buildings) {
        if (b.inputObjKey !== undefined) {
            b.inputObjIdx = b.inputObjKey ? (keyToIdx.get(b.inputObjKey) ?? -1) : -1;
            delete b.inputObjKey;
        }
        if (b.outputObjKey !== undefined) {
            b.outputObjIdx = b.outputObjKey ? (keyToIdx.get(b.outputObjKey) ?? -1) : -1;
            delete b.outputObjKey;
        }
    }

    // ---- 7. 平移到 min=(0,0) ----
    let minX = Infinity, minY = Infinity, boundX = -Infinity, boundY = -Infinity;
    for (const b of buildings) {
        minX = Math.min(minX, b.x);
        minY = Math.min(minY, b.y);
        boundX = Math.max(boundX, b.x);
        boundY = Math.max(boundY, b.y);
        if (b.type === 'inserter') {
            minX = Math.min(minX, b.x2);
            minY = Math.min(minY, b.y2);
            boundX = Math.max(boundX, b.x2);
            boundY = Math.max(boundY, b.y2);
        }
    }
    for (const b of buildings) {
        b.x -= minX;
        b.y -= minY;
        if (b.type === 'inserter') {
            b.x2 -= minX;
            b.y2 -= minY;
        }
    }

    return {ok: true, buildings, width: boundX - minX + 1, height: boundY - minY + 1, stats, warnings};
}

/** 轴对齐折线 → 逐格坐标（拐角格共用，不重复） */
function polyCells(points) {
    const cells = [];
    for (let i = 0; i < points.length - 1; i += 1) {
        const a = points[i];
        const b = points[i + 1];
        const dx = Math.sign(b.x - a.x);
        const dy = Math.sign(b.y - a.y);
        if (dx !== 0 && dy !== 0) throw new Error('折线必须轴对齐');
        const steps = Math.abs(b.x - a.x) + Math.abs(b.y - a.y);
        for (let s = 0; s < steps; s += 1) cells.push({x: a.x + dx * s, y: a.y + dy * s});
    }
    cells.push({...points[points.length - 1]});
    return cells;
}

/**
 * 轴对齐折线 → 带格坐标（允许分数坐标；小数节距车道用）。
 * 与 polyCells 的差异：
 *  - 段内按 maxStep 格均匀下采样。原生带段限制是相邻带节点距离平方 ≤ 5.3 m²
 *    （≈2.30 m ≈ 1.83 格），取 1.75 格留余量；段端点（含分拣器锚点）必保留；
 *  - 相邻格距 < minStep（0.3 格 ≈ 0.38 m）时丢弃后者，避免撞 0.2 m 合并桶。
 */
function polyCellsFractional(points, {maxStep = 1.75, minStep = 0.3} = {}) {
    const cells = [];
    const push = (x, y) => {
        const previous = cells[cells.length - 1];
        if (previous) {
            const gap = Math.abs(x - previous.x) + Math.abs(y - previous.y);
            if (gap < minStep) return;
        }
        cells.push({x, y});
    };
    for (let i = 0; i < points.length - 1; i += 1) {
        const a = points[i];
        const b = points[i + 1];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        if (Math.abs(dx) > 1e-9 && Math.abs(dy) > 1e-9) throw new Error('折线必须轴对齐');
        const integral = Number.isInteger(a.x) && Number.isInteger(b.x)
            && Number.isInteger(a.y) && Number.isInteger(b.y);
        if (integral) {
            // 纯整数段：逐格（与 polyCells 一致，双排/走廊路径字节不变）
            const sx = Math.sign(dx);
            const sy = Math.sign(dy);
            const steps = Math.abs(dx) + Math.abs(dy);
            for (let s = 0; s < steps; s += 1) push(a.x + sx * s, a.y + sy * s);
            continue;
        }
        const length = Math.abs(dx) + Math.abs(dy);
        const steps = Math.max(1, Math.ceil(length / maxStep - 1e-9));
        for (let s = 0; s < steps; s += 1) {
            push(a.x + dx * (s / steps), a.y + dy * (s / steps));
        }
    }
    const last = points[points.length - 1];
    if (last) {
        const previous = cells[cells.length - 1];
        if (!previous || Math.abs(last.x - previous.x) + Math.abs(last.y - previous.y) >= 1e-9) {
            cells.push({x: last.x, y: last.y});
        }
    }
    return cells;
}
