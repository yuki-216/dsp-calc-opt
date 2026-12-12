/**
 * 最终产物与中间产物汇总（docs/蓝图分析器.md §7）。
 *
 *  - 地面出口带（带输出端没有下游建筑）必为独立输出；
 *  - 物流塔/储物仓：按物品汇总 R（接收总量）与 C（被生产实际消耗/流出量），
 *    R>0 且 (R-C)/R>5% 时，R-C 为独立输出；
 *  - 不建模塔/仓容量，只按每分钟速率；
 *  - 同一物品可同时是最终产物和其他设备原料。
 */

import {ANALYSIS_WARNING} from './rules.js';

const SURPLUS_RATIO = 0.05;
const RATE_EPSILON = 1e-9;

/**
 * @param {{produced: Map<number, number>, consumed: Map<number, number>,
 *          groundExit: Map<number, number>, stationIn: Map<number, number>,
 *          stationOut: Map<number, number>, storageIn: Map<number, number>,
 *          storageOut: Map<number, number>}} flow
 * @param {{items: Map<number, Object>}} ctx
 * @param {Array} warnings 分析警告（原地追加）
 * @returns {Array<{itemId: number, itemName: string, rate: number, kind: 'final'|'intermediate',
 *                  evidence: Object}>}
 */
export function buildProducts(flow, ctx, warnings) {
    const itemIds = new Set([
        ...flow.produced.keys(),
        ...flow.consumed.keys(),
        ...flow.groundExit.keys(),
        ...flow.stationIn.keys(),
        ...flow.storageIn.keys(),
    ]);

    const products = [];
    for (const itemId of itemIds) {
        const produced = flow.produced.get(itemId) || 0;
        const consumed = flow.consumed.get(itemId) || 0;
        const groundExit = flow.groundExit.get(itemId) || 0;
        const received = (flow.stationIn.get(itemId) || 0) + (flow.storageIn.get(itemId) || 0);
        const withdrawn = (flow.stationOut.get(itemId) || 0) + (flow.storageOut.get(itemId) || 0);
        // 输出侧配送器发出的量已运出图外，不作仓储剩余产物
        const shipped = flow.dispenserOut?.get(itemId) || 0;
        const surplus = Math.max(0, received - withdrawn - shipped);
        const surplusRatio = received > 0 ? surplus / received : 0;
        const independentSurplus = surplusRatio > SURPLUS_RATIO ? surplus : 0;

        if (received > withdrawn + RATE_EPSILON && !independentSurplus) {
            warnings.push({
                code: ANALYSIS_WARNING.EXTERNAL_SUPPLY,
                message: `物品 ${itemName(ctx, itemId)} 在塔/仓的剩余 ${fmt(surplus)}/min ` +
                    `未超过 5%（R=${fmt(received)}, C=${fmt(withdrawn)}），按中间产物处理`,
            });
        }

        // 带↔带分拣器在静态流里按容量补料，可能把末端出口放大；最终产量不能超过
        // 本图机器的净产出（produced - consumed）。无生产者的外部输入不受此钳制。
        const netProduced = Math.max(0, produced - consumed);
        const rawFinal = groundExit + independentSurplus;
        const finalRate = produced > RATE_EPSILON ? Math.min(rawFinal, netProduced) : rawFinal;
        const kind = finalRate > RATE_EPSILON ? 'final' : 'intermediate';
        if (produced <= RATE_EPSILON && finalRate <= RATE_EPSILON) continue;
        const effectiveExit = produced > RATE_EPSILON
            ? Math.min(groundExit, finalRate)
            : groundExit;
        const effectiveSurplus = produced > RATE_EPSILON
            ? Math.min(independentSurplus, Math.max(0, finalRate - effectiveExit))
            : independentSurplus;
        products.push({
            itemId,
            itemName: itemName(ctx, itemId),
            rate: kind === 'final' ? finalRate : produced,
            kind,
            evidence: {
                produced,
                consumed,
                groundExit: effectiveExit,
                rawGroundExit: groundExit,
                stationReceived: flow.stationIn.get(itemId) || 0,
                stationWithdrawn: flow.stationOut.get(itemId) || 0,
                storageReceived: flow.storageIn.get(itemId) || 0,
                storageWithdrawn: flow.storageOut.get(itemId) || 0,
                surplus: effectiveSurplus,
                dispenserShipped: shipped,
            },
        });
    }

    products.sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'final' ? -1 : 1;
        return b.rate - a.rate;
    });
    return products;
}

function itemName(ctx, itemId) {
    return ctx.items.get(itemId)?.Name || `物品${itemId}`;
}

function fmt(value) {
    return Math.round(value * 100) / 100;
}
