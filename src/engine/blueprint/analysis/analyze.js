/**
 * 蓝图分析编排（契约见 docs/蓝图分析器.md）：
 *   图 → 密铺候选 → 贴带设备 → 物品身份 → 喷涂 → 静态带流 → 最终产物 → 报告。
 *
 * 输入 doc 为 decodeBlueprint 的结果；游戏数据通过 createAnalysisContext 注入，
 * 分析核心不依赖 DOM、计算器状态或 Vite 数据集。
 */

import {ANALYSIS_ERROR, ANALYSIS_WARNING, AnalysisError, HYDROGEN_ITEM_ID, beltPhysicalSpeed} from './rules.js';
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
        // 研究站上传模式：部分原料未喷涂时喷涂增幅按最低等级计（为 0），单独报警
        {
            const partialUpload = diagnostics.machineRates.filter((m) => m.upload && m.partialSpray);
            if (partialUpload.length > 0) {
                graph.warnings.push({
                    code: ANALYSIS_WARNING.LAB_PARTIAL_SPRAY,
                    message: `研究站上传模式 ${partialUpload.length} 台部分原料未喷涂（建筑 ${partialUpload.map((m) => m.index).join(',')}）：喷涂增幅按最低等级计为无效，${partialUpload.map((m) => `#${m.index} 未喷涂 [${(m.inputSpray || []).filter((e) => !e.sprayed).map((e) => ctx.items.get(e.itemId)?.Name || e.itemId).join(',')}]`).join('；')}`,
                    indexes: partialUpload.map((m) => m.index),
                });
            }
        }
        // 每台有效喷涂机的增产剂消耗（被喷涂货物流量 ÷ 喷涂次数）
        diagnostics.sprayerUsage = flow.sprayerUsage || [];
        // 同一物品既有内部产出又有外部供给：通常是产出端被降级成 stub、
        // 消耗端改走外部接口（带流图看起来仍能配平，但两边其实没接上）。
        // 例外：产出带与外部供料带在下游并带汇合（外部补差、内部优先，
        // 游戏并带「拐弯让直行」）——汇合后同一条带供消耗端，两边实际已接上，不警告。
        const disconnectedItems = [];
        // 氢同时是分馏塔的回流产物与原料：塔阵列内循环必然同时有内部产出与外部补料，
        // 不走这条断链诊断（否则每张分馏塔蓝图都误报）
        const hasFractionator = (flow.machineRates || []).some((entry) => entry.fractionator);
        // run 下游汇合闭包：沿并带（mergeTargetRunId）与带↔带转送边向下游走
        const runSuccessors = new Map();
        for (const run of flow.runs || []) {
            const targets = new Set();
            if (Number.isInteger(run.mergeTargetRunId)) targets.add(run.mergeTargetRunId);
            runSuccessors.set(run.id, targets);
        }
        for (const link of flow.beltTransfers || []) {
            if (!runSuccessors.has(link.fromRunId)) runSuccessors.set(link.fromRunId, new Set());
            runSuccessors.get(link.fromRunId).add(link.toRunId);
        }
        const downstreamClosure = (startId) => {
            const seen = new Set();
            const stack = [startId];
            while (stack.length > 0) {
                const id = stack.pop();
                if (seen.has(id)) continue;
                seen.add(id);
                for (const next of runSuccessors.get(id) || []) stack.push(next);
            }
            return seen;
        };
        const itemRunKinds = (itemId) => {
            const itemRuns = (flow.runs || []).filter((run) => run.itemId === itemId);
            return {
                producers: itemRuns.filter((run) => run.hasProducer || run.head?.kind === 'machine'),
                externals: itemRuns.filter((run) => ['station', 'storage', 'extractor'].includes(run.head?.kind)
                    || (run.head?.kind === 'external' && !run.hasProducer)),
            };
        };
        // 产出 run 与外部供料 run 的下游闭包有交集（下游并带汇合）即视为已接上
        const convergesWithExternal = (producers, externals) => {
            if (producers.length === 0 || externals.length === 0) return false;
            const externalClosures = externals.map((run) => downstreamClosure(run.id));
            return producers.some((run) => {
                const closure = downstreamClosure(run.id);
                return externalClosures.some((ext) => [...closure].some((id) => ext.has(id)));
            });
        };
        for (const [itemId, produced] of flow.produced) {
            if (hasFractionator && itemId === HYDROGEN_ITEM_ID) continue;
            const external = flow.externalSupply.get(itemId) || 0;
            if (produced <= 1e-6 || external <= 1e-6) continue;
            const {producers, externals} = itemRunKinds(itemId);
            if (convergesWithExternal(producers, externals)) continue;
            // 警告附具体对象编号供面板高亮定位：产出机器 + 外部供料带首格
            const indexes = [...new Set([
                ...(flow.machineRates || [])
                    .filter((entry) => (entry.outputs?.get?.(itemId) || 0) > 0)
                    .map((entry) => entry.index),
                ...externals.map((run) => run.head?.beltIndex ?? run.belts?.[0])
                    .filter((v) => Number.isInteger(v)),
            ])].sort((a, b) => a - b);
            disconnectedItems.push({
                itemId,
                itemName: ctx.items.get(itemId)?.Name || String(itemId),
                produced,
                consumed: flow.consumed.get(itemId) || 0,
                external,
                indexes,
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
                    indexes: entry.indexes,
                });
            }
        }
        diagnostics.beltUtilization = flow.beltUsage;
        // 分馏塔簇内部回流带：黑盒不模拟环内带流，但按簇内简化模型的理论流量补显示流量，
        // 供预览货物动画（链流量 = 上游塔回流量 × 簇执行率，白抓落点后叠加白抓补量；
        // 链首插入/链尾取出按理论流量补记 inserted/removed，与机器直连出带同口径）
        {
            const clusterByRoot = new Map();
            for (const entry of flow.machineRates) {
                if (entry.fractionator?.cluster) clusterByRoot.set(entry.index, entry);
            }
            if (clusterByRoot.size > 0) {
                const usageByIndex = new Map((diagnostics.beltUtilization || []).map((c) => [c.index, c]));
                for (const belt of graph.belts.values()) {
                    if (!belt.fractionatorInternal || !(belt.theoreticalFlow > 0)) continue;
                    const entry = clusterByRoot.get(belt.fractionatorClusterRoot);
                    if (!entry || !(entry.rate > 0)) continue;
                    const cell = usageByIndex.get(belt.index);
                    if (!cell) continue;
                    // 容量按理论层高（回流带实际堆叠层数）而非堆叠传播的机器头默认 1 层：
                    // 否则 7128/min 理论流对 1800 容量利用率溢出、动画判定为堵死
                    if (belt.theoreticalLayers > 0) {
                        cell.capacity = Math.max(cell.capacity || 0, beltPhysicalSpeed(belt.level) * belt.theoreticalLayers);
                    }
                    const theo = belt.theoreticalFlow * entry.rate;
                    cell.flow = Math.max(cell.flow || 0, theo);
                    cell.utilization = cell.capacity > 0 ? cell.flow / cell.capacity : 0;
                }
                for (const run of diagnostics.runs || []) {
                    const firstBelt = graph.belts.get(run.belts?.[0]);
                    if (!firstBelt?.fractionatorInternal || !(firstBelt.theoreticalFlow > 0)) continue;
                    const entry = clusterByRoot.get(firstBelt.fractionatorClusterRoot);
                    if (!entry || !(entry.rate > 0)) continue;
                    run.insertedFlow = Math.max(run.insertedFlow || 0, firstBelt.theoreticalFlow * entry.rate);
                    // 链尾是簇内塔（直连收料）：排空能力按塔收料无限（求解器对机器链尾给 0
                    // 是按"带尾不直连机器"的常规口径，分馏塔直连收料不在此列；
                    // 给 0 会让堵塞仿真在回流带上误判死堵、画面静止）
                    run.tailCapacity = Infinity;
                    if (firstBelt.theoreticalLayers > 0) {
                        run.cellCapacity = Math.max(run.cellCapacity || 0,
                            beltPhysicalSpeed(firstBelt.level) * firstBelt.theoreticalLayers);
                    }
                    const headCell = usageByIndex.get(firstBelt.index);
                    if (headCell) headCell.inserted = Math.max(headCell.inserted || 0, firstBelt.theoreticalFlow * entry.rate);
                    const lastBelt = graph.belts.get(run.belts[run.belts.length - 1]);
                    const tailCell = lastBelt ? usageByIndex.get(lastBelt.index) : null;
                    if (tailCell && lastBelt.theoreticalFlow > 0) {
                        tailCell.removed = Math.max(tailCell.removed || 0, lastBelt.theoreticalFlow * entry.rate);
                    }
                }
            }
        }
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
