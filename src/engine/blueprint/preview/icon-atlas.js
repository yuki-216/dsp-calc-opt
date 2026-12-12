/**
 * 图标图集坐标（把 UI 用的 icon/<数据源>.json 转成着色器可直接查的 UV 矩形）。
 *
 * UI 侧图集条目形状：{x, y, width, height, total_width, total_height}（像素，左上原点）。
 * 着色器里用 vUv（0..1，左下原点）查表，而 three 默认 flipY，所以 v 要翻转：
 *     u0 = x / total_width
 *     v1 = 1 − y / total_height        （图片顶边 → uv 上边）
 *     u1 = (x + width) / total_width
 *     v0 = 1 − (y + height) / total_height
 *
 * 纯函数模块，便于单测。
 */

/**
 * 图集条目 → UV 矩形。
 * @param {{x: number, y: number, width: number, height: number, total_width: number, total_height: number}} entry
 * @returns {[number, number, number, number]|null} [u0, v0, u1, v1]；非法条目返回 null
 */
export function atlasUvRect(entry) {
    if (!entry) return null;
    const {x, y, width, height, total_width: tw, total_height: th} = entry;
    if (![x, y, width, height, tw, th].every((v) => Number.isFinite(v))) return null;
    if (!(tw > 0 && th > 0 && width > 0 && height > 0)) return null;
    return [
        x / tw,
        1 - (y + height) / th,
        (x + width) / tw,
        1 - y / th,
    ];
}

/**
 * 把「物品/配方 id → 图集条目」的查询包装成「id → UV 矩形」的查询（带缓存）。
 * @param {(id: number) => ({url: string, entry: object}|null)} resolve
 * @returns {(id: number) => ([number, number, number, number]|null)}
 */
export function makeUvResolver(resolve) {
    const cache = new Map();
    return (id) => {
        if (!Number.isInteger(id) || id <= 0) return null;
        if (cache.has(id)) return cache.get(id);
        const hit = resolve?.(id);
        const rect = hit?.entry ? atlasUvRect(hit.entry) : null;
        cache.set(id, rect);
        return rect;
    };
}

/**
 * 图集按 URL 分桶：同一张图集的标记合成一次绘制。
 * @param {Array<{url: string, itemId: number, center: {x,y,z}, uv: number[]}>} entries
 * @returns {Map<string, Array>}
 */
export function groupByAtlas(entries) {
    const byUrl = new Map();
    for (const entry of entries) {
        if (!entry?.url || !entry.uv) continue;
        if (!byUrl.has(entry.url)) byUrl.set(entry.url, []);
        byUrl.get(entry.url).push(entry);
    }
    return byUrl;
}
