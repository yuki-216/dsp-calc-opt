/**
 * 不减产多目标优化（docs/蓝图分析器.md §8）。
 *
 * 模块：
 *  - 传送带降级：按 run 内带格流量选最低可行带级，允许分段混用；
 *  - 分拣器降级：按现有分组/流量降级；
 *  - 设备等级调换：只交换现有机器等级位置，保持等级多重集；
 *  - 分拣器等级调换：只交换现有等级位置，保持等级多重集；
 *  - 电力补塔/重建：补漏只追加 2201；重建删除全部 2201 后按最小覆盖重建；
 *    警告/提示两种口径，单 Area。
 *
 * 共同约束：
 *  - 最终产物理论产量不得下降（按物品逐一比较，容差 1e-6）；
 *  - 每次改动后重跑分析；失败或产量下降则回退；
 *  - 最终跑一次完整分析（含碰撞/供电），encode→decode 往返校验；输出 diff/modules。
 */

import {encodeBlueprint} from '../codec/index.js';
import {ITEM_MODEL_INDEX} from '../preview/catalog.js';
import {analyzeBlueprint} from './analyze.js';
import {beltPhysicalSpeed, inserterCapacity, inserterDistance} from './rules.js';
import {optimizeMachineSwaps} from './machine-swaps.js';
import {optimizeInserterSwaps} from './inserter-swaps.js';
import {repairPowerCoverage, regeneratePowerCoverage} from './power-repair.js';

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
    const includeMachineSwaps = options.includeMachineSwaps === true;
    const includeInserterSwaps = options.includeInserterSwaps === true;
    const powerValue = ['off', 'warning', 'hint', 'regenerate-warning', 'regenerate-hint']
        .includes(options.powerRepair) ? options.powerRepair : 'off';
    const powerRegenerate = powerValue === 'regenerate-warning' || powerValue === 'regenerate-hint';
    const powerRepair = powerValue === 'off' ? 'off' : (powerValue.endsWith('hint') ? 'hint' : 'warning');
    const notify = typeof options.onProgress === 'function' ? options.onProgress : () => {};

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
    const modules = [];
    let iterations = 0;
    const sizingCache = new Map();
    let machineSwapResult = null;

    const runModule = (id, label, action, kind) => {
        const beforeDoc = currentDoc;
        const result = action();
        if (!result) return;
        iterations += result.iterations || 0;
        if (result.doc) {
            currentDoc = result.doc;
            currentReport = result.report || currentReport;
        }
        const changes = kind === 'power'
            ? (result.added || 0) + (result.removed || 0)
            : countChanges(beforeDoc, currentDoc, kind);
        const levelChanges = (kind === 'belt' || kind === 'inserter')
            ? countLevelChanges(beforeDoc, currentDoc, kind) : null;
        warnings.push(...(result.warnings || []));
        const previous = modules.find((entry) => entry.id === id);
        if (previous) {
            previous.changes += changes;
            if (levelChanges) {
                previous.downgrades = (previous.downgrades || 0) + levelChanges.downgrades;
                previous.upgrades = (previous.upgrades || 0) + levelChanges.upgrades;
            }
            previous.added = (previous.added || 0) + (result.added || 0);
            previous.removed = (previous.removed || 0) + (result.removed || 0);
            previous.iterations += result.iterations || 0;
            previous.warnings.push(...(result.warnings || []));
            if (result.before) previous.before = result.before;
            if (result.after) previous.after = result.after;
            if (result.optimal !== undefined) previous.optimal = result.optimal;
            if (result.lowerBound !== undefined) previous.lowerBound = result.lowerBound;
        } else {
            modules.push({
                id, label, changes,
                added: result.added || 0,
                removed: result.removed || 0,
                iterations: result.iterations || 0,
                ...(levelChanges ? {downgrades: levelChanges.downgrades, upgrades: levelChanges.upgrades} : {}),
                warnings: result.warnings || [],
                ...(result.optimal !== undefined ? {optimal: result.optimal} : {}),
                ...(result.lowerBound !== undefined ? {lowerBound: result.lowerBound} : {}),
                ...(result.before ? {before: result.before} : {}),
                ...(result.after ? {after: result.after} : {}),
            });
        }
        return changes;
    };

    if (includeMachineSwaps) {
        notify('machineSwap');
        runModule('machineSwap', '设备等级调换', () => {
            machineSwapResult = optimizeMachineSwaps(
                currentDoc, currentReport, ctx, baselineFinals, {fastCtx},
            );
            return machineSwapResult;
        }, 'machine');
    } else if (includeInserters) {
        // 未启用设备调换时，仍用同一套“最远端欠载机器”识别逻辑（只识别、不改机器）。
        machineSwapResult = optimizeMachineSwaps(
            currentDoc, currentReport, ctx, baselineFinals, {fastCtx, dryRun: true},
        );
    }
    if (includeInserterSwaps) {
        notify('inserterSwap');
        runModule('inserterSwap', '分拣器等级调换', () => optimizeInserterSwaps(
            currentDoc, currentReport, ctx, baselineFinals, {fastCtx},
        ), 'inserter');
    }

    notify('belts');
    for (let round = 0; round < maxRounds; round += 1) {
        let changed = false;
        if (includeBelts) {
            const count = runModule('belts', '传送带降级', () => optimizeBelts(
                currentDoc, currentReport, fastCtx, baselineFinals, {beltLevels, safety, fineGrained},
            ), 'belt');
            if (count > 0) changed = true;
        }
        if (includeInserters) {
            notify('inserterDown');
            const count = runModule('inserterDown', '分拣器降级', () => optimizeInserters(
                currentDoc, currentReport, fastCtx, baselineFinals, {
                    inserterLevels, safety, sizingCache,
                    partialTargets: machineSwapResult?.partialTargets || [],
                },
            ), 'inserter');
            if (count > 0) changed = true;
        }
        if (!changed) break;
    }

    if (powerValue !== 'off') {
        notify(powerRegenerate ? 'powerRegenerate' : 'powerRepair');
        if (powerRegenerate) {
            runModule('powerRegenerate', '电力重建', () => regeneratePowerCoverage(
                currentDoc, currentReport, ctx, baselineFinals, {powerRepair},
            ), 'power');
        } else {
            runModule('powerRepair', '电力补塔', () => repairPowerCoverage(
                currentDoc, currentReport, ctx, baselineFinals, {powerRepair},
            ), 'power');
        }
    }

    // 新模块可能改建筑/拓扑；最后用完整分析（含碰撞/供电）再确认一次。
    const finalReport = analyzeBlueprint(currentDoc, {...ctx, collision: true});
    if (!finalReport.ok) {
        return {ok: false, code: finalReport.code, message: finalReport.message, report: finalReport};
    }
    if (!productionPreserved(baselineFinals, finalReport)) {
        return {
            ok: false,
            code: 'AN_E_OPTIMIZE_PRODUCTION',
            message: '优化后最终产物下降，已拒绝半成品',
            report: finalReport,
        };
    }

    const diff = buildDiff(doc, currentDoc, ctx);
    // 优化产物署名：蓝图名加 -opt 后缀；作者在原文本之后追加本项目地址（原作者保留）
    // 猜测回写：无配方建筑的推断配方只写入优化产物，原蓝图不动
    const inferredMap = new Map(
        (finalReport.diagnostics?.inferredRecipes || []).map((e) => [e.index, e.recipeId]),
    );
    const finalDoc = {
        ...currentDoc,
        buildings: inferredMap.size > 0
            ? currentDoc.buildings.map((b) => (inferredMap.has(b.index) ? {...b, recipeId: inferredMap.get(b.index)} : b))
            : currentDoc.buildings,
        name: `${currentDoc.name || ''}-opt`,
        author: `${currentDoc.author || ''}yuki-216.github.io/dsp-calc-opt/`,
    };
    const encoded = encodeBlueprint(finalDoc, currentDoc.envelopeVersion ?? 1);
    const beforeCost = totalCost(doc, costs);
    const afterCost = totalCost(currentDoc, costs);
    const beforeSummary = summarize(baselineReport);
    const afterSummary = summarize(finalReport);
    return {
        ok: true,
        blueprint: encoded.blueprint,
        verified: encoded.verified,
        diff,
        iterations,
        modules,
        before: beforeSummary,
        after: afterSummary,
        savings: {
            before: beforeCost,
            after: afterCost,
            delta: beforeCost - afterCost,
            inserterPowerKwBefore: beforeSummary.inserterPowerKw,
            inserterPowerKwAfter: afterSummary.inserterPowerKw,
            inserterPowerKwDelta: round2(
                (beforeSummary.inserterPowerKw ?? 0) - (afterSummary.inserterPowerKw ?? 0),
            ),
            powerPolesBefore: beforeSummary.power?.poles ?? null,
            powerPolesAfter: afterSummary.power?.poles ?? null,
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

    // 不可选带级整体替换：低于下限直接升到最小可选级（容量更大，无需试改）；
    // 高于上限按逐格可行性降到下方最大可行可选级，不可行保持原级。流量分配不变，报告无需重算。
    {
        const flowByIndex = new Map(usage.map((cell) => [cell.index, cell.flow || 0]));
        const normalizedDoc = cloneDoc(currentDoc);
        let normalizedChanged = false;
        for (const building of normalizedDoc.buildings) {
            const level = beltLevelOf(building.itemId);
            if (!level || options.beltLevels.includes(level)) continue;
            const flow = flowByIndex.get(building.index) || 0;
            let target = null;
            const lowerDesc = options.beltLevels.filter((l) => l < level).sort((a, b) => b - a);
            for (const l of lowerDesc) {
                if (beltPhysicalSpeed(l) + EPSILON >= flow / options.safety) { target = l; break; }
            }
            target ??= options.beltLevels.find((l) => l > level) ?? null;
            if (target && target !== level) {
                setBeltLevel(normalizedDoc, building.index, target);
                normalizedChanged = true;
            }
        }
        if (normalizedChanged) currentDoc = normalizedDoc;
    }

    const candidates = [];
    for (const [runId, cells] of byRun) {
        cells.sort((a, b) => a.cellIndex - b.cellIndex);
        let currentLevel = 0;
        let feasible = true;
        let hasDowngrade = false;
        const targets = new Map();
        const levels = [];
        for (const cell of cells) {
            const building = currentDoc.buildings.find((entry) => entry.index === cell.index);
            const level = beltLevelOf(building?.itemId);
            if (!level) {
                feasible = false;
                break;
            }
            currentLevel = Math.max(currentLevel, level);
            levels.push(level);
            const currentCapacity = beltPhysicalSpeed(level);
            const currentUtilization = cell.flow / currentCapacity;
            if (currentUtilization > options.safety + EPSILON) {
                // 超安全线不降级；但当前级不在可选集内时仍强制升到上方最小可选级（容量更大，不断产）
                const forced = options.beltLevels.includes(level) ? level
                    : (options.beltLevels.find((l) => l > level) ?? level);
                targets.set(cell.index, forced);
                continue;
            }
            const target = lowestFeasibleLevel(options.beltLevels, level, cell.flow, options.safety);
            targets.set(cell.index, target);
            if (target < level) hasDowngrade = true;
        }
        // 同一分拣器间距段（两次流动变化之间）流量恒定（末格为分拣器格、载荷是取货后值）：
        // 段内任一格按确定性规则降级后，整段通过能力已被该格等级封顶，其余格同步降级不额外减产。
        let stretchStart = 0;
        for (let i = 0; i < cells.length; i += 1) {
            const cell = cells[i];
            const isInserterCell = (cell.removed || 0) > 0 || (cell.inserted || 0) > 0;
            if (!isInserterCell && i !== cells.length - 1) continue;
            let stretchTarget = Infinity;
            for (let j = stretchStart; j <= i; j += 1) stretchTarget = Math.min(stretchTarget, targets.get(cells[j].index));
            if (Number.isFinite(stretchTarget)) {
                for (let j = stretchStart; j <= i; j += 1) {
                    const idx = cells[j].index;
                    if (targets.get(idx) > stretchTarget) targets.set(idx, stretchTarget);
                }
            }
            stretchStart = i + 1;
        }
        hasDowngrade = cells.some((cell, i) => targets.get(cell.index) !== levels[i]);
        if (!feasible || !hasDowngrade) continue;
        candidates.push({runId, cells, targets, currentLevel});
    }

    candidates.sort((a, b) => savingsOfRun(b) - savingsOfRun(a));

    // 确定性批量降级：逐格目标由 flow/安全线直接算出（降级后利用率 ≤ 安全线，带级不再是
    // 瓶颈、流量分配不变），故整批直接应用，不逐 run 试改；这次分析既出报告供下游用，
    // 也做保产终检，不过才落回下面逐 run 试改的保守路径。
    if (candidates.length > 0) {
        const batchTrial = cloneDoc(currentDoc);
        for (const candidate of candidates) {
            applyBeltSegments(batchTrial, buildBeltSegments(candidate, options.fineGrained));
        }
        const batchReport = analyzeBlueprint(batchTrial, ctx);
        if (productionPreserved(baselineFinals, batchReport)) {
            return {doc: batchTrial, report: batchReport, iterations, warnings};
        }
    }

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
    const machineRateById = new Map((report.diagnostics?.machineRates || [])
        .map((entry) => [entry.index, entry]));
    const buildingById = new Map(doc.buildings.map((building) => [building.index, building]));

    // 不可选分拣器等级整体替换：低于下限升到最小可选级；高于上限按各自分拣器流量降到最大可行可选级，
    // 仍不可行则升到上方最小可选级。流量分配不变，报告无需重算。
    {
        const normalizedDoc = cloneDoc(currentDoc);
        let normalizedChanged = false;
        for (const building of normalizedDoc.buildings) {
            if (!isInserter(building)) continue;
            const level = building.itemId - INSERTER_ITEM_BASE;
            if (options.inserterLevels.includes(level)) continue;
            const flow = usageById.get(building.index)?.flow || 0;
            const distanceInfo = inserterDistance(building.parameters || []);
            const beltLevel = connectedBeltLevel(building, buildingById);
            let target = null;
            const lowerDesc = options.inserterLevels.filter((l) => l < level).sort((a, b) => b - a);
            for (const l of lowerDesc) {
                if (inserterCapacity(INSERTER_ITEM_BASE + l, distanceInfo.distance, beltLevel) + EPSILON >= flow / options.safety) { target = l; break; }
            }
            target ??= options.inserterLevels.find((l) => l > level) ?? null;
            if (target && target !== level) {
                building.itemId = INSERTER_ITEM_BASE + target;
                building.modelIndex = ITEM_MODEL_INDEX[building.itemId] ?? building.modelIndex;
                normalizedChanged = true;
            }
        }
        if (normalizedChanged) currentDoc = normalizedDoc;
    }

    // 确定性批量降级：入选组已要求组内利用率全 ≤ 安全线且目标等级可行，降级不改变流量分配，
    // 故整批直接应用 + 一次终检；失败才落回下面逐组试改。
    let batchAccepted = false;
    {
        const plans = [];
        for (const group of groups) {
            const members = group.indexes
                .map((index) => buildingById.get(index))
                .filter(Boolean);
            if (members.length === 0) continue;
            const servesPartial = members.some((building) => {
                const from = buildingById.get(building.inputObjIdx);
                const to = buildingById.get(building.outputObjIdx);
                const machine = kindOf(from?.itemId) === 'machine' ? from
                    : kindOf(to?.itemId) === 'machine' ? to : null;
                const rate = machine ? machineRateById.get(machine.index)?.rate : null;
                return Number.isFinite(rate) && rate < 1 - EPSILON;
            });
            if (servesPartial) continue;
            const currentLevels = new Set(members.map((building) => building.itemId - INSERTER_ITEM_BASE));
            if (currentLevels.size !== 1) continue;
            const currentLevel = [...currentLevels][0];
            const flows = group.indexes.map((index) => usageById.get(index));
            if (flows.some((entry) => !entry)) continue;
            const target = inserterGroupTarget(
                options.inserterLevels, currentLevel, flows, members, doc, options.safety, options.sizingCache,
            );
            if (!target) continue;
            plans.push({indexes: group.indexes, target});
        }
        if (plans.length > 1) {
            const batchTrial = cloneDoc(currentDoc);
            for (const plan of plans) {
                for (const index of plan.indexes) {
                    const building = batchTrial.buildings.find((entry) => entry.index === index);
                    if (!building) continue;
                    building.itemId = INSERTER_ITEM_BASE + plan.target;
                    building.modelIndex = ITEM_MODEL_INDEX[building.itemId] ?? building.modelIndex;
                }
            }
            const batchReport = analyzeBlueprint(batchTrial, ctx);
            if (productionPreserved(baselineFinals, batchReport)) {
                currentDoc = batchTrial;
                currentReport = batchReport;
                batchAccepted = true;
            }
        }
    }
    if (!batchAccepted) {
    for (const group of groups) {
        const members = group.indexes
            .map((index) => currentDoc.buildings.find((entry) => entry.index === index))
            .filter(Boolean);
        if (members.length === 0) continue;
        // 组内只要有一台欠载，就交给末台定向降级：否则平均份额会把前排也一起降掉。
        const servesPartial = members.some((building) => {
            const from = buildingById.get(building.inputObjIdx);
            const to = buildingById.get(building.outputObjIdx);
            const machine = kindOf(from?.itemId) === 'machine' ? from
                : kindOf(to?.itemId) === 'machine' ? to : null;
            const rate = machine ? machineRateById.get(machine.index)?.rate : null;
            return Number.isFinite(rate) && rate < 1 - EPSILON;
        });
        if (servesPartial) continue;
        const currentLevels = new Set(members.map((building) => building.itemId - INSERTER_ITEM_BASE));
        if (currentLevels.size !== 1) continue; // 同排混合等级不自动处理
        const currentLevel = [...currentLevels][0];

        const flows = group.indexes.map((index) => usageById.get(index));
        if (flows.some((entry) => !entry)) continue; // 未测到流量，跳过

        const target = inserterGroupTarget(
            options.inserterLevels, currentLevel, flows, members, doc, options.safety, options.sizingCache,
        );
        if (!target) continue;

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

    }

    // 末台/两端定向降级：整排降级要求同组等级一致，末台无法单独降；
    // 这里只处理设备调换识别出的欠载端机器（未启用调换时用报告里的欠载机器）。
    const partial = optimizePartialMachineInserters(currentDoc, currentReport, ctx, baselineFinals, options);
    iterations += partial.iterations;
    warnings.push(...partial.warnings);
    if (partial.doc) {
        currentDoc = partial.doc;
        currentReport = partial.report;
    }

    if (currentDoc === doc) return {doc: null, report, iterations, warnings};
    return {doc: currentDoc, report: currentReport, iterations, warnings};
}

/**
 * 只降真实欠载末台（或两端两台）的分拣器。
 * 与整排降级不同：不要求同排等级一致，也不因前排需要高等级而跳过末台。
 */
export function optimizePartialMachineInserters(doc, report, ctx, baselineFinals, options) {
    if (options.includeInserters === false) return {doc: null, report, iterations: 0, warnings: []};
    const machineRates = report.diagnostics?.machineRates || [];
    // 在设备调换（以及本轮带级/整排降级）之后重新识别末台，避免用过期的残余率。
    const fresh = optimizeMachineSwaps(doc, report, ctx, baselineFinals, {
        fastCtx: {...ctx, collision: false}, dryRun: true,
    });
    const targetEntries = fresh?.partialTargets?.length
        ? fresh.partialTargets
        : (options.partialTargets || []);
    const targetByMachine = new Map();
    for (const entry of targetEntries) {
        const previous = targetByMachine.get(entry.machineIndex);
        const residual = Number.isFinite(entry.residualRate) ? entry.residualRate : null;
        if (!previous || (residual !== null && residual < (previous.residualRate ?? 1))) {
            targetByMachine.set(entry.machineIndex, entry);
        }
    }
    if (targetByMachine.size === 0) {
        for (const entry of machineRates) {
            if (entry.rate < 1 - EPSILON) {
                targetByMachine.set(entry.index, {machineIndex: entry.index, residualRate: entry.rate});
            }
        }
    }
    if (targetByMachine.size === 0) return {doc: null, report, iterations: 0, warnings: []};

    let currentDoc = doc;
    let currentReport = report;
    let iterations = 0;
    const warnings = [];

    for (const [machineIndex, targetInfo] of targetByMachine) {
        const machine = (currentReport.diagnostics?.machineRates || [])
            .find((entry) => entry.index === machineIndex);
        if (!machine || machine.rate >= 1 - EPSILON) continue;
        // 真实末台效率 vs 分析里的平均份额：按比例缩放该台分拣器的实测流量，
        // 避免用“平均降效”的流量去判断末台能否降级。
        const rateRatio = Number.isFinite(targetInfo.residualRate) && machine.rate > 1e-9
            ? Math.max(0, Math.min(1, targetInfo.residualRate / machine.rate))
            : 1;
        if (rateRatio <= 1e-9) continue;
        const inserters = currentDoc.buildings.filter((building) => isInserter(building)
            && (building.outputObjIdx === machineIndex || building.inputObjIdx === machineIndex));
        if (inserters.length === 0) continue;
        const usageById = new Map((currentReport.diagnostics?.sorterUtilization || [])
            .map((entry) => [entry.index, entry]));

        const byLevel = new Map();
        for (const inserter of inserters) {
            const level = inserter.itemId - INSERTER_ITEM_BASE;
            if (!byLevel.has(level)) byLevel.set(level, []);
            byLevel.get(level).push(inserter);
        }
        for (const [currentLevel, members] of byLevel) {
            const flows = members.map((building) => usageById.get(building.index));
            if (flows.some((entry) => !entry)) continue;
            const adjustedFlows = flows.map((entry) => ({
                ...entry,
                flow: (entry.flow || 0) * rateRatio,
            }));
            if (!adjustedFlows.some((entry) => (entry.flow || 0) > 1e-9)) continue;
            let targetLevel = lowestFeasibleInserterLevel(
                options.inserterLevels, currentLevel, adjustedFlows, members, currentDoc,
                options.safety, options.sizingCache,
            );
            if (!targetLevel) {
                // 无可行降级；当前级不在可选集内时强制升到上方最小可选级（容量更大，仍走保产试算）
                if (!options.inserterLevels.includes(currentLevel)) {
                    targetLevel = options.inserterLevels.find((level) => level > currentLevel) ?? null;
                }
                if (!targetLevel) continue;
            } else if (adjustedFlows.some((entry) => entry.capacity > 0
                && entry.flow / entry.capacity > options.safety + EPSILON)) {
                continue;
            }

            const trial = cloneDoc(currentDoc);
            for (const inserter of members) {
                const building = trial.buildings.find((entry) => entry.index === inserter.index);
                if (!building) continue;
                building.itemId = INSERTER_ITEM_BASE + targetLevel;
                building.modelIndex = ITEM_MODEL_INDEX[building.itemId] ?? building.modelIndex;
            }
            iterations += 1;
            const trialReport = analyzeBlueprint(trial, ctx);
            if (productionPreserved(baselineFinals, trialReport)
                && machineRatePreserved(currentReport, trialReport, machineIndex)) {
                currentDoc = trial;
                currentReport = trialReport;
            } else {
                warnings.push(`末台 #${machineIndex} 分拣器降级后产量/执行率下降，已跳过`);
            }
        }
    }

    return {
        doc: currentDoc === doc ? null : currentDoc,
        report: currentReport,
        iterations,
        warnings,
    };
}

const isInserter = (building) => building && building.itemId >= 2011 && building.itemId <= 2014;

function machineRatePreserved(beforeReport, afterReport, machineIndex) {
    const before = beforeReport.diagnostics?.machineRates?.find((entry) => entry.index === machineIndex);
    const after = afterReport.diagnostics?.machineRates?.find((entry) => entry.index === machineIndex);
    if (!before || !after) return true;
    return after.rate + EPSILON >= before.rate;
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

function lowestFeasibleInserterLevel(allowed, currentLevel, flows, members, doc, safety, cache = null) {
    const lower = allowed.filter((level) => level < currentLevel).sort((a, b) => a - b);
    const byIndex = new Map(doc.buildings.map((building) => [building.index, building]));
    for (const level of lower) {
        const itemId = INSERTER_ITEM_BASE + level;
        const feasible = members.every((building, index) => {
            const distanceInfo = inserterDistance(building.parameters || []);
            const beltLevel = connectedBeltLevel(building, byIndex);
            const cacheKey = `${itemId}|${distanceInfo.distance}|${beltLevel}`;
            let capacity = cache?.get(cacheKey);
            if (capacity === undefined) {
                capacity = inserterCapacity(itemId, distanceInfo.distance, beltLevel);
                if (cache) cache.set(cacheKey, capacity);
            }
            return capacity > 0 && capacity + EPSILON >= flows[index].flow / safety;
        });
        if (feasible) return level;
    }
    return null;
}

/**
 * 整排分拣器目标等级：有可行降级时要求当前利用率全 ≤ 安全线后降级；
 * 当前级不在可选集内且无可行降级时，强制升到上方最小可选级（容量更大必可行）。
 */
function inserterGroupTarget(allowed, currentLevel, flows, members, doc, safety, cache = null) {
    const feasible = lowestFeasibleInserterLevel(allowed, currentLevel, flows, members, doc, safety, cache);
    if (feasible) {
        if (flows.some((entry) => entry.utilization > safety + EPSILON)) return null;
        return feasible;
    }
    if (!allowed.includes(currentLevel)) {
        return allowed.find((level) => level > currentLevel) ?? null;
    }
    return null;
}

function connectedBeltLevel(inserter, byIndex) {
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
    const sorted = [...allowed].sort((a, b) => a - b);
    if (sorted.includes(currentLevel)) {
        for (const level of sorted.filter((l) => l < currentLevel)) {
            if (beltPhysicalSpeed(level) + EPSILON >= flow / safety) return level;
        }
        return currentLevel;
    }
    // 不在可选集内：优先降到下方最大的可行可选级，否则强制升到上方最小可选级（容量更大必可行）
    const lowerDesc = sorted.filter((l) => l < currentLevel).sort((a, b) => b - a);
    for (const level of lowerDesc) {
        if (beltPhysicalSpeed(level) + EPSILON >= flow / safety) return level;
    }
    return sorted.find((l) => l > currentLevel) ?? currentLevel;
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

function countLevelChanges(beforeDoc, afterDoc, kind) {
    const beforeByIndex = new Map(beforeDoc.buildings.map((building) => [building.index, building]));
    const levelOf = kind === 'belt' ? beltLevelOf : (itemId) => itemId - INSERTER_ITEM_BASE;
    let downgrades = 0;
    let upgrades = 0;
    for (const building of afterDoc.buildings) {
        const before = beforeByIndex.get(building.index);
        if (!before || before.itemId === building.itemId) continue;
        const beforeLevel = levelOf(before.itemId);
        const afterLevel = levelOf(building.itemId);
        if (afterLevel < beforeLevel) downgrades += 1;
        else if (afterLevel > beforeLevel) upgrades += 1;
    }
    return {downgrades, upgrades};
}

function countChanges(beforeDoc, afterDoc, kind) {
    const beforeByIndex = new Map(beforeDoc.buildings.map((building) => [building.index, building]));
    let count = 0;
    for (const building of afterDoc.buildings) {
        const before = beforeByIndex.get(building.index);
        if (!before || before.itemId === building.itemId) continue;
        if (kind === 'belt' && building.itemId >= 2001 && building.itemId <= 2003) count += 1;
        else if (kind === 'inserter' && building.itemId >= 2011 && building.itemId <= 2014) count += 1;
        else if (kind === 'machine' && building.recipeId > 0) count += 1;
    }
    return count;
}

function diffKind(itemId, recipeId = 0) {
    if (itemId >= 2001 && itemId <= 2003) return 'belt';
    if (itemId >= 2011 && itemId <= 2014) return 'inserter';
    if (itemId === 2201) return 'power';
    if (recipeId > 0) return 'machine';
    return 'other';
}

function diffRef(building, ctx) {
    return {
        itemId: building.itemId,
        modelIndex: building.modelIndex,
        name: ctx?.items?.get(building.itemId)?.Name || `#${building.itemId}`,
        x: building.localOffset?.x ?? 0,
        y: building.localOffset?.y ?? 0,
    };
}

function buildDiff(beforeDoc, afterDoc, ctx) {
    const beforeByIndex = new Map(beforeDoc.buildings.map((building) => [building.index, building]));
    const afterByIndex = new Map(afterDoc.buildings.map((building) => [building.index, building]));
    const diff = [];
    for (const building of beforeDoc.buildings) {
        const after = afterByIndex.get(building.index);
        if (!after) {
            diff.push({
                index: building.index,
                kind: diffKind(building.itemId, building.recipeId),
                change: 'removed',
                from: diffRef(building, ctx),
                to: null,
            });
            continue;
        }
        if (after.itemId !== building.itemId || after.modelIndex !== building.modelIndex) {
            diff.push({
                index: building.index,
                kind: diffKind(building.itemId, building.recipeId),
                change: 'modified',
                from: diffRef(building, ctx),
                to: diffRef(after, ctx),
            });
        }
    }
    for (const building of afterDoc.buildings) {
        if (beforeByIndex.has(building.index)) continue;
        diff.push({
            index: building.index,
            kind: diffKind(building.itemId, building.recipeId),
            change: 'added',
            from: null,
            to: diffRef(building, ctx),
        });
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
        power: report.power ? {
            poles: report.power.poles,
            ok: report.power.ok,
            uncoveredWarning: report.power.uncoveredWarning?.length ?? 0,
            uncoveredHint: report.power.uncoveredHint?.length ?? 0,
            networks: report.power.networks,
            networksWide: report.power.networksWide,
        } : null,
        collision: report.collision ? {
            ok: report.collision.ok,
            conflicts: report.collision.conflicts?.length ?? 0,
        } : null,
    };
}
