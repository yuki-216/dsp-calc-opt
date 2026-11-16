/**
 * 行装配与布线（M2 ⑤⑥⑦）：机器行 → 块内建筑布置 + 行间传送带。
 *
 * 布局拓扑（v1，方案 §5.2/§5.3 的最简正确版）：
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
 *  - 电杆沿行顶空隙每 8 格一支（2201 供电半径 10 的保守值，行间靠连接半径互联，
 *    游戏实测后回校）。
 *
 * 占格约定：机器/带/电杆实体占格互斥（take 校验）；分拣器两端点分别落在带格与
 * 机器格上（与实体共格，符合游戏规则），不参与占格分配。
 *
 * 坐标：布局原点任意，返回前整体平移到 min=(0,0)。
 */

import {
    MACHINE_SIZE, ROW_GEOMETRY, rowSpacing,
    beltCapacityPerMinute, BELT_ITEM_ID,
    planInserterArms, INSERTER_ITEM_ID, MAX_ARMS_PER_PORT,
    POWER_POLE_ITEM_ID, POWER_POLE_SPACING,
    BELT_DIR, beltYaw, DEFAULT_SLOTS,
} from './geometry.js';

const ERROR = (code, message) => ({ok: false, code, message});
const fmt = n => Math.round(n * 100) / 100;

/** 流量 → 最低够用带级；超过极速带（并行带后置）返回 null */
function beltLevelForRate(rate) {
    for (let lv = 1; lv <= 3; lv += 1) {
        if (rate <= beltCapacityPerMinute(lv) + 1e-9) return lv;
    }
    return null;
}

/**
 * 生成后的设备等级调换：把高等级设备放到“限制原料入口”的最远端。
 *
 * specs 为一条机器行上的设备规格（levelIndex/capacity/itemId）。返回新顺序，不修改入参。
 * westRatio / eastRatio 是从西/东端进入的原料最小供应率（null=该方向没有原料入口）。
 *  - 单侧供应不足：最高等级换到该侧最远端（西侧入口 → 东端；东侧入口 → 西端）；
 *  - 双侧都不足且供应率相等：两端各放一台最高等级（两台高等级设备）；
 *  - 双侧都不足但不等：只调换供应率较低一侧的远端。
 * 一个方向只调换一台：即使双排/对称布置，分拣器端口在带上有前后顺序，最远端唯一。
 */
export function arrangeMachineLevels(specs, {westRatio = null, eastRatio = null} = {}) {
    if (specs.length <= 1) return specs.slice();
    const sorted = specs.slice().sort((a, b) => a.capacity - b.capacity || a.levelIndex - b.levelIndex);
    const sides = [];
    if (Number.isFinite(westRatio)) sides.push({side: 'west', ratio: westRatio});
    if (Number.isFinite(eastRatio)) sides.push({side: 'east', ratio: eastRatio});
    const starved = sides.filter((entry) => entry.ratio < 1 - 1e-9);
    if (starved.length === 0) return sorted;

    const highAt = new Set();
    if (starved.length === 1) {
        highAt.add(starved[0].side === 'west' ? 'east' : 'west');
    } else {
        const [a, b] = starved;
        if (Math.abs(a.ratio - b.ratio) <= 1e-6) {
            highAt.add('west');
            highAt.add('east');
        } else {
            const lower = a.ratio < b.ratio ? a : b;
            highAt.add(lower.side === 'west' ? 'east' : 'west');
        }
    }

    if (highAt.has('west') && highAt.has('east')) {
        if (sorted.length === 2) return [sorted[1], sorted[0]];
        const middle = sorted.slice(0, sorted.length - 2);
        return [sorted[sorted.length - 1], ...middle, sorted[sorted.length - 2]];
    }
    if (highAt.has('west')) {
        return [sorted[sorted.length - 1], ...sorted.slice(0, sorted.length - 1)];
    }
    // 仅东端欠载：升序本身已经把最高等级放在东端。
    return sorted;
}

/**
 * 把一块机器行的实际执行量（基础等级设备当量）分到各台设备。
 * 从来源端开始依次跑满，剩余量只让最远端一台欠载；返回归一化权重（和=1）。
 */
export function allocateMachineUnits(specs, actualUnits, sourceSide = 'west') {
    const capacities = specs.map((spec) => spec.capacity);
    const totalCapacity = capacities.reduce((sum, value) => sum + value, 0);
    const target = Math.max(0, Math.min(actualUnits, totalCapacity));
    const units = new Array(specs.length).fill(0);
    const order = specs.map((_, index) => index);
    if (sourceSide === 'east') order.reverse();
    let remaining = target;
    for (const index of order) {
        if (remaining <= 1e-9) break;
        const take = Math.min(capacities[index], remaining);
        units[index] = take;
        remaining -= take;
    }
    const sum = units.reduce((acc, value) => acc + value, 0);
    return sum > 0 ? units.map((value) => value / sum) : units;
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
 * @param {Object} opts {beltLv, inserterLv, itemIdByName?: Map<string,number>}
 * @returns {{ok:true, buildings:Array, width:number, height:number, stats:Object}
 *          | {ok:false, code:string, message:string}}
 *   building: {type:'machine'|'belt'|'inserter'|'pole', itemId, x, y, z, yaw, ...连接与槽位,
 *              x2/y2/yaw2(分拣器), beltLevel, stub?, productionIndex?(机器)}
 */
export function layoutRows(rows, flow, {beltLv, inserterLv, itemIdByName = new Map()}) {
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

    // ---- 2. 行内几何规划 ----
    const rowPlans = [];
    let cursorY = 0;
    for (const r of flow.rowOrder) {
        const row = rows[r];
        const geo = ROW_GEOMETRY[row.kind];
        const size = MACHINE_SIZE[row.kind];
        const nominalAcross = size.across % 2 === 0 ? size.across + 1 : size.across; // 偶占格按奇数名义（整数中心）
        const nIn = westEdges[r].length;
        const nOut = eastEdges[r].length;
        if (nIn > MAX_ARMS_PER_PORT || nOut > MAX_ARMS_PER_PORT) {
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
        const makeLane = (e, k, y) => {
            const level = beltLevelForRate(e.rate);
            if (level === null) {
                return ERROR('GEN_E_BELT_OVERFLOW',
                    `${row.mainItem} 的 ${e.item} 流量 ${fmt(e.rate)}/min 超过极速传送带 1800/min，请拆分产线（并行带为后续版本）`);
            }
            return {...e, k, y, dist: k + 1, level};
        };
        const inLanes = [];
        for (let k = 0; k < nIn; k += 1) {
            const lane = makeLane(sortedIn[k], k, mY - halfAcross - 1 - k);
            if (lane.code) return lane;
            inLanes.push(lane);
        }
        const outLanes = [];
        for (let k = 0; k < nOut; k += 1) {
            const lane = makeLane(sortedOut[k], k, mY + halfAcross + 1 + k);
            if (lane.code) return lane;
            outLanes.push(lane);
        }
        rowPlans[r] = {
            row: r, geo, size, nominalAcross, halfAcross, spacing, count: row.count,
            rowSpan, laneEnd, mY,
            yMin: nIn > 0 ? mY - halfAcross - nIn : mY - halfAcross - 1,
            yMax: nOut > 0 ? mY + halfAcross + nOut : mY + halfAcross + 1,
            inLanes, outLanes,
        };
        cursorY = rowPlans[r].yMax + 2; // 行间 1 格空隙（电杆线）
    }

    const maxX = Math.max(...rowPlans.map(p => p.rowSpan));

    // ---- 2b. 混合等级调换 + 每台设备实际占流权重 ----
    // 原料入口默认在每行西侧；每个输入道可带 entrySide/supplyRatio（未来双端进料）。
    // 同一方向取所有输入道的最小供应率，决定哪一端的最远设备会欠载。
    const rowMachinePlans = new Map();
    for (const r of flow.rowOrder) {
        const row = rows[r];
        const plan = rowPlans[r];
        const specs = machineSpecsOf(row);
        const installed = Number.isFinite(row.installedCapacity)
            ? row.installedCapacity
            : specs.reduce((sum, spec) => sum + spec.capacity, 0);
        const actualUnits = Number.isFinite(row.actualUnits) ? row.actualUnits : row.count;
        const baseRatio = installed > 0 ? Math.min(1, actualUnits / installed) : 1;

        const sideRatios = new Map();
        for (const lane of plan.inLanes) {
            const side = lane.entrySide || row.entrySide || 'west';
            const ratio = Number.isFinite(lane.supplyRatio) ? lane.supplyRatio : baseRatio;
            sideRatios.set(side, Math.min(sideRatios.get(side) ?? 1, ratio));
        }
        const arranged = arrangeMachineLevels(specs, {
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
            weights: allocateMachineUnits(arranged, actualUnits, sourceSide),
        });
    }

    // ---- 3. 走廊列分配 ----
    // 西列：消费行自下而上；行内列号随 k 递增（k=0 道最靠西）→ 道起点覆盖本行以西全部
    // 东列：生产行自下而上；行内列号随 k 递增
    const westCol = new Map();  // laneKey → 列 x（负值区）
    const eastCol = new Map();
    const laneKey = (r, dir, edgeIdx) => `${r}:${dir}:${edgeIdx}`;
    let westCounter = 2;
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

    // ---- 5. 建筑布置 ----
    const buildings = [];
    const occupied = new Map(); // "x,y" → 占用者描述（诊断用）
    const take = (x, y, what) => {
        const key = `${x},${y}`;
        if (occupied.has(key)) {
            throw new Error(`内部布局碰撞 @(${x},${y}): ${what} 与 ${occupied.get(key)}`);
        }
        occupied.set(key, what);
    };
    const beltAt = new Map(); // "x,y" → belt building（分拣器端点引用）
    let beltPathSeq = 0;
    const stats = {machines: 0, belts: 0, inserters: 0, poles: 0, links: 0, degraded: stubbedEdges.size, stubs: []};

    /** 轴对齐折线 → 逐格带链；每条路径起点写物品标记（分析器据此确定带物品） */
    function layBeltPath(points, level, stub, marker = null) {
        const cells = polyCells(points);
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

    const machineKeyOf = (r, i) => `m:${r}:${i}`;

    // 5a. 机器
    for (const r of rowOrderByY) {
        const plan = rowPlans[r];
        const row = rows[r];
        const machinePlan = rowMachinePlans.get(r);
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
                key: machineKeyOf(r, i),
            });
            stats.machines += 1;
        }
    }

    // 5b. 带链（先于分拣器，供其引用带格）
    for (const r of rowOrderByY) {
        const plan = rowPlans[r];
        for (const lane of plan.outLanes) {
            const exit = eastCol.get(laneKey(r, 'out', lane.edgeIdx));
            if (lane.mode === 'link') {
                const cr = flow.edges[lane.edgeIdx].to.row;
                const cPlan = rowPlans[cr];
                const cLane = cPlan.inLanes.find(l => l.edgeIdx === lane.edgeIdx);
                const entry = westCol.get(laneKey(cr, 'in', lane.edgeIdx));
                const trackY = -1 - trackIdxOf.get(laneKey(cr, 'in', lane.edgeIdx));
                layBeltPath([
                    {x: 0, y: lane.y},
                    {x: exit, y: lane.y},
                    {x: exit, y: trackY},
                    {x: entry, y: trackY},
                    {x: entry, y: cLane.y},
                    {x: cPlan.laneEnd, y: cLane.y},
                ], lane.level, null, {item: lane.item});
                stats.links += 1;
            } else {
                // leftover stub：道东行出块即止（带头 = 末格）
                layBeltPath([
                    {x: 0, y: lane.y},
                    {x: exit, y: lane.y},
                ], lane.level, {item: lane.item, rate: lane.rate, side: 'out'}, {item: lane.item});
                stats.stubs.push({kind: 'out', item: lane.item, rate: lane.rate});
            }
        }
        for (const lane of plan.inLanes) {
            if (lane.mode !== 'source') continue;
            const entry = westCol.get(laneKey(r, 'in', lane.edgeIdx));
            // source stub：带头 = 道西端第一格
            layBeltPath([
                {x: entry, y: lane.y},
                {x: plan.laneEnd, y: lane.y},
            ], lane.level, {item: lane.item, rate: lane.rate, side: 'in'}, {item: lane.item});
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
        const inArmsUsed = new Map();  // machine i → 已用南端口数（跨流边累计）
        for (const lane of plan.inLanes) {
            const sourceEast = (lane.entrySide || row.entrySide) === 'east';
            for (let i = 0; i < plan.count; i += 1) {
                const mx = 1 + i * plan.spacing;
                const share = lane.rate * (machinePlan.weights[i] ?? 1 / plan.count);
                const armLevels = planInserterArms(share, lane.dist, inserterLv);
                if (armLevels === null) {
                    return ERROR('GEN_E_ARMS',
                        `${row.mainItem}:机器 ${i + 1} 的 ${lane.item} 进料单端口需超过 3 臂，请提高分拣器等级`);
                }
                const used = inArmsUsed.get(i) || 0;
                if (used + armLevels.length > MAX_ARMS_PER_PORT) {
                    return ERROR('GEN_E_ARMS',
                        `${row.mainItem}:机器 ${i + 1} 的 ${lane.item} 进料需 ${used + armLevels.length} 臂超过 3 臂上限，请提高分拣器等级`);
                }
                const headY = plan.mY - plan.halfAcross; // 机器南缘格
                const edgeX = sourceEast
                    ? mx + Math.floor(plan.size.along / 2)
                    : mx - Math.floor(plan.size.along / 2);
                const step = sourceEast ? -1 : 1;
                for (let a = 0; a < armLevels.length; a += 1) {
                    const px = edgeX + step * (used + a);
                    const beltCell = beltAt.get(`${px},${lane.y}`);
                    buildings.push({
                        type: 'inserter',
                        itemId: INSERTER_ITEM_ID[armLevels[a]],
                        x: px, y: lane.y, z: 0,          // 基座 = 带格
                        x2: px, y2: headY,               // 头 = 机器南缘格
                        yaw: 0, yaw2: 0,
                        inputObjKey: beltCell ? beltCell.key : null,
                        outputObjKey: machineKeyOf(r, i),
                        inputFromSlot: DEFAULT_SLOTS.inserterInputFromSlot,
                        outputToSlot: slots[used + a] ?? slots[0],
                        parameters: [lane.dist],
                        filterId: 0,
                    });
                    stats.inserters += 1;
                }
                inArmsUsed.set(i, used + armLevels.length);
            }
        }
        const outArmsUsed = new Map();
        for (const lane of plan.outLanes) {
            for (let i = 0; i < plan.count; i += 1) {
                const mx = 1 + i * plan.spacing;
                const share = lane.rate * (machinePlan.weights[i] ?? 1 / plan.count);
                const armLevels = planInserterArms(share, lane.dist, inserterLv);
                if (armLevels === null) {
                    return ERROR('GEN_E_ARMS',
                        `${row.mainItem}:机器 ${i + 1} 的 ${lane.item} 出料单端口需超过 3 臂，请提高分拣器等级`);
                }
                const used = outArmsUsed.get(i) || 0;
                if (used + armLevels.length > MAX_ARMS_PER_PORT) {
                    return ERROR('GEN_E_ARMS',
                        `${row.mainItem}:机器 ${i + 1} 的 ${lane.item} 出料需 ${used + armLevels.length} 臂超过 3 臂上限，请提高分拣器等级`);
                }
                const headY = plan.mY + plan.halfAcross; // 机器北缘格
                for (let a = 0; a < armLevels.length; a += 1) {
                    const px = mx - Math.floor(plan.size.along / 2) + used + a;
                    const beltCell = beltAt.get(`${px},${lane.y}`);
                    buildings.push({
                        type: 'inserter',
                        itemId: INSERTER_ITEM_ID[armLevels[a]],
                        x: px, y: lane.y, z: 0,
                        x2: px, y2: headY,
                        yaw: 0, yaw2: 0,
                        inputObjKey: machineKeyOf(r, i),
                        outputObjKey: beltCell ? beltCell.key : null,
                        inputFromSlot: slots[3 + used + a] ?? slots[0],
                        outputToSlot: DEFAULT_SLOTS.inserterOutputToSlot,
                        parameters: [lane.dist],
                        filterId: multiOutput ? (itemIdByName.get(lane.item) || 0) : 0,
                    });
                    stats.inserters += 1;
                }
                outArmsUsed.set(i, used + armLevels.length);
            }
        }
    }

    // 5d. 电杆（行顶空隙，每 8 格；与实体占格互斥，冲突格跳过）
    const poleYs = new Set(rowOrderByY.map(r => rowPlans[r].yMax + 1));
    for (const py of poleYs) {
        for (let x = 1; x <= maxX; x += POWER_POLE_SPACING) {
            if (occupied.has(`${x},${py}`)) continue;
            take(x, py, 'pole');
            buildings.push({type: 'pole', itemId: POWER_POLE_ITEM_ID, x, y: py, z: 0, yaw: 0});
            stats.poles += 1;
        }
    }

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

    return {ok: true, buildings, width: boundX - minX + 1, height: boundY - minY + 1, stats};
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
