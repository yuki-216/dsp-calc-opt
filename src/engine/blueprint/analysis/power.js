/**
 * 供电校验（docs/蓝图分析器.md §9）：电力节点（2201 电力感应塔 + 2212 卫星配电站）
 * 覆盖 + 蓝图内单电网。
 *
 * 口径：
 *  - 覆盖：消费者“接电位置”到任一电塔/卫星配电站的球面弦长 ≤ 该节点自身覆盖半径
 *    （电塔 10.5 m / 卫星配电站 26.5 m，官方 PowerDesc 实测）；
 *  - 电网：节点两两弦长 ≤ 两端连接距离较大值（电塔 22.5 m / 配电站 53.5 m）连边，
 *    并查集，要求蓝图内单连通分量；
 *  - 不检查发电量、燃料或外部供电能力；
 *  - 蓝图 localOffset_x/y 是经纬网格，z 是 1.333333 m 高度单位。原生 PowerSystem 会把
 *    节点/消费者按自身 alt 归一化到同一球面，因此高度 z 不参与覆盖/连接距离；
 *  - v1 单 Area 用该 areaSegments 纬带的东西向“最宽/最窄”格距做两个口径：
 *    宽格距只覆盖不了的记提示，窄格距仍未覆盖的记警告；南北向固定 1.256637 m。
 *    不要求用户输入粘贴基准；多 Area/半球蓝图留到 v2。
 *  - 已反编译核对 PowerSystem.NewConsumerComponent：接电点 = 实体位置（堆叠建筑沿
 *    连接槽 13/15 上溯到顶层）。堆叠建筑顶层的水平位置与底层相同，仍用建造原点近似。
 */

import {ANALYSIS_WARNING, FRACTIONATOR_ITEM_ID, LAB_ITEM_IDS} from './rules.js';
import {
    BLUEPRINT_GRID_METERS, BLUEPRINT_HEIGHT_METERS, POWER_SURFACE_RADIUS,
    planarToSurfaceChord,
} from './coordinates.js';
import {nativeBands, LATITUDE_STEP} from '../preview/surface-mapping.js';

export const POWER_NODE_ITEM_ID = 2201;
export const POWER_COVER_RADIUS = 10.5;
export const POWER_CONNECT_DISTANCE = 22.5;
/**
 * 卫星配电站（轨道子站，物品 2212）：同为电力节点，官方 PowerDesc 实测
 * coverRadius 26.5 / connectDistance 53.5（电力感应塔为 10.5 / 22.5）。
 * 覆盖按各节点自身半径判定，连接距离取两端较大值（官方 PowerSystem 同口径）。
 */
export const ORBITAL_SUBSTATION_ITEM_ID = 2212;
export const SUBSTATION_COVER_RADIUS = 26.5;
export const SUBSTATION_CONNECT_DISTANCE = 53.5;

/**
 * 分拣器功耗（kW，用户核对值）：
 *  - Mk.I/II/III 工作 18/36/72，待机 9；
 *  - 白抓 2014 工作 144，待机 9。
 * 白抓功耗容量口径（用户近似）：设备端白抓达不到堆叠科技提升，按 360×5/3=600/min
 * 作为耗电计算的额定容量；只有带↔带白抓才使用 4×带速（Mk.III 为 7200）。
 * 原生 `PowerConsumerComponent.SetRequiredEnergy(bool)`：工作时取 work，待机取 idle；
 * 平均功率 = idle + (work - idle) × 工作占比。
 */
export const INSERTER_IDLE_KW = 9;
export const INSERTER_WORK_KW = {2011: 18, 2012: 36, 2013: 72, 2014: 144};
/** 设备端白抓耗电计算用的近似容量（360×5/3） */
export const WHITE_INSERTER_DEVICE_CAPACITY = 600;
const EPSILON = 1e-6;

const CONSUMER_LABELS = {
    machine: '机器',
    inserter: '分拣器',
    station: '物流塔',
    sprayer: '喷涂机',
    monitor: '流速监测器',
};

/**
 * @param {Object} graph buildAnalysisGraph 结果
 * @param {{coverRadius?: number, connectDistance?: number}} [options]
 * @returns {{ok: boolean, coverRadius: number, connectDistance: number, poles: number,
 *            consumers: Array, counts: Object, uncovered: Array, networks: number,
 *            positionSource: string, warnings: Array}}
 */
export function analyzePower(graph, options = {}) {
    const coverRadius = Number(options.coverRadius) > 0 ? Number(options.coverRadius) : POWER_COVER_RADIUS;
    const connectDistance = Number(options.connectDistance) > 0
        ? Number(options.connectDistance)
        : POWER_CONNECT_DISTANCE;
    const consumption = estimateInserterPower(graph, options.sorterUtilization || [], options);

    // v1：单 Area 用该 areaSegments 纬带的“最宽/最窄”东西格距做两个口径，
    // 不要求用户输入粘贴基准。宽格距只覆盖不了的给提示；窄格距仍覆盖不了的给警告。
    // 指定 options.eastWestMeters（生成器“按推荐基准生成”）时改用单一口径：
    // 按该基准纬度的东西格距直接判定，不再做宽/窄双口径。
    const areas = graph.areas || [];
    let placement;
    let eastWestMetersWide = BLUEPRINT_GRID_METERS;
    let eastWestMetersNarrow = BLUEPRINT_GRID_METERS;
    const anchorEastWest = Number.isFinite(options.eastWestMeters) && options.eastWestMeters > 0
        ? options.eastWestMeters
        : null;
    const anchorEastWestAt = typeof options.eastWestAt === 'function' ? options.eastWestAt : null;
    if (anchorEastWestAt) {
        placement = {
            mode: 'anchor-east-west-per-row',
            eastWestMetersWide: null,
            eastWestMetersNarrow: null,
            northSouthMeters: BLUEPRINT_GRID_METERS,
            warnings: [],
        };
    } else if (anchorEastWest) {
        eastWestMetersWide = anchorEastWest;
        eastWestMetersNarrow = anchorEastWest;
        placement = {
            mode: 'anchor-east-west',
            eastWestMetersWide,
            eastWestMetersNarrow,
            northSouthMeters: BLUEPRINT_GRID_METERS,
            warnings: [],
        };
    } else if (areas.length === 1) {
        const area = areas[0];
        const band = widestBandForSegments(area.areaSegments);
        if (band) {
            const wideRow = band.low <= 0 && band.high >= 0
                ? 0
                : (band.low > 0 ? band.low : band.high);
            const narrowRow = Math.abs(band.low) >= Math.abs(band.high) ? band.low : band.high;
            eastWestMetersWide = eastWestAtRow(band.seg, wideRow);
            eastWestMetersNarrow = eastWestAtRow(band.seg, narrowRow);
            placement = {
                mode: 'single-area-wide-narrow',
                areaSegments: area.areaSegments,
                band,
                wideRow,
                narrowRow,
                widestLatitude: wideRow * LATITUDE_STEP,
                eastWestMetersWide,
                eastWestMetersNarrow,
                northSouthMeters: BLUEPRINT_GRID_METERS,
                heightMeters: BLUEPRINT_HEIGHT_METERS,
                warnings: [],
            };
        } else {
            placement = {
                mode: 'fallback-constant',
                eastWestMetersWide,
                eastWestMetersNarrow,
                northSouthMeters: BLUEPRINT_GRID_METERS,
                warnings: [`Area 分段数 ${area.areaSegments} 未匹配纬带，按恒定格距近似`],
            };
        }
    } else {
        placement = {
            mode: 'fallback-constant',
            eastWestMetersWide,
            eastWestMetersNarrow,
            northSouthMeters: BLUEPRINT_GRID_METERS,
            warnings: [`蓝图有 ${areas.length} 个 Area；v1 仅对单 Area 做纬向宽/窄近似，本次退回恒定格距`],
        };
    }

    const wide = evaluateSpacing(graph, anchorEastWestAt || eastWestMetersWide, coverRadius, connectDistance);
    const narrow = evaluateSpacing(graph, anchorEastWestAt || eastWestMetersNarrow, coverRadius, connectDistance);

    const warningMap = new Map();
    for (const entry of narrow.uncovered) {
        warningMap.set(consumerKey(entry), {
            ...entry,
            severity: 'warning',
            distanceWide: wide.uncoveredByKey.get(consumerKey(entry))?.nearestPoleDistance ?? null,
            distanceNarrow: entry.nearestPoleDistance,
        });
    }
    const hintMap = new Map();
    for (const entry of wide.uncovered) {
        const key = consumerKey(entry);
        if (warningMap.has(key)) continue;
        hintMap.set(key, {
            ...entry,
            severity: 'hint',
            distanceWide: entry.nearestPoleDistance,
            distanceNarrow: narrow.uncoveredByKey.get(key)?.nearestPoleDistance ?? null,
        });
    }
    const uncoveredWarning = [...warningMap.values()];
    const uncoveredHint = [...hintMap.values()];
    const uncovered = [...uncoveredWarning, ...uncoveredHint].sort((a, b) => a.index - b.index);

    const counts = wide.consumers.reduce((acc, consumer) => {
        acc[consumer.kind] = (acc[consumer.kind] || 0) + 1;
        return acc;
    }, {});

    const warnings = [];
    if (wide.consumers.length > 0 && wide.poles.length === 0) {
        warnings.push({
            code: ANALYSIS_WARNING.POWER_UNCOVERED,
            message: `蓝图有 ${wide.consumers.length} 个用电建筑，但没有任何电力节点（2201 电力感应塔 / 卫星配电站）`,
        });
    } else if (uncoveredWarning.length > 0) {
        const summary = summarizeUncovered(uncoveredWarning);
        warnings.push({
            code: ANALYSIS_WARNING.POWER_UNCOVERED,
            message: `${uncoveredWarning.length} 个用电建筑在窄格距下仍未覆盖（${summary}；` +
                `首个：${uncoveredWarning[0].kind} ${uncoveredWarning[0].index}）`,
            indexes: uncoveredWarning.map((entry) => entry.index),
        });
    }
    if (uncoveredHint.length > 0) {
        warnings.push({
            code: ANALYSIS_WARNING.POWER_COVERAGE_HINT,
            severity: 'hint',
            message: `${uncoveredHint.length} 个用电建筑仅在宽格距下未覆盖（${summarizeUncovered(uncoveredHint)}；` +
                '实际是否通电取决于粘贴纬度，属提示而非确定错误）',
            indexes: uncoveredHint.map((entry) => entry.index),
        });
    }
    if (narrow.networks > 1) {
        warnings.push({
            code: ANALYSIS_WARNING.POWER_MULTI_NETWORK,
            message: `蓝图内电力节点在窄格距下仍分成 ${narrow.networks} 个互不连通的电网（连接距离取两端较大值：电塔 ${connectDistance} m / 卫星配电站 ${SUBSTATION_CONNECT_DISTANCE} m）`,
        });
    } else if (wide.networks > 1) {
        warnings.push({
            code: ANALYSIS_WARNING.POWER_COVERAGE_HINT,
            severity: 'hint',
            message: `宽格距下电力节点分成 ${wide.networks} 个电网，窄格距下为 1 个；取决于粘贴纬度`,
        });
    }

    return {
        ok: uncoveredWarning.length === 0 &&
            (wide.poles.length > 0 ? narrow.networks === 1 : wide.consumers.length === 0),
        coverRadius,
        connectDistance,
        poles: wide.poles.length,
        substations: wide.poles.filter((pole) => pole.substation).length,
        consumers: wide.consumers.length,
        counts,
        uncovered,
        uncoveredWarning,
        uncoveredHint,
        uncoveredWide: wide.uncovered,
        uncoveredNarrow: narrow.uncovered,
        networks: narrow.networks,
        networksWide: wide.networks,
        networksNarrow: narrow.networks,
        positionSource: placement.mode,
        placement,
        assumption: placement.mode === 'anchor-east-west-per-row'
            ? '按推荐纬度的逐行东西格距（cos(lat)·1.256637 m，逐格取实际行）；' +
                `南北 ${BLUEPRINT_GRID_METERS.toFixed(3)} m；高度归一化忽略`
            : placement.mode === 'anchor-east-west'
                ? `按推荐基准纬度的东西格距 ${eastWestMetersWide.toFixed(3)} m 单口径（生成器按基准生成）；` +
                    `南北 ${BLUEPRINT_GRID_METERS.toFixed(3)} m；高度归一化忽略`
                : placement.mode === 'single-area-wide-narrow'
                    ? `按单 Area 宽/窄格距双口径：东西宽 ${eastWestMetersWide.toFixed(3)} m、窄 ${eastWestMetersNarrow.toFixed(3)} m；` +
                        `南北 ${BLUEPRINT_GRID_METERS.toFixed(3)} m；高度归一化忽略`
                    : `按恒定网格 ${BLUEPRINT_GRID_METERS.toFixed(3)} m/格近似；高度归一化忽略`,
        gridMeters: BLUEPRINT_GRID_METERS,
        surfaceRadius: POWER_SURFACE_RADIUS,
        consumption,
        warnings,
    };
}

/**
 * 按一个东西格距评估覆盖/电网；南北固定 1.256637 m，高度忽略。
 * @param {Object} graph
 * @param {number|((y:number)=>number)} eastWestMeters 标量或逐行函数
 * @returns {{poles: Array, consumers: Array, uncovered: Array, uncoveredByKey: Map<string, Object>, networks: number}}
 */
function evaluateSpacing(graph, eastWestMeters, coverRadius, connectDistance) {
    const ewAt = (y) => {
        if (typeof eastWestMeters === 'function') {
            const value = Number(eastWestMeters(y));
            if (Number.isFinite(value) && value > 0) return value;
        }
        return Number.isFinite(eastWestMeters) && eastWestMeters > 0
            ? eastWestMeters
            : BLUEPRINT_GRID_METERS;
    };
    const positionFor = (building) => {
        const y = Number(building.localOffset?.y) || 0;
        return {
            x: (Number(building.localOffset?.x) || 0) * ewAt(y),
            y: y * BLUEPRINT_GRID_METERS,
            z: 0,
        };
    };

    const poles = [];
    for (const building of graph.buildings) {
        if (building.itemId === POWER_NODE_ITEM_ID) {
            poles.push({
                index: building.index, position: positionFor(building),
                coverRadius, connectDistance, substation: false,
            });
        } else if (building.itemId === ORBITAL_SUBSTATION_ITEM_ID) {
            poles.push({
                index: building.index, position: positionFor(building),
                coverRadius: SUBSTATION_COVER_RADIUS,
                connectDistance: SUBSTATION_CONNECT_DISTANCE,
                substation: true,
            });
        }
    }
    poles.sort((a, b) => a.index - b.index);

    const consumers = [];
    const addConsumer = (kind, index, building) => {
        consumers.push({kind, index, position: positionFor(building)});
    };
    const machineIndexes = new Set(graph.machines.keys());
    for (const machine of graph.machines.values()) addConsumer('machine', machine.index, machine.record);
    // 堆叠实验室的根层已聚合进 graph.machines；其余层仍是用电实体，补回消费者计数。
    // 分馏塔组黑盒折叠同理：非根塔已删出 machines，但每台仍是独立用电实体。
    for (const building of graph.buildings) {
        if ((LAB_ITEM_IDS.includes(building.itemId) || building.itemId === FRACTIONATOR_ITEM_ID)
            && !machineIndexes.has(building.index)) {
            addConsumer('machine', building.index, building);
        }
    }
    for (const inserter of graph.inserters.values()) addConsumer('inserter', inserter.index, inserter.record);
    for (const station of graph.stations.values()) addConsumer('station', station.index, station.record);
    for (const sprayer of graph.sprayers.values()) addConsumer('sprayer', sprayer.index, sprayer.record);
    for (const building of graph.buildings) {
        if (building.itemId === 2030) addConsumer('monitor', building.index, building);
    }
    consumers.sort((a, b) => a.index - b.index);

    const uncovered = [];
    const uncoveredByKey = new Map();
    for (const consumer of consumers) {
        let nearest = Infinity;
        let covered = false;
        for (const pole of poles) {
            const dist = distance(consumer.position, pole.position);
            nearest = Math.min(nearest, dist);
            if (dist <= pole.coverRadius + EPSILON) covered = true;
        }
        if (!covered) {
            const entry = {
                kind: consumer.kind,
                index: consumer.index,
                distance: nearest,
                nearestPoleDistance: nearest,
            };
            uncovered.push(entry);
            uncoveredByKey.set(consumerKey(entry), entry);
        }
    }

    return {
        poles,
        consumers,
        uncovered,
        uncoveredByKey,
        networks: countNetworks(poles),
    };
}

function consumerKey(entry) {
    return `${entry.kind}|${entry.index}`;
}

function summarizeUncovered(entries) {
    const byKind = entries.reduce((acc, entry) => {
        const label = CONSUMER_LABELS[entry.kind] || entry.kind;
        acc[label] = (acc[label] || 0) + 1;
        return acc;
    }, {});
    return Object.entries(byKind).map(([label, count]) => `${label} ${count}`).join('、');
}

/**
 * 分拣器平均功耗近似。
 *
 * 原生：工作阶段按 workEnergyPerTick，待机按 idleEnergyPerTick；工作功率与速度成正比，
 * 因此“每件货物的工作时耗”近似相同，平均功耗主要由工作占比（duty）决定。
 * 本分析用静态带流测得的 实际流量/额定容量 作为 duty；未测到的按 0（待机）处理。
 *
 * @param {Object} graph
 * @param {Array<{index: number, utilization: number}>} utilization
 * @param {{workKw?: Object, idleKw?: number}} [options]
 * @returns {Object}
 */
export function estimateInserterPower(graph, utilization = [], options = {}) {
    const workKw = options.workKw || INSERTER_WORK_KW;
    const idleKw = Number(options.idleKw) > 0 ? Number(options.idleKw) : INSERTER_IDLE_KW;
    const usageByIndex = new Map(utilization.map((entry) => [entry.index, entry]));
    const byLevel = new Map();
    let totalKw = 0;
    let idleKwTotal = 0;
    let workKwTotal = 0;
    for (const inserter of graph.inserters?.values?.() || []) {
        if (inserter.invalid) continue;
        const work = Number(workKw[inserter.itemId]);
        if (!(work > 0)) continue;
        const usage = usageByIndex.get(inserter.index);
        let duty;
        if (inserter.itemId === 2014) {
            const beltBelt = inserter.from?.kind === 'belt' && inserter.to?.kind === 'belt';
            const capacity = beltBelt
                ? (Number(usage?.capacity) > 0 ? usage.capacity : 7200)
                : WHITE_INSERTER_DEVICE_CAPACITY;
            duty = capacity > 0 ? Math.min(1, (Number(usage?.flow) || 0) / capacity) : 0;
        } else {
            duty = Math.max(0, Math.min(1, Number(usage?.utilization) || 0));
        }
        const average = idleKw + (work - idleKw) * duty;
        totalKw += average;
        idleKwTotal += idleKw;
        workKwTotal += work;

        if (!byLevel.has(inserter.itemId)) {
            byLevel.set(inserter.itemId, {
                itemId: inserter.itemId,
                count: 0,
                dutySum: 0,
                idleKw,
                workKw: work,
                averageKw: 0,
                totalKw: 0,
            });
        }
        const group = byLevel.get(inserter.itemId);
        group.count += 1;
        group.dutySum += duty;
        group.totalKw += average;
        group.averageKw = group.totalKw / group.count;
    }
    const levels = [...byLevel.values()].map((entry) => ({
        ...entry,
        averageDuty: entry.count > 0 ? entry.dutySum / entry.count : 0,
    }));
    return {
        inserters: {
            count: levels.reduce((sum, entry) => sum + entry.count, 0),
            totalKw: round2(totalKw),
            idleOnlyKw: round2(idleKwTotal),
            fullWorkKw: round2(workKwTotal),
            byLevel: levels.map((entry) => ({
                itemId: entry.itemId,
                count: entry.count,
                averageDuty: round3(entry.averageDuty),
                idleKw: entry.idleKw,
                workKw: entry.workKw,
                averageKw: round2(entry.averageKw),
                totalKw: round2(entry.totalKw),
                capacityBasis: entry.itemId === 2014 ? 'device 600 / belt-belt 4x' : 'rated',
            })),
            assumptions: {
                idleKw,
                workKw,
                dutySource: 'static-flow utilization',
                whiteInserter: '2014 工作功率144kW；耗电容量：设备端 600/min（360×5/3），带↔带 4×带速',
            },
            unverified: [],
        },
    };
}

function round2(value) {
    return Math.round(value * 100) / 100;
}

function round3(value) {
    return Math.round(value * 1000) / 1000;
}

/**
 * 电塔连通分量数（3D 距离 ≤ connectDistance 连边）。
 * @param {Array<{index: number, position: {x: number, y: number, z: number}}>} poles
 * @param {number} connectDistance
 * @returns {number}
 */
/**
 * 找到某分段数对应的、最靠赤道的纬带（南北对称取任意一侧；跨赤道带取唯一）。
 * @param {number} segments
 * @returns {{low:number, high:number, seg:number, height:number}|null}
 */
function widestBandForSegments(segments) {
    const candidates = nativeBands().filter((band) => band.seg === segments);
    if (candidates.length === 0) return null;
    return candidates.sort((a, b) => Math.min(Math.abs(a.low), Math.abs(a.high)) -
        Math.min(Math.abs(b.low), Math.abs(b.high)))[0];
}

function eastWestAtRow(segments, row) {
    const latitude = row * LATITUDE_STEP;
    return 200 * Math.cos(latitude) * (2 * Math.PI / (segments * 5));
}

function countNetworks(poles) {
    if (poles.length === 0) return 0;
    const parent = new Map();
    for (const pole of poles) parent.set(pole.index, pole.index);
    const find = (x) => {
        let root = x;
        while (parent.get(root) !== root) root = parent.get(root);
        let cursor = x;
        while (parent.get(cursor) !== root) {
            const next = parent.get(cursor);
            parent.set(cursor, root);
            cursor = next;
        }
        return root;
    };
    for (let i = 0; i < poles.length; i += 1) {
        for (let j = i + 1; j < poles.length; j += 1) {
            // 连接距离取两端较大值（官方 PowerSystem：max(connDistance2) 判定连边）
            const edgeDistance = Math.max(poles[i].connectDistance, poles[j].connectDistance);
            if (distance(poles[i].position, poles[j].position) <= edgeDistance + EPSILON) {
                const a = find(poles[i].index);
                const b = find(poles[j].index);
                if (a !== b) parent.set(b, a);
            }
        }
    }
    const roots = new Set();
    for (const pole of poles) roots.add(find(pole.index));
    return roots.size;
}

function distance(a, b) {
    // position 是 x×东西格距、y×1.2566 的切平面点；再换成原生球面弦长。
    const dx = a.x - b.x;
    const dy = a.y - b.y;
    const dz = a.z - b.z;
    return planarToSurfaceChord(Math.sqrt(dx * dx + dy * dy + dz * dz));
}
