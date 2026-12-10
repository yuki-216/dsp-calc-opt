/**
 * 蓝图分析编排（契约见 docs/蓝图分析器.md）：
 *   图 → 密铺候选 → 贴带设备 → 物品身份 → 喷涂 → 静态带流 → 最终产物 → 报告。
 *
 * 输入 doc 为 decodeBlueprint 的结果；游戏数据通过 createAnalysisContext 注入，
 * 分析核心不依赖 DOM、计算器状态或 Vite 数据集。
 */

import {ANALYSIS_ERROR, ANALYSIS_WARNING, AnalysisError} from './rules.js';
import {buildAnalysisGraph} from './graph.js';
import {findDenseMergeCandidates, denseWarnings} from './dense-candidates.js';
import {attachBeltDevices, resolveSprayLevels} from './spray.js';
import {resolveBeltItems} from './items.js';
import {solveStaticFlow} from './static-flow.js';
import {analyzePower} from './power.js';
import {analyzeCollision} from './collision/analyze-collision.js';
import {buildProducts} from './final-products.js';
import {buildFailureReport, buildSuccessReport} from './report.js';

export {
    ANALYSIS_ERROR, ANALYSIS_WARNING, SIGNAL_FORMAT, AnalysisError,
    parseBeltSignal, beltPhysicalSpeed, beltTransportCapacity, inserterCapacity,
    recipeFullRates, stackLayersFromSignal, sprayLevelFromPoints,
} from './rules.js';
export {createAnalysisContext, analyzeBlueprint};

/**
 * 从原始数据构造分析上下文。
 * 分析器只读取带 parameters[0] 的物品标记，不解释 parameters[1]。
 * @param {{recipes: Array, items: Array}} rawData data/<源>.json
 * @returns {{recipes: Map<number, Object>, items: Map<number, Object>}}
 */
/**
 * 分析上下文。
 *
 * @param {{recipes: Array, items: Array}} rawData data/<源>.json
 * @param {{stationStackLayers?: number}} [options]
 *        `stationStackLayers`：集装科技上限（1..4，默认 4），仅对塔设为
 *        「跟随科技」的出带生效；塔自身写死的输出堆叠层数在蓝图参数里逐塔读取、
 *        优先于本参数。只影响分析与渲染口径，生成器写蓝图时仍按 4 层硬编码。
 * @returns {{recipes: Map<number, Object>, items: Map<number, Object>, stationStackLayers?: number}}
 */
function createAnalysisContext(rawData, options = {}) {
    if (!rawData || !Array.isArray(rawData.recipes) || !Array.isArray(rawData.items)) {
        throw new Error('createAnalysisContext 需要 {recipes, items} 原始数据');
    }
    const context = {
        recipes: new Map(rawData.recipes.filter((recipe) => recipe && recipe.ID > 0).map((recipe) => [recipe.ID, recipe])),
        items: new Map(rawData.items.filter((item) => item && item.ID > 0).map((item) => [item.ID, item])),
    };
    const layers = Number(options?.stationStackLayers);
    if (Number.isFinite(layers)) context.stationStackLayers = layers;
    return context;
}

/**
 * 分析蓝图文档。
 * @param {Object} doc decodeBlueprint 结果
 * @param {{recipes: Map<number, Object>, items: Map<number, Object>}} ctx
 * @returns {Object} 报告（ok:false 时无部分产量）
 */
function analyzeBlueprint(doc, ctx) {
    if (!ctx || !(ctx.recipes instanceof Map) || !(ctx.items instanceof Map)) {
        throw new Error('analyzeBlueprint 需要 createAnalysisContext 注入的游戏数据');
    }
    let graph = null;
    const diagnostics = {
        denseCandidates: [],
        itemEvidence: [],
        runs: [],
        machineRates: [],
        beltUtilization: [],
        beltDemand: [],
        sorterUtilization: [],
        sprayerSources: [],
    };
    try {
        graph = buildAnalysisGraph(doc, ctx);

        const dense = findDenseMergeCandidates(graph);
        graph.warnings.push(...denseWarnings(dense));
        diagnostics.denseCandidates = dense.candidates;
        if (dense.candidates.length > 0) {
            throw new AnalysisError(
                ANALYSIS_ERROR.DENSE_MERGE_CANDIDATE,
                `检测到 ${dense.candidates.length} 处密铺候选节点合并，按现行分析口径整图拒绝分析`,
                {candidates: dense.candidates},
            );
        }

        attachBeltDevices(graph, {catalog: ctx.colliderCatalog});
        const itemInfo = resolveBeltItems(graph, ctx);
        diagnostics.itemEvidence = itemInfo.evidence;
        // 预览点击提示用：分析得到的 belt index → itemId（同一次物品推断）。
        diagnostics.beltItems = [...itemInfo.beltItems.entries()]
            .filter(([, itemId]) => itemId > 0);

        const spray = resolveSprayLevels(graph, itemInfo.beltItems);
        diagnostics.sprayerSources = spray.sources;

        const flow = solveStaticFlow(graph, itemInfo.beltItems, spray, {
            items: ctx.items,
            stationStackLayers: ctx.stationStackLayers,
        });
        diagnostics.runs = flow.runs;
        // 带↔带转送的**推力**边（分拣器运力驱动）：堵塞模式按它逐件搬运，
        // 分带的注入速率就是分拣器运力，不是按需求分配到的流量。
        diagnostics.beltTransfers = flow.beltTransfers || [];
        diagnostics.inferredRecipes = graph.inferredRecipes || [];
        // 配送器过滤与箱体相连带流物品不一致 → 警告（定稿 Q18-a：不整图拒绝）
        {
            const mismatches = [];
            for (const sp of graph.dispensers?.values() || []) {
                if (!sp.filterItemId || sp.boxIndex === null) continue;
                const resolvedItems = new Set();
                for (const ins of graph.inserters.values()) {
                    if (ins.invalid) continue;
                    const beltIndex = ins.from.kind === 'belt' && ins.to.index === sp.boxIndex ? ins.from.index
                        : ins.to.kind === 'belt' && ins.from.index === sp.boxIndex ? ins.to.index : null;
                    if (beltIndex !== null && itemInfo.beltItems.get(beltIndex)) resolvedItems.add(itemInfo.beltItems.get(beltIndex));
                }
                for (const belt of graph.belts.values()) {
                    const touchesBox = (belt.headSource?.kind === 'storage' && belt.headSource.index === sp.boxIndex)
                        || (belt.downstream?.kind === 'storage' && belt.downstream.index === sp.boxIndex);
                    if (touchesBox && itemInfo.beltItems.get(belt.index)) resolvedItems.add(itemInfo.beltItems.get(belt.index));
                }
                if (resolvedItems.size > 0 && !resolvedItems.has(sp.filterItemId)) {
                    mismatches.push({index: sp.index, filterItemId: sp.filterItemId, resolvedItems: [...resolvedItems]});
                }
            }
            if (mismatches.length > 0) {
                graph.warnings.push({
                    code: ANALYSIS_WARNING.DISPENSER_FILTER_MISMATCH,
                    message: `配送器过滤物品与箱体带流不一致：${mismatches.map((m) => `#${m.index} 过滤 ${ctx.items.get(m.filterItemId)?.Name || m.filterItemId}，实际 [${m.resolvedItems.map((id) => ctx.items.get(id)?.Name || id).join(',')}]`).join('；')}`,
                    indexes: mismatches.map((m) => m.index),
                });
            }
        }
        diagnostics.runGraph = flow.runGraph || null;
        diagnostics.machineRates = flow.machineRates;
        // 每台有效喷涂机的增产剂消耗（被喷涂货物流量 ÷ 喷涂次数）
        diagnostics.sprayerUsage = flow.sprayerUsage || [];
        // 同一物品既有内部产出又有外部供给：通常是产出端被降级成 stub、
        // 消耗端改走外部接口（带流图看起来仍能配平，但两边其实没接上）。
        const disconnectedItems = [];
        for (const [itemId, produced] of flow.produced) {
            const external = flow.externalSupply.get(itemId) || 0;
            if (produced <= 1e-6 || external <= 1e-6) continue;
            disconnectedItems.push({
                itemId,
                itemName: ctx.items.get(itemId)?.Name || String(itemId),
                produced,
                consumed: flow.consumed.get(itemId) || 0,
                external,
            });
        }
        if (disconnectedItems.length > 0) {
            diagnostics.disconnectedItems = disconnectedItems;
            for (const entry of disconnectedItems) {
                graph.warnings.push({
                    code: ANALYSIS_WARNING.OUTPUT_UNCONNECTED,
                    message: `物品 ${entry.itemName} 同时存在内部产出 ${Math.round(entry.produced * 100) / 100}/min `
                        + `与外部供给 ${Math.round(entry.external * 100) / 100}/min；`
                        + '生产端可能未连到消耗端（检查带端接口/降级连接）',
                });
            }
        }
        diagnostics.beltUtilization = flow.beltUsage;
        // 需求运力口径（D/C）：优化器判升级/降级用；与 F/C（实际负载）并存
        diagnostics.beltDemand = flow.beltDemand || [];
        diagnostics.sorterUtilization = [...flow.inserterUsage].map(([index, value]) => ({
            index,
            flow: value.flow,
            capacity: value.capacity,
            utilization: value.capacity > 0 ? value.flow / value.capacity : 0,
        }));

        const power = ctx.power === false ? null : analyzePower(graph, {
            ...(ctx.power || {}),
            sorterUtilization: diagnostics.sorterUtilization,
        });
        if (power) graph.warnings.push(...power.warnings);

        const collision = ctx.collision === false
            ? null
            : analyzeCollision(graph, {catalog: ctx.colliderCatalog});
        if (collision) graph.warnings.push(...collision.warnings);

        const dispenserOut = [...(flow.dispenserOut?.entries() || [])]
            .filter(([, rate]) => rate > 1e-9)
            .map(([itemId, rate]) => ({
                itemId,
                itemName: ctx.items.get(itemId)?.Name || String(itemId),
                perMinute: rate,
            }));
        diagnostics.dispenserOut = dispenserOut;

        const launched = [...(flow.launched?.entries() || [])]
            .filter(([, rate]) => rate > 1e-9)
            .map(([itemId, rate]) => ({
                itemId,
                itemName: ctx.items.get(itemId)?.Name || String(itemId),
                perMinute: rate,
            }));
        diagnostics.launched = launched;

        const products = buildProducts({
            produced: flow.produced,
            consumed: flow.consumed,
            groundExit: flow.groundExit,
            stationIn: flow.stationIn,
            stationOut: flow.stationOut,
            storageIn: flow.storageIn,
            storageOut: flow.storageOut,
            dispenserOut: flow.dispenserOut,
        }, ctx, graph.warnings);

        return buildSuccessReport({
            graph,
            products,
            launched,
            dispenserOut,
            bottlenecks: flow.bottlenecks,
            spray: {level: spray.level, sources: spray.sources, usage: diagnostics.sprayerUsage},
            power,
            collision,
            diagnostics,
        });
    } catch (err) {
        if (!(err instanceof AnalysisError)) throw err;
        const message = err.message.startsWith(`${err.code}: `)
            ? err.message.slice(err.code.length + 2)
            : err.message;
        const unsupported = err.code === ANALYSIS_ERROR.DENSE_MERGE_CANDIDATE
            ? [{code: err.code, message, candidates: err.details?.candidates || []}]
            : err.details?.buildings || [];
        if (err.details?.candidates) diagnostics.denseCandidates = err.details.candidates;
        return buildFailureReport({
            doc,
            graph,
            code: err.code,
            message,
            warnings: graph?.warnings,
            unsupported,
            diagnostics,
        });
    }
}
