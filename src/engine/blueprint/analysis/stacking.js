/**
 * 集装层数与喷涂状态沿带传播。
 *
 * 规则（CONTEXT / docs/蓝图分析器.md §4；v1.1 起不读取带标记代号）：
 *  - 层数上限 4；物流塔出带默认 4 层，无头带默认 1 层；
 *  - 自动集装机（2040）1→2、2→4，封顶 4；
 *  - 喷涂机对所在带及其下游生效；带信号 B 不再作为喷涂等级来源；
 *  - 物理带速 = 360/720/1800；运输容量 = 物理带速 × 当前层数。
 */

import {MAX_STACK_LAYERS, beltTransportCapacity} from './rules.js';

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
 * 带头的默认层数：塔出带按 `stationLayers`（默认 4），其余（无头原料带）1。
 *
 * 塔出带的实际堆叠层数 = min(集装科技上限, 塔自身「输出堆叠」选项)，两者都是
 * 玩家侧状态、蓝图里不保存。所以这里只接受一个全图统一参数，由调用方注入；
 * 生成器写蓝图时仍按 4 层硬编码（那是生成侧口径，与分析口径解耦）。
 *
 * @param {Object} belt
 * @param {number} [stationLayers] 塔出带堆叠层数（1..4）
 * @returns {number}
 */
export function defaultHeadLayers(belt, stationLayers = MAX_STACK_LAYERS) {
    if (belt.headSource?.kind === 'station') {
        const layers = Math.round(Number(stationLayers));
        if (!Number.isFinite(layers)) return MAX_STACK_LAYERS;
        return Math.min(MAX_STACK_LAYERS, Math.max(1, layers));
    }
    return 1;
}

/**
 * 带链头部状态（合并点由调用方给出上游层数；带自身标记代号不参与）。
 * @param {Object} belt
 * @param {{upstreamLayers?: number[], upstreamSprayLevels?: number[],
 *          stationLayers?: number}} options
 * @returns {{layers: number, sprayLevel: number}}
 */
export function headState(belt, options = {}) {
    // 分析器不读取带标记代号/信号；层数只看塔出带默认与上游并带，喷涂只看上游/喷涂机。
    const layers = options.upstreamLayers && options.upstreamLayers.length > 0
        ? Math.min(...options.upstreamLayers)
        : defaultHeadLayers(belt, options.stationLayers);
    const sprayLevel = options.upstreamSprayLevels && options.upstreamSprayLevels.length > 0
        ? Math.max(...options.upstreamSprayLevels)
        : 0;
    return {layers, sprayLevel};
}

/**
 * 处理一个带格：套用喷涂机/集装机，最后给出该格的运输容量。
 *
 * @param {Object} belt
 * @param {{layers: number, sprayLevel: number}} state
 * @param {{sprayers: Map<number, number[]>, pilers: Map<number, number>}} devices
 * @returns {{layers: number, sprayLevel: number, capacity: number, sprayerLevels: number[]}}
 */
export function advanceCell(belt, state, devices) {
    let layers = state.layers;
    let sprayLevel = state.sprayLevel;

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
