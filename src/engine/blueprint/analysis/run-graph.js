/**
 * 物品产量图投影（诊断用，纯数据、无 React 依赖）。
 *
 * 不再按带链（run）拆分：按「物品 × 生产配方」聚合——
 *  - 节点 = 一种物品的一个生产配方组（单配方时 id 即物品 id，多配方为 `物品@配方`）：
 *    内部生产的给「理论产量 / 最大铭牌产量 / 利用率」；
 *  - 外部供料：消耗超出内部产出可供量（产出 − 送塔/仓）的部分单列一张卡
 *    （纯外部时 id 即物品 id，同时有内部生产时为 `物品@external` 补差卡），
 *    铭牌 = 外部供料带运力上限（物理带速 × 层数之和），利用率 = 实供 / 铭牌；
 *  - 边 = 配方关系：原料物品 → 产物物品，kind 恒为 'machine'，跨机器按 (from,to)
 *    聚合，带 machines[]/recipes[] 与这条边实际消耗的原料流量 flow；
 *  - 机器不是节点，是边的转换器。机器↔机器直连（熔炉直连制造台等）只是配方关系
 *    的一种供料方式：直连供应的物品（如磁铁 → 磁线圈）与其他方式一样按种类聚合，
 *    不再为每条带链/每条直连单独成卡。
 *
 * 口径（与静态带流一致，均已计入当前喷涂的速度/增产效果）：
 *  - nameplate（最大铭牌产量）= Σ 该物品全部生产机器的铭牌产量（fullOutputs，
 *    在执行率 1.0 时的产出）；
 *  - theoretical（理论产量）= Σ 铭牌产量 × 各机器当前执行率（= flow.produced）；
 *  - utilization = theoretical / nameplate（无内部生产时为 null）；
 *  - consumed = Σ 全部消耗机器对该物品的实际消耗（flow.consumed）。
 *
 * 边可能构成生产回路（如氢循环），分层/布局由展示层做 SCC 处理。
 */

/**
 * @param {Object} params
 * @param {Object} params.graph buildAnalysisGraph 结果（取 machines 的 recipeId/rate）
 * @param {Object} params.flow solveWithConservation 结果（produced/consumed 账）
 * @param {Map<number, {Name: string}>|null} params.items 物品表（解析显示名）
 * @param {Map<number, {fullInputs: Map, fullOutputs: Map}>} [params.effects]
 *        prepareMachineRates 结果（每台机器铭牌输入/输出，含喷涂效果）
 * @param {Map<number, number>} [params.externalCapacity]
 *        每物品外部供料运力上限（塔/仓/无头供料带物理运力之和，外部节点铭牌）
 * @param {Map<number, Array<{belt: number, capacity: number, flow: number}>>} [params.externalSupplyRuns]
 *        逐条供带明细（外部卡悬浮提示用：链首带号/运力/链首流量）
 * @returns {{nodes: Array, edges: Array}} 可 JSON 序列化
 */
export function buildRunGraph({graph, flow, items, effects, externalCapacity, externalSupplyRuns}) {
    const itemNameOf = (itemId) => {
        if (!itemId || itemId <= 0) return '未知物品';
        const name = items?.get?.(itemId)?.Name;
        return name || `#${itemId}`;
    };
    // 设备类型简称：只报类型不报等级——「制造台 Mk.II」→「制造台」（熔炉/化工厂/研究站本无等级后缀）
    const equipmentShortName = (itemId) => itemNameOf(itemId).replace(/\s*Mk\.\s*[IVX]+$/i, '').trim();

    // 按「物品 × 生产配方」聚合：同物品由不同配方生产时拆成多张卡（单配方时节点 id 保持物品 id 不变，
    // 多配方为 `物品@配方`）；无内部生产的被消耗物品走外部节点（id = 物品 id）。
    // 铭牌只由 effects 的 fullOutputs 给出（执行率 1.0 的产出）；理论产量取守恒求解的物品级
    // produced 账，按组内 Σ(full×rate) 份额分摊到各配方组；总消耗为物品级账（变体卡共用）。
    const consumedByItem = new Map(flow?.consumed || []);
    const producerGroups = new Map(); // `${itemId}@${recipeId}` → agg
    const groupOf = (itemId, recipeId) => {
        const key = `${itemId}@${recipeId || 0}`;
        if (!producerGroups.has(key)) {
            producerGroups.set(key, {
                itemId, recipeId: recipeId || 0, theoretical: 0, rawTheoretical: 0, nameplate: 0,
                producers: 0, producerTypes: new Map(), modeNameplate: {},
            });
        }
        return producerGroups.get(key);
    };
    for (const machine of graph?.machines?.values() || []) {
        const effect = effects?.get?.(machine.index);
        if (!effect) continue;
        for (const [itemId, full] of effect.fullOutputs) {
            const agg = groupOf(itemId, machine.recipeId);
            agg.nameplate += full;
            agg.rawTheoretical += full * (machine.rate || 0);
            // 增产模式聚合（与预览配方图标圆环同逻辑：仅喷涂生效的机器计入，环色按模式）：
            // 预览按台画环，卡片按物品聚合，多机混合时取生效铭牌产量占大者（平局取增产）
            if (effect.sprayEffected && (machine.productionMode === 1 || machine.productionMode === 2)) {
                agg.modeNameplate[machine.productionMode] = (agg.modeNameplate[machine.productionMode] || 0) + full;
            }
            // 台数按原始建筑计：堆叠研究站整栈只有一个聚合根，按 stackIndexes 全栈数量数；
            // 同时按设备物品（熔炉/制造台等 machine.itemId）分开计数，供卡片显示具体生产设备类型
            const machineCount = machine.stackIndexes?.length || 1;
            agg.producers += machineCount;
            agg.producerTypes.set(machine.itemId, (agg.producerTypes.get(machine.itemId) || 0) + machineCount);
        }
    }
    const groupsByItem = new Map();
    for (const agg of producerGroups.values()) {
        if (!groupsByItem.has(agg.itemId)) groupsByItem.set(agg.itemId, []);
        groupsByItem.get(agg.itemId).push(agg);
    }
    const producedByItem = new Map(flow?.produced || []);
    for (const [itemId, groups] of groupsByItem) {
        const totalProduced = producedByItem.get(itemId) || 0;
        const rawSum = groups.reduce((sum, agg) => sum + agg.rawTheoretical, 0);
        for (const agg of groups) {
            agg.theoretical = rawSum > 0 ? totalProduced * (agg.rawTheoretical / rawSum) : 0;
        }
    }
    const producerNodeIdsOf = (itemId) => {
        const groups = groupsByItem.get(itemId) || [];
        return groups.map((agg) => (groups.length === 1 ? agg.itemId : `${agg.itemId}@${agg.recipeId}`));
    };
    const nodeIdOf = (itemId, recipeId) => {
        const groups = groupsByItem.get(itemId) || [];
        return groups.length === 1 ? itemId : `${itemId}@${recipeId || 0}`;
    };

    // 内部/外部供料拆分（物品级账）：内部产出先扣除送塔/仓量，剩余不够消耗的
    // 缺口为外部实供（如重氢内部产 54、塔补 666）。边流量按此比例拆到内部
    // 生产边与外部补差边，避免把塔补差记在内部生产边上（旧口径重氢边显 720）。
    const splitCache = new Map();
    const splitOf = (itemId) => {
        if (splitCache.has(itemId)) return splitCache.get(itemId);
        const cons = consumedByItem.get(itemId) || 0;
        const produced = producedByItem.get(itemId) || 0;
        const shippedIn = (flow?.stationIn?.get(itemId) || 0) + (flow?.storageIn?.get(itemId) || 0);
        const internalAvail = Math.max(0, produced - shippedIn);
        const externalConsumed = Math.min(cons, Math.max(0, cons - internalAvail));
        const split = {cons, produced, internalConsumed: cons - externalConsumed, externalConsumed};
        splitCache.set(itemId, split);
        return split;
    };
    const externalNodeIdOf = (itemId) => (groupsByItem.has(itemId) ? `${itemId}@external` : itemId);

    // 边 = 配方关系：每台机器的每种原料 → 对应配方组的产物节点，跨机器按 (from,to) 聚合；
    // 原料物品有多个生产节点时各连一条（边 flow 按消费侧机器计，变体边数值相同，仅供悬浮参考）。
    const edgeMap = new Map();
    for (const machine of graph?.machines?.values() || []) {
        const effect = effects?.get?.(machine.index);
        if (!effect) continue;
        for (const [inputId, fullInput] of effect.fullInputs) {
            if (inputId <= 0) continue;
            const split = splitOf(inputId);
            const internalShare = split.cons > 0 ? split.internalConsumed / split.cons : 1;
            const fromList = producerNodeIdsOf(inputId).map((id) => ({id, share: internalShare}));
            if (split.externalConsumed > 1e-9) {
                fromList.push({id: externalNodeIdOf(inputId), share: 1 - internalShare});
            }
            if (fromList.length === 0) fromList.push({id: inputId, share: 1});
            for (const outputId of effect.fullOutputs.keys()) {
                if (inputId === outputId || outputId <= 0) continue;
                const toNodeId = nodeIdOf(outputId, machine.recipeId);
                for (const {id: fromNodeId, share} of fromList) {
                    const key = `${fromNodeId}->${toNodeId}`;
                    let edge = edgeMap.get(key);
                    if (!edge) {
                        edge = {from: fromNodeId, to: toNodeId, kind: 'machine', count: 0, flow: 0, machines: [], recipes: []};
                        edgeMap.set(key, edge);
                    }
                    edge.count += machine.stackIndexes?.length || 1;
                    edge.flow += fullInput * (machine.rate || 0) * share;
                    if (!edge.machines.includes(machine.index)) edge.machines.push(machine.index);
                    if (machine.recipeId > 0 && !edge.recipes.includes(machine.recipeId)) {
                        edge.recipes.push(machine.recipeId);
                    }
                }
            }
        }
    }
    const endpoints = new Set();
    for (const edge of edgeMap.values()) {
        endpoints.add(edge.from);
        endpoints.add(edge.to);
    }

    const nodeEntries = [];
    for (const agg of producerGroups.values()) {
        const groups = groupsByItem.get(agg.itemId);
        nodeEntries.push({
            id: groups.length === 1 ? agg.itemId : `${agg.itemId}@${agg.recipeId}`,
            itemId: agg.itemId,
            recipeId: agg.recipeId,
            agg,
        });
    }
    const addedExternal = new Set();
    for (const itemId of consumedByItem.keys()) {
        const split = splitOf(itemId);
        if (!(split.externalConsumed > 1e-9)) continue;
        const mixed = groupsByItem.has(itemId);
        addedExternal.add(itemId);
        nodeEntries.push({
            id: mixed ? `${itemId}@external` : itemId,
            itemId,
            recipeId: null,
            agg: {
                theoretical: split.externalConsumed,
                nameplate: externalCapacity?.get(itemId) || 0,
                producers: 0, producerTypes: new Map(), modeNameplate: {},
                externalConsumed: split.externalConsumed, mixedExternal: mixed,
                supplyBelts: (externalSupplyRuns?.get(itemId) || []).map((s) => ({
                    belt: s.belt,
                    capacity: s.capacity,
                    flow: s.flow,
                    utilization: s.capacity > 0 ? s.flow / s.capacity : null,
                })),
            },
        });
    }
    // 保底：被消耗但无外部缺口、也无生产组的老口径节点（异常账才走这里）
    for (const itemId of consumedByItem.keys()) {
        if (groupsByItem.has(itemId) || addedExternal.has(itemId)) continue;
        nodeEntries.push({
            id: itemId,
            itemId,
            recipeId: null,
            agg: {theoretical: 0, nameplate: 0, producers: 0, producerTypes: new Map(), modeNameplate: {}},
        });
    }
    const nodes = nodeEntries
        .filter(({id, itemId, agg}) => agg.theoretical > 1e-9 || (consumedByItem.get(itemId) || 0) > 1e-9
            || agg.nameplate > 1e-9 || endpoints.has(id))
        .sort((a, b) => a.itemId - b.itemId || (a.recipeId || 0) - (b.recipeId || 0))
        .map(({id, itemId, recipeId, agg}) => ({
            id,
            itemId,
            recipeId,
            itemName: itemNameOf(itemId),
            theoretical: agg.theoretical,
            nameplate: agg.nameplate,
            // 外部卡利用率取最忙供带（实供归属量/运力）的压力值：聚合平均会掩盖
            // 单条接近满载的带（双带 76.7%+20% 聚合成 44% 看不出瓶颈）
            utilization: agg.supplyBelts?.length
                ? Math.max(...agg.supplyBelts.map((sb) => sb.utilization ?? 0))
                : (agg.nameplate > 0 ? agg.theoretical / agg.nameplate : null),
            // 外部卡的消耗 = 本卡外部实供量；生产卡仍报物品总消耗
            consumed: agg.externalConsumed !== undefined ? agg.externalConsumed : (consumedByItem.get(itemId) || 0),
            mixedExternal: !!agg.mixedExternal,
            supplyBelts: agg.supplyBelts || [],
            producers: agg.producers,
            // 按简称合并：不同等级的同一设备（如制造台 Mk.I/II/III）合成一行计数
            producerTypes: (() => {
                const byShortName = new Map();
                for (const [producerItemId, count] of agg.producerTypes) {
                    const name = equipmentShortName(producerItemId);
                    const existing = byShortName.get(name);
                    if (existing) existing.count += count;
                    else byShortName.set(name, {itemId: producerItemId, name, count});
                }
                return [...byShortName.values()].sort((a, b) => b.count - a.count || a.itemId - b.itemId);
            })(),
            external: agg.producers === 0,
            // 外圈模式色依据：1=加速、2=增产（额外产出），无生效喷涂生产时为 null
            proliferatorMode: (agg.modeNameplate[2] || 0) > 0 && (agg.modeNameplate[2] || 0) >= (agg.modeNameplate[1] || 0)
                ? 2
                : (agg.modeNameplate[1] || 0) > 0 ? 1 : null,
        }));

    const cmpId = (x, y) => (String(x) < String(y) ? -1 : String(x) > String(y) ? 1 : 0);
    const edges = [...edgeMap.values()]
        .sort((a, b) => cmpId(a.from, b.from) || cmpId(a.to, b.to))
        .map((edge) => ({
            ...edge,
            machines: edge.machines.slice(0, 8),
            recipes: edge.recipes.slice(0, 8),
        }));

    return {nodes, edges};
}
