/**
 * 行装配与布线（M2 ⑤⑥⑦）：机器行 → 块内建筑布置 + 行间传送带。
 *
 * 布局拓扑（v1，docs/蓝图生成与布局.md §4.4）：
 *  - 机器行沿 X（经向）排布，行按流图拓扑序（rowOrder）沿 Y（纬向）自下而上堆叠；
 *  - 每行的输入带道在机器南侧、输出道在北侧，每条流边独占一条道（单道，并行带后置），
 *    道的带级按流量自动升级（升级带口径；>1800/min 报错）；
 *  - 行间连接：link 中间段走 3D 直角 A*（layout/route/astar.js，多层抬高跨带）；
 *    旧“东出→南下走廊轨→西行→北上”走廊保留为兜底；同一生产行同一物品的共享 link
 *    与研究站配对行 link 保持旧走廊/降级（静态带流按 run 分配约束）；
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
    MACHINE_SIZE, ROW_GEOMETRY, rowSpacing, MACHINE_KIND,
    beltCapacityPerMinute, BELT_ITEM_ID,
    inserterSlotForOffset, INSERTER_ITEM_ID, MAX_LANES_PER_SIDE,
    BELT_DIR, beltYaw, DEFAULT_SLOTS, EXTERNAL_INPUT_SIGNAL,
    BELT_LEVELS_ALL, INSERTER_LEVELS_ALL, normalizeAllowedLevels,
} from './geometry.js';
import {DEFAULT_SAFETY, normalizeSafety, planGeneratorInserterArm, sizingKey} from '../inserter-sizing.js';
import {arrangeMachineLevels, allocateMachineUnits} from './machine-levels.js';
import {selectDensityPlan, machineRowExtentMeters} from './density/index.js';
import {ITEM_MODEL_INDEX} from '../preview/catalog.js';
import {getDefaultColliderCatalog} from '../analysis/collision/catalog.js';
import {poseToLocal} from '../analysis/collision/frame.js';
import {BLUEPRINT_GRID_METERS} from '../analysis/coordinates.js';
import {findOrthogonalPath} from './route/astar.js';

export {arrangeMachineLevels, allocateMachineUnits};

const ERROR = (code, message) => ({ok: false, code, message});
const fmt = n => Math.round(n * 100) / 100;

/** 流量 → 允许等级中最低够用带级；都不够返回 null */
function beltLevelForRate(rate, allowedLevels) {
    for (const level of allowedLevels) {
        if (rate <= beltCapacityPerMinute(level) + 1e-9) return level;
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
 * @param {Object} opts {beltLevels?: number[], inserterLevels?: number[], beltLv?, inserterLv?,
 *        itemIdByName?: Map<string,number>,
 *        density?: {doubleRow?: boolean, doubleRowLink?: boolean},
 *        minEastWestMeters?: number 碰撞口径的最小东西格距（档内最窄/逐行块内最小）；
 *        行内机器中心距按“碰撞盒沿行宽度 / 最小格距”抬到整数格，保证高纬不重叠}
 * @returns {{ok:true, buildings:Array, width:number, height:number, stats:Object, warnings:string[]}
 *          | {ok:false, code:string, message:string}}
 *   building: {type:'machine'|'belt'|'inserter', itemId, x, y, z, yaw, ...连接与槽位,
 *              x2/y2/yaw2(分拣器), beltLevel, stub?, productionIndex?(机器)}
 */
export function layoutRows(rows, flow, {
    beltLevels, inserterLevels, beltLv, inserterLv,
    itemIdByName = new Map(), density = {},
    minEastWestMeters, safety = DEFAULT_SAFETY, inserterCache = null,
    v2Placements = null,
}) {
    if (!rows.length) return ERROR('GEN_E_EMPTY', '没有可布局的产线');
    // v2 列打包模式：v2Placements 提供 row → {x0, y0} 行原点；行几何改为相对原点展开。
    const v2Mode = v2Placements instanceof Map && v2Placements.size > 0;
    // 兼容旧调用：beltLv 过去不参与选级（按流量自动），inserterLv 是上限。
    const allowedBelts = beltLevels !== undefined
        ? normalizeAllowedLevels(beltLevels, 1, 3)
        : BELT_LEVELS_ALL;
    if (allowedBelts.length === 0) return ERROR('GEN_E_BELT_LV', '至少选择一种允许带级');
    if (beltLevels === undefined && ![1, 2, 3].includes(beltLv)) {
        return ERROR('GEN_E_BELT_LV', `传送带等级 ${beltLv} 无效`);
    }
    const allowedInserters = inserterLevels !== undefined
        ? normalizeAllowedLevels(inserterLevels, 1, 4)
        : ([1, 2, 3, 4].includes(inserterLv) ? INSERTER_LEVELS_ALL.slice(0, inserterLv) : []);
    if (allowedInserters.length === 0) {
        return ERROR('GEN_E_INSERTER_LV', inserterLevels !== undefined
            ? '至少选择一种允许分拣器'
            : `分拣器等级 ${inserterLv} 无效`);
    }
    const minEW = Number.isFinite(minEastWestMeters) && minEastWestMeters > 0
        ? minEastWestMeters
        : BLUEPRINT_GRID_METERS;
    const safetyValue = normalizeSafety(safety);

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

    // ---- 1b. 同物品 lane 合并（用户口径：道按"物品种类"分配，两侧各 3 条）----
    // 同一生产行同一物品的 multiple link 边共享一条输出道（rate=Σ，带级按总量选），
    // 消费者经带↔带转送分拣器从共享道取料；同一消费行的同一物品多个生产者
    // 共享一条输入道，多余生产者链并入道头（并带槽位 2/3）。
    // 源/汇 stub（source/leftover）与循环拆边不合并。
    const mergeEdgesByItem = (edges) => {
        const linkGroups = new Map();
        const passthrough = [];
        for (const entry of edges) {
            if (entry.mode !== 'link') {
                passthrough.push(entry);
                continue;
            }
            if (!linkGroups.has(entry.item)) {
                linkGroups.set(entry.item, {item: entry.item, rate: 0, edges: [], mode: 'link'});
            }
            const group = linkGroups.get(entry.item);
            group.rate += entry.rate;
            group.edges.push(entry.edgeIdx);
        }
        const merged = [];
        for (const group of linkGroups.values()) {
            // 组内按 rate 降序：首边（最大消费者/生产者）走直连链。
            group.edges.sort((a, b) => {
                const ra = edges.find((e) => e.edgeIdx === a)?.rate ?? 0;
                const rb = edges.find((e) => e.edgeIdx === b)?.rate ?? 0;
                return rb - ra;
            });
            group.edgeIdx = group.edges[0];
            group.merged = group.edges.length > 1;
            merged.push(group);
        }
        return [...merged, ...passthrough];
    };
    for (let r = 0; r < rows.length; r += 1) {
        westEdges[r] = mergeEdgesByItem(westEdges[r]);
        eastEdges[r] = mergeEdgesByItem(eastEdges[r]);
    }
    const laneEdgesOf = (lane) => lane.edges ?? [lane.edgeIdx];
    const laneEdgeIndexOf = (lane, edgeIdx) => laneEdgesOf(lane).indexOf(edgeIdx);
    // 研究站配对行的输入道是分数 y 的专用总线，并带/转送几何不适用：恢复成逐边道。
    const expandMergedEdges = (edges) => edges.flatMap((entry) => (
        entry.edges && entry.edges.length > 1
            ? entry.edges.map((edgeIdx) => ({
                edgeIdx, item: entry.item, rate: flow.edges[edgeIdx].rate, mode: entry.mode,
            }))
            : [entry]
    ));
    for (let r = 0; r < rows.length; r += 1) {
        if (!rows[r].labSpecial) continue;
        westEdges[r] = expandMergedEdges(westEdges[r]);
        eastEdges[r] = expandMergedEdges(eastEdges[r]);
    }

    // ---- 2. 行内几何规划（单排基础 → 尝试密度模块）----
    const densityCatalog = getDefaultColliderCatalog();
    const rowPlans = [];
    /**
     * 输入道排序：流量降序；同流量时生产者行越靠上（y 越大）→ 出口列越靠东，
     * 该道应取更深的西入口（k=0），否则走廊单调性失败会被降级成 stub。
     */
    const sortInLanes = (lanes) => [...lanes].sort((a, b) => {
        const rateDiff = b.rate - a.rate;
        if (Math.abs(rateDiff) > 1e-9) return rateDiff;
        const producerY = (edgeIdx) => {
            const fromRow = flow.edges[edgeIdx]?.from?.row;
            return rowPlans[fromRow]?.yMin ?? -Infinity;
        };
        return producerY(b.edgeIdx) - producerY(a.edgeIdx);
    });
    let pitchCompressedRows = 0;
    let pitchMinSpacing = Number.POSITIVE_INFINITY;
    let cursorY = 0;
    for (const r of flow.rowOrder) {
        const row = rows[r];
        const geo = ROW_GEOMETRY[row.kind];
        const size = MACHINE_SIZE[row.kind];
        // v2：行原点来自列打包；v1：x0=0、baseY=全局 cursorY 堆叠。
        const place = v2Mode ? v2Placements.get(r) : null;
        const x0 = place ? place.x0 : 0;
        const baseY = place ? place.y0 : cursorY;
        const nominalAcross = size.across % 2 === 0 ? size.across + 1 : size.across; // 偶占格按奇数名义（整数中心）
        const nIn = westEdges[r].length;
        const nOut = eastEdges[r].length;
        if (row.count < 1) return ERROR('GEN_E_COUNT', `${row.mainItem}:机器行台数为 0`);
        const halfAcross = Math.floor(nominalAcross / 2);
        // 行内中心距必须同时满足模板间距和“碰撞盒沿行宽度 / 该口径最小格距”。
        // 未勾选时 minEW = 档内最窄（最靠极行）；勾选时由 generate 传入块内最小实际格距。
        // 研究站 5.6 m 碰撞盒在 5 格间距下高纬会重叠，这里按实际格距抬到 6/7/... 格。
        const colliderExtent = machineRowExtentMeters(
            densityCatalog, row.machineItemId, ITEM_MODEL_INDEX[row.machineItemId] ?? 0, geo.yaw,
        );
        const collisionSpacing = Number.isFinite(colliderExtent)
            ? Math.ceil((colliderExtent + 0.2) / minEW)
            : 0;
        const spacing = Math.max(rowSpacing(row.kind), collisionSpacing);
        const specs = machineSpecsOf(row);
        const installedCapacity = Number.isFinite(row.installedCapacity)
            ? row.installedCapacity
            : specs.reduce((sum, spec) => sum + spec.capacity, 0);
        const actualUnits = Number.isFinite(row.actualUnits) ? row.actualUnits : row.count;
        const baseRatio = installedCapacity > 0 ? Math.min(1, actualUnits / installedCapacity) : 1;

        // >2 输入的研究站走专用单排配对布局（3~6 输入、1 产物）。
        if (row.labSpecial) {
            if (nIn < 3 || nIn > 6 || nOut !== 1 || Object.keys(row.outputs || {}).length !== 1) {
                return ERROR('GEN_E_LAB_PORTS',
                    `${row.mainItem}:研究站特殊布局需要 3~6 输入且恰好 1 产物（当前 ${nIn} 入 / ${nOut} 出）`);
            }
            const pairSpacing = Math.max(6, spacing);
            const sideReach = pairSpacing / 2 - 1.83;
            if (sideReach > 3 + 1e-9) {
                return ERROR('GEN_E_LAB_PAIR_SPACING',
                    `${row.mainItem}:研究站配对间距 ${pairSpacing} 格时侧口到共享出口 ${sideReach.toFixed(2)} 格超过分拣器跨度 3；请降低档位或减少单栈层数`);
            }
            const mY = baseY + 6;
            const busY = mY - 5.5;
            const laneEnd = x0 + (row.count - 1) * pairSpacing + 1 + Math.floor(size.along / 2);
            const sortedIn = sortInLanes(westEdges[r]);
            const inLanes = [];
            const maxCapacity = beltCapacityPerMinute(allowedBelts[allowedBelts.length - 1]);
            for (let k = 0; k < sortedIn.length; k += 1) {
                const south = k < 3;
                const j = south ? k : k - 3;
                const y = south ? mY - 2.75 - 0.75 * j : mY + 2.75 + 0.75 * j;
                const slotIndex = south ? [6, 7, 8][j] : [2, 1, 0][j];
                const slotY = south ? mY - 1.83 : mY + 1.83;
                const level = beltLevelForRate(sortedIn[k].rate, allowedBelts);
                if (level === null) {
                    return ERROR('GEN_E_BELT_OVERFLOW',
                        `${row.mainItem} 的 ${sortedIn[k].item} 流量 ${fmt(sortedIn[k].rate)}/min 超过允许带级上限 ${fmt(maxCapacity)}/min，请放宽带级或拆分产线`);
                }
                inLanes.push({
                    ...sortedIn[k], k, y, level, slotIndex, entrySide: 'west',
                    dist: Math.min(3, Math.max(1, Math.round(Math.abs(y - slotY)))),
                });
            }
            const outEdge = [...eastEdges[r]].sort((a, b) => b.rate - a.rate)[0];
            if (!outEdge) return ERROR('GEN_E_LAB_PORTS', `${row.mainItem}:研究站特殊布局缺少产物道`);
            const outLevel = beltLevelForRate(outEdge.rate, allowedBelts);
            if (outLevel === null) {
                return ERROR('GEN_E_BELT_OVERFLOW',
                    `${row.mainItem} 的 ${outEdge.item} 流量 ${fmt(outEdge.rate)}/min 超过允许带级上限 ${fmt(maxCapacity)}/min，请放宽带级或拆分产线`);
            }
            const outLanes = [{...outEdge, k: 0, y: busY, level: outLevel, slotIndex: null}];
            const labPairs = [];
            for (let i = 0; i < row.count; i += 2) {
                const leftX = x0 + 1 + i * pairSpacing;
                const right = i + 1 < row.count ? i + 1 : null;
                const xMid = right !== null ? leftX + pairSpacing / 2 : leftX + pairSpacing / 2;
                labPairs.push({left: i, right, xMid});
            }
            const plan = {
                row: r, geo, size, nominalAcross, halfAcross, spacing: pairSpacing, count: row.count,
                rowSpan: (row.count - 1) * pairSpacing + size.along,
                laneEnd, mY,
                outputStartX: labPairs[0]?.xMid ?? 0,
                yMin: baseY, yMax: baseY + 11,
                inLanes, outLanes,
                specs, installedCapacity, actualUnits, baseRatio,
                double: null, labPair: true, labPairs, labBusY: busY,
                x0,
            };
            rowPlans[r] = plan;
            if (!v2Mode) cursorY = plan.yMax + 2;
            continue;
        }

        if (nIn > MAX_LANES_PER_SIDE || nOut > MAX_LANES_PER_SIDE) {
            return ERROR('GEN_E_LANES',
                `${row.mainItem}:单侧带道数 ${Math.max(nIn, nOut)} 超过 3（分拣器可达限制），请拆分产线`);
        }
        const mY = baseY + nIn + halfAcross + 1;
        const rowSpan = (row.count - 1) * spacing + size.along;
        const laneEnd = x0 + (row.count - 1) * spacing + 1 + Math.floor(size.along / 2); // 末台最外端口
        // 道按流量降序取 k（流量最大者离机器最近）；k 升序 = 离机器渐远
        const sortedIn = sortInLanes(westEdges[r]);
        const sortedOut = [...eastEdges[r]].sort((a, b) => b.rate - a.rate);
        const makeLane = (e, k, y, slotIndex) => {
            const level = beltLevelForRate(e.rate, allowedBelts);
            if (level === null) {
                const maxCapacity = beltCapacityPerMinute(allowedBelts[allowedBelts.length - 1]);
                return ERROR('GEN_E_BELT_OVERFLOW',
                    `${row.mainItem} 的 ${e.item} 流量 ${fmt(e.rate)}/min 超过允许带级上限 ${fmt(maxCapacity)}/min，请放宽带级或拆分产线（并行带为后续版本）`);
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
        const plan = {
            row: r, geo, size, nominalAcross, halfAcross, spacing, count: row.count,
            rowSpan, laneEnd, mY,
            outputStartX: x0 + Math.min(0, 1 - Math.floor(size.along / 2)),
            yMin: nIn > 0 ? mY - halfAcross - nIn : mY - halfAcross - 1,
            yMax: nOut > 0 ? mY + halfAcross + nOut : mY + halfAcross + 1,
            inLanes, outLanes,
            specs, installedCapacity, actualUnits, baseRatio,
            double: null,
            x0,
        };

        // 密度模块：满足双排条件就把行计划替换为上下两排；否则按模块开关压缩单排节距。
        // v2 列打包自带占地优化，双排模板关闭（其 U 形几何假设整块坐标系）。
        const densityPlan = selectDensityPlan(row, plan, {
            specs, actualUnits,
            density: v2Mode ? {...density, doubleRow: false, doubleRowLink: false} : density,
            catalog: densityCatalog,
            getItemId: (r) => r.machineItemId,
            getModelIndex: (r) => ITEM_MODEL_INDEX[r.machineItemId] ?? 0,
        });
        if (densityPlan) {
            plan.double = densityPlan;
            plan.rowSpan = densityPlan.rowSpan;
            plan.laneEnd = x0 + densityPlan.laneEnd;
            // densityPlan 的 y 值派生自绝对 plan.mY/道 y，已含行原点。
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
        if (!v2Mode) cursorY = plan.yMax + 2; // 行间 1 格空隙（最终电力布杆/走廊空间）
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
    // v1：西列/东列为全局走廊列（负值区/块东外侧），无交叉由列序单调性保证；
    // v2：端口贴各自行块边缘——西端口 = x0−1−k、东端口 = laneEnd+1+k，列间由 A* 自由布线。
    const westCol = new Map();  // laneKey → 端口 x
    const eastCol = new Map();
    const laneKey = (r, dir, edgeIdx) => `${r}:${dir}:${edgeIdx}`;
    const doubleInputWidth = Math.max(0, ...rowPlans.map((plan) =>
        plan.double ? plan.inLanes.length + (plan.double.uExtra || 0) : 0));
    let westCounter = Math.max(2, doubleInputWidth + 1);
    let eastCounter = 1;
    const rowOrderByY = [...flow.rowOrder].sort((a, b) => rowPlans[a].yMin - rowPlans[b].yMin);
    for (const r of rowOrderByY) {
        const plan = rowPlans[r];
        if (v2Mode) {
            for (const lane of plan.inLanes) {
                westCol.set(laneKey(r, 'in', lane.edgeIdx), plan.x0 - 1 - lane.k);
            }
            for (const lane of plan.outLanes) {
                eastCol.set(laneKey(r, 'out', lane.edgeIdx), plan.laneEnd + 1 + lane.k);
            }
            continue;
        }
        const nIn = plan.inLanes.length;
        for (const lane of [...plan.inLanes].sort((a, b) => a.k - b.k)) {
            westCol.set(laneKey(r, 'in', lane.edgeIdx), -(westCounter + (nIn - 1 - lane.k)));
        }
        westCounter += nIn;
        for (const lane of [...plan.outLanes].sort((a, b) => a.k - b.k)) {
            eastCol.set(laneKey(r, 'out', lane.edgeIdx), maxX + eastCounter);
            eastCounter += 1;
        }
    }
    const maxEastCol = v2Mode
        ? Math.max(...eastCol.values())
        : maxX + eastCounter - 1;

    // ---- 4. 走廊轨道深度（仅连接边；y=−1−idx，西列越小越深）----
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
    // A* 规划阶段填充：无法布线、最终降级成带端 stub 的 edge。
    const stubEdges = new Set();

    // ---- 5. 建筑布置 ----
    const buildings = [];
    const occupied = new Map(); // "x,y" → 占用者描述（诊断用）
    const elevatedAt = new Map(); // "x,y,zLevel" → 抬高带占用（zLevel = round(z*2)）
    const pathInfo = new Map();
    const describePath = (label) => {
        const match = /^belt path#(\d+)$/.exec(label || '');
        if (!match) return label;
        const info = pathInfo.get(Number(match[1]));
        if (!info) return label;
        const context = info.context ? `${info.context} ` : '';
        return `${context}${info.marker?.item || '?'} L${info.level}`;
    };
    const take = (x, y, what) => {
        const key = `${x},${y}`;
        if (occupied.has(key)) {
            throw new Error(`内部布局碰撞: ${describePath(what)} 与 ${describePath(occupied.get(key))}`);
        }
        occupied.set(key, what);
    };
    const beltAt = new Map(); // "x,y" → belt building（分拣器端点引用）
    let beltPathSeq = 0;
    const warnings = [];
    const escalationKeys = new Set();
    const stats = {
        machines: 0, belts: 0, inserters: 0, poles: 0, links: 0,
        degraded: stubEdges.size, stubs: [],
        doubleRows: 0, singleRows: 0, pairedMachines: 0, inserterEscalations: 0,
        pitchCompressedRows, pitchMinSpacing: Number.isFinite(pitchMinSpacing) ? pitchMinSpacing : null,
        beltLevelCounts: {1: 0, 2: 0, 3: 0},
        inserterLevelCounts: {1: 0, 2: 0, 3: 0, 4: 0},
        labStacks: 0, labLayers: 0, labMaxLayers: 0,
    };

    /** 单臂自动突破提示：同一产线同一物料只提示一次。 */
    const noteInserterEscalation = (row, item, arm) => {
        if (!arm.escalated) return;
        stats.inserterEscalations += 1;
        const key = `${row.mainItem}:${item}`;
        if (escalationKeys.has(key)) return;
        escalationKeys.add(key);
        const detail = arm.overCapacity
            ? `模型运力 ${arm.capacity.toFixed(0)}/min 仍低于需求 ${(arm.requiredSafe ?? arm.required).toFixed(0)}/min，按白抓单臂生成`
            : `单臂在所选上限内不足，自动升到集装级`;
        warnings.push(`${row.mainItem}:${item} ${detail}`);
    };

    const countInserter = (level) => {
        stats.inserters += 1;
        stats.inserterLevelCounts[level] = (stats.inserterLevelCounts[level] || 0) + 1;
    };

    /**
     * 满速单机份额：用安装容量而不是实际占流权重。
     * 末台残余不在生成阶段处理，留给生成后的分析优化器定向降级。
     */
    const fullShareOf = (lane, spec, actualUnits) => {
        const rate = Number(lane?.rate) || 0;
        const units = Number(actualUnits) || 0;
        const capacity = Number(spec?.capacity);
        if (!(units > 1e-9) || !(capacity > 0)) return rate;
        return rate * capacity / units;
    };

    /** 生成器选抓：满速 + 安全线；同 run/设备/方向/距离/允许集合/需求复用结果。 */
    const armFor = (row, r, spec, direction, rate, dist) => {
        const key = sizingKey({
            runKey: row?.productionIndex ?? r,
            deviceItemId: spec?.itemId ?? row?.machineItemId ?? 0,
            direction,
            distance: dist,
            allowedLevels: allowedInserters,
            safety: safetyValue,
            requiredRate: rate,
            context: spec?.layers != null ? `layers:${spec.layers}` : '',
        });
        const cached = inserterCache?.get(key);
        if (cached) return cached;
        const arm = planGeneratorInserterArm(rate, dist, allowedInserters, safetyValue);
        if (inserterCache) inserterCache.set(key, arm);
        return arm;
    };

    /**
     * 分拣器 yaw：与两端方向一致（0=+Y 北，90=+X 东，180=-Y 南，270=-X 西）。
     * 游戏按 localOffset→localOffset2 的方向校验；输出抓必须把机器端放 localOffset。
     */
    const inserterYaw = (x1, y1, x2, y2) => {
        const deg = (Math.atan2(x2 - x1, y2 - y1) * 180) / Math.PI;
        return Math.round((((deg % 360) + 360) % 360) * 1000) / 1000;
    };

    /**
     * 轴对齐折线 → 逐格带链；每条路径起点写物品标记（分析器据此确定带物品）。
     * options.zAware / points 含 z 时支持逐格高度（二层跨带）；z>0 的格子不占地面格，
     * 不写入 beltAt（地面分拣器只认 z=0 带格）。
     * @returns {Array} 本路径生成的带记录
     */
    function layBeltPath(points, level, stub, marker = null, options = {}) {
        const zAware = options.zAware === true || points.some((p) => Number(p.z) > 0);
        const cells = zAware
            ? cellsWithZ(points, {maxStep: options.maxStep})
            : (fractionalLanes ? polyCellsFractional(points) : polyCells(points));
        pathInfo.set(beltPathSeq, {points, level, marker, context: options.context || ''});
        const markerItemId = marker ? (itemIdByName.get(marker.item) || 0) : 0;
        const emitted = [];
        cells.forEach((c, i) => {
            const elevated = Number(c.z) > 0;
            if (!elevated) take(c.x, c.y, `belt path#${beltPathSeq}`);
            const b = {
                type: 'belt',
                itemId: BELT_ITEM_ID[level],
                beltLevel: level,
                x: c.x, y: c.y, z: elevated ? c.z : 0,
                yaw: 0,
                outputObjKey: null,
                outputToSlot: 0,
                pathId: beltPathSeq,
                key: `belt:${beltPathSeq}:${i}`,
                stub: i === 0 && stub ? {...stub} : null,
                // 物品标记写在路径起点；外部输入带端（source stub）额外写 999900
                // 信号标识供游戏内/外部工具辨识接料口，分析器不读 parameters[1]。
                parameters: i === 0 && markerItemId
                    ? [markerItemId, stub?.side === 'in' ? EXTERNAL_INPUT_SIGNAL : 0]
                    : [],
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
                if (options.connectToKey) b.outputObjKey = options.connectToKey;
            }
            buildings.push(b);
            emitted.push(b);
            if (!elevated) beltAt.set(`${c.x},${c.y}`, b);
            else elevatedAt.set(`${c.x},${c.y},${Math.round(c.z * 2)}`, beltPathSeq);
            stats.belts += 1;
            stats.beltLevelCounts[level] = (stats.beltLevelCounts[level] || 0) + 1;
        });
        beltPathSeq += 1;
        return emitted;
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
            const mx = (plan.x0 || 0) + 1 + i * plan.spacing;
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

    // 精炼厂/分馏塔等旋转机型的输出槽位可能落在机器西缘之外（slotPoses 侧缘
    // ±0.88 格），输出道起点必须覆盖最西槽位，否则 5c 的分拣器锚点没有带格可落。
    for (const r of rowOrderByY) {
        const plan = rowPlans[r];
        if (plan.double || plan.labPair) continue;
        let minSlotX = plan.outputStartX;
        for (const lane of plan.outLanes) {
            for (let i = 0; i < plan.count; i += 1) {
                const slotPt = machineSlotPoint(plan, rows[r], i, lane.slotIndex);
                if (slotPt) minSlotX = Math.min(minSlotX, slotPt.x);
            }
        }
        plan.outputStartX = minSlotX;
    }

    /**
     * 单排行某条车道上、分拣器带端锚点（每台机器一个，分数 x）。
     * px 与 5c 的 inserter 端点 x 完全一致（槽位精确 x，退回机器缘格公式）。
     */
    const laneArmAnchors = (plan, lane) => {
        const xs = [];
        for (let i = 0; i < plan.count; i += 1) {
            const slotPt = machineSlotPoint(plan, rows[plan.row], i, lane.slotIndex);
            xs.push(slotPt ? slotPt.x : (plan.x0 || 0) + 1 + i * plan.spacing - Math.floor(plan.size.along / 2) + lane.k);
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
        if (plan.labPair) return true;
        if (plan.double) return false;
        const row = rows[plan.row];
        return [...plan.inLanes, ...plan.outLanes].some((lane) => {
            for (let i = 0; i < plan.count; i += 1) {
                const slotPt = machineSlotPoint(plan, row, i, lane.slotIndex);
                if (!slotPt) continue;
                const legacy = (plan.x0 || 0) + 1 + i * plan.spacing - Math.floor(plan.size.along / 2) + lane.k;
                if (Math.abs(slotPt.x - legacy) > 1e-9) return true;
            }
            return false;
        });
    });

    /**
     * 研究站配对行的带链与出口分拣器：
     *  - 南北各 3 条输入总线由通用输入道/链路铺设；
     *  - 每对左右两栈的侧口（东 10 / 西 4）共用一条缝隙带，z=0 接分拣器后抬到 z=1
     *    跨过南侧输入带，汇入 y=busY 的二层水平总线，行东端落回 z=0 出块；
     *  - 目前只支持产物为 leftover/stub（宇宙矩阵最终产物）；link 输出明确报错。
     */
    const layoutLabPairBelts = (r, plan, row) => {
        const machinePlan = rowMachinePlans.get(r);
        const lane = plan.outLanes[0];
        if (!lane) return;
        if (lane.mode === 'link') {
            const error = new Error('研究站配对输出暂不支持 link（请把宇宙矩阵作为最终产物/出口）');
            error.code = 'GEN_E_LAB_PAIR_LINK';
            throw error;
        }
        const exit = eastCol.get(laneKey(r, 'out', lane.edgeIdx));
        if (exit === undefined) {
            const error = new Error('研究站配对输出缺少东走廊列');
            error.code = 'GEN_E_LAB_PAIR_LINK';
            throw error;
        }
        const busY = plan.labBusY;
        const pairXs = plan.labPairs.map((pair) => pair.xMid).sort((a, b) => a - b);
        const firstX = pairXs[0];
        const maxPairX = pairXs[pairXs.length - 1];
        const rampX = Math.max(firstX, maxPairX, exit - 3);
        const busPoints = [
            {x: firstX, y: busY, z: 1},
            ...pairXs.filter((x) => x > firstX + 1e-9 && x < rampX - 1e-9)
                .map((x) => ({x, y: busY, z: 1})),
            {x: rampX, y: busY, z: 1},
            {x: rampX + 1, y: busY, z: 0.67},
            {x: rampX + 2, y: busY, z: 0.33},
            {x: exit, y: busY, z: 0},
        ];
        const busRecords = layBeltPath(busPoints, lane.level, null, {item: lane.item}, {
            maxStep: 1, zAware: true, context: `${row.mainItem}→出口`,
        });
        const busAt = new Map(busRecords.map((belt) => [`${belt.x},${belt.y}`, belt]));
        for (const pair of plan.labPairs) {
            const xMid = pair.xMid;
            // 在第一条南侧输入带（mY-2.75）之前分四段抬到 z=1，降低单段坡度；
            // 3 条输入带全部从二层下方穿过。
            const feedPoints = [
                {x: xMid, y: plan.mY, z: 0},
                {x: xMid, y: plan.mY - 0.7, z: 0.25},
                {x: xMid, y: plan.mY - 1.4, z: 0.5},
                {x: xMid, y: plan.mY - 2.1, z: 0.75},
                {x: xMid, y: plan.mY - 2.75, z: 1},
                {x: xMid, y: busY + 1, z: 1},
            ];
            const feedRecords = layBeltPath(feedPoints, lane.level, null, {item: lane.item}, {
                maxStep: 0.75, zAware: true, context: `${row.mainItem}→出口`,
            });
            const firstFeed = feedRecords[0];
            const busCell = busAt.get(`${xMid},${busY}`);
            if (busCell && feedRecords.length > 0) {
                feedRecords[feedRecords.length - 1].outputObjKey = busCell.key;
            }
            const addArm = (stackIndex, slotIndex) => {
                if (stackIndex === null || stackIndex === undefined) return;
                const slotPt = machineSlotPoint(plan, row, stackIndex, slotIndex);
                if (!slotPt) return;
                const dist = Math.min(3, Math.max(1, Math.round(Math.abs(xMid - slotPt.x))));
                const spec = machinePlan.specs?.[stackIndex] ?? {capacity: 1, itemId: row.machineItemId};
                const share = fullShareOf(lane, spec, plan.actualUnits);
                const arm = armFor(row, r, spec, `lab-${stackIndex === pair.left ? 'left' : 'right'}`, share, dist);
                noteInserterEscalation(row, lane.item, arm);
                if (!arm.level) return;
                buildings.push({
                    type: 'inserter',
                    itemId: INSERTER_ITEM_ID[arm.level],
                    x: slotPt.x, y: slotPt.y, z: 0,
                    x2: xMid, y2: plan.mY,
                    yaw: inserterYaw(slotPt.x, slotPt.y, xMid, plan.mY),
                    yaw2: inserterYaw(slotPt.x, slotPt.y, xMid, plan.mY),
                    inputObjKey: machineKeyOf(r, null, stackIndex),
                    outputObjKey: firstFeed ? firstFeed.key : null,
                    inputFromSlot: slotIndex,
                    outputToSlot: DEFAULT_SLOTS.inserterOutputToSlot,
                    parameters: [dist],
                    filterId: 0,
                });
                countInserter(arm.level);
            };
            addArm(pair.left, 10);
            addArm(pair.right, 4);
        }
        stats.stubs.push({kind: 'out', item: lane.item, rate: lane.rate});

        // 外部原料输入总线（link 输入由生产者行铺到本行 laneEnd，见 5b 的通用 link 路径）。
        for (const inputLane of plan.inLanes) {
            if (inputLane.mode !== 'source') continue;
            const entry = westCol.get(laneKey(r, 'in', inputLane.edgeIdx));
            const anchors = laneArmAnchors(plan, inputLane);
            const inRun = [
                {x: entry, y: inputLane.y},
                ...horizontalWithAnchors(entry, plan.laneEnd, inputLane.y, anchors)
                    .filter((point) => point.x > entry + 1e-9),
            ];
            layBeltPath(inRun, inputLane.level,
                {item: inputLane.item, rate: inputLane.rate, side: 'in'},
                {item: inputLane.item}, {context: `外部原料→${row.mainItem}`});
            stats.stubs.push({kind: 'in', item: inputLane.item, rate: inputLane.rate});
        }
    };

    /**
     * 发射一个机器单位；研究站单位是一个栈：底层 z=0 接带，上层 z=3,6,... 只做
     * 垂直连接（inputObjIdx 指向下一层，槽 15→14），不打端口、不占额外地面格。
     */
    const emitMachineUnit = (row, spec, key, x, y, yaw) => {
        const isLab = row.kind === MACHINE_KIND.LAB;
        const layers = isLab ? Math.max(1, Math.round(Number(spec.layers) || 1)) : 1;
        const parameters = isLab ? [1, row.labMode ? 1 : 0] : [];
        const base = {
            type: 'machine',
            itemId: spec.itemId ?? row.machineItemId,
            x, y, z: 0,
            yaw,
            recipeId: row.gameRecipeId,
            parameters,
            productionIndex: row.productionIndex,
            inputObjIdx: -1, outputObjIdx: -1,
            inputToSlot: isLab ? 14 : DEFAULT_SLOTS.inputToSlot,
            inputFromSlot: isLab ? 15 : -1,
            outputFromSlot: isLab ? 15 : 0,
            outputToSlot: isLab ? 14 : 0,
            key,
        };
        buildings.push(base);
        stats.machines += 1;
        if (isLab) {
            stats.labStacks += 1;
            stats.labLayers += layers;
            stats.labMaxLayers = Math.max(stats.labMaxLayers, layers);
        }
        let previousKey = key;
        for (let layer = 1; layer < layers; layer += 1) {
            const layerKey = `${key}:l${layer}`;
            buildings.push({
                ...base,
                z: layer * 3,
                parameters: [...parameters],
                inputObjKey: previousKey,
                key: layerKey,
            });
            stats.machines += 1;
            previousKey = layerKey;
        }
    };

    // 5a. 机器
    for (const r of rowOrderByY) {
        const plan = rowPlans[r];
        const row = rows[r];
        const machinePlan = rowMachinePlans.get(r);
        if (plan.labPair) {
            stats.singleRows += 1;
            for (let i = 0; i < plan.count; i += 1) {
                const mx = (plan.x0 || 0) + 1 + i * plan.spacing;
                for (let ox = -Math.floor(plan.size.along / 2); ox <= Math.floor(plan.size.along / 2); ox += 1) {
                    for (let oy = -plan.halfAcross; oy <= plan.halfAcross; oy += 1) {
                        take(mx + ox, plan.mY + oy, `machine ${row.mainItem}#${i}`);
                    }
                }
                emitMachineUnit(
                    row, machinePlan.specs[i], machineKeyOf(r, null, i),
                    mx, plan.mY, plan.geo.yaw,
                );
            }
            continue;
        }
        if (plan.double) {
            stats.doubleRows += 1;
            stats.pairedMachines += plan.count;
            for (const entry of machinePlan.machines) {
                for (let ox = -Math.floor(plan.size.along / 2); ox <= Math.floor(plan.size.along / 2); ox += 1) {
                    for (let oy = -plan.halfAcross; oy <= plan.halfAcross; oy += 1) {
                        take(entry.x + ox, entry.y + oy, `machine ${row.mainItem}#${entry.side}${entry.i}`);
                    }
                }
                emitMachineUnit(
                    row, entry.spec, machineKeyOf(r, entry.side, entry.i),
                    entry.x, entry.y, entry.yaw,
                );
            }
            continue;
        }

        stats.singleRows += 1;
        for (let i = 0; i < plan.count; i += 1) {
            const mx = (plan.x0 || 0) + 1 + i * plan.spacing;
            for (let ox = -Math.floor(plan.size.along / 2); ox <= Math.floor(plan.size.along / 2); ox += 1) {
                for (let oy = -plan.halfAcross; oy <= plan.halfAcross; oy += 1) {
                    take(mx + ox, plan.mY + oy, `machine ${row.mainItem}#${i}`);
                }
            }
            emitMachineUnit(
                row, machinePlan.specs[i], machineKeyOf(r, null, i),
                mx, plan.mY, plan.geo.yaw,
            );
        }
    }

    // ---- 5b-1. link 路由规划（道本体与中间段分离）----
    // 同物品多条边共享一条道（§1b）。道本体统一单独铺设，link 中间段各自成链，
    // 端点用 outputObjKey + 并带槽位连接（分析器按 upstreamBelts/outputToSlot 识别并带）。
    //  - 输出共享总线：主边（最大消费者）从道尾直连，其余边在道尾东侧延长段经
    //    带↔带分拣器分支出去，分支带再 A* 到各自消费者的道头（槽位 1~3）；
    //  - 输入共享带：主边（最大生产者）直连道头，其余边分支并入道头（槽位 2/3）。
    const routeByEdge = new Map(); // edgeIdx → {kind, points, producerSide, consumerSide}
    const stubReasons = new Map();
    const reservedGround = new Map(); // "x,y" → Set<owner>
    const reservedElevated = new Set();
    const reserveGroundCell = (x, y, owner) => {
        const key = `${x},${y}`;
        if (!reservedGround.has(key)) reservedGround.set(key, new Set());
        reservedGround.get(key).add(owner);
    };
    const reserveGroundLine = (points, owner) => {
        for (const c of polyCellsFractional(points)) {
            reserveGroundCell(Math.round(c.x), Math.round(c.y), owner);
        }
    };
    const groundReserved = (x, y) => occupied.has(`${x},${y}`)
        || reservedGround.has(`${x},${y}`)
        || reservedElevated.has(`${x},${y},0`);
    const isMachineLabel = (label) => typeof label === 'string' && label.startsWith('machine ');
    const isBeltLabel = (label) => typeof label === 'string' && label.startsWith('belt path');
    const outputRunOf = (plan, lane, exit, side = 'east') => {
        const base = fractionalLanes && !plan.double
            ? horizontalWithAnchors(plan.outputStartX, exit, lane.y, laneArmAnchors(plan, lane))
            : [{x: plan.outputStartX, y: lane.y}, {x: exit, y: lane.y}];
        // side='east'：物品沿道向西→东流出（出口在东端）；side='west'：点序反转。
        return side === 'west' ? [...base].reverse() : base;
    };
    const inputRunOf = (plan, lane, entry, side = 'west') => {
        if (plan.double) {
            // 双排 U 形带入口固定在东端（laneEnd,lowerY），不支持反向。
            return [
                {x: plan.laneEnd, y: lane.lowerY},
                {x: 0, y: lane.lowerY},
                {x: lane.uCol, y: lane.lowerY},
                {x: lane.uCol, y: lane.upperY},
                {x: plan.laneEnd, y: lane.upperY},
            ];
        }
        const base = fractionalLanes
            ? horizontalWithAnchors(entry, plan.laneEnd, lane.y, laneArmAnchors(plan, lane))
            : [{x: entry, y: lane.y}, {x: plan.laneEnd, y: lane.y}];
        // side='west'：物料从西端进入向东流；side='east'：从东端进入向西流。
        return side === 'east' ? [...base].reverse() : base;
    };
    const stripPointsOf = (plan, lane, exit, side) => {
        const base = outputRunOf(plan, lane, exit, side);
        if (side === 'east' && lane.tapCells && lane.tapCells.length > 0) {
            return [...base, ...lane.tapCells.map((x) => ({x, y: lane.y}))];
        }
        return base;
    };

    // 输出道东端口 = 该道最东的机器出料锚点（向上取整到整数格）。
    // 不再外接到全局东列——那是旧走廊时代的产物：反向（西流）输出道会把
    // 机器以东到全局东列的一长截铺成永远没有物料的死带（用户在游戏里看到
    // “金刚石有从东侧来的传送带”）。道本体只铺 [outputStartX, 东端口]，
    // 东侧延长段只留给共享道的转送口。
    const laneEastPortX = (plan, lane) => {
        if (plan.double) {
            let x = -Infinity;
            for (const entry of plan.double.machines) {
                x = Math.max(x, entry.x + (entry.side === 'lower' ? lane.lowerOffset : lane.upperOffset));
            }
            return Number.isFinite(x) ? Math.ceil(x - 1e-9) : plan.laneEnd;
        }
        const anchors = laneArmAnchors(plan, lane);
        const max = anchors.length ? Math.max(...anchors) : plan.laneEnd;
        return Math.ceil(max - 1e-9);
    };

    // 旧走廊的下落列：从道尾列向南落穿整个生产者行带，该列若撞上机器/其它
    // 预留（输出道收短后道尾就在机器东缘），向东找第一列整列空的再落。
    const corridorDropCol = (exit, laneY, trackY, limit = exit + 24) => {
        for (let x = exit; x <= limit; x += 1) {
            let clear = true;
            for (let y = trackY; y < laneY; y += 1) {
                const label = occupied.get(`${x},${y}`);
                if (isMachineLabel(label) || reservedGround.has(`${x},${y}`)) {
                    clear = false;
                    break;
                }
            }
            if (clear) return x;
        }
        return null;
    };

    // 预留所有尚未铺设的行道（输出道、输入道、双排 U 形带），防止 A* 穿过未来带格。
    for (const r of rowOrderByY) {
        const plan = rowPlans[r];
        for (const lane of plan.outLanes) {
            // link 道只到最东机器锚点；leftover 出口与配对行总线仍接到东列/块缘。
            const exit = lane.mode === 'link' && !plan.labPair
                ? laneEastPortX(plan, lane)
                : (eastCol.get(laneKey(r, 'out', lane.edgeIdx)) ?? plan.laneEnd);
            reserveGroundLine(outputRunOf(plan, lane, exit), `out:${r}:${lane.edgeIdx}`);
        }
        for (const lane of plan.inLanes) {
            const entry = westCol.get(laneKey(r, 'in', lane.edgeIdx)) ?? 0;
            reserveGroundLine(inputRunOf(plan, lane, entry), `in:${r}:${lane.edgeIdx}`);
        }
        if (plan.labPair) {
            // 研究站配对行的二层输出总线/缝隙带抬升段：占用 z=0.5~1 抬高层，
            // 防止其它 link 的 A* 抬高路线穿过总线。
            const busExit = eastCol.get(laneKey(r, 'out', plan.outLanes[0]?.edgeIdx)) ?? plan.laneEnd + 1;
            for (const c of polyCellsFractional([
                {x: plan.outputStartX, y: plan.labBusY},
                {x: busExit, y: plan.labBusY},
            ])) {
                reservedElevated.add(`${Math.round(c.x)},${Math.round(c.y)},2`);
            }
            for (const pair of plan.labPairs) {
                for (const c of polyCellsFractional([
                    {x: pair.xMid, y: plan.mY},
                    {x: pair.xMid, y: plan.labBusY},
                ])) {
                    reservedElevated.add(`${Math.round(c.x)},${Math.round(c.y)},2`);
                    reservedElevated.add(`${Math.round(c.x)},${Math.round(c.y)},1`);
                }
            }
        }
    }

    // 输出共享总线的东侧延长段：给每个非主边分配带↔带转送口（北侧优先，南侧次之）。
    // 转送口必须位于所有机器出料口下游，否则静态带流只能拿到上游那几台机器的产量。
    for (const r of rowOrderByY) {
        const plan = rowPlans[r];
        for (const lane of plan.outLanes) {
            if (lane.mode !== 'link' || laneEdgesOf(lane).length <= 1) continue;
            const exit0 = laneEastPortX(plan, lane);
            const pending = laneEdgesOf(lane).slice(1);
            const cells = [];
            const tapOf = new Map();
            let x = exit0;
            while (pending.length > 0 && cells.length < 8) {
                const cx = x + 1;
                if (groundReserved(cx, lane.y)) break;
                reserveGroundCell(cx, lane.y, `out:${r}:${lane.edgeIdx}`);
                cells.push(cx);
                x = cx;
                const north = {x: cx, y: lane.y + 1};
                const south = {x: cx, y: lane.y - 1};
                const place = !groundReserved(north.x, north.y) ? north
                    : !groundReserved(south.x, south.y) ? south : null;
                if (!place) continue;
                const edgeIdx = pending.shift();
                tapOf.set(edgeIdx, {pick: {x: cx, y: lane.y}, place});
                reserveGroundCell(place.x, place.y, `route:${edgeIdx}`);
            }
            lane.tapCells = cells;
            lane.tapOf = tapOf;
            lane.unplacedTaps = pending;
            lane.stripTail = {x, y: lane.y};
        }
    }

    const producerLaneOf = new Map();
    const consumerLaneOf = new Map();
    for (const r of rowOrderByY) {
        for (const lane of rowPlans[r].outLanes) {
            for (const edgeIdx of laneEdgesOf(lane)) producerLaneOf.set(edgeIdx, lane);
        }
        for (const lane of rowPlans[r].inLanes) {
            for (const edgeIdx of laneEdgesOf(lane)) consumerLaneOf.set(edgeIdx, lane);
        }
    }
    const stubEdge = (edgeIdx, reason = null) => {
        stubEdges.add(edgeIdx);
        if (reason) stubReasons.set(edgeIdx, reason);
        // 合并道的单边降级不改整道方向；单边道才翻转（产出 leftover / 输入 source）。
        const pLane = producerLaneOf.get(edgeIdx);
        if (pLane && laneEdgesOf(pLane).length === 1) pLane.mode = 'leftover';
        const cLane = consumerLaneOf.get(edgeIdx);
        if (cLane && laneEdgesOf(cLane).length === 1) cLane.mode = 'source';
    };

    // 转送口/并带槽位放不下的边先降级，避免后面的规划做无用功。
    for (const r of rowOrderByY) {
        const plan = rowPlans[r];
        for (const lane of plan.outLanes) {
            for (const edgeIdx of lane.unplacedTaps ?? []) {
                const edge = flow.edges[edgeIdx];
                stubEdge(edgeIdx, `${rows[edge.from.row].mainItem}→${rows[edge.to.row].mainItem} `
                    + `link（${edge.item}）共享输出道东侧没有空闲转送口，已拆成带端接口`);
            }
        }
        for (const lane of plan.inLanes) {
            const edges = laneEdgesOf(lane);
            for (let i = 3; i < edges.length; i += 1) {
                const edge = flow.edges[edges[i]];
                stubEdge(edges[i], `${rows[edge.from.row].mainItem}→${rows[edge.to.row].mainItem} `
                    + `link（${edge.item}）输入道最多并带 3 条，已拆成外部输入`);
            }
        }
    }

    // 收集 link 边（按行序，确定性）。合并道的每条边一个 job：
    //  - producerIdx/consumerIdx = 该边在生产者/消费者道边列表中的序（0 = 道本体随该链铺设）；
    //  - 主边（producerIdx=0）从道尾/道头直连；其余边从转送口出发或并入道头槽位。
    const linkEdges = [];
    let astarRoutes = 0;
    let corridorRoutes = 0;
    let bridgeLinks = 0;
    let bridgeCells = 0;
    for (const r of rowOrderByY) {
        const plan = rowPlans[r];
        for (const lane of plan.outLanes) {
            if (lane.mode !== 'link') continue;
            for (const edgeIdx of laneEdgesOf(lane)) {
                if (stubEdges.has(edgeIdx)) continue;
                const edge = flow.edges[edgeIdx];
                if (!edge || edge.to?.kind !== 'production') {
                    stubEdge(edgeIdx);
                    continue;
                }
                const cr = edge.to.row;
                const cPlan = rowPlans[cr];
                const cLane = cPlan.inLanes.find((l) => laneEdgesOf(l).includes(edgeIdx));
                if (!cLane || cLane.mode !== 'link') {
                    stubEdge(edgeIdx);
                    continue;
                }
                const producerIdx = laneEdgeIndexOf(lane, edgeIdx);
                const consumerIdx = laneEdgeIndexOf(cLane, edgeIdx);
                const exit0 = laneEastPortX(plan, lane);
                const entry = westCol.get(laneKey(cr, 'in', cLane.edgeIdx));
                if (entry === undefined) {
                    stubEdge(edgeIdx);
                    continue;
                }
                let producerPort = null;
                if (producerIdx > 0) {
                    const tap = lane.tapOf?.get(edgeIdx);
                    if (!tap) {
                        stubEdge(edgeIdx);
                        continue;
                    }
                    producerPort = {side: 'tap', x: tap.place.x, y: tap.place.y};
                } else if (laneEdgesOf(lane).length > 1) {
                    producerPort = {side: 'east', x: lane.stripTail.x, y: lane.y};
                }
                let consumerPorts;
                if (cPlan.double) {
                    consumerPorts = [{side: 'east', x: cPlan.laneEnd, y: cLane.lowerY}];
                } else if (laneEdgesOf(cLane).length > 1) {
                    consumerPorts = [{side: 'west', x: entry, y: cLane.y}];
                } else {
                    consumerPorts = [
                        {side: 'west', x: entry, y: cLane.y},
                        {side: 'east', x: cPlan.laneEnd, y: cLane.y},
                    ];
                }
                const link = {
                    edgeIdx, producerRow: r, producerPlan: plan, producerLane: lane, producerIdx,
                    consumerRow: cr, consumerPlan: cPlan, consumerLane: cLane, consumerIdx,
                    producerPort, consumerPorts,
                    exit: producerIdx === 0 && laneEdgesOf(lane).length > 1 ? lane.stripTail.x : exit0,
                    entry,
                    feedSlot: consumerIdx + 1,
                };
                if (plan.labPair || cPlan.labPair) {
                    // 研究站配对行：分数 y 道/二层总线不进 A*，保持旧走廊路径并预留。
                    if (producerIdx > 0 || cPlan.labPair && cPlan.double) {
                        stubEdge(edgeIdx, `${rows[edge.from.row].mainItem}→${rows[edge.to.row].mainItem} `
                            + `link（${edge.item}）研究站配对行不支持共享输出道转送，已拆成带端接口`);
                        continue;
                    }
                    const trackIdx = trackIdxOf.get(laneKey(cr, 'in', cLane.edgeIdx));
                    if (trackIdx === undefined) {
                        stubEdge(edgeIdx);
                        continue;
                    }
                    const trackY = -1 - trackIdx;
                    const dropCol = corridorDropCol(link.exit, lane.y, trackY);
                    if (dropCol === null) {
                        stubEdge(edgeIdx, `${rows[edge.from.row].mainItem}→${rows[edge.to.row].mainItem} `
                            + `link（${edge.item}）研究站配对行走廊没有可用的下落列，已拆成带端接口`);
                        continue;
                    }
                    const middle = [
                        {x: link.exit, y: lane.y},
                        {x: dropCol, y: lane.y},
                        {x: dropCol, y: trackY},
                        {x: entry, y: trackY},
                        {x: entry, y: cLane.y},
                    ];
                    routeByEdge.set(edgeIdx, {
                        kind: 'corridor', points: middle,
                        producerSide: 'east', consumerSide: 'west',
                    });
                    reserveGroundLine(middle, `route:${edgeIdx}`);
                    corridorRoutes += 1;
                    linkEdges.push({...link, preset: true});
                    continue;
                }
                linkEdges.push(link);
            }
        }
    }

    const maxStripX = Math.max(
        0,
        ...rowPlans.flatMap((p) => p.outLanes
            .map((lane) => lane.stripTail?.x)
            .filter((x) => Number.isFinite(x))),
    );
    const bounds = {
        minX: Math.min(0, ...westCol.values()) - 2,
        maxX: Math.max(maxEastCol, maxStripX) + 2,
        minY: Math.min(...rowPlans.map((p) => p.yMin), -1 - Math.max(0, linkWestList.length - 1)) - 2,
        maxY: Math.max(...rowPlans.map((p) => p.yMax), 0) + 2,
    };
    const blockedForRoute = (x, y, z) => {
        const key = `${x},${y}`;
        const zKey = `${x},${y},${Math.round(z * 2)}`;
        // 先查抬高占用：地面 lane 的上方仍可能被另一条抬高带占用。
        if (elevatedAt.has(zKey) || reservedElevated.has(zKey)) return true;
        const label = occupied.get(key);
        if (isMachineLabel(label)) return true;
        if (isBeltLabel(label)) return z <= 0.25;
        if (reservedGround.has(key)) return z <= 0.25;
        return false;
    };
    const reserveRoute = (points, edgeIdx) => {
        const owner = `route:${edgeIdx}`;
        for (const p of points) {
            if (p.z > 0.25) {
                reservedElevated.add(`${p.x},${p.y},${Math.round(p.z * 2)}`);
            } else {
                reserveGroundCell(p.x, p.y, owner);
            }
        }
    };
    const ownOwnersOf = (link) => {
        const own = new Set([
            `out:${link.producerRow}:${link.producerLane.edgeIdx}`,
            `in:${link.consumerRow}:${link.consumerLane.edgeIdx}`,
            `route:${link.edgeIdx}`,
        ]);
        // 同一共享道上的兄弟边：它们的中间段允许在道头/道尾汇合（并带点），
        // 不能因为兄弟边已预留该格就把后续 feed 判成“占用他人走廊”。
        for (const edgeIdx of laneEdgesOf(link.producerLane)) own.add(`route:${edgeIdx}`);
        for (const edgeIdx of laneEdgesOf(link.consumerLane)) own.add(`route:${edgeIdx}`);
        return own;
    };
    const reservedByOther = (x, y, link) => {
        const owners = reservedGround.get(`${Math.round(x)},${Math.round(y)}`);
        if (!owners) return false;
        const own = ownOwnersOf(link);
        return [...owners].some((owner) => !own.has(owner));
    };
    const canPlaceGround = (points, link) => {
        for (const c of polyCellsFractional(points)) {
            const x = Math.round(c.x);
            const y = Math.round(c.y);
            const label = occupied.get(`${x},${y}`);
            if (isMachineLabel(label) || isBeltLabel(label)) return false;
            if (reservedByOther(x, y, link)) return false;
        }
        return true;
    };
    const corridorMiddleOf = (link) => {
        const trackIdx = trackIdxOf.get(laneKey(link.consumerRow, 'in', link.consumerLane.edgeIdx));
        if (trackIdx === undefined) return null;
        const trackY = -1 - trackIdx;
        const dropCol = corridorDropCol(link.exit, link.producerLane.y, trackY);
        if (dropCol === null) return null;
        if (link.consumerPlan.double) {
            return [
                {x: link.exit, y: link.producerLane.y},
                {x: dropCol, y: link.producerLane.y},
                {x: dropCol, y: trackY},
                {x: link.consumerPlan.laneEnd, y: trackY},
                {x: link.consumerPlan.laneEnd, y: link.consumerLane.lowerY},
            ];
        }
        return [
            {x: link.exit, y: link.producerLane.y},
            {x: dropCol, y: link.producerLane.y},
            {x: dropCol, y: trackY},
            {x: link.entry, y: trackY},
            {x: link.entry, y: link.consumerLane.y},
        ];
    };

    // 消费道按全跨度铺设，但机器只在取料锚点范围内取料——逆着流向的那一侧是死带。
    // 端口评分必须把死段长度计入，否则会出现“中间段省 2 格、消费道多铺 8 格死带”
    // 的劣选（研究站输入全部绕到右侧进入就是这个原因）。
    const consumerDeadCells = (link, side) => {
        const plan = link.consumerPlan;
        if (plan.double || plan.labPair) return 0;
        const anchors = laneArmAnchors(plan, link.consumerLane);
        if (anchors.length === 0) return 0;
        const minA = Math.min(...anchors);
        const maxA = Math.max(...anchors);
        return side === 'west'
            ? Math.max(0, Math.ceil(plan.laneEnd - maxA))
            : Math.max(0, Math.ceil(minA - link.entry));
    };

    for (const link of linkEdges) {
        if (stubEdges.has(link.edgeIdx)) continue;
        if (link.preset) continue; // 研究站配对行走廊已在收集期规划/预留
        const producerPorts = link.producerPort
            ? [link.producerPort]
            : [
                {side: 'east', x: link.exit, y: link.producerLane.y},
                {side: 'west', x: Math.round(link.producerPlan.outputStartX), y: link.producerLane.y},
            ];
        let bestAstar = null;
        for (const pPort of producerPorts) {
            for (const cPort of link.consumerPorts) {
                if (![pPort.x, pPort.y, cPort.x, cPort.y].every(Number.isInteger)) continue;
                if (reservedByOther(pPort.x, pPort.y, link)
                    || reservedByOther(cPort.x, cPort.y, link)) continue;
                if (link.producerIdx === 0 && !canPlaceGround(
                    stripPointsOf(link.producerPlan, link.producerLane, link.exit, pPort.side), link,
                )) continue;
                if (!canPlaceGround(inputRunOf(
                    link.consumerPlan, link.consumerLane, link.entry, cPort.side,
                ), link)) continue;
                const result = findOrthogonalPath({
                    start: {x: pPort.x, y: pPort.y, z: 0},
                    goal: {x: cPort.x, y: cPort.y, z: 0},
                    blocked: blockedForRoute,
                    bounds,
                    maxZ: 2,
                    maxExpansions: 120000,
                });
                if (!result) continue;
                const score = result.cost + result.elevatedCells * 0.1
                    + consumerDeadCells(link, cPort.side);
                if (!bestAstar || score < bestAstar.score - 1e-9) {
                    bestAstar = {score, result, producerSide: pPort.side, consumerSide: cPort.side};
                }
            }
        }
        if (bestAstar) {
            routeByEdge.set(link.edgeIdx, {
                kind: 'astar',
                points: bestAstar.result.points,
                producerSide: bestAstar.producerSide,
                consumerSide: bestAstar.consumerSide,
                elevatedCells: bestAstar.result.elevatedCells,
            });
            reserveRoute(bestAstar.result.points, link.edgeIdx);
            astarRoutes += 1;
            if (bestAstar.result.elevatedCells > 0) {
                bridgeLinks += 1;
                bridgeCells += bestAstar.result.elevatedCells;
            }
            continue;
        }

        // 旧走廊兜底：只有主边且两侧都是单边道时可用（共享道的多个 feed 共用同一条
        // trackY 走廊会互相重叠，只能走 A*；失败就降级该边）。
        if (link.producerIdx === 0
            && laneEdgesOf(link.producerLane).length === 1
            && laneEdgesOf(link.consumerLane).length === 1) {
            const middle = corridorMiddleOf(link);
            const producerRun = stripPointsOf(
                link.producerPlan, link.producerLane, link.exit, 'east');
            const consumerRun = inputRunOf(
                link.consumerPlan, link.consumerLane, link.entry, 'west');
            if (middle
                && canPlaceGround(producerRun, link)
                && canPlaceGround(consumerRun, link)
                && canPlaceGround(middle, link)) {
                routeByEdge.set(link.edgeIdx, {
                    kind: 'corridor', points: middle,
                    producerSide: 'east', consumerSide: 'west',
                });
                reserveGroundLine(middle, `route:${link.edgeIdx}`);
                corridorRoutes += 1;
                continue;
            }
        }
        stubEdge(link.edgeIdx);
    }

    // 合并道所有边都降级时，整道改回带端 stub（单边道已在 stubEdge 内翻转）。
    for (const r of rowOrderByY) {
        const plan = rowPlans[r];
        for (const lane of plan.outLanes) {
            if (lane.mode !== 'link') continue;
            if (laneEdgesOf(lane).every((edgeIdx) => stubEdges.has(edgeIdx))) lane.mode = 'leftover';
        }
        for (const lane of plan.inLanes) {
            if (lane.mode !== 'link') continue;
            if (laneEdgesOf(lane).every((edgeIdx) => stubEdges.has(edgeIdx))) lane.mode = 'source';
        }
    }

    for (const edgeIdx of stubEdges) {
        const edge = flow.edges[edgeIdx];
        if (!edge) continue;
        warnings.push(stubReasons.get(edgeIdx)
            ?? `${rows[edge.from.row].mainItem}→${rows[edge.to.row].mainItem} `
                + `link（${edge.item || '?'}）无法布线，已拆成带端接口`);
    }
    stats.router = {
        astar: astarRoutes,
        corridor: corridorRoutes,
        stubs: stubEdges.size,
        bridgeLinks,
        bridgeCells,
    };
    stats.links = astarRoutes + corridorRoutes;
    stats.degraded = stubEdges.size;
    stats.bridges = bridgeLinks;
    stats.bridgeCells = bridgeCells;
    // 抬高跨带已游戏内验证可贴，只记 stats.router 不再发警告。

    // 5b. 带链：先铺道本体，再铺 link 中间段（先于分拣器，供其引用带格）
    const stripByLane = new Map(); // laneKey(out) → {records, byCell, tail}
    const headByLane = new Map(); // laneKey(in) → 链首带记录
    const connectTo = (from, to, slot) => {
        if (!from || !to) return false;
        from.outputObjKey = to.key;
        from.outputToSlot = slot ?? DEFAULT_SLOTS.outputToSlot;
        return true;
    };

    for (const r of rowOrderByY) {
        const plan = rowPlans[r];
        const row = rows[r];
        if (plan.labPair) {
            // 配对行：link 输入道本体（source 道与二层总线由专用布局铺）。
            for (const lane of plan.inLanes) {
                if (lane.mode !== 'link') continue;
                const entry = westCol.get(laneKey(r, 'in', lane.edgeIdx));
                const records = layBeltPath(
                    inputRunOf(plan, lane, entry, 'west'), lane.level, null, null,
                    {context: `link→${row.mainItem} [配对]`},
                );
                headByLane.set(laneKey(r, 'in', lane.edgeIdx), records[0]);
            }
            layoutLabPairBelts(r, plan, row);
            continue;
        }
        for (const lane of plan.outLanes) {
            if (lane.mode === 'leftover') {
                const exit = eastCol.get(laneKey(r, 'out', lane.edgeIdx));
                layBeltPath(outputRunOf(plan, lane, exit, 'east'), lane.level,
                    {item: lane.item, rate: lane.rate, side: 'out'},
                    {item: lane.item}, {context: `${row.mainItem}→出口`});
                stats.stubs.push({kind: 'out', item: lane.item, rate: lane.rate});
                continue;
            }
            const exit = laneEastPortX(plan, lane);
            const route = routeByEdge.get(lane.edgeIdx);
            const side = laneEdgesOf(lane).length > 1 ? 'east' : (route?.producerSide ?? 'east');
            const records = layBeltPath(stripPointsOf(plan, lane, exit, side), lane.level, null,
                {item: lane.item}, {context: `${row.mainItem}→link`});
            stripByLane.set(laneKey(r, 'out', lane.edgeIdx), {
                records,
                byCell: new Map(records.map((b) => [`${b.x},${b.y}`, b])),
                tail: records[records.length - 1],
            });
        }
        for (const lane of plan.inLanes) {
            const entry = westCol.get(laneKey(r, 'in', lane.edgeIdx));
            if (lane.mode === 'source') {
                layBeltPath(inputRunOf(plan, lane, entry, 'west'), lane.level,
                    {item: lane.item, rate: lane.rate, side: 'in'},
                    {item: lane.item}, {context: `外部原料→${row.mainItem}`});
                stats.stubs.push({kind: 'in', item: lane.item, rate: lane.rate});
                continue;
            }
            const route = routeByEdge.get(lane.edgeIdx);
            const side = laneEdgesOf(lane).length > 1 ? 'west' : (route?.consumerSide ?? 'west');
            // 单馈输入道的链首是上游中间段（1 条上游带），不需要物品标记；
            // 并带道头是多上游 run 的起点，必须带标记供分析器识别物品。
            const marker = laneEdgesOf(lane).length > 1 ? {item: lane.item} : null;
            const records = layBeltPath(inputRunOf(plan, lane, entry, side), lane.level, null,
                marker, {context: `link→${row.mainItem}`});
            headByLane.set(laneKey(r, 'in', lane.edgeIdx), records[0]);
        }
    }

    // 中间段：主边从道尾/道头直连；转送边先建带↔带分拣器，再汇入消费者道头。
    // 走廊折线的拐点之间可能隔多格，必须先展开成逐格再切掉两端道格，
    // 否则会把“中间段末格 → 消费者道头”接成跨多格的带→带连接（预检带距超限）。
    const routeCellsOf = (points) => {
        const zAware = points.some((p) => Number(p.z) > 0);
        return zAware ? cellsWithZ(points)
            : (fractionalLanes ? polyCellsFractional(points) : polyCells(points));
    };
    for (const link of linkEdges) {
        if (stubEdges.has(link.edgeIdx)) continue;
        const route = routeByEdge.get(link.edgeIdx);
        if (!route) continue;
        const lane = link.producerLane;
        const headRecord = headByLane.get(laneKey(link.consumerRow, 'in', link.consumerLane.edgeIdx));
        if (!headRecord) {
            stubEdge(link.edgeIdx);
            continue;
        }
        const strip = stripByLane.get(laneKey(link.producerRow, 'out', lane.edgeIdx));
        const cells = routeCellsOf(route.points);
        const chain = link.producerIdx === 0 ? cells.slice(1, -1) : cells.slice(0, -1);
        if (chain.length === 0) {
            connectTo(strip?.tail, headRecord, link.feedSlot);
            continue;
        }
        // 转送分支的链首是带↔带分拣器的落料带（0 条上游带），需要物品标记；
        // 主边中间段的上游是共享道尾（1 条上游带），不需要标记。
        const marker = link.producerIdx > 0 ? {item: lane.item} : null;
        const records = layBeltPath(chain, lane.level, null, marker, {
            context: `${rows[link.producerRow].mainItem}→${rows[link.consumerRow].mainItem}`,
        });
        if (link.producerIdx === 0) {
            connectTo(strip?.tail, records[0], DEFAULT_SLOTS.outputToSlot);
        } else {
            const tap = lane.tapOf?.get(link.edgeIdx);
            const pickRecord = tap && strip?.byCell.get(`${tap.pick.x},${tap.pick.y}`);
            if (!pickRecord) {
                stubEdge(link.edgeIdx);
                continue;
            }
            const dist = Math.abs(tap.place.x - tap.pick.x) + Math.abs(tap.place.y - tap.pick.y);
            const producerRow = rows[link.producerRow];
            const arm = armFor(producerRow, link.producerRow,
                {itemId: producerRow.machineItemId}, 'transfer', flow.edges[link.edgeIdx].rate, dist);
            noteInserterEscalation(producerRow, lane.item, arm);
            if (arm.level) {
                buildings.push({
                    type: 'inserter',
                    itemId: INSERTER_ITEM_ID[arm.level],
                    x: tap.pick.x, y: tap.pick.y, z: 0,
                    x2: tap.place.x, y2: tap.place.y,
                    yaw: inserterYaw(tap.pick.x, tap.pick.y, tap.place.x, tap.place.y),
                    yaw2: inserterYaw(tap.pick.x, tap.pick.y, tap.place.x, tap.place.y),
                    inputObjKey: pickRecord.key,
                    outputObjKey: records[0].key,
                    inputFromSlot: -1,
                    outputToSlot: -1,
                    parameters: [dist],
                    filterId: 0,
                });
                countInserter(arm.level);
            }
        }
        connectTo(records[records.length - 1], headRecord, link.feedSlot);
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
            // 研究站侧槽在 ±2.3 m（±1.83 格），比 3 格机器的边缘槽更靠内；
            // 双排的轨位公式按机器边缘算，跨度补 1 格，避免低估分拣器需求。
            const labSlotInset = row.kind === MACHINE_KIND.LAB ? 1 : 0;
            for (const entry of machinePlan.machines) {
                const machineKey = machineKeyOf(r, entry.side, entry.i);
                const lower = entry.side === 'lower';
                for (const [k, lane] of plan.inLanes.entries()) {
                    const px = entry.x + lane.armOffset;
                    const baseY = lower ? lane.lowerY : lane.upperY;
                    const headY = lower ? plan.mY - plan.halfAcross : plan.mYUpper + plan.halfAcross;
                    // 研究站侧槽更靠内：跨度按真实端点距离取整，避免 ceil/补偿把 1 格写成 2 格。
                    const dist = row.kind === MACHINE_KIND.LAB
                        ? Math.min(3, Math.max(1, Math.round(Math.abs(baseY - headY))))
                        : Math.min(3, k + 1 + labSlotInset);
                    const share = fullShareOf(lane, entry.spec, plan.actualUnits);
                    const arm = armFor(row, r, entry.spec, `double-${entry.side}-in`, share, dist);
                    noteInserterEscalation(row, lane.item, arm);
                    if (!arm.level) continue;
                    const beltCell = requireBelt(px, baseY, lane, entry.side, entry.i);
                    buildings.push({
                        type: 'inserter',
                        itemId: INSERTER_ITEM_ID[arm.level],
                        x: px, y: baseY, z: 0,
                        x2: px, y2: headY,
                        yaw: inserterYaw(px, baseY, px, headY),
                        yaw2: inserterYaw(px, baseY, px, headY),
                        inputObjKey: beltCell ? beltCell.key : null,
                        outputObjKey: machineKey,
                        inputFromSlot: DEFAULT_SLOTS.inserterInputFromSlot,
                        outputToSlot: inserterSlotForOffset(slots, 'input', lane.armOffset, entry.mirrored),
                        parameters: [dist],
                        filterId: 0,
                    });
                    countInserter(arm.level);
                }
                for (const lane of plan.outLanes) {
                    const offset = lower ? lane.lowerOffset : lane.upperOffset;
                    const px = entry.x + offset;
                    const headY = lower ? plan.mY + plan.halfAcross : plan.mYUpper - plan.halfAcross;
                    const dist = row.kind === MACHINE_KIND.LAB
                        ? Math.min(3, Math.max(1, Math.round(Math.abs(lane.y - headY))))
                        : Math.min(3, (lower ? lane.lowerDist : lane.upperDist) + labSlotInset);
                    const share = fullShareOf(lane, entry.spec, plan.actualUnits);
                    const arm = armFor(row, r, entry.spec, `double-${entry.side}-out`, share, dist);
                    noteInserterEscalation(row, lane.item, arm);
                    if (!arm.level) continue;
                    const beltCell = requireBelt(px, lane.y, lane, `${entry.side}-out`, entry.i);
                    buildings.push({
                        type: 'inserter',
                        itemId: INSERTER_ITEM_ID[arm.level],
                        x: px, y: headY, z: 0,
                        x2: px, y2: lane.y,
                        yaw: inserterYaw(px, headY, px, lane.y),
                        yaw2: inserterYaw(px, headY, px, lane.y),
                        inputObjKey: machineKey,
                        outputObjKey: beltCell ? beltCell.key : null,
                        inputFromSlot: inserterSlotForOffset(slots, 'output', offset, entry.mirrored),
                        outputToSlot: DEFAULT_SLOTS.inserterOutputToSlot,
                        parameters: [dist],
                        filterId: multiOutput ? (itemIdByName.get(lane.item) || 0) : 0,
                    });
                    countInserter(arm.level);
                }
            }
            continue;
        }

        for (const [k, lane] of plan.inLanes.entries()) {
            for (let i = 0; i < plan.count; i += 1) {
                const mx = (plan.x0 || 0) + 1 + i * plan.spacing;
                const spec = machinePlan.specs?.[i] ?? {capacity: 1, itemId: row.machineItemId};
                const share = fullShareOf(lane, spec, plan.actualUnits);
                const slotIndex = lane.slotIndex ?? slots[k] ?? slots[0];
                const slotPt = machineSlotPoint(plan, row, i, slotIndex);
                const px = slotPt ? slotPt.x : mx - Math.floor(plan.size.along / 2) + k;
                const headY = slotPt ? slotPt.y : plan.mY - plan.halfAcross; // 机器南缘格
                // 跨度按带格到槽位的实际距离取整（上限 3），容量按该跨度选型
                const dist = slotPt
                    ? Math.min(3, Math.max(1, Math.round(Math.abs(lane.y - slotPt.y))))
                    : lane.dist;
                const arm = armFor(row, r, spec, 'single-in', share, dist);
                noteInserterEscalation(row, lane.item, arm);
                if (!arm.level) continue;
                const beltCell = requireBelt(px, lane.y, lane, 'single-in', i);
                buildings.push({
                    type: 'inserter',
                    itemId: INSERTER_ITEM_ID[arm.level],
                    x: px, y: lane.y, z: 0,
                    x2: px, y2: headY,
                    yaw: inserterYaw(px, lane.y, px, headY),
                    yaw2: inserterYaw(px, lane.y, px, headY),
                    inputObjKey: beltCell ? beltCell.key : null,
                    outputObjKey: machineKeyOf(r, null, i),
                    inputFromSlot: DEFAULT_SLOTS.inserterInputFromSlot,
                    outputToSlot: slotIndex,
                    parameters: [dist],
                    filterId: 0,
                });
                countInserter(arm.level);
            }
        }
        if (!plan.labPair) {
            for (const [k, lane] of plan.outLanes.entries()) {
                for (let i = 0; i < plan.count; i += 1) {
                    const mx = (plan.x0 || 0) + 1 + i * plan.spacing;
                    const spec = machinePlan.specs?.[i] ?? {capacity: 1, itemId: row.machineItemId};
                    const share = fullShareOf(lane, spec, plan.actualUnits);
                    const slotIndex = lane.slotIndex ?? slots[3 + k] ?? slots[0];
                    const slotPt = machineSlotPoint(plan, row, i, slotIndex);
                    const px = slotPt ? slotPt.x : mx - Math.floor(plan.size.along / 2) + k;
                    const headY = slotPt ? slotPt.y : plan.mY + plan.halfAcross; // 机器北缘格
                    const dist = slotPt
                        ? Math.min(3, Math.max(1, Math.round(Math.abs(lane.y - slotPt.y))))
                        : lane.dist;
                    const arm = armFor(row, r, spec, 'single-out', share, dist);
                    noteInserterEscalation(row, lane.item, arm);
                    if (!arm.level) continue;
                    const beltCell = requireBelt(px, lane.y, lane, 'single-out', i);
                    buildings.push({
                        type: 'inserter',
                        itemId: INSERTER_ITEM_ID[arm.level],
                        x: px, y: headY, z: 0,
                        x2: px, y2: lane.y,
                        yaw: inserterYaw(px, headY, px, lane.y),
                        yaw2: inserterYaw(px, headY, px, lane.y),
                        inputObjKey: machineKeyOf(r, null, i),
                        outputObjKey: beltCell ? beltCell.key : null,
                        inputFromSlot: slotIndex,
                        outputToSlot: DEFAULT_SLOTS.inserterOutputToSlot,
                        parameters: [dist],
                        filterId: multiOutput ? (itemIdByName.get(lane.item) || 0) : 0,
                    });
                    countInserter(arm.level);
                }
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
        if (Math.abs(dx) > 1e-9 && Math.abs(dy) > 1e-9) {
            throw new Error('折线必须轴对齐');
        }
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

/**
 * 轴对齐折线 → 带格坐标 + 逐格高度（二层跨带/斜坡）。
 * 平面采样复用 polyCellsFractional；每个格子的 z 按其在轴对齐段上的投影比例线性插值。
 * 相邻段共用拐角格只保留一次（沿用前一段的 z）。
 */
function cellsWithZ(points, {maxStep = 1.75, minStep = 0.3} = {}) {
    const cells = [];
    const push = (cell) => {
        const previous = cells[cells.length - 1];
        if (previous) {
            const gap = Math.abs(cell.x - previous.x) + Math.abs(cell.y - previous.y);
            if (gap < minStep) return;
        }
        cells.push(cell);
    };
    for (let i = 0; i < points.length - 1; i += 1) {
        const a = points[i];
        const b = points[i + 1];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        if (Math.abs(dx) > 1e-9 && Math.abs(dy) > 1e-9) {
            throw new Error('折线必须轴对齐');
        }
        if (Math.abs(dx) < 1e-9 && Math.abs(dy) < 1e-9) continue;
        const segment = polyCellsFractional(
            [{x: a.x, y: a.y}, {x: b.x, y: b.y}],
            {maxStep, minStep},
        );
        const start = cells.length === 0 ? 0 : 1;
        const az = Number(a.z) || 0;
        const bz = Number(b.z) || 0;
        for (let j = start; j < segment.length; j += 1) {
            const c = segment[j];
            const t = Math.abs(dx) >= Math.abs(dy)
                ? (Math.abs(dx) > 1e-9 ? Math.abs(c.x - a.x) / Math.abs(dx) : 0)
                : (Math.abs(dy) > 1e-9 ? Math.abs(c.y - a.y) / Math.abs(dy) : 0);
            push({x: c.x, y: c.y, z: az + (bz - az) * Math.min(1, Math.max(0, t))});
        }
    }
    const last = points[points.length - 1];
    if (last) {
        const previous = cells[cells.length - 1];
        if (!previous || Math.abs(last.x - previous.x) + Math.abs(last.y - previous.y) >= 1e-9) {
            cells.push({x: last.x, y: last.y, z: Number(last.z) || 0});
        }
    }
    return cells;
}
