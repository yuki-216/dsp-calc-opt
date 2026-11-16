/**
 * 供电校验（实施计划 B1）：2201 电力感应塔覆盖 + 蓝图内单电网。
 *
 * 口径：
 *  - 覆盖：消费者“接电位置”到最近电塔的球面弦长 ≤ 10.5 m；
 *  - 电网：电塔两两弦长 ≤ 22.5 m 连边，并查集，要求蓝图内单连通分量；
 *  - 不检查发电量、燃料或外部供电能力；
 *  - 蓝图 localOffset_x/y 是经纬网格，z 是 1.333333 m 高度单位。原生 PowerSystem 会把
 *    节点/消费者按自身 alt 归一化到同一球面，因此高度 z 不参与覆盖/连接距离；
 *  - v1 只支持单 Area：用 preview/surface-mapping 的纬带落位把 Area 放在该分段纬带内
 *    最靠赤道的位置（东西向格距最大 = 最保守），再按球面位置算弦长。这样无需用户输入
 *    粘贴基准；多 Area/半球蓝图留到 v2。
 *  - 已反编译核对 PowerSystem.NewConsumerComponent：接电点 = 实体位置（堆叠建筑沿
 *    连接槽 13/15 上溯到顶层）。堆叠建筑顶层的水平位置与底层相同，仍用建造原点近似。
 */

import {ANALYSIS_WARNING} from './rules.js';
import {
    BLUEPRINT_GRID_METERS, BLUEPRINT_HEIGHT_METERS, POWER_SURFACE_RADIUS,
    planarToSurfaceChord,
} from './coordinates.js';
import {nativeBands, LATITUDE_STEP} from '../preview/surface-mapping.js';

export const POWER_NODE_ITEM_ID = 2201;
export const POWER_COVER_RADIUS = 10.5;
export const POWER_CONNECT_DISTANCE = 22.5;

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

    // v1：单 Area 取该 areaSegments 纬带中“最靠赤道”的行作为最宽东西格距，
    // 对整张图统一使用这个保守值；不要求用户输入粘贴基准。多 Area 留到 v2。
    const areas = graph.areas || [];
    let placement = null;
    let eastWestMeters = BLUEPRINT_GRID_METERS;
    if (areas.length === 1) {
        const area = areas[0];
        const band = widestBandForSegments(area.areaSegments);
        if (band) {
            const widestRow = band.low <= 0 && band.high >= 0
                ? 0
                : (band.low > 0 ? band.low : band.high);
            const widestLatitude = widestRow * LATITUDE_STEP;
            eastWestMeters = 200 * Math.cos(widestLatitude) * (2 * Math.PI / (band.seg * 5));
            placement = {
                mode: 'single-area-widest',
                areaSegments: area.areaSegments,
                band,
                widestRow,
                widestLatitude,
                eastWestMeters,
                northSouthMeters: BLUEPRINT_GRID_METERS,
                heightMeters: BLUEPRINT_HEIGHT_METERS,
                warnings: [],
            };
        } else {
            placement = {
                mode: 'fallback-constant',
                warnings: [`Area 分段数 ${area.areaSegments} 未匹配纬带，按恒定格距近似`],
            };
        }
    } else {
        placement = {
            mode: 'fallback-constant',
            warnings: [`蓝图有 ${areas.length} 个 Area；v1 仅对单 Area 做纬向最宽近似，本次退回恒定格距`],
        };
    }

    const positionFor = (building) => ({
        x: (Number(building.localOffset?.x) || 0) * eastWestMeters,
        y: (Number(building.localOffset?.y) || 0) * BLUEPRINT_GRID_METERS,
        z: 0,
    });

    const poles = [];
    for (const building of graph.buildings) {
        if (building.itemId === POWER_NODE_ITEM_ID) {
            poles.push({index: building.index, position: positionFor(building)});
        }
    }
    poles.sort((a, b) => a.index - b.index);

    const consumers = [];
    const addConsumer = (kind, index, building) => {
        consumers.push({kind, index, position: positionFor(building)});
    };
    for (const machine of graph.machines.values()) {
        addConsumer('machine', machine.index, machine.record);
    }
    for (const inserter of graph.inserters.values()) {
        addConsumer('inserter', inserter.index, inserter.record);
    }
    for (const station of graph.stations.values()) {
        addConsumer('station', station.index, station.record);
    }
    for (const sprayer of graph.sprayers.values()) {
        addConsumer('sprayer', sprayer.index, sprayer.record);
    }
    for (const building of graph.buildings) {
        if (building.itemId === 2030) {
            addConsumer('monitor', building.index, building);
        }
    }
    consumers.sort((a, b) => a.index - b.index);

    const uncovered = [];
    for (const consumer of consumers) {
        let nearest = Infinity;
        for (const pole of poles) {
            nearest = Math.min(nearest, distance(consumer.position, pole.position));
        }
        if (nearest > coverRadius + EPSILON) {
            uncovered.push({
                kind: consumer.kind,
                index: consumer.index,
                distance: Number.isFinite(nearest) ? nearest : null,
                nearestPoleDistance: Number.isFinite(nearest) ? nearest : null,
            });
        }
    }

    const networks = countNetworks(poles, connectDistance);
    const counts = consumers.reduce((acc, consumer) => {
        acc[consumer.kind] = (acc[consumer.kind] || 0) + 1;
        return acc;
    }, {});

    const warnings = [];
    if (consumers.length > 0 && poles.length === 0) {
        warnings.push({
            code: ANALYSIS_WARNING.POWER_UNCOVERED,
            message: `蓝图有 ${consumers.length} 个用电建筑，但没有任何 2201 电力感应塔`,
        });
    } else if (uncovered.length > 0) {
        const first = uncovered[0];
        const byKind = uncovered.reduce((acc, entry) => {
            const label = CONSUMER_LABELS[entry.kind] || entry.kind;
            acc[label] = (acc[label] || 0) + 1;
            return acc;
        }, {});
        const summary = Object.entries(byKind).map(([label, count]) => `${label} ${count}`).join('、');
        warnings.push({
            code: ANALYSIS_WARNING.POWER_UNCOVERED,
            message: `${uncovered.length} 个用电建筑不在 2201 覆盖内（${summary}；首个：` +
                `${CONSUMER_LABELS[first.kind] || first.kind} ${first.index}，最近电塔 ` +
                `${first.nearestPoleDistance === null ? '无' : first.nearestPoleDistance.toFixed(2) + ' m'}）`,
        });
    }
    if (networks > 1) {
        warnings.push({
            code: ANALYSIS_WARNING.POWER_MULTI_NETWORK,
            message: `蓝图内 2201 电塔分成 ${networks} 个互不连通的电网（连接距离 ${connectDistance} m）`,
        });
    }
    if (poles.length > 0 || consumers.length > 0) {
        warnings.push({
            code: ANALYSIS_WARNING.POWER_POSITION_APPROX,
            message: placement.mode === 'single-area-widest'
                ? `供电按单 Area 最宽纬向近似（${placement.areaSegments} 段纬带，` +
                    `东西格距 ${placement.eastWestMeters.toFixed(3)} m、南北 ${placement.northSouthMeters.toFixed(3)} m）；` +
                    '高度按原生归一化忽略，接电点按建造原点近似'
                : `供电按恒定网格 ${BLUEPRINT_GRID_METERS.toFixed(3)} m/格近似；高度按原生归一化忽略，` +
                    '接电点按建造原点近似，结论为离线近似',
        });
    }

    return {
        ok: uncovered.length === 0 && (poles.length > 0 ? networks === 1 : consumers.length === 0),
        coverRadius,
        connectDistance,
        poles: poles.length,
        consumers: consumers.length,
        counts,
        uncovered,
        networks,
        positionSource: placement.mode,
        placement,
        gridMeters: BLUEPRINT_GRID_METERS,
        surfaceRadius: POWER_SURFACE_RADIUS,
        consumption,
        warnings,
    };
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

function countNetworks(poles, connectDistance) {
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
            if (distance(poles[i].position, poles[j].position) <= connectDistance + EPSILON) {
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
