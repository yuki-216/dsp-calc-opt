/**
 * 增产剂「无」选项的两种布局
 *
 * level（当前布局）：无在「增产剂」列，增产剂等级=0 表示关闭；
 *                    增产模式列仍保留一个模式，但等级=0 时引擎不会生效。
 * mode（原布局）：  无在「增产模式」列，增产模式=0 表示关闭；
 *                    增产剂列始终保留一个等级，作为开启时使用的等级。
 *
 * 引擎只认 等级>0 && 模式>0，所以两种编码在计算上等价。
 * 切换布局时用 migrate_scheme_layout 做一次状态迁移，保持“是否启用/启用模式”不变。
 */

export const PRO_LAYOUT_LEVEL = 'level';
export const PRO_LAYOUT_MODE = 'mode';

export function normalize_pro_layout(value) {
    return value === PRO_LAYOUT_MODE ? PRO_LAYOUT_MODE : PRO_LAYOUT_LEVEL;
}

/** 配方第一个可用的增产模式（顺序与 ProModeSelect 一致：增产→加速→透镜） */
export function first_available_mode(recipe) {
    const mask = Number(recipe?.['增产']) || 0;
    if (mask & 2) return 2;
    if (mask & 1) return 1;
    if (mask & 4) return 3;
    return 0;
}

/** 当前数据源可用的最高增产剂等级（没有可用等级时回退 1） */
export function default_pro_level(proliferator_data) {
    let level = 0;
    for (let i = 1; i < (proliferator_data?.length || 0); i++) {
        if (proliferator_data[i]?.增产剂 != null) level = i;
    }
    return level || 1;
}

function mode_is_valid(mask, mode) {
    return mode > 0 && (mask & mode) !== 0;
}

/**
 * 把方案迁移到目标布局。返回原对象表示无需改动（便于在 effect 中安全调用）。
 * @param {Object} scheme - scheme_data（含 scheme_for_recipe / pro_layout）
 * @param {Array} recipe_data - 配方表
 * @param {'level'|'mode'} target_layout
 * @param {number} default_level - 补等级时使用的默认等级
 * @returns {Object} 原 scheme 或迁移后的新 scheme
 */
export function migrate_scheme_layout(scheme, recipe_data, target_layout, default_level = 1) {
    if (!scheme || !Array.isArray(scheme.scheme_for_recipe) || !Array.isArray(recipe_data)) {
        return scheme;
    }
    const target = normalize_pro_layout(target_layout);
    const source = normalize_pro_layout(scheme.pro_layout);
    let next = null;
    const writable = () => (next ??= structuredClone(scheme));

    const count = Math.min(recipe_data.length, scheme.scheme_for_recipe.length);
    for (let i = 0; i < count; i++) {
        const recipe = recipe_data[i];
        const mask = Number(recipe?.['增产']) || 0;
        if (!mask) continue;
        const src = scheme.scheme_for_recipe[i];
        if (!src) continue;

        const level = Number(src['增产剂等级']) || 0;
        const mode = Number(src['增产模式']) || 0;
        const valid = mode_is_valid(mask, mode);

        let next_level = level;
        let next_mode = mode;

        if (source !== target) {
            // 以源布局的关闭语义为准，保持启用状态与启用模式不变
            const enabled = source === PRO_LAYOUT_MODE ? mode > 0 : level > 0;
            if (target === PRO_LAYOUT_MODE) {
                next_level = level > 0 ? level : default_level;
                next_mode = enabled ? (valid ? mode : first_available_mode(recipe)) : 0;
            } else {
                next_level = enabled ? (level > 0 ? level : default_level) : 0;
                next_mode = valid ? mode : first_available_mode(recipe);
            }
        } else if (target === PRO_LAYOUT_MODE) {
            // 同布局防御性规范化：等级列必须始终有一个等级；非法模式回落到第一个可用模式
            if (next_level === 0) next_level = default_level;
            if (next_mode !== 0 && !valid) next_mode = first_available_mode(recipe);
        } else {
            // 同布局防御性规范化：等级=0 是合法关闭状态；模式列始终保留一个可用模式
            if (next_mode === 0 || !valid) next_mode = first_available_mode(recipe);
        }

        if (next_level !== level || next_mode !== mode) {
            const dst = writable();
            dst.scheme_for_recipe[i]['增产剂等级'] = next_level;
            dst.scheme_for_recipe[i]['增产模式'] = next_mode;
        }
    }

    if (scheme.pro_layout !== target) {
        const dst = writable();
        dst.pro_layout = target;
    }
    return next || scheme;
}
