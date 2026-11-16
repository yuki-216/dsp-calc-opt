/**
 * 供电校验（实施计划 B1）：2201 电力感应塔覆盖 + 蓝图内单电网。
 *
 * 口径：
 *  - 覆盖：消费者“接电位置”到最近电塔的球面弦长 ≤ 10.5 m；
 *  - 电网：电塔两两弦长 ≤ 22.5 m 连边，并查集，要求蓝图内单连通分量；
 *  - 不检查发电量、燃料或外部供电能力；
 *  - 蓝图 localOffset_x/y 是经纬网格，1 格≈1.256637 m（不是米）；z 是 1.333333 m
 *    高度单位。原生 PowerSystem 会把节点/消费者按自身 alt 归一化到同一球面，因此
 *    高度 z 不参与覆盖/连接距离；
 *  - 已反编译核对 PowerSystem.NewConsumerComponent：接电点 = 实体位置（堆叠建筑沿
 *    连接槽 13/15 上溯到顶层）。堆叠建筑顶层的水平位置与底层相同，仍用建造原点近似。
 */

import {ANALYSIS_WARNING} from './rules.js';
import {
    BLUEPRINT_GRID_METERS, POWER_SURFACE_RADIUS,
    blueprintPointToMeters, planarToSurfaceChord,
} from './coordinates.js';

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

    const poles = [];
    for (const building of graph.buildings) {
        if (building.itemId === POWER_NODE_ITEM_ID) {
            poles.push({
                index: building.index,
                position: blueprintPointToMeters(building.localOffset, {includeHeight: false}),
            });
        }
    }
    poles.sort((a, b) => a.index - b.index);

    const consumers = [];
    const addConsumer = (kind, index, position) => {
        consumers.push({
            kind,
            index,
            position: blueprintPointToMeters(position, {includeHeight: false}),
        });
    };
    for (const machine of graph.machines.values()) {
        addConsumer('machine', machine.index, machine.record.localOffset);
    }
    for (const inserter of graph.inserters.values()) {
        addConsumer('inserter', inserter.index, inserter.record.localOffset);
    }
    for (const station of graph.stations.values()) {
        addConsumer('station', station.index, station.record.localOffset);
    }
    for (const sprayer of graph.sprayers.values()) {
        addConsumer('sprayer', sprayer.index, sprayer.record.localOffset);
    }
    for (const building of graph.buildings) {
        if (building.itemId === 2030) {
            addConsumer('monitor', building.index, building.localOffset);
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
            message: `供电按蓝图网格 1 格=${BLUEPRINT_GRID_METERS.toFixed(3)} m 折算；高度已按原生归一化忽略，` +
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
        positionSource: 'blueprint-grid-to-surface-chord',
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
    // 两个 position 已换算成米且 z=0；先得切平面距离，再换成原生 PowerSystem 的球面弦长。
    const dx = a.x - b.x;
    const dy = a.y - b.y;
    const dz = a.z - b.z;
    return planarToSurfaceChord(Math.sqrt(dx * dx + dy * dy + dz * dz));
}
