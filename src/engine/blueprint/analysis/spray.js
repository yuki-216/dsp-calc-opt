/**
 * 喷涂：有效喷涂机、供料带等级、带信号 B、全图唯一增产剂等级。
 *
 * 规则（实施计划 A3 / CONTEXT）：
 *  - 2313 必须有实际涂料进料（带→喷涂机 或 分拣器→喷涂机）；无供料 = 无效；
 *  - 供料带标记 1141/1142/1143 → 等级 1/2/3；无标记按全局 Mk.III 默认；
 *  - 带信号 B 也可提供喷涂等级（B=1/2..3/4..9）；
 *  - 全图收集到的等级必须唯一，否则整图拒绝。
 */

import {
    ANALYSIS_ERROR, ANALYSIS_WARNING, AnalysisError,
    PROLIFERATOR_ITEM_LEVEL, parseBeltSignal,
} from './rules.js';

/** 喷涂机/集装机与带格的贴合容差（米）：游戏记录里约 0.001 m */
const ATTACH_EPSILON = 0.02;

/**
 * 按位置把喷涂机/自动集装机贴到带格上。
 * 喷涂机本体与带格同坐标（记录误差 < 0.001 m）；找不到带格时标记无效。
 * @param {Object} graph
 */
export function attachBeltDevices(graph) {
    const belts = [...graph.belts.values()];
    const nearestBelt = (device) => {
        let best = null;
        let bestDistance = Infinity;
        for (const belt of belts) {
            if (belt.areaIndex !== device.record.areaIndex) continue;
            const dx = belt.localOffset.x - device.record.localOffset.x;
            const dy = belt.localOffset.y - device.record.localOffset.y;
            const dz = belt.localOffset.z - device.record.localOffset.z;
            const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
            if (distance < bestDistance) {
                bestDistance = distance;
                best = belt;
            }
        }
        return bestDistance <= ATTACH_EPSILON ? best : null;
    };

    for (const sprayer of graph.sprayers.values()) {
        const belt = nearestBelt(sprayer);
        sprayer.attachedBelt = belt ? belt.index : null;
        if (!belt) {
            graph.warnings.push({
                code: ANALYSIS_WARNING.SPRAYER_NO_BELT,
                message: `喷涂机 ${sprayer.index} 不在任何传送带格上，视为无效`,
            });
        }
    }
    for (const piler of graph.pilers.values()) {
        const belt = nearestBelt(piler);
        piler.attachedBelt = belt ? belt.index : null;
        if (!belt) {
            graph.warnings.push({
                code: ANALYSIS_WARNING.PILER_NO_BELT,
                message: `自动集装机 ${piler.index} 不在任何传送带格上，视为无效`,
            });
        }
    }
}

/**
 * 解析喷涂机供料与等级，并收集全图喷涂等级。
 *
 * @param {Object} graph
 * @param {Map<number, number>} beltItems 带 → 物品
 * @param {{signalFormat?: string}} ctx
 * @returns {{level: number, sources: Array}} level=0 表示全图无喷涂
 */
export function resolveSprayLevels(graph, beltItems, ctx) {
    const sources = [];
    const levels = new Set();

    const levelOfItem = (itemId) => PROLIFERATOR_ITEM_LEVEL[itemId] || 0;

    for (const sprayer of graph.sprayers.values()) {
        if (!sprayer.attachedBelt) continue;
        const feed = findFeed(sprayer, graph, beltItems, ctx);
        sprayer.feed = feed;
        if (!feed) {
            graph.warnings.push({
                code: ANALYSIS_WARNING.SPRAYER_NO_FEED,
                message: `喷涂机 ${sprayer.index} 没有实际涂料进料带/分拣器，视为无效`,
            });
            continue;
        }
        let level = levelOfItem(feed.itemId);
        if (feed.itemId === 0) {
            // 供料带无物品标记：按全局 Mk.III 默认（计划 A3）
            level = 3;
        } else if (level === 0) {
            graph.warnings.push({
                code: ANALYSIS_WARNING.SPRAYER_NO_FEED,
                message: `喷涂机 ${sprayer.index} 的供料物品 ${feed.itemId} 不是增产剂，视为无效`,
            });
            continue;
        }
        sprayer.effective = true;
        sprayer.level = level;
        levels.add(level);
        sources.push({
            kind: 'sprayer',
            sprayerIndex: sprayer.index,
            beltIndex: sprayer.attachedBelt,
            level,
            feedItemId: feed.itemId,
            feedKind: feed.kind,
        });
    }

    // 带信号 B：直接携带喷涂等级
    for (const belt of graph.belts.values()) {
        const signal = parseBeltSignal(belt.parameters, {format: ctx.signalFormat});
        if (signal.hasSignal && signal.sprayLevel > 0) {
            levels.add(signal.sprayLevel);
            sources.push({
                kind: 'belt-signal',
                beltIndex: belt.index,
                level: signal.sprayLevel,
            });
        }
    }

    if (levels.size > 1) {
        throw new AnalysisError(
            ANALYSIS_ERROR.MULTI_PROLIFERATOR,
            `蓝图出现多个增产剂等级：${[...levels].sort().join(', ')}`,
            {levels: [...levels].sort()},
        );
    }
    const level = levels.size === 1 ? [...levels][0] : 0;
    return {level, sources};
}

/**
 * 喷涂机供料：带→喷涂机 或 分拣器→喷涂机。
 * @param {Object} sprayer
 * @param {Object} graph
 * @param {Map<number, number>} beltItems
 * @param {{signalFormat?: string}} ctx
 * @returns {{kind: 'belt'|'inserter', index: number, itemId: number}|null}
 */
function findFeed(sprayer, graph, beltItems, ctx) {
    const belts = [...graph.belts.values()].sort((a, b) => a.index - b.index);
    for (const belt of belts) {
        if (belt.downstream?.kind === 'sprayer' && belt.downstream.index === sprayer.index) {
            const marker = parseBeltSignal(belt.parameters, {format: ctx.signalFormat}).itemId;
            return {
                kind: 'belt',
                index: belt.index,
                itemId: marker || beltItems.get(belt.index) || 0,
            };
        }
    }
    const inserters = [...graph.inserters.values()].sort((a, b) => a.index - b.index);
    for (const ins of inserters) {
        if (ins.invalid) continue;
        if (ins.to.kind === 'sprayer' && ins.to.index === sprayer.index) {
            let itemId = ins.filterId;
            if (!itemId && ins.from.kind === 'belt') itemId = beltItems.get(ins.from.index) || 0;
            return {kind: 'inserter', index: ins.index, itemId};
        }
    }
    return null;
}
