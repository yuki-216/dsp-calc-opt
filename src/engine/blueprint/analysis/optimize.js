/**
 * 不减产等级优化（实施计划阶段 C）。
 *
 * 约束：
 *  - 最终产物理论产量不得下降（按物品逐一比较，容差 1e-6）；
 *  - 只能在用户允许的带级/分拣器级集合内选择；
 *  - 降级前利用率 ≤ safety（默认 0.85），降级后容量需 ≥ flow / safety；
 *  - 每次改动后重跑完整分析；失败或产量下降则回退；
 *  - 传送带允许分段混用等级；同一排设备的分拣器等级保持一致；
 *  - 只改 itemId/modelIndex，不改拓扑；encode→decode 往返校验；输出 diff。
 */

import {encodeBlueprint} from '../codec/index.js';
import {ITEM_MODEL_INDEX} from '../preview/catalog.js';
import {analyzeBlueprint} from './analyze.js';
import {beltPhysicalSpeed, inserterCapacity, inserterDistance} from './rules.js';

const BELT_ITEM_BASE = 2000;
const INSERTER_ITEM_BASE = 2010;
const EPSILON = 1e-6;
const DEFAULT_COSTS = {
    belt: {1: 1, 2: 2, 3: 4},
    inserter: {1: 1, 2: 2, 3: 3, 4: 6},
};

/**
 * @param {Object} doc decodeBlueprint 结果
 * @param {Object} ctx createAnalysisContext 结果
 * @param {Object} [options]
 * @returns {Object}
 */
export function optimizeBlueprint(doc, ctx, options = {}) {
    const beltLevels = normalizeLevels(options.beltLevels, [1, 2, 3]);
    const inserterLevels = normalizeLevels(options.inserterLevels, [1, 2, 3, 4]);
    const safety = Number(options.safety) > 0 && Number(options.safety) <= 1 ? Number(options.safety) : 0.85;
    const costs = options.costs || DEFAULT_COSTS;
    const fastCtx = {...ctx, collision: false};
    const maxRounds = Number.isInteger(options.maxRounds) && options.maxRounds > 0 ? options.maxRounds : 2;
    const fineGrained = options.fineGrained !== false;
    const includeBelts = options.includeBelts !== false;
    const includeInserters = options.includeInserters !== false;

    const baselineReport = analyzeBlueprint(doc, ctx);
    if (!baselineReport.ok) {
        return {
            ok: false,
            code: baselineReport.code,
            message: baselineReport.message,
            report: baselineReport,
        };
    }
    const baselineFinals = finalRates(baselineReport);
    if (baselineFinals.size === 0) {
        return {
            ok: false,
            code: 'AN_E_NO_FINAL_PRODUCTS',
            message: '没有最终产物，无法做不减产优化',
            report: baselineReport,
        };
    }

    let currentDoc = cloneDoc(doc);
    let currentReport = analyzeBlueprint(currentDoc, fastCtx);
    if (!currentReport.ok) {
        return {ok: false, code: currentReport.code, message: currentReport.message, report: baselineReport};
    }

    const warnings = [];
    let iterations = 0;
    for (let round = 0; round < maxRounds; round += 1) {
        let changed = false;
        if (includeBelts) {
            const result = optimizeBelts(currentDoc, currentReport, fastCtx, baselineFinals, {
                beltLevels, safety, fineGrained,
            });
            iterations += result.iterations;
            if (result.doc) {
                currentDoc = result.doc;
                currentReport = result.report;
                changed = true;
            }
            warnings.push(...result.warnings);
        }
        if (includeInserters) {
            const result = optimizeInserters(currentDoc, currentReport, fastCtx, baselineFinals, {
                inserterLevels, safety,
            });
            iterations += result.iterations;
            if (result.doc) {
                currentDoc = result.doc;
                currentReport = result.report;
                changed = true;
            }
            warnings.push(...result.warnings);
        }
        if (!changed) break;
    }

    const diff = buildDiff(doc, currentDoc);
    const encoded = encodeBlueprint(currentDoc, currentDoc.envelopeVersion ?? 1);
    const beforeCost = totalCost(doc, costs);
    const afterCost = totalCost(currentDoc, costs);
    return {
        ok: true,
        blueprint: encoded.blueprint,
        verified: encoded.verified,
        diff,
        iterations,
        before: summarize(baselineReport),
        after: summarize(currentReport),
        savings: {
            before: beforeCost,
            after: afterCost,
            delta: beforeCost - afterCost,
            inserterPowerKwBefore: summarize(baselineReport).inserterPowerKw,
            inserterPowerKwAfter: summarize(currentReport).inserterPowerKw,
            inserterPowerKwDelta: round2(
                (summarize(baselineReport).inserterPowerKw ?? 0) - (summarize(currentReport).inserterPowerKw ?? 0),
            ),
        },
        warnings: [...new Set(warnings)],
    };
}

// ---------------------------------------------------------------------------
// 传送带
// ---------------------------------------------------------------------------

function optimizeBelts(doc, report, ctx, baselineFinals, options) {
    const usage = report.diagnostics.beltUtilization || [];
    const byRun = new Map();
    for (const cell of usage) {
        if (!byRun.has(cell.runId)) byRun.set(cell.runId, []);
        byRun.get(cell.runId).push(cell);
    }
    let currentDoc = doc;
    let currentReport = report;
    let iterations = 0;
    const warnings = [];

    const candidates = [];
    for (const [runId, cells] of byRun) {
        cells.sort((a, b) => a.cellIndex - b.cellIndex);
        let currentLevel = 0;
        let feasible = true;
        let hasDowngrade = false;
        const targets = new Map();
        for (const cell of cells) {
            const building = currentDoc.buildings.find((entry) => entry.index === cell.index);
            const level = beltLevelOf(building?.itemId);
            if (!level) {
                feasible = false;
                break;
            }
            currentLevel = Math.max(currentLevel, level);
            const currentCapacity = beltPhysicalSpeed(level);
            const currentUtilization = cell.flow / currentCapacity;
            if (currentUtilization > options.safety + EPSILON) {
                targets.set(cell.index, level);
                continue;
            }
            const target = lowestFeasibleLevel(options.beltLevels, level, cell.flow, options.safety);
            targets.set(cell.index, target);
            if (target < level) hasDowngrade = true;
        }
        if (!feasible || !hasDowngrade) continue;
        candidates.push({runId, cells, targets, currentLevel});
    }

    candidates.sort((a, b) => savingsOfRun(b) - savingsOfRun(a));
    for (const candidate of candidates) {
        const trial = cloneDoc(currentDoc);
        const segments = buildBeltSegments(candidate, options.fineGrained);
        applyBeltSegments(trial, segments);
        iterations += 1;
        const trialReport = analyzeBlueprint(trial, ctx);
        if (productionPreserved(baselineFinals, trialReport)) {
            currentDoc = trial;
            currentReport = trialReport;
            continue;
        }
        // 回退为“整 run 统一到最高目标等级”的保守方案
        const fallbackTarget = Math.max(...[...candidate.targets.values()]);
        if (fallbackTarget < candidate.currentLevel) {
            const fallback = cloneDoc(currentDoc);
            for (const cell of candidate.cells) setBeltLevel(fallback, cell.index, fallbackTarget);
            iterations += 1;
            const fallbackReport = analyzeBlueprint(fallback, ctx);
            if (productionPreserved(baselineFinals, fallbackReport)) {
                currentDoc = fallback;
                currentReport = fallbackReport;
                continue;
            }
        }
        warnings.push(`run ${candidate.runId} 降级后最终产物下降，已跳过`);
    }

    if (currentDoc === doc) return {doc: null, report, iterations, warnings};
    return {doc: currentDoc, report: currentReport, iterations, warnings};
}

function buildBeltSegments(candidate, fineGrained) {
    const segments = [];
    if (!fineGrained) {
        const target = Math.max(...[...candidate.targets.values()]);
        segments.push({level: target, indexes: candidate.cells.map((cell) => cell.index)});
        return segments;
    }
    let current = null;
    for (const cell of candidate.cells) {
        const target = candidate.targets.get(cell.index);
        if (!current || current.level !== target) {
            current = {level: target, indexes: []};
            segments.push(current);
        }
        current.indexes.push(cell.index);
    }
    return segments;
}

function applyBeltSegments(doc, segments) {
    for (const segment of segments) {
        for (const index of segment.indexes) setBeltLevel(doc, index, segment.level);
    }
}

function setBeltLevel(doc, index, level) {
    const building = doc.buildings.find((entry) => entry.index === index);
    if (!building) return;
    building.itemId = BELT_ITEM_BASE + level;
    building.modelIndex = building.itemId - 1966;
}

function savingsOfRun(candidate) {
    let before = 0;
    let after = 0;
    for (const cell of candidate.cells) {
        before += candidate.currentLevel;
        after += candidate.targets.get(cell.index);
    }
    return before - after;
}

// ---------------------------------------------------------------------------
// 分拣器
// ---------------------------------------------------------------------------

function optimizeInserters(doc, report, ctx, baselineFinals, options) {
    const usageById = new Map((report.diagnostics.sorterUtilization || [])
        .map((entry) => [entry.index, entry]));
    if (usageById.size === 0) return {doc: null, report, iterations: 0, warnings: []};

    const groups = groupInserters(doc);
    let currentDoc = doc;
    let currentReport = report;
    let iterations = 0;
    const warnings = [];

    for (const group of groups) {
        const members = group.indexes
            .map((index) => currentDoc.buildings.find((entry) => entry.index === index))
            .filter(Boolean);
        if (members.length === 0) continue;
        const currentLevels = new Set(members.map((building) => building.itemId - INSERTER_ITEM_BASE));
        if (currentLevels.size !== 1) continue; // 同排混合等级不自动处理
        const currentLevel = [...currentLevels][0];
        if (!options.inserterLevels.includes(currentLevel)) continue;

        const flows = group.indexes.map((index) => usageById.get(index));
        if (flows.some((entry) => !entry)) continue; // 未测到流量，跳过
        if (flows.some((entry) => entry.utilization > options.safety + EPSILON)) continue;

        const target = lowestFeasibleInserterLevel(
            options.inserterLevels, currentLevel, flows, members, doc, options.safety,
        );
        if (!target || target >= currentLevel) continue;

        const trial = cloneDoc(currentDoc);
        for (const index of group.indexes) {
            const building = trial.buildings.find((entry) => entry.index === index);
            building.itemId = INSERTER_ITEM_BASE + target;
            building.modelIndex = ITEM_MODEL_INDEX[building.itemId] ?? building.modelIndex;
        }
        iterations += 1;
        const trialReport = analyzeBlueprint(trial, ctx);
        if (productionPreserved(baselineFinals, trialReport)) {
            currentDoc = trial;
            currentReport = trialReport;
        } else {
            warnings.push(`分拣器组 ${group.key} 降级后最终产物下降，已跳过`);
        }
    }

    if (currentDoc === doc) return {doc: null, report, iterations, warnings};
    return {doc: currentDoc, report: currentReport, iterations, warnings};
}

/**
 * 同一排设备的分拣器分组：方向 + 机器行 y + 带道 y。
 * 生成器的输入/输出臂分别落在机器行两侧，同组等级一致。
 */
function groupInserters(doc) {
    const byIndex = new Map(doc.buildings.map((building) => [building.index, building]));
    const groups = new Map();
    for (const building of doc.buildings) {
        if (building.itemId < 2011 || building.itemId > 2014) continue;
        const from = byIndex.get(building.inputObjIdx);
        const to = byIndex.get(building.outputObjIdx);
        if (!from || !to) continue;
        const kinds = `${kindOf(from.itemId)}>${kindOf(to.itemId)}`;
        const machine = kindOf(from.itemId) === 'machine' ? from : kindOf(to.itemId) === 'machine' ? to : null;
        const rowY = machine ? roundHalf(machine.localOffset.y) : roundHalf(building.localOffset.y);
        const laneY = roundHalf(building.localOffset.y);
        const key = `${kinds}|${rowY}|${laneY}`;
        if (!groups.has(key)) groups.set(key, {key, indexes: []});
        groups.get(key).indexes.push(building.index);
    }
    return [...groups.values()];
}

function lowestFeasibleInserterLevel(allowed, currentLevel, flows, members, doc, safety) {
    const lower = allowed.filter((level) => level < currentLevel).sort((a, b) => a - b);
    for (const level of lower) {
        const itemId = INSERTER_ITEM_BASE + level;
        const feasible = members.every((building, index) => {
            const distanceInfo = inserterDistance(building.parameters || []);
            const beltLevel = connectedBeltLevel(building, doc);
            const capacity = inserterCapacity(itemId, distanceInfo.distance, beltLevel);
            return capacity > 0 && capacity + EPSILON >= flows[index].flow / safety;
        });
        if (feasible) return level;
    }
    return null;
}

function connectedBeltLevel(inserter, doc) {
    const byIndex = new Map(doc.buildings.map((building) => [building.index, building]));
    for (const index of [inserter.inputObjIdx, inserter.outputObjIdx]) {
        const target = byIndex.get(index);
        if (target && target.itemId >= 2001 && target.itemId <= 2003) return target.itemId - 2000;
    }
    return 3;
}

// ---------------------------------------------------------------------------
// 通用
// ---------------------------------------------------------------------------

function normalizeLevels(value, fallback) {
    if (!Array.isArray(value) || value.length === 0) return [...fallback];
    return [...new Set(value.filter((level) => Number.isInteger(level)))].sort((a, b) => a - b);
}

function beltLevelOf(itemId) {
    return itemId >= 2001 && itemId <= 2003 ? itemId - 2000 : 0;
}

function kindOf(itemId) {
    if (itemId >= 2001 && itemId <= 2003) return 'belt';
    if (itemId >= 2011 && itemId <= 2014) return 'inserter';
    if (itemId >= 2101 && itemId <= 2106) return 'storage';
    return 'machine';
}

function roundHalf(value) {
    return Math.round(value * 2) / 2;
}

function lowestFeasibleLevel(allowed, currentLevel, flow, safety) {
    const lower = allowed.filter((level) => level < currentLevel).sort((a, b) => a - b);
    for (const level of lower) {
        if (beltPhysicalSpeed(level) + EPSILON >= flow / safety) return level;
    }
    return currentLevel;
}

function finalRates(report) {
    const rates = new Map();
    for (const product of report.products || []) {
        if (product.kind !== 'final') continue;
        rates.set(product.itemId, (rates.get(product.itemId) || 0) + product.rate);
    }
    return rates;
}

function productionPreserved(baseline, report) {
    if (!report.ok) return false;
    const after = finalRates(report);
    for (const [itemId, rate] of baseline) {
        if (!(after.get(itemId) >= rate - EPSILON)) return false;
    }
    return true;
}

function cloneDoc(doc) {
    return {
        ...doc,
        buildings: doc.buildings.map((building) => ({
            ...building,
            parameters: [...(building.parameters || [])],
            localOffset: {...building.localOffset},
            localOffset2: {...building.localOffset2},
        })),
    };
}

function buildDiff(beforeDoc, afterDoc) {
    const afterByIndex = new Map(afterDoc.buildings.map((building) => [building.index, building]));
    const diff = [];
    for (const building of beforeDoc.buildings) {
        const after = afterByIndex.get(building.index);
        if (!after) continue;
        if (after.itemId !== building.itemId || after.modelIndex !== building.modelIndex) {
            diff.push({
                index: building.index,
                kind: building.itemId >= 2001 && building.itemId <= 2003 ? 'belt'
                    : building.itemId >= 2011 && building.itemId <= 2014 ? 'inserter' : 'other',
                from: {itemId: building.itemId, modelIndex: building.modelIndex},
                to: {itemId: after.itemId, modelIndex: after.modelIndex},
            });
        }
    }
    return diff;
}

function totalCost(doc, costs) {
    let total = 0;
    for (const building of doc.buildings) {
        if (building.itemId >= 2001 && building.itemId <= 2003) {
            total += costs.belt[building.itemId - 2000] || 0;
        } else if (building.itemId >= 2011 && building.itemId <= 2014) {
            total += costs.inserter[building.itemId - 2010] || 0;
        }
    }
    return total;
}

function round2(value) {
    return Math.round(value * 100) / 100;
}

function summarize(report) {
    return {
        products: (report.products || []).map((product) => ({
            itemId: product.itemId,
            itemName: product.itemName,
            kind: product.kind,
            rate: product.rate,
        })),
        bottlenecks: (report.bottlenecks || []).length,
        inserterPowerKw: report.power?.consumption?.inserters?.totalKw ?? null,
    };
}
