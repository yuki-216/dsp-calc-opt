/**
 * 机器行构建（M2 ①②）：CoreEngine.calculate() 结果 → 整数机器行。
 *
 * 口径：
 *  - 发电强制不含：调用方必须用 selected_fuel='无' 重算后的结果（电力行不存在，
 *    电力缺口由 flow-graph 转为电网外部源）；
 *  - 排除不入图：挖矿机/原油萃取站/分馏塔/轨道采集器/抽水站/射线接收站——
 *    量化照常，生成时剔除并告警；其产物缺口/过剩由 flow-graph 转为带端 stub；
 *  - 研究站入图：矩阵研究站/自演化研究站可垂直堆叠，按 settings.stack_research_lab
 *    把 ceil(设备数量) 层分组成栈（栈数 = 机器行台数，每栈容量 = 层数）；
 *  - 整数化对齐 factory-integer-optimizer：mix 有值时把不同等级设备放进同一条机器行
 *    （同一条带上的混合产线），无值直接 ceil；
 *  - 行的实际执行量按“基础等级设备当量”计量：整数化多装的产能只让最远端设备欠载，
 *    上游设备保持满负荷；设备等级顺序由 row-layout 按原料入口方向再调换。
 */

import {optimizeFactoryMix, isOptimizableFactoryGroup} from '../../../factory-integer-optimizer.js';
import {
    machineKindOf, buildRawRecipeIndex, MACHINE_SIZE, rowSpacing,
    MACHINE_KIND, inserterCapacityPerMinute,
} from './geometry.js';

// 不入图的建筑（工厂名精确/包含匹配）；记录原因供 UI 明示
const EXCLUDED_EXACT = {
    '原油萃取站': '特殊占地建筑（docs/蓝图生成与布局.md §1）',
    '轨道采集器': '气态行星采集设施',
    '抽水站': '临水建筑，需手动放置',
    '射线接收站': '特殊占地建筑（docs/蓝图生成与布局.md §1）',
};
const EXCLUDED_INCLUDES = [
    ['挖矿机', '采矿设施不入图，产物按外部供给接入'],
    ['采矿机', '采矿设施不入图，产物按外部供给接入'],
    ['分馏塔', '分馏塔不入图（v1），产物按外部供给接入'],
];

function classifyExclusion(factoryName) {
    if (EXCLUDED_EXACT[factoryName]) return EXCLUDED_EXACT[factoryName];
    for (const [keyword, reason] of EXCLUDED_INCLUDES) {
        if (factoryName.includes(keyword)) return reason;
    }
    return null;
}

/**
 * @param {Object} engineResult CoreEngine.calculate() 返回值（须为排除电力重算后的结果）
 * @param {Object} ctx
 * @param {Object} ctx.gameData get_game_data() 结果（factory_data/proliferator_*）
 * @param {Object} ctx.schemeData 方案数据（scheme_for_recipe/item_recipe_choices）
 * @param {Object} ctx.settings 全局设置（factory_optimize_mode 等）
 * @param {Array} ctx.rawRecipes data/<源>.json 原始 recipes（游戏 ID/Factories 来源）
 * @param {number} [ctx.maxRowSpan=Infinity] 单行最大经向格数（档位 C）——
 *        超长产线按此拆成多行（每行 ≤ maxCount 台，台数均衡分摊），行共享 productionIndex
 * @returns {{rows: Array, warnings: string[], excluded: Array<{item,factoryName,reason}>, gameIdOf: number[]}}
 */
export function buildMachineRows(engineResult, {gameData, schemeData, settings, rawRecipes, maxRowSpan = Infinity}) {
    const {facilityItemIds, gameIdOf} = buildRawRecipeIndex(rawRecipes);
    const displayMainIndex = buildDisplayMainIndex(engineResult);
    const rows = [];
    const warnings = [];
    const excluded = [];
    let productionIndex = 0;

    for (const [itemKey, detail] of Object.entries(engineResult.buildingDetails || {})) {
        if (itemKey === '电力') continue; // 发电行：强制不含（selected_fuel='无' 时本就不存在，双保险）
        if (!(detail.设备数量 > 0)) continue;
        const factoryName = detail.factoryName;
        if (!factoryName) continue; // 纯无中生有(Type -2)：无建筑

        const exclusionReason = classifyExclusion(factoryName);
        if (exclusionReason) {
            excluded.push({item: itemKey, factoryName, reason: exclusionReason});
            continue;
        }

        const recipeIdx = displayMainIndex.has(itemKey) ? displayMainIndex.get(itemKey) : null;
        if (recipeIdx === null) {
            warnings.push(`${itemKey}:未能回链配方,该产线已跳过`);
            continue;
        }
        const kind = machineKindOf(factoryName);
        const facilityIdx = gameData.recipe_data[recipeIdx]?.设施;
        const levelItemIds = facilityItemIds[facilityIdx];
        if (!levelItemIds || !levelItemIds.length) {
            warnings.push(`${itemKey}:设施组缺少机器 itemId 映射,该产线已跳过`);
            continue;
        }
        const schemeRecipe = schemeData?.scheme_for_recipe?.[recipeIdx] || {};
        const baseIndex = Number(schemeRecipe['建筑']) || 0;
        const graphNode = engineResult.graph?.recipes?.get(String(recipeIdx));
        if (!graphNode) {
            warnings.push(`${itemKey}:计算图缺少配方节点,该产线已跳过`);
            continue;
        }

        // 整数化：mix 保留为同一条带上的混合设备；null → 单等级 ceil。
        // 研究站不参与混排：每栈是一个“机器行单位”，capacity = 层数。
        const levels = gameData.factory_data?.[String(facilityIdx)] || [];
        const direction = settings?.factory_optimize_mode;
        const mixResult = isOptimizableFactoryGroup(levels)
            ? optimizeFactoryMix({c: detail.设备数量, levels, baseIndex, direction})
            : null;
        const totalExact = detail.设备数量;
        const execCount = detail.执行次数;
        const baseMultiplier = levels[baseIndex]?.['倍率'] || 1;
        const capacityOf = (levelIndex) =>
            (levels[levelIndex]?.['倍率'] || 1) / baseMultiplier;
        // 单次执行设备数缺省时退回引擎的执行次数/设备数量口径（测试桩常用）。
        const singleExec = Number(detail.单次执行设备数);
        const execPerUnit = singleExec > 0
            ? 1 / singleExec
            : (totalExact > 0 ? execCount / totalExact : 0);
        const timeScale = settings?.is_time_unit_minute ? 1 : 60;

        const isLab = kind === MACHINE_KIND.LAB;
        const stackSetting = Math.max(1, Math.min(15, Number(settings?.stack_research_lab) || 15));
        const labInputs = Object.keys(graphNode.inputs || {})
            .filter((item) => item !== '电力' && graphNode.inputs[item] > 0);
        const labOutputs = Object.keys(graphNode.outputs || {})
            .filter((item) => graphNode.outputs[item] > 0);
        // 3~6 输入的配方（宇宙矩阵/mod）需要专用单排配对布局；<=2 输入走普通机器行。
        const labSpecial = isLab && (labInputs.length > 2 || labOutputs.length !== 1);
        const labMode = isLab && [1, 3].includes(Number(graphNode.proliferatorInfo?.mode)) ? 1 : 0;

        let stackLayers = 1;
        let totalLayers = 1;
        if (isLab) {
            totalLayers = Math.max(1, Math.ceil(totalExact));
            const perLayerRates = [];
            for (const [item, qty] of Object.entries(graphNode.inputs || {})) {
                if (item === '电力' || !(qty > 0)) continue;
                perLayerRates.push(qty * execPerUnit * timeScale);
            }
            for (const qty of Object.values(graphNode.outputs || {})) {
                if (qty > 0) perLayerRates.push(qty * execPerUnit * timeScale);
            }
            // 底部分拣器只有单臂：白抓跨度 3 的额定 360/min 是栈层数的硬上限。
            const armCapacity = inserterCapacityPerMinute(4, 3);
            let byArm = Number.POSITIVE_INFINITY;
            for (const rate of perLayerRates) {
                if (rate > 0) byArm = Math.min(byArm, Math.floor(armCapacity / rate + 1e-9));
            }
            if (!Number.isFinite(byArm)) byArm = stackSetting;
            stackLayers = Math.max(1, Math.min(stackSetting, totalLayers, Math.max(1, byArm)));
            if (stackLayers < stackSetting && totalLayers > stackLayers) {
                warnings.push(`${itemKey}:研究站栈层数受底部分拣器运力限制，按 ${stackLayers} 层/栈（设置上限 ${stackSetting}）`);
            }
            if (perLayerRates.some((rate) => rate > armCapacity + 1e-9)) {
                warnings.push(`${itemKey}:研究站单层单口流量超过单臂集装运力 ${armCapacity}/min，将按单臂生成并提示`);
            }
        }

        const specs = [];
        if (isLab) {
            let remaining = totalLayers;
            while (remaining > 0) {
                const layers = Math.min(stackLayers, remaining);
                specs.push({
                    levelIndex: baseIndex,
                    capacity: layers,
                    itemId: levelItemIds[baseIndex],
                    layers,
                    labStack: true,
                });
                remaining -= layers;
            }
        } else if (mixResult && mixResult.mix.length > 0) {
            for (const {levelIndex, count} of mixResult.mix) {
                for (let i = 0; i < count; i += 1) {
                    specs.push({
                        levelIndex,
                        capacity: capacityOf(levelIndex),
                        itemId: levelItemIds[levelIndex] ?? levelItemIds[baseIndex],
                    });
                }
            }
        } else {
            const count = Math.ceil(totalExact);
            for (let i = 0; i < count; i += 1) {
                specs.push({
                    levelIndex: baseIndex,
                    capacity: 1,
                    itemId: levelItemIds[baseIndex],
                });
            }
        }
        // 默认低等级在近端（西/来源侧）、高等级在远端；布局阶段可按入口方向再次调换。
        // 研究站栈按层数分组后不再重排：层数顺序影响底部分拣器权重，但同等级下无收益。
        if (!isLab) {
            specs.sort((a, b) => a.capacity - b.capacity || a.levelIndex - b.levelIndex);
        }

        const installedCapacity = specs.reduce((sum, spec) => sum + spec.capacity, 0);
        if (installedCapacity + 1e-9 < totalExact) {
            warnings.push(`${itemKey}:整数化设备产能 ${installedCapacity.toFixed(2)} 低于需求 ${totalExact.toFixed(2)}，可能欠产`);
        }
        const capacityRatio = installedCapacity > 0
            ? Math.min(1, totalExact / installedCapacity)
            : 0;

        /** 一块机器行的净流（件/min）：单次执行净量 × 该块实际执行量。
         *  引擎的流量单位跟随 settings.is_time_unit_minute（个/分 或 个/秒），
         *  而布局/容量表（带速、分拣器、stub 文案）固定按件/min——在此统一换算，
         *  否则按"个/秒"口径调用时带级/分拣器会欠配 60 倍（分析面板表现为
         *  入口带 100% 瓶颈、最终产量只有需求的 1/60×60=口径差）。 */
        const makeRow = (chunk, units, capacity) => {
            const net = {};
            for (const [item, qty] of Object.entries(graphNode.outputs)) {
                net[item] = (net[item] || 0) + qty * units * execPerUnit * timeScale;
            }
            for (const [item, qty] of Object.entries(graphNode.inputs)) {
                net[item] = (net[item] || 0) - qty * units * execPerUnit * timeScale;
            }
            const outputs = {};
            const inputs = {};
            for (const [item, rate] of Object.entries(net)) {
                if (rate > 1e-9) outputs[item] = rate;
                else if (rate < -1e-9) inputs[item] = -rate;
            }
            rows.push({
                productionIndex,
                recipeIdx,
                gameRecipeId: gameIdOf[recipeIdx],
                mainItem: itemKey,
                kind,
                machineItemId: chunk[0].itemId,
                levelIndex: chunk[0].levelIndex,
                machineSpecs: chunk,
                installedCapacity: capacity,
                actualUnits: units,
                count: chunk.length,
                exactCount: units,
                outputs,
                inputs,
                proliferatorInfo: graphNode.proliferatorInfo || {level: 0, mode: 0},
                facilityIdx,
                labSpecial,
                labMode,
                labInputs,
                labOutputs,
                labStackLayers: isLab ? stackLayers : 0,
                labLayers: isLab ? totalLayers : 0,
            });
        };

        // 按档位 C 拆行；每块按产能占比分摊实际执行量（各块利用率一致，
        // 块内再由 row-layout 按入口方向把欠载集中到最远端一台）。
        const size = MACHINE_SIZE[kind];
        const maxCount = Number.isFinite(maxRowSpan)
            ? Math.max(1, Math.floor((maxRowSpan - size.along) / rowSpacing(kind)) + 1)
            : specs.length;
        const lines = Math.ceil(specs.length / maxCount);
        const balanced = Math.ceil(specs.length / lines);
        for (let offset = 0; offset < specs.length; offset += balanced) {
            const chunk = specs.slice(offset, offset + balanced);
            const chunkCapacity = chunk.reduce((sum, spec) => sum + spec.capacity, 0);
            makeRow(chunk, chunkCapacity * capacityRatio, chunkCapacity);
        }
        productionIndex += 1;
    }

    return {rows, warnings, excluded, gameIdOf};
}

/**
 * 复算 displayMainByRecipe（与 engine/index.js:118-140 完全同规则），
 * 返回 展示主物品 → 配方下标。buildingDetails 以主物品为键且同键后写覆盖
 * （index.js:215 直接赋值），这里用同样的"后写覆盖"保持回链一致。
 */
function buildDisplayMainIndex(engineResult) {
    const surplusByproducts = engineResult.surplusByproducts || {};
    const allMainItems = new Set();
    for (const node of engineResult.graph.recipes.values()) allMainItems.add(node.mainItem);

    const dmToRecipe = new Map();
    for (const [recipeKey, node] of engineResult.graph.recipes) {
        const outputs = Object.keys(node.outputs);
        let dm = node.mainItem;
        if (outputs.length > 1) {
            let bestSurplus = Infinity, bestNet = -Infinity;
            for (const o of outputs) {
                if (o !== node.mainItem && allMainItems.has(o)) continue;
                const sur = surplusByproducts[o] || 0;
                const net = (node.outputs[o] || 0) - (node.inputs[o] || 0);
                if (sur < bestSurplus - 1e-9 || (Math.abs(sur - bestSurplus) <= 1e-9 && net > bestNet)) {
                    dm = o;
                    bestSurplus = sur;
                    bestNet = net;
                }
            }
        }
        dmToRecipe.set(dm, Number(recipeKey));
    }
    return dmToRecipe;
}
