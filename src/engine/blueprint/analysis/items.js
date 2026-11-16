/**
 * 带物品身份：显式标记 > 分拣器 FilterID > 配方/端口推断；歧义或冲突即整图不可分析。
 *
 * 规则（实施计划 A2）：
 *  - 带标记 parameters[0] 是直接证据；
 *  - 塔槽位物品（带→塔 outputToSlot / 塔→带 inputFromSlot）是直接证据；
 *  - 分拣器 filterId 是该分拣器搬运的物品，作为直接证据；
 *  - 机器输入/输出分拣器把候选限制在配方原料/产物集合内；
 *  - 同一条带链（按 outputObjIdx 连通）必须只有一种物品；证据冲突 → AN_E_MIXED_BELT；
 *  - 多候选无法消歧 → AN_E_ITEM_AMBIGUOUS，不静默猜。
 */

import {
    ANALYSIS_ERROR, ANALYSIS_WARNING, AnalysisError,
    parseBeltSignal,
} from './rules.js';
import {stationRoleKind} from './graph.js';

/** 带链并查集 */
class UnionFind {
    constructor() {
        this.parent = new Map();
    }

    find(x) {
        if (!this.parent.has(x)) this.parent.set(x, x);
        let root = x;
        while (this.parent.get(root) !== root) root = this.parent.get(root);
        let cursor = x;
        while (this.parent.get(cursor) !== root) {
            const next = this.parent.get(cursor);
            this.parent.set(cursor, root);
            cursor = next;
        }
        return root;
    }

    union(a, b) {
        const ra = this.find(a);
        const rb = this.find(b);
        if (ra !== rb) this.parent.set(rb, ra);
    }
}

/** 错误消息里的长列表截断，避免 1 万建筑时把整条链塞进 message */
function formatIndexes(indexes, limit = 8) {
    if (indexes.length <= limit) return indexes.join(',');
    return `${indexes.slice(0, limit).join(',')}…（共 ${indexes.length} 条）`;
}

/**
 * 推断全部带的物品。
 * @param {Object} graph buildAnalysisGraph 结果
 * @param {{items: Map<number, Object>, signalFormat?: string}} ctx
 * @returns {{beltItems: Map<number, number>, components: Array, evidence: Array}}
 */
export function resolveBeltItems(graph, ctx) {
    const uf = new UnionFind();
    for (const belt of graph.belts.values()) uf.find(belt.index);
    for (const belt of graph.belts.values()) {
        if (belt.nextBeltIndex !== null) uf.union(belt.index, belt.nextBeltIndex);
    }
    // 分拣器 带↔带：两条带必须是同一物品，视为同一物品链
    for (const ins of graph.inserters.values()) {
        if (ins.invalid) continue;
        if (ins.from.kind === 'belt' && ins.to.kind === 'belt') {
            uf.union(ins.from.index, ins.to.index);
        }
    }

    /** @type {Map<number, {belts: Object[], evidence: Object[], constraints: Object[], feedBelts: number[]}>} */
    const components = new Map();
    const componentOf = (index) => {
        const root = uf.find(index);
        if (!components.has(root)) {
            components.set(root, {id: root, belts: [], evidence: [], constraints: [], feedBelts: []});
        }
        return components.get(root);
    };
    for (const belt of graph.belts.values()) componentOf(belt.index).belts.push(belt);

    const pushEvidence = (component, itemId, source, details = {}) => {
        component.evidence.push({itemId, source, ...details});
    };

    const checkItemKnown = (itemId, where) => {
        if (!ctx.items.has(itemId)) {
            throw new AnalysisError(
                ANALYSIS_ERROR.UNKNOWN_ITEM,
                `${where}引用的物品 ${itemId} 不在当前数据集`,
                {itemId, where},
            );
        }
    };

    // ---- 直接证据：带标记 ----
    for (const belt of graph.belts.values()) {
        const component = componentOf(belt.index);
        const signal = parseBeltSignal(belt.parameters, {
            format: ctx.signalFormat,
            markerMode: ctx.markerMode,
        });
        if (signal.hasMarker) {
            checkItemKnown(signal.itemId, `带 ${belt.index} 的物品标记`);
            pushEvidence(component, signal.itemId, 'belt-marker', {beltIndex: belt.index});
        }
        if (signal.invalid) {
            graph.warnings.push({
                code: ANALYSIS_WARNING.INVALID_SIGNAL,
                message: `带 ${belt.index} 的信号 ${signal.rawSignal} 超过六位，已忽略`,
            });
        }
    }

    // ---- 直接证据：塔槽位 / 喷涂机供料 ----
    for (const belt of graph.belts.values()) {
        const component = componentOf(belt.index);
        if (belt.downstream?.kind === 'station') {
            const station = graph.stations.get(belt.downstream.index);
            const slot = belt.record.outputToSlot;
            const entry = station?.slots[slot];
            if (entry?.itemId > 0) {
                checkItemKnown(entry.itemId, `塔 ${station.index} 槽位 ${slot} `);
                pushEvidence(component, entry.itemId, 'station-slot', {
                    beltIndex: belt.index, stationIndex: station.index, slot,
                });
                if (stationRoleKind(entry.role) === 'unknown') {
                    graph.warnings.push({
                        code: ANALYSIS_WARNING.EXTERNAL_SUPPLY,
                        message: `塔 ${station.index} 槽位 ${slot} 的角色 ${entry.role} 未识别`,
                    });
                }
            }
        }
        if (belt.headSource?.kind === 'station') {
            const station = graph.stations.get(belt.headSource.index);
            const slot = belt.record.inputFromSlot;
            const entry = station?.slots[slot];
            if (entry?.itemId > 0) {
                checkItemKnown(entry.itemId, `塔 ${station.index} 槽位 ${slot} `);
                pushEvidence(component, entry.itemId, 'station-slot', {
                    beltIndex: belt.index, stationIndex: station.index, slot,
                });
            }
        }
        if (belt.downstream?.kind === 'sprayer') {
            component.feedBelts.push(belt.index);
        }
    }

    // ---- 直接证据 + 约束：分拣器 ----
    for (const ins of graph.inserters.values()) {
        if (ins.invalid) continue;
        const beltEndpoint = ins.from.kind === 'belt' ? ins.from : ins.to.kind === 'belt' ? ins.to : null;
        if (!beltEndpoint) continue;
        const component = componentOf(beltEndpoint.index);
        const other = ins.from.kind === 'belt' ? ins.to : ins.from;

        if (ins.filterId > 0) {
            pushEvidence(component, ins.filterId, 'inserter-filter', {
                beltIndex: beltEndpoint.index, inserterIndex: ins.index,
            });
        }

        if (other.kind === 'machine') {
            const machine = graph.machines.get(other.index);
            if (!machine) continue;
            const beltToMachine = ins.from.kind === 'belt';
            const candidates = beltToMachine
                ? machine.baseInputs.map((entry) => entry.itemId)
                : machine.baseOutputs.map((entry) => entry.itemId);
            component.constraints.push({
                source: beltToMachine ? 'recipe-input' : 'recipe-output',
                machineIndex: machine.index,
                inserterIndex: ins.index,
                candidates: new Set(candidates),
            });
            if (ins.filterId > 0 && !candidates.includes(ins.filterId)) {
                throw new AnalysisError(
                    ANALYSIS_ERROR.ITEM_CONFLICT,
                    `分拣器 ${ins.index} 的过滤物品 ${ins.filterId} 不在机器 ${machine.index} 的配方` +
                        `${beltToMachine ? '原料' : '产物'}中`,
                    {beltIndex: beltEndpoint.index, inserterIndex: ins.index, machineIndex: machine.index},
                );
            }
        }
    }

    // ---- 直接连接：机器 → 带 / 带 → 机器 ----
    for (const belt of graph.belts.values()) {
        const component = componentOf(belt.index);
        if (belt.headSource?.kind === 'machine') {
            const machine = graph.machines.get(belt.headSource.index);
            if (machine) {
                component.constraints.push({
                    source: 'recipe-output',
                    machineIndex: machine.index,
                    inserterIndex: null,
                    candidates: new Set(machine.baseOutputs.map((entry) => entry.itemId)),
                });
            }
        }
        if (belt.downstream?.kind === 'machine') {
            const machine = graph.machines.get(belt.downstream.index);
            if (machine) {
                component.constraints.push({
                    source: 'recipe-input',
                    machineIndex: machine.index,
                    inserterIndex: null,
                    candidates: new Set(machine.baseInputs.map((entry) => entry.itemId)),
                });
            }
        }
    }

    // ---- 求解每个带链 ----
    const beltItems = new Map();
    const evidence = [];
    for (const component of components.values()) {
        const directItems = [...new Set(component.evidence.map((entry) => entry.itemId))];
        if (directItems.length > 1) {
            throw new AnalysisError(
                ANALYSIS_ERROR.MIXED_BELT,
                `带链（${formatIndexes(component.belts.map((belt) => belt.index))}）出现多个物品标记：${directItems.join(', ')}`,
                {belts: component.belts.map((belt) => belt.index).slice(0, 50), items: directItems},
            );
        }

        let assigned = directItems[0] ?? 0;
        let allowed = null;
        if (component.constraints.length > 0) {
            allowed = new Set(component.constraints[0].candidates);
            for (const constraint of component.constraints.slice(1)) {
                for (const itemId of [...allowed]) {
                    if (!constraint.candidates.has(itemId)) allowed.delete(itemId);
                }
            }
        }

        if (assigned > 0) {
            if (allowed && !allowed.has(assigned)) {
                throw new AnalysisError(
                    ANALYSIS_ERROR.ITEM_CONFLICT,
                    `带链物品 ${assigned} 与相连机器的配方端口不匹配`,
                    {
                        belts: component.belts.map((belt) => belt.index).slice(0, 50),
                        itemId: assigned,
                        candidates: [...allowed],
                    },
                );
            }
        } else if (!allowed) {
            // 无任何证据/约束：喷涂机供料带按 Mk.III 默认（计划 A3）
            if (component.feedBelts.length > 0) {
                assigned = 1143;
                graph.warnings.push({
                    code: ANALYSIS_WARNING.SPRAYER_FEED_DEFAULT,
                    message: `喷涂机供料带 ${component.feedBelts[0]} 无物品标记，按全局 Mk.III（1143）处理`,
                });
            } else {
                throw new AnalysisError(
                    ANALYSIS_ERROR.ITEM_AMBIGUOUS,
                    `带链（${formatIndexes(component.belts.map((belt) => belt.index))}）没有物品证据，无法推断`,
                    {belts: component.belts.map((belt) => belt.index).slice(0, 50)},
                );
            }
        } else if (allowed.size === 1) {
            assigned = [...allowed][0];
        } else if (allowed.size === 0) {
            throw new AnalysisError(
                ANALYSIS_ERROR.ITEM_CONFLICT,
                `带链（${formatIndexes(component.belts.map((belt) => belt.index))}）的配方端口没有共同物品`,
                {belts: component.belts.map((belt) => belt.index).slice(0, 50)},
            );
        } else {
            throw new AnalysisError(
                ANALYSIS_ERROR.ITEM_AMBIGUOUS,
                `带链（${formatIndexes(component.belts.map((belt) => belt.index))}）有多个候选物品：${[...allowed].join(', ')}`,
                {belts: component.belts.map((belt) => belt.index).slice(0, 50), candidates: [...allowed]},
            );
        }

        for (const belt of component.belts) beltItems.set(belt.index, assigned);
        for (const entry of component.evidence) {
            evidence.push({...entry, component: component.id, assigned});
        }
    }

    return {
        beltItems,
        components: [...components.values()],
        evidence,
    };
}
