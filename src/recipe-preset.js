/**
 * 批量预设：普通 / 高效 配方选择
 *
 * 普通：所有物品选 allowed_recipes 中排第一的配方（即原有默认）。
 * 高效（原版）：
 *   - 卡西米尔晶体/石墨烯/碳纳米管/晶格硅/金刚石/粒子容器/临界光子 → 第二配方
 *     （临界光子的第二配方即「射线接收带透镜」）
 *   - 氢/重氢/硫酸/有机晶体 → 直接采集配方（allowed 中无原料的那条）
 */

/** 高效预设中选第二配方的物品 */
export const EFFICIENT_SECOND_RECIPE_ITEMS = [
    '卡西米尔晶体', '石墨烯', '碳纳米管', '晶格硅', '金刚石', '粒子容器', '临界光子',
];

/** 高效预设中选直接采集（无原料）配方的物品 */
export const EFFICIENT_DIRECT_RECIPE_ITEMS = ['氢', '重氢', '硫酸', '有机晶体'];

/** item_data[item] = [物品ID占位, 配方索引...]；返回配方在其中的 1-based 位置 */
function recipe_position(item_data, item, recipe_index) {
    const list = item_data?.[item];
    if (!Array.isArray(list)) return null;
    // 从 1 开始找：位置 0 是物品 ID 占位，数值可能恰好与某个配方索引相同
    const pos = list.indexOf(recipe_index, 1);
    return pos >= 1 ? pos : null;
}

/**
 * 生成整张配方选择表（item → item_recipe_choices 位置）
 * @param {Object} params
 * @param {Array} params.recipe_data - 转换后的配方表
 * @param {Object} params.item_data - build_item_data 的产物
 * @param {Object} params.allowed_recipes - getAllowedRecipes 的产物
 * @param {'normal'|'efficient'} params.mode
 * @returns {Object<string, number>}
 */
export function build_recipe_preset({recipe_data, item_data, allowed_recipes, mode = 'normal'}) {
    const choices = {};

    // 普通基线：每个物品取 allowed 中第一个能对应上的配方
    for (const item of Object.keys(item_data || {})) {
        let pos = null;
        const allowed = allowed_recipes?.[item];
        if (Array.isArray(allowed)) {
            for (const recipe_index of allowed) {
                pos = recipe_position(item_data, item, recipe_index);
                if (pos !== null) break;
            }
        }
        choices[item] = pos ?? 1;
    }

    if (mode !== 'efficient') return choices;

    // 第二配方
    for (const item of EFFICIENT_SECOND_RECIPE_ITEMS) {
        const allowed = allowed_recipes?.[item];
        if (!Array.isArray(allowed) || allowed.length < 2) continue;
        const pos = recipe_position(item_data, item, allowed[1]);
        if (pos !== null) choices[item] = pos;
    }

    // 直接采集：allowed 中无原料的配方
    for (const item of EFFICIENT_DIRECT_RECIPE_ITEMS) {
        const allowed = allowed_recipes?.[item];
        if (!Array.isArray(allowed)) continue;
        const direct = allowed.find(recipe_index => {
            const recipe = recipe_data?.[recipe_index];
            return recipe && Object.keys(recipe['原料'] || {}).length === 0;
        });
        if (direct === undefined) continue;
        const pos = recipe_position(item_data, item, direct);
        if (pos !== null) choices[item] = pos;
    }

    return choices;
}

/** 当前方案是否与该预设计划完全一致 */
export function matches_recipe_preset(item_recipe_choices, preset_choices) {
    if (!item_recipe_choices || !preset_choices) return false;
    for (const [item, pos] of Object.entries(preset_choices)) {
        if (item_recipe_choices[item] !== pos) return false;
    }
    return true;
}
