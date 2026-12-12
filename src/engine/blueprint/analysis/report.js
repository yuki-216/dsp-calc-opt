/**
 * 分析报告结构（docs/蓝图分析器.md §11）：统一 ok/错误码/统计/产物/瓶颈/喷涂/警告/诊断。
 */

import {buildingCategory} from './rules.js';

/**
 * 蓝图 → 基础统计（不依赖分析图，失败路径也可用）。
 * @param {Object} doc
 * @param {Object} [graph]
 * @returns {{buildings: number, belts: number, sorters: number, machines: number, areas: number}}
 */
export function buildStats(doc, graph) {
    if (graph) {
        return {
            buildings: graph.buildings.length,
            belts: graph.belts.size,
            sorters: graph.inserters.size,
            machines: graph.machines.size,
            areas: graph.stats.areas,
        };
    }
    const stats = {
        buildings: Array.isArray(doc?.buildings) ? doc.buildings.length : 0,
        belts: 0,
        sorters: 0,
        machines: 0,
        areas: Array.isArray(doc?.areas) ? doc.areas.length : 0,
    };
    for (const building of doc?.buildings || []) {
        const category = buildingCategory(building.itemId);
        if (category === 'belt') stats.belts += 1;
        else if (category === 'inserter') stats.sorters += 1;
        else if (building.recipeId > 0) stats.machines += 1;
    }
    return stats;
}

/**
 * 成功报告。
 * @param {{graph: Object, products: Array, bottlenecks: Array, spray: Object,
 *          diagnostics: Object}} parts
 * @returns {Object}
 */
export function buildSuccessReport({graph, products, launched, dispenserOut, bottlenecks, spray, power, collision, diagnostics}) {
    return {
        ok: true,
        stats: buildStats(graph.doc, graph),
        products,
        launched: launched || [],
        dispenserOut: dispenserOut || [],
        bottlenecks,
        spray,
        power: power || null,
        collision: collision || null,
        warnings: graph.warnings,
        unsupported: [],
        diagnostics,
    };
}

/**
 * 失败报告（整图拒绝，不输出部分产量）。
 * @param {{doc?: Object, graph?: Object, code: string, message: string,
 *          warnings?: Array, unsupported?: Array, diagnostics?: Object}} parts
 * @returns {Object}
 */
export function buildFailureReport({doc, graph, code, message, warnings, unsupported, diagnostics}) {
    return {
        ok: false,
        code,
        message,
        stats: buildStats(doc, graph),
        products: [],
        launched: [],
        dispenserOut: [],
        bottlenecks: [],
        spray: {level: 0, sources: [], usage: []},
        power: null,
        collision: null,
        warnings: warnings || graph?.warnings || [],
        unsupported: unsupported || [],
        diagnostics: diagnostics || {},
    };
}
