/**
 * 蓝图分析编排（实施计划 §6 阶段 A）：
 *   图 → 密铺候选 → 贴带设备 → 物品身份 → 喷涂 → 静态带流 → 最终产物 → 报告。
 *
 * 输入 doc 为 decodeBlueprint 的结果；游戏数据通过 createAnalysisContext 注入，
 * 分析核心不依赖 DOM、计算器状态或 Vite 数据集。
 */

import {
    ANALYSIS_ERROR, AnalysisError,
    DEFAULT_SIGNAL_FORMAT, SIGNAL_FORMAT,
} from './rules.js';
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
 * @param {{recipes: Array, items: Array}} rawData data/<源>.json
 * @param {{signalFormat?: 'AAAABC'|'BCAAAA'}} [options]
 * @returns {{recipes: Map<number, Object>, items: Map<number, Object>, signalFormat: string}}
 */
function createAnalysisContext(rawData, options = {}) {
    if (!rawData || !Array.isArray(rawData.recipes) || !Array.isArray(rawData.items)) {
        throw new Error('createAnalysisContext 需要 {recipes, items} 原始数据');
    }
    return {
        recipes: new Map(rawData.recipes.filter((recipe) => recipe && recipe.ID > 0).map((recipe) => [recipe.ID, recipe])),
        items: new Map(rawData.items.filter((item) => item && item.ID > 0).map((item) => [item.ID, item])),
        signalFormat: options.signalFormat === SIGNAL_FORMAT.BCAAAA
            ? SIGNAL_FORMAT.BCAAAA
            : DEFAULT_SIGNAL_FORMAT,
        // 'signal' | 'rate' | 'auto'；auto 按蓝图来源描述识别戴森球盒子工具
        markerMode: options.markerMode || 'auto',
    };
}

/**
 * parameters[1] 的解释方式：
 *  - 'rate'：戴森球盒子等工具写的是生成速度（件/min），不是六位信号；
 *  - 'signal'：玩家/社区六位信号 AAAABC/BCAAAA；
 *  - 'auto'：描述/名称含“戴森球盒子”或“dyson-sphere-box”时按 rate，否则 signal。
 * @param {Object} doc
 * @param {Object} ctx
 * @returns {'rate'|'signal'}
 */
function resolveMarkerMode(doc, ctx) {
    if (ctx.markerMode === 'rate' || ctx.markerMode === 'signal') return ctx.markerMode;
    const text = `${doc?.description || ''} ${doc?.name || ''}`;
    return /戴森球盒子|dyson[- ]?sphere[- ]?box/i.test(text) ? 'rate' : 'signal';
}

/**
 * 分析蓝图文档。
 * @param {Object} doc decodeBlueprint 结果
 * @param {{recipes: Map<number, Object>, items: Map<number, Object>, signalFormat?: string}} ctx
 * @returns {Object} 报告（ok:false 时无部分产量）
 */
function analyzeBlueprint(doc, ctx) {
    if (!ctx || !(ctx.recipes instanceof Map) || !(ctx.items instanceof Map)) {
        throw new Error('analyzeBlueprint 需要 createAnalysisContext 注入的游戏数据');
    }
    const markerMode = resolveMarkerMode(doc, ctx);
    const analysisCtx = {...ctx, markerMode};
    let graph = null;
    const diagnostics = {
        denseCandidates: [],
        itemEvidence: [],
        markerMode,
        runs: [],
        machineRates: [],
        beltUtilization: [],
        sorterUtilization: [],
        sprayerSources: [],
    };
    try {
        graph = buildAnalysisGraph(doc, analysisCtx);

        const dense = findDenseMergeCandidates(graph);
        graph.warnings.push(...denseWarnings(dense));
        diagnostics.denseCandidates = dense.candidates;
        if (dense.candidates.length > 0) {
            throw new AnalysisError(
                ANALYSIS_ERROR.DENSE_MERGE_CANDIDATE,
                `检测到 ${dense.candidates.length} 处密铺候选节点合并，按 Q18 整图拒绝分析`,
                {candidates: dense.candidates},
            );
        }

        attachBeltDevices(graph, {catalog: ctx.colliderCatalog});
        const itemInfo = resolveBeltItems(graph, analysisCtx);
        diagnostics.itemEvidence = itemInfo.evidence;

        const spray = resolveSprayLevels(graph, itemInfo.beltItems, analysisCtx);
        diagnostics.sprayerSources = spray.sources;

        const flow = solveStaticFlow(graph, itemInfo.beltItems, spray, analysisCtx);
        diagnostics.runs = flow.runs;
        diagnostics.machineRates = flow.machineRates;
        diagnostics.beltUtilization = flow.beltUsage;
        diagnostics.sorterUtilization = [...flow.inserterUsage].map(([index, value]) => ({
            index,
            flow: value.flow,
            capacity: value.capacity,
            utilization: value.capacity > 0 ? value.flow / value.capacity : 0,
        }));

        const power = analysisCtx.power === false ? null : analyzePower(graph, {
            ...(analysisCtx.power || {}),
            sorterUtilization: diagnostics.sorterUtilization,
        });
        if (power) graph.warnings.push(...power.warnings);

        const collision = analysisCtx.collision === false
            ? null
            : analyzeCollision(graph, {catalog: ctx.colliderCatalog});
        if (collision) graph.warnings.push(...collision.warnings);

        const products = buildProducts({
            produced: flow.produced,
            consumed: flow.consumed,
            groundExit: flow.groundExit,
            stationIn: flow.stationIn,
            stationOut: flow.stationOut,
            storageIn: flow.storageIn,
            storageOut: flow.storageOut,
        }, ctx, graph.warnings);

        return buildSuccessReport({
            graph,
            products,
            bottlenecks: flow.bottlenecks,
            spray: {level: spray.level, sources: spray.sources},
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
