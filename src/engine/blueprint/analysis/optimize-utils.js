/** 分析优化器共享小工具：克隆、最终产量比较、物品分类。 */

export const EPSILON = 1e-6;

export function cloneDoc(doc) {
    return {
        ...doc,
        buildings: doc.buildings.map((building) => ({
            ...building,
            parameters: [...(building.parameters || [])],
            localOffset: {...building.localOffset},
            localOffset2: {...building.localOffset2},
        })),
    };
}

export function finalRates(report) {
    const rates = new Map();
    for (const product of report.products || []) {
        if (product.kind !== 'final') continue;
        rates.set(product.itemId, (rates.get(product.itemId) || 0) + product.rate);
    }
    return rates;
}

export function productionPreserved(baseline, report) {
    if (!report.ok) return false;
    const after = finalRates(report);
    for (const [itemId, rate] of baseline) {
        if (!(after.get(itemId) >= rate - EPSILON)) return false;
    }
    return true;
}

export function kindOf(itemId) {
    if (itemId >= 2001 && itemId <= 2003) return 'belt';
    if (itemId >= 2011 && itemId <= 2014) return 'inserter';
    if (itemId === 2201) return 'power';
    if (itemId >= 2101 && itemId <= 2106) return 'storage';
    return 'machine';
}

export function roundHalf(value) {
    return Math.round(value * 2) / 2;
}
