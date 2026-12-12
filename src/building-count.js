/**
 * 建筑统计口径的总建筑数（优化策略「最小建筑数」的目标值）
 *
 * 与结果表「建筑统计」保持同一来源：
 * - 每个配方的设备数先向上取整，再累加；
 * - 挖矿机/原油萃取站/分馏塔 不计算设备数，不计入；
 * - 轨道采集器在建筑统计中显示 ×?（只按单物品需求折算、不汇总），不计入；
 * - 研究站可堆叠：实际建筑数为 ceil(ceil(设备数) / 研究站层数)，
 *   与占地公式一致（这里只数建筑，不算面积）。
 */

/** 建筑统计中不显示、也不计算设备数的建筑（与 result.jsx 共用） */
export const HIDDEN_DEVICE_BUILDINGS = new Set(['挖矿机', '原油萃取站', '分馏塔']);

/** 不计入「最小建筑数」目标的建筑（在 HIDDEN 基础上再加轨道采集器） */
export const UNCOUNTED_DEVICE_BUILDINGS = new Set([...HIDDEN_DEVICE_BUILDINGS, '轨道采集器']);

/**
 * @param {Object<string, {factoryName: string, 设备数量: number}>} buildingDetails
 * @param {{stack_research_lab?: number}} [options]
 * @returns {number} 建筑统计口径的总建筑数（整数）
 */
export function count_buildings(buildingDetails, {stack_research_lab = 15} = {}) {
    const stack = Math.max(1, Number(stack_research_lab) || 1);
    let total = 0;
    for (const detail of Object.values(buildingDetails || {})) {
        const factoryName = detail?.factoryName;
        if (!factoryName || UNCOUNTED_DEVICE_BUILDINGS.has(factoryName)) continue;
        const n = Math.ceil(Number(detail['设备数量']) || 0);
        if (n <= 0) continue;
        total += factoryName.includes('研究站') ? Math.ceil(n / stack) : n;
    }
    return total;
}
