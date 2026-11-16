/**
 * 预览用带物品推断：只做轻量、容错的标记传播，不参与分析结论。
 *
 * 规则：
 *  - 带记录 parameters[0] 是物品标记；
 *  - 通过 outputObjIdx/inputObjIdx 把相连的带并成组件；
 *  - 组件内所有标记唯一 → 该物品视为整条带链的物品；
 *  - 组件内出现多个不同标记 → 不改写各带自身标记，未标记带保持未知；
 *  - 无标记组件保持未知（不猜配方）。
 */

const BELT_ITEM_IDS = new Set([2001, 2002, 2003]);

/**
 * @param {Object} doc decodeBlueprint 结果
 * @returns {Map<number, number>} belt index → itemId
 */
export function resolvePreviewBeltItems(doc) {
    const belts = new Map();
    for (const building of doc.buildings || []) {
        if (BELT_ITEM_IDS.has(building.itemId)) belts.set(building.index, building);
    }
    if (belts.size === 0) return new Map();

    const parent = new Map();
    const find = (x) => {
        let root = x;
        while (parent.get(root) !== root) root = parent.get(root);
        let cursor = x;
        while (parent.get(cursor) !== root) {
            const next = parent.get(cursor);
            parent.set(cursor, root);
            cursor = next;
        }
        return root;
    };
    for (const index of belts.keys()) parent.set(index, index);
    const union = (a, b) => {
        if (!belts.has(a) || !belts.has(b)) return;
        const ra = find(a);
        const rb = find(b);
        if (ra !== rb) parent.set(rb, ra);
    };
    for (const belt of belts.values()) {
        union(belt.index, belt.outputObjIdx);
        union(belt.index, belt.inputObjIdx);
    }

    const markersByRoot = new Map();
    const ownMarker = new Map();
    for (const belt of belts.values()) {
        const marker = Number.isInteger(belt.parameters?.[0]) && belt.parameters[0] > 0
            ? belt.parameters[0]
            : 0;
        if (marker > 0) ownMarker.set(belt.index, marker);
        const root = find(belt.index);
        if (!markersByRoot.has(root)) markersByRoot.set(root, new Set());
        if (marker > 0) markersByRoot.get(root).add(marker);
    }

    const result = new Map();
    for (const belt of belts.values()) {
        if (ownMarker.has(belt.index)) {
            result.set(belt.index, ownMarker.get(belt.index));
            continue;
        }
        const markers = markersByRoot.get(find(belt.index));
        if (markers?.size === 1) result.set(belt.index, [...markers][0]);
    }
    return result;
}
