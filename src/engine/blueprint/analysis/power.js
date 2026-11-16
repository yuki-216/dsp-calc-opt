/**
 * 供电校验（实施计划 B1）：2201 电力感应塔覆盖 + 蓝图内单电网。
 *
 * 口径：
 *  - 覆盖：消费者“接电位置”到最近电塔距离 ≤ 10.5 m；
 *  - 电网：电塔两两距离 ≤ 22.5 m 连边，并查集，要求蓝图内单连通分量；
 *  - 不检查发电量、燃料或外部供电能力；
 *  - 已反编译核对 PowerSystem.NewConsumerComponent：接电点 = 实体位置（堆叠建筑沿
 *    连接槽 13/15 上溯到顶层）。普通建筑用 localOffset 准确；堆叠建筑尚未建模。
 */

import {ANALYSIS_WARNING} from './rules.js';

export const POWER_NODE_ITEM_ID = 2201;
export const POWER_COVER_RADIUS = 10.5;
export const POWER_CONNECT_DISTANCE = 22.5;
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

    const poles = [];
    for (const building of graph.buildings) {
        if (building.itemId === POWER_NODE_ITEM_ID) {
            poles.push({index: building.index, position: building.localOffset});
        }
    }
    poles.sort((a, b) => a.index - b.index);

    const consumers = [];
    const addConsumer = (kind, index, position) => {
        consumers.push({kind, index, position});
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
        warnings.push({
            code: ANALYSIS_WARNING.POWER_UNCOVERED,
            message: `${uncovered.length} 个用电建筑不在 2201 覆盖内（首个：${CONSUMER_LABELS[first.kind] || first.kind} ` +
                `${first.index}，最近电塔 ${first.nearestPoleDistance === null ? '无' : first.nearestPoleDistance.toFixed(2) + ' m'}）`,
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
            message: '供电位置按建造原点计算，未含 PowerDesc 接电点偏移；结论为离线近似',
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
        positionSource: 'building-origin',
        warnings,
    };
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
    const dx = a.x - b.x;
    const dy = a.y - b.y;
    const dz = a.z - b.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
}
