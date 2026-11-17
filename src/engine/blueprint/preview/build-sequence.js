/**
 * 生成过程回放动画的"施工顺序"序列（纯函数，无 React/Three 依赖）。
 *
 * 参考项目 dspbox 的生成预览按后端提交检查点分幕（layout/assembly/routing）；
 * 本项目生成是同步一次性产出，因此从最终蓝图派生等价的回放顺序：
 *   幕 1「机器产线」——按 productionIndex 分组逐行落位（每行一个章节标题）；
 *   幕 2「传送带网络」——按 outputObjIdx 链重建带链，链头→链尾逐节点（视觉上带链生长）；
 *   幕 3「分拣器与电网」——分拣器、电杆（2201），其余类型归入幕 4「附属建筑」。
 *
 * 输出只含建筑数组下标与章节范围，渲染层按此重排实例并逐帧揭示。
 */

const POLE_ITEM_ID = 2201;
const BELT_MIN = 2001;
const BELT_MAX = 2003;
const SORTER_MIN = 2011;
const SORTER_MAX = 2014;

function isBeltItem(itemId) {
    return itemId >= BELT_MIN && itemId <= BELT_MAX;
}

function isSorterItem(itemId) {
    return itemId >= SORTER_MIN && itemId <= SORTER_MAX;
}

/**
 * @param {{buildings: Array<{index: number, itemId: number, outputObjIdx?: number, inputObjIdx?: number, productionIndex?: number}>}} doc
 * @returns {{steps: Array<{kind: string, index: number}>, chapters: Array<{title: string, from: number, to: number}>}}
 *          steps 按施工顺序排列；chapters 的 from/to 为 steps 下标（含 from、不含 to）
 */
export function buildBuildSequence(doc) {
    const buildings = doc?.buildings || [];
    const steps = [];
    const chapters = [];
    const pushStep = (kind, index) => steps.push({kind, index});
    const openChapter = (title) => {
        const chapter = {title, from: steps.length, to: steps.length};
        chapters.push(chapter);
        return chapter;
    };

    // ---- 幕 1：机器产线（按 productionIndex 分行）----
    const machineGroups = new Map(); // productionIndex → 建筑下标[]
    for (let i = 0; i < buildings.length; i += 1) {
        const b = buildings[i];
        if (!b || isBeltItem(b.itemId) || isSorterItem(b.itemId) || b.itemId === POLE_ITEM_ID) continue;
        const key = Number.isFinite(b.productionIndex) ? b.productionIndex : Number.MAX_SAFE_INTEGER;
        if (!machineGroups.has(key)) machineGroups.set(key, []);
        machineGroups.get(key).push(i);
    }
    const groupKeys = [...machineGroups.keys()].sort((a, b) => a - b);
    groupKeys.forEach((key, ordinal) => {
        const indexes = machineGroups.get(key);
        const chapter = openChapter(
            key === Number.MAX_SAFE_INTEGER
                ? `附属建筑（${indexes.length} 座）`
                : `产线 ${ordinal + 1}（${indexes.length} 台机器）`,
        );
        for (const index of indexes) pushStep('machine', index);
        chapter.to = steps.length;
    });

    // ---- 幕 2：传送带网络（outputObjIdx 链拓扑序）----
    const beltChapter = openChapter('铺设传送带');
    const beltMembers = new Set();
    const nextOf = new Map(); // belt index → 下游带下标
    const pointedBy = new Set();
    for (let i = 0; i < buildings.length; i += 1) {
        const b = buildings[i];
        if (!b || !isBeltItem(b.itemId)) continue;
        beltMembers.add(i);
        const out = Number.isInteger(b.outputObjIdx) ? b.outputObjIdx : -1;
        const target = out >= 0 && out < buildings.length && isBeltItem(buildings[out]?.itemId)
            ? out
            : null;
        if (target !== null) {
            nextOf.set(i, target);
            pointedBy.add(target);
        }
    }
    const visited = new Set();
    // 链头：不被任何带指向的带；多链按数组序
    for (const index of [...beltMembers].sort((a, b) => a - b)) {
        if (pointedBy.has(index) || visited.has(index)) continue;
        for (let cursor = index; cursor !== null && !visited.has(cursor); cursor = nextOf.get(cursor) ?? null) {
            visited.add(cursor);
            pushStep('belt', cursor);
        }
    }
    // 环/残留带：数组序兜底（不丢节点）
    for (const index of [...beltMembers].sort((a, b) => a - b)) {
        if (visited.has(index)) continue;
        visited.add(index);
        pushStep('belt', index);
    }
    beltChapter.to = steps.length;

    // ---- 幕 3：分拣器与电网 ----
    const sorterChapter = openChapter('安装分拣器');
    for (let i = 0; i < buildings.length; i += 1) {
        if (buildings[i] && isSorterItem(buildings[i].itemId)) pushStep('sorter', i);
    }
    sorterChapter.to = steps.length;

    const poleChapter = openChapter('架设电力网络');
    for (let i = 0; i < buildings.length; i += 1) {
        if (buildings[i]?.itemId === POLE_ITEM_ID) pushStep('pole', i);
    }
    poleChapter.to = steps.length;

    // 空章节移除（如没有分拣器/电杆的蓝图），保持 from/to 连续
    return {
        steps,
        chapters: chapters.filter((chapter) => chapter.to > chapter.from),
    };
}
