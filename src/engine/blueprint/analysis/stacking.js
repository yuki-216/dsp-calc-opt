/**
 * 集装层数与喷涂状态沿带传播。
 *
 * 规则（CONTEXT / 实施计划 A4）：
 *  - 层数上限 4；信号 C=0 → 1 层，C>4 → 4 层；
 *  - 物流塔出带默认 4 层；无信号无头带默认 1 层；
 *  - 自动集装机（2040）1→2、2→4，封顶 4；
 *  - 喷涂机对所在带及其下游生效；带信号 B 是边界喷涂状态（B=0 表示无喷涂）；
 *  - 物理带速 = 360/720/1800；运输容量 = 物理带速 × 当前层数。
 */

import {
    MAX_STACK_LAYERS,
    beltPhysicalSpeed,
    beltTransportCapacity,
    parseBeltSignal,
} from './rules.js';

/**
 * 设备贴带索引：beltIndex → 喷涂机等级列表 / 集装机数量
 * @param {Object} graph
 * @returns {{sprayers: Map<number, number[]>, pilers: Map<number, number>}}
 */
export function indexBeltDevices(graph) {
    const sprayers = new Map();
    for (const sprayer of graph.sprayers.values()) {
        if (!sprayer.attachedBelt || !sprayer.effective) continue;
        const list = sprayers.get(sprayer.attachedBelt) || [];
        list.push(sprayer.level);
        sprayers.set(sprayer.attachedBelt, list);
    }
    const pilers = new Map();
    for (const piler of graph.pilers.values()) {
        if (!piler.attachedBelt) continue;
        pilers.set(piler.attachedBelt, (pilers.get(piler.attachedBelt) || 0) + 1);
    }
    return {sprayers, pilers};
}

/**
 * 无信号时带头的默认层数：塔出带 4，其余 1。
 * @param {Object} belt
 * @returns {number}
 */
export function defaultHeadLayers(belt) {
    if (belt.headSource?.kind === 'station') return MAX_STACK_LAYERS;
    return 1;
}

/**
 * 带链头部状态（优先使用带自身信号；合并点由调用方给出上游层数）。
 * @param {Object} belt
 * @param {{format?: string, upstreamLayers?: number[], upstreamSprayLevels?: number[]}} options
 * @returns {{layers: number, sprayLevel: number}}
 */
export function headState(belt, options = {}) {
    const signal = parseBeltSignal(belt.parameters, {
        format: options.format,
        markerMode: options.markerMode,
    });
    let layers;
    if (signal.hasSignal) {
        layers = signal.stackLayers;
    } else if (options.upstreamLayers && options.upstreamLayers.length > 0) {
        layers = Math.min(...options.upstreamLayers);
    } else {
        layers = defaultHeadLayers(belt);
    }
    let sprayLevel;
    if (signal.hasSignal) {
        sprayLevel = signal.sprayLevel;
    } else if (options.upstreamSprayLevels && options.upstreamSprayLevels.length > 0) {
        sprayLevel = Math.max(...options.upstreamSprayLevels);
    } else {
        sprayLevel = 0;
    }
    return {layers, sprayLevel};
}

/**
 * 处理一个带格：先套用本带信号（若在链中段重新声明），再套用喷涂机/集装机，
 * 最后给出该格的运输容量。
 *
 * @param {Object} belt
 * @param {{layers: number, sprayLevel: number}} state
 * @param {{sprayers: Map<number, number[]>, pilers: Map<number, number>}} devices
 * @param {{format?: string}} options
 * @returns {{layers: number, sprayLevel: number, capacity: number, sprayerLevels: number[]}}
 */
export function advanceCell(belt, state, devices, options = {}) {
    const signal = parseBeltSignal(belt.parameters, {
        format: options.format,
        markerMode: options.markerMode,
    });
    let layers = state.layers;
    let sprayLevel = state.sprayLevel;
    if (signal.hasSignal) {
        layers = signal.stackLayers;
        sprayLevel = signal.sprayLevel;
    }

    const sprayerLevels = devices.sprayers.get(belt.index) || [];
    for (const level of sprayerLevels) {
        if (level > sprayLevel) sprayLevel = level;
    }

    const pilerCount = devices.pilers.get(belt.index) || 0;
    for (let i = 0; i < pilerCount; i += 1) {
        layers = Math.min(MAX_STACK_LAYERS, layers * 2);
    }

    return {
        layers,
        sprayLevel,
        capacity: beltTransportCapacity(belt.level, layers),
        sprayerLevels,
    };
}

export {beltPhysicalSpeed};
