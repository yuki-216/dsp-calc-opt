/**
 * 蓝图生成器几何/容量常量（M2 v1）。
 *
 * 数值来源：
 *  - 机器行几何（space/槽位/带起始偏移）移植自参考项目
 *    D:\tmp\dspbox\repo\helper\blueprint\build\algorithm\geometry.json（游戏 0.10.35 实测可用）；
 *  - 机器占格（沿行 × 横向）来自 BWIKI 建筑占地（熔炉 3×2、制造台/化工厂/分馏塔 3×3、
 *    精炼厂/对撞机 5×5），行内中心距 space ≥ 占格宽保证不重叠；
 *  - 带速 360/720/1800 /min 与分拣器额定吞吐公式移植自
 *    helper/transport/capacity.go 与 inserter.go（零科技非堆叠，跨度 1..3）；
 *  - 电杆不在本阶段生成；覆盖/连接半径见 analysis/power.js（原生 10.5/22.5 m）。
 *
 * 坐标约定：布局局部网格 X=经向（带长方向，≤C=5S）、Y=纬向（≤带高 h）、Z=高度格。
 * 机器行沿 X 排布（机器在行内沿 X 依次排列），带道沿 X 贯穿行两侧。
 */

// ---- 机器类型（kind 数字与参考项目 MachineKind 对齐）----
// 1 熔炉 2 制造台 3 精炼厂 4 化工厂 5 对撞机 6 研究站 7 通用(分馏塔/抽水站等)
export const MACHINE_KIND = {
    SMELTER: 1,
    ASSEMBLER: 2,
    REFINERY: 3,
    CHEMICAL: 4,
    COLLIDER: 5,
    LAB: 6,
    GENERIC: 7,
};

const KIND_BY_KEYWORD = [
    ['原油精炼厂', MACHINE_KIND.REFINERY],
    ['微型粒子对撞机', MACHINE_KIND.COLLIDER],
    ['研究站', MACHINE_KIND.LAB],
    ['化工厂', MACHINE_KIND.CHEMICAL],
    ['制造台', MACHINE_KIND.ASSEMBLER],
    ['熔炉', MACHINE_KIND.SMELTER],
];

/** factoryName → 机器类型（未识别 → GENERIC） */
export function machineKindOf(factoryName) {
    if (!factoryName) return MACHINE_KIND.GENERIC;
    for (const [keyword, kind] of KIND_BY_KEYWORD) {
        if (factoryName.includes(keyword)) return kind;
    }
    return MACHINE_KIND.GENERIC;
}

/**
 * 行几何（geometry.json 原值；space=行内中心距，type3/4 由调用方 +1 安全间距）。
 * slots：机器六面端口槽位序（底3+顶3），行侧分拣器依次取用。
 */
export const ROW_GEOMETRY = {
    [MACHINE_KIND.SMELTER]: {space: 3, startBeltOffset: 1, lineSpacing: 3, yaw: 0, slots: [8, 7, 6, 0, 1, 2]},
    [MACHINE_KIND.ASSEMBLER]: {space: 4, startBeltOffset: 1, lineSpacing: 3, yaw: 0, slots: [8, 7, 6, 0, 1, 2]},
    [MACHINE_KIND.REFINERY]: {space: 6, startBeltOffset: 2, lineSpacing: 3, yaw: 270, slots: [3, 4, 5, 2, 1, 0]},
    [MACHINE_KIND.CHEMICAL]: {space: 7, startBeltOffset: 2, lineSpacing: 4, yaw: 0, slots: [6, 5, 4, 0, 1, 2]},
    [MACHINE_KIND.COLLIDER]: {space: 10, startBeltOffset: 3, lineSpacing: 5, yaw: 0, slots: [6, 7, 8, 2, 1, 0]},
    [MACHINE_KIND.LAB]: {space: 5, startBeltOffset: 1, lineSpacing: 5, yaw: 0, slots: [6, 7, 8, 2, 1, 0]},
    [MACHINE_KIND.GENERIC]: {space: 4, startBeltOffset: 1, lineSpacing: 3, yaw: 0, slots: [8, 7, 6, 0, 1, 2]},
};

/** 类型 3/4 的额外安全间距（machine_spacing.go） */
export function rowSpacing(kind) {
    const geo = ROW_GEOMETRY[kind];
    return geo.space + (kind === MACHINE_KIND.REFINERY || kind === MACHINE_KIND.CHEMICAL ? 1 : 0);
}

/**
 * 机器占格 {along, across}：along=沿行方向格数（行内间距按此校验），across=横向格数。
 * 占格来源 BWIKI；沿行方向取机器较宽的一侧（行内间距 ≥ along 才不重叠）。
 */
export const MACHINE_SIZE = {
    [MACHINE_KIND.SMELTER]: {along: 3, across: 2},
    [MACHINE_KIND.ASSEMBLER]: {along: 3, across: 3},
    [MACHINE_KIND.REFINERY]: {along: 5, across: 5},
    [MACHINE_KIND.CHEMICAL]: {along: 3, across: 3},
    [MACHINE_KIND.COLLIDER]: {along: 5, across: 5},
    // 矩阵研究站建造盒 5.6 m ≈ 4.46 格，行内按 5 格占位；槽位在 ±2.3 m（±1.83 格）。
    [MACHINE_KIND.LAB]: {along: 5, across: 5},
    [MACHINE_KIND.GENERIC]: {along: 3, across: 3},
};

// ---- 物流容量 ----

/** 传送带每分钟额定容量（capacity.go：1..3 → 360/720/1800） */
export function beltCapacityPerMinute(level) {
    if (level === 1) return 360;
    if (level === 2) return 720;
    if (level === 3) return 1800;
    throw new Error(`传送带等级 ${level} 无效，支持 1 到 3`);
}

/** 传送带 itemId（2001..2003） */
export const BELT_ITEM_ID = [null, 2001, 2002, 2003];

// 分拣器原型（inserters-25955035.json）：单程计时 STT（tick，TimeUnitsPerTick=10000）
const INSERTER_STT_TICKS = [null, 20, 10, 5, 3];
// 零科技每周期抓取批量：等级 3 非堆叠=1、等级 4 集装=2
const INSERTER_BATCH = [null, 1, 1, 1, 2];

/**
 * 单臂分拣器零科技额定吞吐（件/min）。公式同 inserter.go：
 * cycleTicks = 2 × (STT×跨度 + batch−1)，容量 = batch × 60tick/s × 60s / cycleTicks。
 * @param {number} level 1..4
 * @param {number} distance 跨度 1..3（格）
 */
export function inserterCapacityPerMinute(level, distance = 1) {
    if (level < 1 || level > 4) throw new Error(`分拣器等级 ${level} 无效，支持 1 到 4`);
    if (distance < 1 || distance > 3) throw new Error(`分拣器跨度 ${distance} 无效，支持 1 到 3`);
    const batch = INSERTER_BATCH[level];
    const cycleTicks = 2 * (INSERTER_STT_TICKS[level] * distance + batch - 1);
    return (batch * 3600) / cycleTicks;
}

/** 分拣器 itemId（2011..2014） */
export const INSERTER_ITEM_ID = [null, 2011, 2012, 2013, 2014];

/** 单侧最大物料道数（受机器每侧 3 个分拣器槽位限制）；每个道只放 1 臂 */
export const MAX_LANES_PER_SIDE = 3;

export const BELT_LEVELS_ALL = [1, 2, 3];
export const INSERTER_LEVELS_ALL = [1, 2, 3, 4];

/**
 * 允许等级数组 → 去重、排序、过滤非法值。
 * 显式传空数组/全是非法值时返回 []，由调用方决定报错（生成面板要求至少选一个）。
 * @param {Array<number>|number|null|undefined} values
 * @param {number} min
 * @param {number} max
 * @returns {number[]}
 */
export function normalizeAllowedLevels(values, min, max) {
    const raw = Array.isArray(values) ? values : (values == null ? [] : [values]);
    return [...new Set(raw
        .map(Number)
        .filter((value) => Number.isInteger(value) && value >= min && value <= max))]
        .sort((a, b) => a - b);
}

/**
 * 单臂分拣器选型（生成器只生成单臂）。
 *
 * 在允许等级内选最低够用等级；都不够时按既有语义自动升到 2014 集装级，
 * 并标记 escalated（即使 4 不在允许集合里——这是“单臂不足”的例外）。
 * @param {number} rate 需求件/min
 * @param {number} distance 跨度 1..3
 * @param {number|number[]} preferred 旧调用方传上限数字；生成器传允许等级数组
 * @returns {{level:number, escalated:boolean, overCapacity:boolean, preferredMax:number,
 *            capacity:number, required:number}}
 */
export function planSingleInserterArm(rate, distance, preferred = 4) {
    const allowed = Array.isArray(preferred)
        ? normalizeAllowedLevels(preferred, 1, 4)
        : Array.from({length: Math.max(1, Math.min(4, Number(preferred) || 1))}, (_, i) => i + 1);
    const max = allowed.length ? allowed[allowed.length - 1] : 4;
    if (allowed.length === 0) allowed.push(4); // 防御：空集合按集装级兜底，调用方应先报错
    if (!(rate > 1e-9)) {
        return {level: 0, escalated: false, overCapacity: false, preferredMax: max, capacity: 0, required: rate || 0};
    }
    for (const level of allowed) {
        const capacity = inserterCapacityPerMinute(level, distance);
        if (capacity + 1e-9 >= rate) {
            return {level, escalated: false, overCapacity: false, preferredMax: max, capacity, required: rate};
        }
    }
    const capacity = inserterCapacityPerMinute(4, distance);
    return {
        level: 4,
        escalated: true,
        overCapacity: capacity + 1e-9 < rate,
        preferredMax: max,
        capacity,
        required: rate,
    };
}

/**
 * 机器 yaw 镜像后，按物理 X 偏移取分拣器槽位。
 * slots 前 3 个是输入侧、后 3 个是输出侧（按原朝向的物理顺序）。
 * @param {number[]} slots ROW_GEOMETRY[...].slots
 * @param {'input'|'output'} group
 * @param {-1|0|1} offset 机器中心到臂端的物理 X 偏移
 * @param {boolean} mirrored 机器是否 yaw+180
 */
export function inserterSlotForOffset(slots, group, offset, mirrored) {
    const base = group === 'output' ? 3 : 0;
    let index = offset + 1;
    if (mirrored) index = 2 - index;
    return slots[base + index] ?? slots[base] ?? slots[0];
}

// ---- 传送带方向编码（primitives.go：Yaw = (direction−1)×90°）----
export const BELT_DIR = {PLUS_Y: 1, PLUS_X: 2, MINUS_Y: 3, MINUS_X: 4};
export function beltYaw(direction) {
    return (direction - 1) * 90;
}

// ---- 建筑互连槽位默认值（primitives.go make 默认）----
export const DEFAULT_SLOTS = {
    outputToSlot: 1,   // 带→带 / 带→机器出货槽
    inputToSlot: 1,    // 机器进料默认槽
    inserterInputFromSlot: -1,  // 分拣器从带取货（带无槽概念，-1）
    inserterOutputToSlot: -1,   // 分拣器放入带（-1）
};

// ---- 带物品标记信号（parameters[1]）----
// 外部输入带端（source stub）在物品标记上写 999900 信号标识，便于游戏内/外部工具
// 辨识“这里接外部供料”。本项目分析器 v1.1 起不读 parameters[1]，仅供辨识。
export const EXTERNAL_INPUT_SIGNAL = 999900;

/**
 * 从原始配方 JSON 重建设施组（与 game_data.js 的 FactoriesArr 去重逻辑同序），
 * 得到 facilityIndex → 各等级机器 itemId 数组。游戏配方 ID = raw.recipes[i].ID
 * （recipe_data 与 raw.recipes 严格同序，燃料配方追加在后不在此列）。
 * @param {Array} rawRecipes data/<源>.json 的 recipes 数组
 * @returns {{facilityItemIds: Array<number[]>, gameIdOf: number[]}}
 */
export function buildRawRecipeIndex(rawRecipes) {
    const facilityItemIds = [];
    const groupKeys = [];
    const gameIdOf = [];
    for (const recipe of rawRecipes) {
        const factories = recipe.Factories || [];
        const key = factories.join(',');
        let idx = groupKeys.indexOf(key);
        if (idx === -1) {
            idx = groupKeys.length;
            groupKeys.push(key);
            facilityItemIds.push(factories.slice());
        }
        gameIdOf.push(recipe.ID);
    }
    return {facilityItemIds, gameIdOf};
}
