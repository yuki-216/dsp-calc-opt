/**
 * 预览建筑选中与高亮：纯逻辑（无 three 依赖），便于 node:test 直接覆盖。
 *
 * - 选中：点击某个建筑 → 描边 + 底部光环；支持"全选同类"（多选，只描边无光环）
 * - 高亮：给一组建筑 index，其余淡化（0.14 不透明度），用于侧栏行点击联动
 * - 淡化走"不透明/半透明两份实例"，避免调 opacity 导致的排序问题
 */

/** 高亮时不匹配建筑的不透明度 */
export const GHOST_OPACITY = 0.14;
/** 高亮时不匹配的薄面（传送带条带）不透明度：太淡会看不出走向 */
export const DIM_OPACITY = 0.3;

/**
 * 高亮掩码：mask[index] = 1 表示正常显示，0 表示淡化。
 * @param {Array<{index: number, itemId?: number, recipeId?: number}>} buildings
 * @param {null | {itemId?: number, recipeIds?: number[], indexes?: number[]}} filter
 * @returns {null | Uint8Array} 无过滤条件时返回 null（不做淡化）
 */
export function highlightMask(buildings, filter) {
    if (!filter) return null;
    const size = buildings.length ? Math.max(...buildings.map((b) => b.index)) + 1 : 0;
    const mask = new Uint8Array(Math.max(size, 1));
    if (filter.indexes) {
        for (const index of filter.indexes) {
            if (index >= 0 && index < mask.length) mask[index] = 1;
        }
        return mask;
    }
    for (const b of buildings) {
        const match = filter.itemId !== undefined
            ? b.itemId === filter.itemId
            : Array.isArray(filter.recipeIds) && b.recipeId > 0 && filter.recipeIds.includes(b.recipeId);
        if (match) mask[b.index] = 1;
    }
    return mask;
}

/** 掩码里匹配的数量 */
export function maskCount(mask) {
    if (!mask) return 0;
    let n = 0;
    for (let i = 0; i < mask.length; i += 1) n += mask[i];
    return n;
}

/**
 * 按同一配方/同一物品把建筑分组，用于"选中全部同类"。
 * 返回同 itemId 的全部 index（与侧栏设施行的语义一致）。
 */
export function sameItemIndexes(buildings, itemId) {
    return buildings.filter((b) => b.itemId === itemId).map((b) => b.index);
}

/** 高亮/选中的实例颜色乘数（与材质基色相乘，偏冷并提亮） */
export const HOVER_TINT = [1.3, 1.55, 1.75];
export const SELECT_TINT = [1.45, 1.85, 2.3];
