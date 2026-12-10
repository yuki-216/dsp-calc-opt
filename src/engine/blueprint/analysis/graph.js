/**
 * 蓝图 → 分析图：index 映射、建筑分类、带/分拣器/机器/塔仓连接。
 *
 * 关键事实（docs/蓝图分析器.md §2）：
 *  - Building.index 是唯一记录号；outputObjIdx/inputObjIdx 指向 index，不是数组下标；
 *  - 带→带连接以上游 outputObjIdx 为准，下游 inputObjIdx 通常为 -1，不能反推；
 *  - 并带 = 多个上游带 outputObjIdx 指向同一下游带，outputToSlot 分配 1..3 输入槽；
 *  - 带↔塔/仓：带→塔用带的 outputObjIdx + outputToSlot，塔→带用带的 inputObjIdx + inputFromSlot。
 */

import {
    ANALYSIS_ERROR, ANALYSIS_WARNING, AnalysisError,
    resolveProductionMode, STATION_ITEM_IDS, STORAGE_ITEM_IDS, LAB_ITEM_IDS,
    WHITE_INSERTER_ITEM_ID,
    beltLevelOfItem, buildingCategory, inserterDistance, inserterLevelOfItem, inserterCapacity,
    PRODUCTION_MODE, launcherBulletItemId, launcherBaseRate,
    recipeFullRates,
} from './rules.js';

const MAX_BELT_INPUTS = 3;
const STATION_SLOT_COUNT = 12;
const STATION_ROLE_SUPPLY = 1;
const STATION_ROLE_DEMAND = 2;
/**
 * 塔「输出堆叠」硬编码层数在 parameters 中的下标：192（物品槽）+ 128（槽位）+ 8，
 * 对应官方 BuildingParameters 导出的 pilerCount（0 = 跟随集装科技上限，>0 = 本塔写死层数）。
 */
const STATION_PILER_COUNT_INDEX = 328;

/**
 * @typedef {{kind: string, index: number}} Endpoint
 * @typedef {{buildings: Array, byIndex: Map<number, Object>, belts: Map<number, Object>,
 *            inserters: Map<number, Object>, machines: Map<number, Object>,
 *            stations: Map<number, Object>, storages: Map<number, Object>,
 *            sprayers: Map<number, Object>, pilers: Map<number, Object>, splitters: Map<number, Object>,
 *            dispensers: Map<number, Object>,
 *            inferredRecipes: Array,
 *            ignored: Array, warnings: Array, stats: Object}} AnalysisGraph
 */

/** 可反推配方的兜底分类（recipeId=0 时按邻接证据唯一命中才建模；轨道采集器按定稿保持拒绝） */
const INFERABLE_CATEGORIES = new Set(['fractionator', 'extractor', 'lab']);

function beltMarkerItemId(record) {
    const itemId = record?.parameters?.[0];
    return Number.isInteger(itemId) && itemId > 0 ? itemId : 0;
}

/**
 * 无配方建筑的邻接证据（原始记录层：分拣器过滤物品 + 带物品标记）。
 * 研究站整栈汇集（上层经 inputObjIdx 挂靠、分拣器只连栈顶，证据须整栈看）。
 * @returns {{inputs: Set<number>, outputs: Set<number>}}
 */
function neighborEvidence(building, byIndex) {
    const inputs = new Set();
    const outputs = new Set();
    const targets = new Set([building.index]);
    if (LAB_ITEM_IDS.includes(building.itemId)) {
        const queue = [building.index];
        while (queue.length) {
            const cur = byIndex.get(queue.pop());
            const parentIndex = cur?.inputObjIdx;
            if (parentIndex >= 0 && LAB_ITEM_IDS.includes(byIndex.get(parentIndex)?.itemId || 0) && !targets.has(parentIndex)) {
                targets.add(parentIndex);
                queue.push(parentIndex);
            }
            for (const other of byIndex.values()) {
                if (LAB_ITEM_IDS.includes(other.itemId) && other.inputObjIdx === cur?.index && !targets.has(other.index)) {
                    targets.add(other.index);
                    queue.push(other.index);
                }
            }
        }
    }
    const addBeltMarker = (beltIndex, into) => {
        const belt = byIndex.get(beltIndex);
        if (!belt || buildingCategory(belt.itemId) !== 'belt') return;
        const itemId = beltMarkerItemId(belt);
        if (itemId > 0) into.add(itemId);
    };
    for (const rec of byIndex.values()) {
        const category = buildingCategory(rec.itemId);
        if (category === 'inserter') {
            if (targets.has(rec.outputObjIdx)) {
                if (rec.filterId > 0) inputs.add(rec.filterId);
                addBeltMarker(rec.inputObjIdx, inputs);
            }
            if (targets.has(rec.inputObjIdx)) {
                if (rec.filterId > 0) outputs.add(rec.filterId);
                addBeltMarker(rec.outputObjIdx, outputs);
            }
        } else if (category === 'belt') {
            if (targets.has(rec.outputObjIdx)) addBeltMarker(rec.index, inputs);
            if (targets.has(rec.inputObjIdx)) addBeltMarker(rec.index, outputs);
        }
    }
    return {inputs, outputs};
}

/** 按工厂与证据子集匹配候选配方（全部证据物品须在配方端口内） */
function inferRecipeCandidates(ctx, building, inputs, outputs) {
    const candidates = [];
    for (const recipe of ctx.recipes.values()) {
        if (!Array.isArray(recipe.Factories) || !recipe.Factories.includes(building.itemId)) continue;
        const recipeInputs = new Set(recipe.Items || []);
        const recipeOutputs = new Set(recipe.Results || []);
        let ok = true;
        for (const itemId of inputs) if (!recipeInputs.has(itemId)) { ok = false; break; }
        if (ok) for (const itemId of outputs) if (!recipeOutputs.has(itemId)) { ok = false; break; }
        if (ok) candidates.push(recipe);
    }
    return candidates;
}

/**
 * 建立分析图；结构性致命错误抛 AnalysisError。
 * @param {Object} doc decodeBlueprint 结果
 * @param {{recipes: Map<number, Object>, items: Map<number, Object>}} ctx
 * @returns {AnalysisGraph}
 */
export function buildAnalysisGraph(doc, ctx) {
    if (!doc || !Array.isArray(doc.buildings)) {
        throw new AnalysisError(ANALYSIS_ERROR.INVALID_BLUEPRINT, '蓝图文档缺少 buildings');
    }
    const warnings = [];
    const ignored = [];
    const byIndex = new Map();
    for (const b of doc.buildings) {
        if (byIndex.has(b.index)) {
            throw new AnalysisError(ANALYSIS_ERROR.INVALID_BLUEPRINT, `建筑 index ${b.index} 重复`);
        }
        byIndex.set(b.index, b);
    }

    /** @type {AnalysisGraph} */
    const graph = {
        doc,
        buildings: doc.buildings,
        byIndex,
        areas: Array.isArray(doc.areas) ? doc.areas : [],
        primaryAreaIndex: Number.isInteger(doc.primaryAreaIndex) ? doc.primaryAreaIndex : 0,
        belts: new Map(),
        inserters: new Map(),
        machines: new Map(),
        stations: new Map(),
        storages: new Map(),
        sprayers: new Map(),
        pilers: new Map(),
        splitters: new Map(),
        dispensers: new Map(),
        inferredRecipes: [],
        ignored,
        warnings,
        stats: {
            buildings: doc.buildings.length,
            areas: Array.isArray(doc.areas) ? doc.areas.length : 0,
            belts: 0,
            sorters: 0,
            machines: 0,
            stations: 0,
            storages: 0,
        },
    };

    // 被引用的建筑集合：用于区分“未连接的不支持建筑（忽略）”与“参与流的不支持建筑（整图拒绝）”
    const referenced = new Set();
    for (const b of doc.buildings) {
        if (b.outputObjIdx >= 0) referenced.add(b.outputObjIdx);
        if (b.inputObjIdx >= 0) referenced.add(b.inputObjIdx);
    }
    const isConnected = (b) => b.outputObjIdx >= 0 || b.inputObjIdx >= 0 || referenced.has(b.index);

    const unsupportedConnected = [];
    for (const b of doc.buildings) {
        const category = buildingCategory(b.itemId);
        let inferredRecipe = null;
        if (category === 'belt') {
            graph.belts.set(b.index, {
                index: b.index,
                record: b,
                itemId: b.itemId,
                level: beltLevelOfItem(b.itemId),
                areaIndex: b.areaIndex,
                localOffset: b.localOffset,
                upstreamBelts: [],
                nextBeltIndex: null,
                headSource: null,
                downstream: null,
                parameters: b.parameters || [],
            });
            continue;
        }
        if (category === 'inserter') {
            graph.inserters.set(b.index, {
                index: b.index,
                record: b,
                itemId: b.itemId,
                level: inserterLevelOfItem(b.itemId),
                filterId: b.filterId > 0 ? b.filterId : 0,
                from: null,
                to: null,
                capacityPerMinute: 0,
                distance: 1,
                invalid: false,
            });
            continue;
        }
        if (category === 'sprayer') {
            graph.sprayers.set(b.index, {
                index: b.index,
                record: b,
                attachedBelt: null,
                feed: null,
                effective: false,
                level: 0,
            });
            continue;
        }
        if (category === 'piler') {
            graph.pilers.set(b.index, {index: b.index, record: b, attachedBelt: null});
            continue;
        }
        if (category === 'station') {
            graph.stations.set(b.index, {
                index: b.index,
                record: b,
                itemId: b.itemId,
                slots: parseStationSlots(b.parameters || []),
                pilerCount: parseStationPilerCount(b.parameters || []),
            });
            continue;
        }
        if (category === 'storage') {
            graph.storages.set(b.index, {index: b.index, record: b});
            continue;
        }
        if (category === 'dispenser') {
            // 物流配送器（2107）：挂在储物仓顶的虚拟端点；箱体挂接在分类完成后统一解析（见下方）。
            // 方向取 parameters[1]：1=输出侧（箱内货物发出）、2=输入侧（向箱内供货）；过滤取 filterId。
            graph.dispensers.set(b.index, {
                index: b.index,
                record: b,
                boxIndex: null,
                side: b.parameters?.[1] === 2 ? 'in' : b.parameters?.[1] === 1 ? 'out' : 'unknown',
                filterItemId: b.filterId > 0 ? b.filterId : 0,
            });
            continue;
        }
        if (category === 'power' || category === 'monitor' || category === 'defense' || category === 'foundation') {
            ignored.push({index: b.index, itemId: b.itemId, category});
            if (isConnected(b)) {
                warnings.push({
                    code: ANALYSIS_WARNING.UNSUPPORTED_BUILDING,
                    message: `建筑 ${b.index}（itemId ${b.itemId}）不参与物流，但存在连接引用，已忽略`,
                    indexes: [b.index],
                });
            }
            continue;
        }

        if (category === 'launcher') {
            // 电磁弹射器/垂直发射井：消耗弹射物并发射，按最终产物类设备建模（合成机器，耗弹射物、发射即最终产物）
            const bulletItemId = launcherBulletItemId(b.itemId);
            graph.machines.set(b.index, {
                index: b.index,
                record: b,
                itemId: b.itemId,
                recipeId: 0,
                recipe: null,
                machineSpeed: 1,
                productionMode: PRODUCTION_MODE.SPEED,
                craftsPerMinute: launcherBaseRate(b.itemId),
                baseInputs: [{itemId: bulletItemId, perCraft: 1}],
                baseOutputs: [],
                inputPorts: [],
                outputPorts: [],
                rate: 1,
                launcher: {bulletItemId},
            });
            continue;
        }

        if (b.recipeId === 0 && INFERABLE_CATEGORIES.has(category) && isConnected(b)) {
            const {inputs, outputs} = neighborEvidence(b, byIndex);
            const candidates = inferRecipeCandidates(ctx, b, inputs, outputs);
            if (candidates.length === 1) {
                inferredRecipe = candidates[0];
                graph.inferredRecipes.push({index: b.index, recipeId: inferredRecipe.ID});
            } else {
                throw new AnalysisError(
                    ANALYSIS_ERROR.UNKNOWN_RECIPE,
                    `建筑 ${b.index}（${ctx.items.get(b.itemId)?.Name || b.itemId}）无配方且无法唯一推断配方（候选 ${candidates.length} 个），整图拒绝`,
                    {buildingIndex: b.index, itemId: b.itemId, candidates: candidates.length},
                );
            }
        }

        // 配方机器：recipeId > 0 且分类不是特殊建筑
        if (b.recipeId > 0 || inferredRecipe) {
            const recipe = inferredRecipe || ctx.recipes.get(b.recipeId);
            if (!recipe) {
                throw new AnalysisError(
                    ANALYSIS_ERROR.UNKNOWN_RECIPE,
                    `建筑 ${b.index} 的配方 ${b.recipeId} 不在当前数据集`,
                    {buildingIndex: b.index, recipeId: b.recipeId},
                );
            }
            const machineItem = ctx.items.get(b.itemId);
            const machineSpeed = Number(machineItem?.Speed) > 0 ? Number(machineItem.Speed) : 1;
            if (!machineItem?.Speed) {
                warnings.push({
                    code: ANALYSIS_WARNING.FACTORY_MISMATCH,
                    message: `建筑 ${b.index}（itemId ${b.itemId}）缺少 Speed，按 1 计算`,
                    indexes: [b.index],
                });
            } else if (Array.isArray(recipe.Factories) && !recipe.Factories.includes(b.itemId)) {
                warnings.push({
                    code: ANALYSIS_WARNING.FACTORY_MISMATCH,
                    message: `建筑 ${b.index} 的机器 ${b.itemId} 不在配方 ${b.recipeId} 的设施列表中`,
                    indexes: [b.index],
                });
            }
            const full = recipeFullRates(recipe, machineSpeed);
            // 研究站参数是 [mode0, mode1]：mode0=1 表示生产模式（不是增产模式），
            // mode1=forceAccMode（1=强制加速，0=默认额外产出）；制造设备是 [forceAccMode]。
            // 游戏只有「额外产出 ↔ 加速」一个开关，没有“未启用”。
            const isLab = LAB_ITEM_IDS.includes(b.itemId);
            const forceAccMode = isLab
                ? Number(b.parameters?.[1]) === 1
                : Number(b.parameters?.[0]) > 0;
            const mode = resolveProductionMode(forceAccMode, recipe);
            graph.machines.set(b.index, {
                index: b.index,
                record: b,
                itemId: b.itemId,
                recipeId: b.recipeId,
                recipe,
                inferredRecipe: inferredRecipe ? inferredRecipe.ID : 0,
                machineSpeed,
                productionMode: mode,
                craftsPerMinute: full.craftsPerMinute,
                baseInputs: full.inputs,
                baseOutputs: full.outputs,
                inputPorts: [],
                outputPorts: [],
                rate: 1,
            });
            continue;
        }

        if (category === 'splitter') {
            // 四向分流器：端口由带连接反推（见下方连接解析后填充）；过滤物品 = outFilter 优先、缺失回落预设
            graph.splitters.set(b.index, {
                index: b.index,
                record: b,
                filterItemId: b.filterId > 0 ? b.filterId : (b.parameters?.[5] || 0),
                inPorts: [],
                outPorts: [],
            });
            continue;
        }

        // 其余：矿机/抽水站/分馏塔/研究站/轨道采集器/未知
        if (isConnected(b)) {
            unsupportedConnected.push({index: b.index, itemId: b.itemId, category});
        } else {
            ignored.push({index: b.index, itemId: b.itemId, category});
        }
    }

    if (graph.inferredRecipes.length > 0) {
        warnings.push({
            code: ANALYSIS_WARNING.RECIPE_INFERRED,
            message: `${graph.inferredRecipes.length} 台无配方建筑已按推断配方计算（建筑 ${graph.inferredRecipes.map((e) => e.index).join(',')}）`,
            indexes: graph.inferredRecipes.map((e) => e.index),
        });
    }

    // 配送器挂箱解析：inputObjIdx 应指向仓储建筑（2101/2102）；无有效挂箱则忽略并警告
    {
        const unverifiedIndexes = [];
        for (const sp of graph.dispensers.values()) {
            const box = byIndex.get(sp.record.inputObjIdx);
            if (box && buildingCategory(box.itemId) === 'storage') {
                sp.boxIndex = box.index;
                unverifiedIndexes.push(sp.index);
            } else {
                warnings.push({
                    code: ANALYSIS_WARNING.UNSUPPORTED_BUILDING,
                    message: `建筑 ${sp.index}（itemId 2107）物流配送器未挂接储物仓，已忽略`,
                    indexes: [sp.index],
                });
            }
        }
        if (unverifiedIndexes.length > 0) {
            warnings.push({
                code: ANALYSIS_WARNING.DISPENSER_UNVERIFIED,
                message: `${unverifiedIndexes.length} 台物流配送器的远程配送吞吐未建模（仅本地箱臂/带运力封顶，记录为未验证）`,
                indexes: unverifiedIndexes,
            });
        }
    }

    if (unsupportedConnected.length > 0) {
        const first = unsupportedConnected[0];
        throw new AnalysisError(
            ANALYSIS_ERROR.UNSUPPORTED_BUILDING,
            `蓝图含不支持的物流建筑：index ${first.index}（itemId ${first.itemId}，${first.category}）` +
                (unsupportedConnected.length > 1 ? ` 等 ${unsupportedConnected.length} 个` : ''),
            {buildings: unsupportedConnected},
        );
    }

    // ---- 连接解析 ----
    const endpointOf = (index) => {
        if (!Number.isInteger(index) || index < 0) return null;
        const target = byIndex.get(index);
        if (!target) return null;
        const category = buildingCategory(target.itemId);
        if (category === 'belt') return {kind: 'belt', index};
        if (category === 'inserter') return {kind: 'inserter', index};
        if (category === 'station') return {kind: 'station', index};
        if (category === 'storage') return {kind: 'storage', index};
        if (category === 'sprayer') return {kind: 'sprayer', index};
        if (category === 'piler') return {kind: 'piler', index};
        if (category === 'splitter') return {kind: 'splitter', index};
        if (category === 'dispenser') return {kind: 'dispenser', index};
        if (graph.machines.has(index)) return {kind: 'machine', index};
        return {kind: 'other', index};
    };

    // 带→带：以上游 outputObjIdx 建下游输入列表与槽位
    for (const belt of graph.belts.values()) {
        const out = belt.record.outputObjIdx;
        if (out >= 0) {
            const target = endpointOf(out);
            if (!target) {
                throw new AnalysisError(
                    ANALYSIS_ERROR.BROKEN_LINK,
                    `带 ${belt.index} 的 outputObjIdx ${out} 不存在`,
                    {buildingIndex: belt.index, target: out},
                );
            }
            belt.downstream = target;
            if (target.kind === 'belt') belt.nextBeltIndex = target.index;
        }
        const input = belt.record.inputObjIdx;
        if (input >= 0) {
            const source = endpointOf(input);
            if (!source) {
                throw new AnalysisError(
                    ANALYSIS_ERROR.BROKEN_LINK,
                    `带 ${belt.index} 的 inputObjIdx ${input} 不存在`,
                    {buildingIndex: belt.index, target: input},
                );
            }
            belt.headSource = source;
        }
    }

    // 分流器端口：入带 = 带 outputObjIdx 指向分流器（槽位 outputToSlot）；出带 = 带 inputObjIdx 来自分流器（槽位 inputFromSlot）
    // 优先出口：parameters[slot]==1（mode 优先口标记）或 parameters[4] 优先口预设位命中（slot 0..3）
    for (const belt of graph.belts.values()) {
        if (belt.downstream?.kind === 'splitter') {
            const sp = graph.splitters.get(belt.downstream.index);
            if (sp) sp.inPorts.push({beltIndex: belt.index, slot: belt.record.outputToSlot});
        }
        if (belt.headSource?.kind === 'splitter') {
            const sp = graph.splitters.get(belt.headSource.index);
            if (sp) {
                const slot = belt.record.inputFromSlot;
                const params = sp.record.parameters || [];
                const priority = slot >= 0 && slot <= 3 &&
                    (params[slot] === 1 || (((params[4] || 0) >> slot) & 1) === 1);
                sp.outPorts.push({beltIndex: belt.index, slot, priority});
            }
        }
    }

    // 上游带聚合 + 并带槽位校验
    for (const belt of graph.belts.values()) {
        const sources = [];
        for (const candidate of graph.belts.values()) {
            if (candidate.record.outputObjIdx === belt.index) sources.push(candidate);
        }
        sources.sort((a, b) => a.index - b.index);
        belt.upstreamBelts = sources.map((s) => s.index);
        if (sources.length > MAX_BELT_INPUTS) {
            throw new AnalysisError(
                ANALYSIS_ERROR.MERGE_OVERFLOW,
                `带 ${belt.index} 有 ${sources.length} 个带输入，超过 ${MAX_BELT_INPUTS}`,
                {buildingIndex: belt.index, upstream: belt.upstreamBelts},
            );
        }
        if (sources.length > 1) {
            const used = new Map();
            for (const source of sources) {
                const slot = source.record.outputToSlot;
                if (slot >= 1 && slot <= 3) {
                    if (used.has(slot)) {
                        throw new AnalysisError(
                            ANALYSIS_ERROR.SLOT_CONFLICT,
                            `带 ${belt.index} 的并带输入槽 ${slot} 被 ${used.get(slot)} 与 ${source.index} 重复占用`,
                            {buildingIndex: belt.index, slot},
                        );
                    }
                    used.set(slot, source.index);
                }
            }
        }
    }

    // 分拣器端点
    for (const ins of graph.inserters.values()) {
        const from = endpointOf(ins.record.inputObjIdx);
        const to = endpointOf(ins.record.outputObjIdx);
        if (!from) {
            throw new AnalysisError(
                ANALYSIS_ERROR.BROKEN_LINK,
                `分拣器 ${ins.index} 的 inputObjIdx ${ins.record.inputObjIdx} 无效`,
                {buildingIndex: ins.index},
            );
        }
        if (!to) {
            throw new AnalysisError(
                ANALYSIS_ERROR.BROKEN_LINK,
                `分拣器 ${ins.index} 的 outputObjIdx ${ins.record.outputObjIdx} 无效`,
                {buildingIndex: ins.index},
            );
        }
        ins.from = from;
        ins.to = to;
        const distanceInfo = inserterDistance(ins.record.parameters || []);
        ins.distance = distanceInfo.distance;
        if (distanceInfo.invalid) {
            warnings.push({
                code: ANALYSIS_WARNING.INVALID_INSERTER_DISTANCE,
                message: `分拣器 ${ins.index} 的跨度参数非法，按 1 计算`,
                indexes: [ins.index],
            });
        }
        const endpointKinds = [from.kind, to.kind];
        const machineToMachine = from.kind === 'machine' && to.kind === 'machine';
        // 分拣器允许 带↔带（把物品从一条带搬到另一条带）与 机器↔机器（熔炉直连制造台，
        // 不经传送带）；端点为其它建筑/分拣器无效。白抓运力按所连带速定义，两端都不是带
        // 的组合没有带速可依，仍按无效处理。
        const invalidPair =
            endpointKinds.includes('other') ||
            endpointKinds.includes('inserter') ||
            (machineToMachine && ins.itemId === WHITE_INSERTER_ITEM_ID);
        ins.invalid = invalidPair;
        if (invalidPair) {
            warnings.push({
                code: ANALYSIS_WARNING.UNSUPPORTED_BUILDING,
                message: `分拣器 ${ins.index} 的端点组合 ${from.kind}→${to.kind} 不参与物流，已忽略`,
                indexes: [ins.index],
            });
            continue;
        }
        const beltEndpoint = from.kind === 'belt' ? graph.belts.get(from.index)
            : to.kind === 'belt' ? graph.belts.get(to.index) : null;
        const whiteBeltLevel = beltEndpoint ? beltEndpoint.level : 3;
        ins.capacityPerMinute = inserterCapacity(ins.itemId, ins.distance, whiteBeltLevel);
        if (ins.filterId > 0 && !ctx.items.has(ins.filterId)) {
            throw new AnalysisError(
                ANALYSIS_ERROR.UNKNOWN_ITEM,
                `分拣器 ${ins.index} 的过滤物品 ${ins.filterId} 不在当前数据集`,
                {buildingIndex: ins.index, itemId: ins.filterId},
            );
        }
    }

    // 直接连接（带→机器/塔/仓/喷涂机）端点类别校验
    for (const belt of graph.belts.values()) {
        const downstream = belt.downstream;
        if (downstream && downstream.kind === 'inserter') {
            // 带 outputObjIdx 指向分拣器不是合法物流连接
            throw new AnalysisError(
                ANALYSIS_ERROR.BROKEN_LINK,
                `带 ${belt.index} 直连到分拣器 ${downstream.index}`,
                {buildingIndex: belt.index},
            );
        }
        const headSource = belt.headSource;
        if (headSource && headSource.kind === 'machine') {
            // 机器直连出带（部分建筑允许）；保留为 source，由 static-flow 处理
            continue;
        }
    }

    aggregateLabStacks(graph);

    graph.stats.belts = graph.belts.size;
    graph.stats.sorters = graph.inserters.size;
    graph.stats.machines = graph.machines.size;
    graph.stats.stations = graph.stations.size;
    graph.stats.storages = graph.storages.size;
    return graph;
}

/**
 * 研究站/矩阵研究站可垂直堆叠：上层记录的 inputObjIdx 指向下一层，槽位 15。
 * 堆叠层共享输入/输出，游戏里整栈按层数放大产能。分析器把整栈聚合为一个虚拟机器：
 *  - 根层保留在 graph.machines，baseInputs/baseOutputs/craftsPerMinute × 层数；
 *  - 上层从 graph.machines 删除，所有分拣器/带端点重定向到根层；
 *  - 供电分析仍按每层实体计数（power.js 会补回非根层实验室）。
 * @param {Object} graph
 */
function aggregateLabStacks(graph) {
    const labMachines = [...graph.machines.values()].filter((machine) =>
        LAB_ITEM_IDS.includes(machine.itemId) && (machine.recipeId > 0 || machine.inferredRecipe > 0));
    if (labMachines.length < 2) return;

    const byIndex = graph.byIndex;
    const parentOf = new Map();
    for (const machine of labMachines) {
        const parent = byIndex.get(machine.record.inputObjIdx);
        if (!parent || !LAB_ITEM_IDS.includes(parent.itemId)) continue;
        if (!graph.machines.has(parent.index)) continue;
        const slot = machine.record.inputFromSlot;
        if (slot === 15 || slot === 13) parentOf.set(machine.index, parent.index);
    }
    if (parentOf.size === 0) return;

    const rootOf = new Map();
    const findRoot = (index) => {
        if (rootOf.has(index)) return rootOf.get(index);
        const parent = parentOf.get(index);
        const root = parent === undefined ? index : findRoot(parent);
        rootOf.set(index, root);
        return root;
    };
    const groups = new Map();
    for (const machine of labMachines) {
        const root = findRoot(machine.index);
        if (!groups.has(root)) groups.set(root, []);
        groups.get(root).push(machine.index);
    }

    for (const [rootIndex, members] of groups) {
        if (members.length < 2) continue;
        const root = graph.machines.get(rootIndex);
        if (!root) continue;
        const size = members.length;
        // 每层仍按原配方 perCraft 生产；整栈只放大 craftsPerMinute，避免双重放大。
        root.craftsPerMinute *= size;
        root.stackSize = size;
        root.stackIndexes = [...members].sort((a, b) => a - b);
        for (const index of members) {
            if (index !== rootIndex) graph.machines.delete(index);
        }
    }

    const remapEndpoint = (endpoint) => {
        if (endpoint?.kind !== 'machine') return;
        const root = rootOf.get(endpoint.index);
        if (root !== undefined && root !== endpoint.index) endpoint.index = root;
    };
    for (const inserter of graph.inserters.values()) {
        remapEndpoint(inserter.from);
        remapEndpoint(inserter.to);
    }
    for (const belt of graph.belts.values()) {
        remapEndpoint(belt.headSource);
        remapEndpoint(belt.downstream);
    }
}

/**
 * 塔参数 → 12 个物品槽（每组 6 个整数：itemId, role, ...）
 * role 1 = 供应（塔→带），2 = 需求（带→塔）。
 * @param {number[]} parameters
 * @returns {Array<{itemId: number, role: number}>}
 */
/**
 * 塔参数 → 硬编码输出堆叠层数（官方 pilerCount）：0 = 跟随集装科技上限，
 * >0 = 本塔写死的层数（蓝图粘贴时游戏会把超过当前科技等级的写死值重置为跟随，
 * 本项目按蓝图原值分析，不做该重置）。缺失/非法按 0（跟随科技）。
 * @param {number[]} parameters
 * @returns {number} 0..4
 */
export function parseStationPilerCount(parameters) {
    const value = parameters?.[STATION_PILER_COUNT_INDEX];
    if (!Number.isInteger(value) || value <= 0) return 0;
    return Math.min(4, value);
}

/**
 * 物流塔蓝图参数全量解析（信息面板展示用，官方 BuildingParameters 布局）：
 * 0..191 物品槽（每槽 6 个：itemId, 本地逻辑, 远程逻辑, 上限, 保持模式, 保持增产比例×1e5），
 * 320 起塔级设置（工作耗电/无人机航程/运输船航程/含轨道采集器/翘曲距离/必须翘曲/
 * 运输机船起送量百分比/输出堆叠/采集器速度/自动补充×2）。逻辑枚举：0 无 / 1 供应 / 2 需求。
 * @param {number[]} parameters
 * @param {number} itemId 2103 行星内物流运输站（4 栏）/ 2104 星际物流运输站（5 栏），
 *        栏数取官方预制体 StationDesc.maxItemKinds 实测（4 / 5）
 * @returns {{slots: Array, pilerCount: number, droneAutoReplenish: boolean,
 *            shipAutoReplenish: boolean, deliveryDrones: number, deliveryShips: number,
 *            tripRangeDrones: number, tripRangeShips: number,
 *            includeOrbitCollector: boolean|null, warpEnableDist: number,
 *            warperNecessary: boolean|null, workEnergyPerTick: number}}
 */
export function parseStationInfo(parameters, itemId) {
    const params = Array.isArray(parameters) ? parameters : [];
    const at = (index) => (Number.isInteger(params[index]) ? params[index] : 0);
    const slotCount = itemId === 2104 ? 5 : 4;
    const slots = [];
    for (let i = 0; i < slotCount; i += 1) {
        const base = i * 6;
        slots.push({
            itemId: at(base),
            localLogic: at(base + 1),
            remoteLogic: at(base + 2),
            max: at(base + 3),
            keepMode: at(base + 4),
            keepIncRatio: at(base + 5) / 100000,
        });
    }
    return {
        slots,
        pilerCount: parseStationPilerCount(params),
        droneAutoReplenish: at(330) > 0,
        shipAutoReplenish: at(331) > 0,
        deliveryDrones: at(326),
        deliveryShips: at(327),
        tripRangeDrones: at(321) / 100000000,
        tripRangeShips: at(322) * 100,
        includeOrbitCollector: at(323) === 1 ? true : (at(323) === -1 ? false : null),
        warpEnableDist: at(324),
        warperNecessary: at(325) === 1 ? true : (at(325) === -1 ? false : null),
        workEnergyPerTick: at(320),
    };
}

export function parseStationSlots(parameters) {
    const slots = [];
    for (let i = 0; i < STATION_SLOT_COUNT; i += 1) {
        const base = i * 6;
        slots.push({
            itemId: Number.isInteger(parameters[base]) ? parameters[base] : 0,
            role: Number.isInteger(parameters[base + 1]) ? parameters[base + 1] : 0,
        });
    }
    return slots;
}

/**
 * 塔槽位角色 → 物流方向
 * @param {number} role
 * @returns {'supply'|'demand'|'unknown'}
 */
export function stationRoleKind(role) {
    if (role === STATION_ROLE_SUPPLY) return 'supply';
    if (role === STATION_ROLE_DEMAND) return 'demand';
    return 'unknown';
}

export {STATION_ITEM_IDS, STORAGE_ITEM_IDS, STATION_ROLE_SUPPLY, STATION_ROLE_DEMAND};
