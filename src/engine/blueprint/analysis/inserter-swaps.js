/**
 * 分拣器等级调换（只交换现有等级位置，不升级/降级）。
 *
 * 同一组 = 方向 + 机器行 y + 带道 y + 所连带 runId。
 * 组内按所连带格 cellIndex 从上游到下游排序，把现有等级升序重排：
 * 低等级分拣器靠上游，高等级靠下游。等级多重集保持不变。
 */

import {analyzeBlueprint} from './analyze.js';
import {ITEM_MODEL_INDEX} from '../preview/catalog.js';
import {cloneDoc, productionPreserved, roundHalf} from './optimize-utils.js';

const isBelt = (building) => building && building.itemId >= 2001 && building.itemId <= 2003;
const isInserter = (building) => building && building.itemId >= 2011 && building.itemId <= 2014;

export function optimizeInserterSwaps(doc, report, ctx, baselineFinals, options = {}) {
    const fastCtx = options.fastCtx || {...ctx, collision: false};
    const byIndex = new Map(doc.buildings.map((building) => [building.index, building]));
    const usageByBelt = new Map((report.diagnostics?.beltUtilization || [])
        .map((entry) => [entry.index, entry]));
    const machineIndexes = new Set((report.diagnostics?.machineRates || [])
        .map((entry) => entry.index));

    const groups = new Map();
    for (const building of doc.buildings) {
        if (!isInserter(building)) continue;
        const from = byIndex.get(building.inputObjIdx);
        const to = byIndex.get(building.outputObjIdx);
        let belt = null;
        let machine = null;
        let direction = null;
        if (isBelt(from) && to && machineIndexes.has(to.index)) {
            belt = from;
            machine = to;
            direction = 'input';
        } else if (from && machineIndexes.has(from.index) && isBelt(to)) {
            belt = to;
            machine = from;
            direction = 'output';
        }
        if (!belt || !machine) continue;
        const usage = usageByBelt.get(belt.index);
        if (!usage) continue;
        const key = `${direction}|${roundHalf(machine.localOffset.y)}|${roundHalf(building.localOffset.y)}|${usage.runId}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push({building, usage});
    }

    let currentDoc = doc;
    let currentReport = report;
    let changes = 0;
    let iterations = 0;
    const warnings = [];

    for (const group of groups.values()) {
        if (group.length < 2) continue;
        const levels = group.map((entry) => entry.building.itemId);
        if (new Set(levels).size === 1) continue;
        const ordered = [...group].sort((a, b) =>
            a.usage.cellIndex - b.usage.cellIndex
            || a.building.localOffset.x - b.building.localOffset.x
            || a.building.localOffset.y - b.building.localOffset.y
            || a.building.index - b.building.index);
        const sortedLevels = [...levels].sort((a, b) => a - b);
        const assignment = new Map();
        for (let index = 0; index < ordered.length; index += 1) {
            assignment.set(ordered[index].building.index, sortedLevels[index]);
        }
        let changed = 0;
        for (const entry of group) {
            if (assignment.get(entry.building.index) !== entry.building.itemId) changed += 1;
        }
        if (changed === 0) continue;

        const trial = cloneDoc(currentDoc);
        for (const entry of group) {
            const targetItemId = assignment.get(entry.building.index);
            if (!targetItemId || targetItemId === entry.building.itemId) continue;
            const building = trial.buildings.find((item) => item.index === entry.building.index);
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
            warnings.push('分拣器等级调换后最终产物下降，已跳过一组');
        }
    }

    return {
        doc: currentDoc === doc ? null : currentDoc,
        report: currentReport,
        changes,
        iterations,
        warnings,
    };
}
