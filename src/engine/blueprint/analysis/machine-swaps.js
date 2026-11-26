/**
 * 混合生产设备等级调换（只交换现有等级位置，不升级/降级）。
 *
 * 数据来源：
 *  - doc.buildings + report.diagnostics.machineRates/beltUtilization
 *  - ctx.recipes[recipeId].Factories（等级顺序）
 *  - ctx.items[itemId].Speed（倍率）
 *
 * 行分组：同配方 + 同一组输入 runId。双排 U 形输入会自然落进同一组；
 * 机器在 run 上的输入端口 cellIndex 越大，越靠物流下游/最远端。
 */

import {analyzeBlueprint} from './analyze.js';
import {ITEM_MODEL_INDEX} from '../preview/catalog.js';
import {cloneDoc, productionPreserved, EPSILON} from './optimize-utils.js';

const isBelt = (building) => building && building.itemId >= 2001 && building.itemId <= 2003;

/**
 * @param {Object} doc
 * @param {Object} report
 * @param {Object} ctx
 * @param {Map<number, number>} baselineFinals
 * @param {{fastCtx?: Object, maxGroups?: number}} [options]
 */
export function optimizeMachineSwaps(doc, report, ctx, baselineFinals, options = {}) {
    const fastCtx = options.fastCtx || {...ctx, collision: false};
    const maxGroups = Number.isInteger(options.maxGroups) && options.maxGroups > 0
        ? options.maxGroups
        : 200;
    const dryRun = options.dryRun === true;
    const byIndex = new Map(doc.buildings.map((building) => [building.index, building]));
    const rateByIndex = new Map((report.diagnostics?.machineRates || [])
        .map((entry) => [entry.index, entry]));
    const usageByBelt = new Map((report.diagnostics?.beltUtilization || [])
        .map((entry) => [entry.index, entry]));
    const runHead = new Map();
    for (const usage of usageByBelt.values()) {
        const previous = runHead.get(usage.runId);
        if (!previous || usage.cellIndex < previous.cellIndex) runHead.set(usage.runId, usage);
    }

    // 分拣器输入臂：带 → 机器；只记录有带端位置的端口。
    const portsByMachine = new Map();
    for (const building of doc.buildings) {
        if (building.itemId < 2011 || building.itemId > 2014) continue;
        const from = byIndex.get(building.inputObjIdx);
        const to = byIndex.get(building.outputObjIdx);
        if (!isBelt(from) || !to || !rateByIndex.has(to.index)) continue;
        const usage = usageByBelt.get(from.index);
        if (!usage) continue;
        const port = {
            machineIndex: to.index,
            beltIndex: from.index,
            runId: usage.runId,
            cellIndex: usage.cellIndex,
            itemId: building.filterId || usage.itemId || 0,
        };
        if (!portsByMachine.has(to.index)) portsByMachine.set(to.index, []);
        portsByMachine.get(to.index).push(port);
    }

    const machines = [];
    for (const rate of rateByIndex.values()) {
        const building = byIndex.get(rate.index);
        if (!building || !(rate.recipeId > 0)) continue;
        const recipe = ctx.recipes.get(rate.recipeId);
        const family = Array.isArray(recipe?.Factories) ? recipe.Factories : [];
        if (family.length < 2 || !family.includes(building.itemId)) continue;
        const ports = portsByMachine.get(building.index) || [];
        const runIds = [...new Set(ports.map((port) => port.runId).filter(Number.isInteger))].sort((a, b) => a - b);
        if (runIds.length === 0) continue;
        machines.push({
            index: rate.index,
            itemId: building.itemId,
            recipeId: rate.recipeId,
            family,
            ports,
            runIds,
            rate,
            building,
        });
    }

    const groups = new Map();
    for (const machine of machines) {
        const key = `${machine.recipeId}|${machine.runIds.join(',')}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(machine);
    }

    let currentDoc = doc;
    let currentReport = report;
    let changes = 0;
    let iterations = 0;
    let groupsTouched = 0;
    const warnings = [];
    const partialTargets = [];

    for (const group of [...groups.values()].sort((a, b) => a[0].index - b[0].index)) {
        if (group.length < 2) continue;
        if (groupsTouched >= maxGroups) break;
        const family = group[0].family;
        if (!group.every((machine) => machine.recipeId === group[0].recipeId
            && machine.family.join(',') === family.join(','))) continue;

        const runStats = [];
        for (const runId of group[0].runIds) {
            const head = runHead.get(runId);
            if (!head) continue;
            const itemId = head.itemId || group
                .flatMap((machine) => machine.ports)
                .find((port) => port.runId === runId && port.itemId > 0)?.itemId || 0;
            if (!itemId) continue;
            let fullDemand = 0;
            let farthest = null;
            for (const machine of group) {
                const ports = machine.ports.filter((port) => port.runId === runId);
                if (ports.length === 0) continue;
                const demand = machine.rate.inputs?.get(itemId) || 0;
                fullDemand += demand;
                const cellIndex = Math.max(...ports.map((port) => port.cellIndex));
                if (!farthest || cellIndex > farthest.cellIndex) {
                    farthest = {machine, cellIndex};
                }
            }
            if (!(fullDemand > 0) || !farthest) continue;
            runStats.push({
                runId,
                itemId,
                headFlow: Number(head.flow) || 0,
                fullDemand,
                ratio: Math.min(1, Math.max(0, (Number(head.flow) || 0) / fullDemand)),
                farthest,
            });
        }
        if (runStats.length === 0) continue;
        const starved = runStats.filter((entry) => entry.ratio < 1 - EPSILON);
        if (starved.length === 0) continue;
        starved.sort((a, b) => a.ratio - b.ratio || a.runId - b.runId);
        const primary = starved[0];
        const targets = [primary.farthest.machine];
        if (starved.length > 1 && Math.abs(starved[0].ratio - starved[1].ratio) <= 1e-6) {
            const second = starved[1].farthest.machine;
            if (second.index !== targets[0].index) targets.push(second);
        }
        // 真实末台/两端：即使该组等级一致（无需调换），也要把欠载端的最远机器交给
        // 分拣器定向降级阶段；这里只记录位置，是否降级由优化器按真实流量决定。
        const residualRateOf = (stat) => {
            const farthestDemand = Number(stat.farthest.machine.rate.inputs?.get(stat.itemId)) || 0;
            if (!(farthestDemand > 0)) return null;
            const otherDemand = Math.max(0, stat.fullDemand - farthestDemand);
            const residual = Math.max(0, Math.min(farthestDemand, stat.headFlow - otherDemand));
            return residual / farthestDemand;
        };
        partialTargets.push({
            machineIndex: primary.farthest.machine.index,
            runId: primary.runId,
            cellIndex: primary.farthest.cellIndex,
            itemId: primary.itemId,
            residualRate: residualRateOf(primary),
        });
        if (targets.length > 1) {
            partialTargets.push({
                machineIndex: targets[1].index,
                runId: starved[1].runId,
                cellIndex: starved[1].farthest.cellIndex,
                itemId: starved[1].itemId,
                residualRate: residualRateOf(starved[1]),
            });
        }
        if (dryRun) continue;

        const levelOf = (itemId) => {
            const order = family.indexOf(itemId);
            if (order >= 0) return order;
            const speed = Number(ctx.items.get(itemId)?.Speed);
            return Number.isFinite(speed) ? speed : 1;
        };
        const tierPool = group.map((machine) => machine.itemId)
            .sort((a, b) => levelOf(a) - levelOf(b));
        const assignment = new Map();
        for (const target of targets) {
            if (tierPool.length === 0) break;
            assignment.set(target.index, tierPool.pop());
        }
        const cellOn = (machine, runId) => {
            const ports = machine.ports.filter((port) => port.runId === runId);
            return ports.length > 0 ? Math.max(...ports.map((port) => port.cellIndex)) : Infinity;
        };
        const remaining = group
            .filter((machine) => !assignment.has(machine.index))
            .sort((a, b) => cellOn(a, primary.runId) - cellOn(b, primary.runId)
                || a.building.localOffset.x - b.building.localOffset.x);
        const remainingTiers = tierPool;
        for (let index = 0; index < remaining.length; index += 1) {
            const target = remainingTiers[index];
            if (target) assignment.set(remaining[index].index, target);
        }

        let changed = 0;
        for (const machine of group) {
            const targetItemId = assignment.get(machine.index);
            if (!targetItemId || targetItemId === machine.itemId) continue;
            changed += 1;
        }
        if (changed === 0) continue;
        groupsTouched += 1;

        const trial = cloneDoc(currentDoc);
        for (const machine of group) {
            const targetItemId = assignment.get(machine.index);
            if (!targetItemId || targetItemId === machine.itemId) continue;
            const building = trial.buildings.find((entry) => entry.index === machine.index);
            if (!building) continue;
            building.itemId = targetItemId;
            building.modelIndex = ITEM_MODEL_INDEX[targetItemId] ?? building.modelIndex;
        }
        iterations += 1;
        const trialReport = analyzeBlueprint(trial, fastCtx);
        if (productionPreserved(baselineFinals, trialReport)) {
            currentDoc = trial;
            currentReport = trialReport;
            changes += changed;
        } else {
            warnings.push(`设备组 ${primary.itemId} 调换后最终产物下降，已跳过`);
        }
    }

    return {
        doc: currentDoc === doc ? null : currentDoc,
        report: currentReport,
        changes,
        iterations,
        warnings,
        partialTargets,
    };
}
