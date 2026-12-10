/**
 * 物品产量图投影（诊断用，纯数据、无 React 依赖）。
 *
 * 不再按带链（run）拆分：同一种物品的全部机器聚合到一张卡上——
 *  - 节点 = 一种物品：内部生产的给「理论产量 / 最大铭牌产量 / 利用率」，
 *    无内部生产的标外部供料（external=true，卡面改看总消耗量）；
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
 * @returns {{nodes: Array, edges: Array}} 可 JSON 序列化
 */
export function buildRunGraph({graph, flow, items, effects}) {
    const itemNameOf = (itemId) => {
        if (!itemId || itemId <= 0) return '未知物品';
        const name = items?.get?.(itemId)?.Name;
        return name || `#${itemId}`;
    };
    // 设备类型简称：只报类型不报等级——「制造台 Mk.II」→「制造台」（熔炉/化工厂/研究站本无等级后缀）
    const equipmentShortName = (itemId) => itemNameOf(itemId).replace(/\s*Mk\.\s*[IVX]+$/i, '').trim();

    // 每种物品的聚合账：铭牌只由 effects 的 fullOutputs 给出（执行率 1.0 的产出），
    // 理论产量与总消耗直接取守恒求解的 produced/consumed 账（已乘各自机器执行率）。
    const aggregates = new Map();
    const aggOf = (itemId) => {
        if (!aggregates.has(itemId)) {
            aggregates.set(itemId, {theoretical: 0, nameplate: 0, consumed: 0, producers: 0, producerTypes: new Map()});
        }
        return aggregates.get(itemId);
    };
    for (const [itemId, produced] of flow?.produced || []) aggOf(itemId).theoretical = produced;
    for (const [itemId, consumed] of flow?.consumed || []) aggOf(itemId).consumed = consumed;
    for (const machine of graph?.machines?.values() || []) {
        const effect = effects?.get?.(machine.index);
        if (!effect) continue;
        for (const itemId of effect.fullInputs.keys()) aggOf(itemId);
        for (const [itemId, full] of effect.fullOutputs) {
            const agg = aggOf(itemId);
            agg.nameplate += full;
            // 台数按原始建筑计：堆叠研究站整栈只有一个聚合根，按 stackIndexes 全栈数量数；
            // 同时按设备物品（熔炉/制造台等 machine.itemId）分开计数，供卡片显示具体生产设备类型
            const machineCount = machine.stackIndexes?.length || 1;
            agg.producers += machineCount;
            agg.producerTypes.set(machine.itemId, (agg.producerTypes.get(machine.itemId) || 0) + machineCount);
        }
    }

    // 边 = 配方关系：每台机器的每种原料 → 每种产物，跨机器按 (from,to) 聚合；
    // 边上 flow = 这些机器按当前执行率实际消耗的上游原料量。
    const edgeMap = new Map();
    for (const machine of graph?.machines?.values() || []) {
        const effect = effects?.get?.(machine.index);
        if (!effect) continue;
        for (const [inputId, fullInput] of effect.fullInputs) {
            for (const outputId of effect.fullOutputs.keys()) {
                if (inputId === outputId || inputId <= 0 || outputId <= 0) continue;
                const key = `${inputId}->${outputId}`;
                let edge = edgeMap.get(key);
                if (!edge) {
                    edge = {from: inputId, to: outputId, kind: 'machine', count: 0, flow: 0, machines: [], recipes: []};
                    edgeMap.set(key, edge);
                }
                edge.count += machine.stackIndexes?.length || 1;
                edge.flow += fullInput * (machine.rate || 0);
                if (!edge.machines.includes(machine.index)) edge.machines.push(machine.index);
                if (machine.recipeId > 0 && !edge.recipes.includes(machine.recipeId)) {
                    edge.recipes.push(machine.recipeId);
                }
            }
        }
    }
    const endpoints = new Set();
    for (const edge of edgeMap.values()) {
        endpoints.add(edge.from);
        endpoints.add(edge.to);
    }

    const nodes = [...aggregates.entries()]
        .filter(([itemId, agg]) => agg.theoretical > 1e-9 || agg.consumed > 1e-9
            || agg.nameplate > 1e-9 || endpoints.has(itemId))
        .sort((a, b) => a[0] - b[0])
        .map(([itemId, agg]) => ({
            id: itemId,
            itemId,
            itemName: itemNameOf(itemId),
            theoretical: agg.theoretical,
            nameplate: agg.nameplate,
            utilization: agg.nameplate > 0 ? agg.theoretical / agg.nameplate : null,
            consumed: agg.consumed,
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
        }));

    const edges = [...edgeMap.values()]
        .sort((a, b) => a.from - b.from || a.to - b.to)
        .map((edge) => ({
            ...edge,
            machines: edge.machines.slice(0, 8),
            recipes: edge.recipes.slice(0, 8),
        }));

    return {nodes, edges};
}
