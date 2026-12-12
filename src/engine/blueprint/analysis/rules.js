/**
 * 蓝图分析基础规则：物品标记/集装/喷涂/运力/配方速率。
 *
 * 全部为纯函数与常量，不依赖 DOM、计算器状态或具体数据集；游戏数据由调用方注入
 * （rawData.recipes / rawData.items）。口径来源见 CONTEXT.md 与 docs/蓝图分析器.md §2。
 */

// ---- 建筑 itemId ----
export const BELT_ITEM_IDS = [2001, 2002, 2003];
export const INSERTER_ITEM_IDS = [2011, 2012, 2013, 2014];
export const WHITE_INSERTER_ITEM_ID = 2014;
export const SPLITTER_ITEM_ID = 2020;
export const MONITOR_ITEM_ID = 2030;
export const PILER_ITEM_ID = 2040;
export const STORAGE_ITEM_IDS = [2101, 2102, 2106];
export const FOUNDATION_ITEM_ID = 1131;
export const EJECTOR_ITEM_ID = 2311;
export const SILO_ITEM_ID = 2312;

/** 发射器弹射物：电磁弹射器吃太阳帆、垂直发射井吃小型运载火箭 */
export const LAUNCHER_BULLET_ITEM_ID = {2311: 1501, 2312: 1503};

/**
 * 发射器基础发射速率（件/min，未喷涂、满功率）。
 * 反编译口径：EjectorDesc chargeFrame=60/coldFrame=60、SiloDesc 240/240，
 * ItemProto 显示速率 = 3600/(chargeFrame+coldFrame)；语料命名互证（37.5 小火箭 = 5 台×7.5）。
 */
export const LAUNCHER_BASE_RATE = {2311: 3600 / (60 + 60), 2312: 3600 / (240 + 240)};

/** Cargo.accTableMilli（喷涂增产使发射充放电加速的加成表，增产等级 0..10） */
export const LAUNCH_ACC_TABLE_MILLI = [0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.25, 2.5];

export function launcherBulletItemId(itemId) {
    return LAUNCHER_BULLET_ITEM_ID[itemId] || 0;
}

export function launcherBaseRate(itemId) {
    return LAUNCHER_BASE_RATE[itemId] || 0;
}

/** 增产剂等级 → Ability（Mk.I/II/III 为 1/2/4；喷涂机窗口加速% = accTable[Ability]×0.1） */
export const LAUNCH_INC_ABILITY = [0, 1, 2, 4];

export function launchAccMilli(level) {
    const sprayLevel = Math.max(0, Math.min(3, Math.floor(level) || 0));
    return LAUNCH_ACC_TABLE_MILLI[LAUNCH_INC_ABILITY[sprayLevel]];
}

/** 氢 / 重氢物品 ID（分馏塔原料与产物） */
export const HYDROGEN_ITEM_ID = 1120;
export const DEUTERIUM_ITEM_ID = 1121;
/** 分馏塔基础成功概率（配方 115 ResultCounts/ItemCounts） */
export const FRACTIONATOR_BASE_PROB = 0.01;
/** 分馏塔额定 / 待机功率（kW）：WorkEnergyPerTick 12000 → 720 kW，待机 2.5% */
export const FRACTIONATOR_RATED_KW = 720;
export const FRACTIONATOR_IDLE_KW = 18;
/** Cargo.powerTableRatio（原生，反编译核对）：下标为件均 inc 等级 0..10 */
export const FRACTIONATOR_POWER_RATIO = [1, 1.3, 1.7, 2.1, 2.5, 2.9, 3.3, 3.7, 4.1, 4.5, 4.9];

/**
 * 分馏塔稳态速率（满功率、输入缓冲饱和口径）。
 *
 * 原生依据 FractionatorComponent.InternalUpdate/SetPCState（反编译核对）：
 *  - 处理速率 = 60·min(缓冲货载,30)·平均层高 次/min，饱和时 = 1800·layers；
 *  - 成功概率 = 0.01·(1+accTableMilli[件均inc])，件均 inc = 增产剂 Ability
 *    （单次喷涂恒等，整数截断在混合覆盖时由格状态的最低喷涂等级近似）；
 *  - 耗电倍率 = (1.5·layers−0.5)·powerTableRatio[件均inc]（饱和缓冲时）；
 *  - loopClosed 为净流量口径（输入 = 产出 = R·p，回流内部抵消），供单机估算；
 *    蓝图分析恒用毛流量（loopClosed=false），塔环循环由求解迭代闭合。
 *
 * @param {{layers?: number, sprayLevel?: number, loopClosed?: boolean}} options
 */
export function fractionatorSteadyRates({layers = 1, sprayLevel = 0, loopClosed = false} = {}) {
    const safeLayers = Math.min(MAX_STACK_LAYERS, Math.max(1, Math.round(layers) || 1));
    const level = Math.max(0, Math.min(3, Math.floor(sprayLevel) || 0));
    const ability = LAUNCH_INC_ABILITY[level];
    const prob = FRACTIONATOR_BASE_PROB * (level > 0 ? 1 + LAUNCH_ACC_TABLE_MILLI[ability] : 1);
    const throughput = 1800 * safeLayers;
    return {
        layers: safeLayers,
        sprayLevel: level,
        ability,
        prob,
        throughputPerMinute: throughput,
        deuteriumPerMinute: throughput * prob,
        returnedPerMinute: loopClosed ? 0 : throughput * (1 - prob),
        inputPerMinute: loopClosed ? throughput * prob : throughput,
        powerKwFull: FRACTIONATOR_RATED_KW * (1.5 * safeLayers - 0.5) * FRACTIONATOR_POWER_RATIO[ability],
    };
}
export const STATION_ITEM_IDS = [2103, 2104];
export const ORBITAL_COLLECTOR_ITEM_ID = 2105;
export const STORAGE_TANK_ITEM_ID = 2106;
export const DISPENSER_ITEM_ID = 2107;
export const POWER_POLE_ITEM_ID = 2201;
export const POWER_ITEM_MIN = 2201;
export const POWER_ITEM_MAX = 2213;
export const SPRAYER_ITEM_ID = 2313;
export const FRACTIONATOR_ITEM_ID = 2314;
export const EXTRACTOR_ITEM_IDS = [2301, 2306, 2307, 2316];
export const LAB_ITEM_IDS = [2901, 2902];
/** 矩阵（糖）物品 ID：6001 电磁矩阵、6002 氢/能量矩阵、6003 引力矩阵、6004 色彩矩阵、6005 奇异矩阵、6006 宇宙矩阵（研究站上传模式的合法输入） */
export const MATRIX_ITEM_IDS = [6001, 6002, 6003, 6004, 6005, 6006];
export const DEFENSE_ITEM_MIN = 3001;
export const DEFENSE_ITEM_MAX = 3010;

/** 增产剂物品 ID（供料带标记 → 等级） */
export const PROLIFERATOR_ITEM_LEVEL = {1141: 1, 1142: 2, 1143: 3};

/**
 * 增产模式的语义值（分析器与选中面板用，与计算器的增产模式值同序；**不是蓝图编码**）。
 *
 * 游戏里制造设备/研究站只有一个布尔量 forceAccMode——制造设备存 `parameters[0] > 0`，
 * 研究站存 `parameters[1] == 1`（`BuildingParameters`）——开关在「额外产出」和「加速生产」
 * 之间切换，没有“未启用”这一档：效果生不生效只看原料有没有被喷涂。见 resolveProductionMode。
 */
export const PRODUCTION_MODE = {SPEED: 1, PRODUCT: 2};

/**
 * 配方能否额外产出：`Proliferator` 位掩码的 bit1（游戏 `RecipeProto.productive`：
 * 配方非 NonProductive 且所有原料都可增产）。只能加速的配方（X射线裂解、重整精炼、
 * 重氢分馏…）即使开关停在「额外产出」，游戏也按加速处理。数据集缺这个字段时按可增产。
 * @param {Object} recipe
 * @returns {boolean}
 */
export function recipeAllowsExtraProduct(recipe) {
    const mask = recipe?.Proliferator;
    return !Number.isInteger(mask) || (mask & 2) !== 0;
}

/**
 * 机器实际使用的增产模式。
 * @param {boolean} forceAccMode 强制加速（制造设备 parameters[0] > 0 / 研究站 parameters[1] == 1）
 * @param {Object} recipe
 * @returns {number} PRODUCTION_MODE.PRODUCT | PRODUCTION_MODE.SPEED
 */
export function resolveProductionMode(forceAccMode, recipe) {
    return !forceAccMode && recipeAllowsExtraProduct(recipe)
        ? PRODUCTION_MODE.PRODUCT
        : PRODUCTION_MODE.SPEED;
}

/**
 * 增产剂效果（game_data.js 同源）：level → {product, speed}
 * 产品模式乘产出；加速模式乘速率（原料与产出同比）。
 */
export const PROLIFERATOR_EFFECTS = [
    null,
    {product: 1.125, speed: 1.25},
    {product: 1.2, speed: 1.5},
    {product: 1.25, speed: 2},
];

/**
 * 每个增产剂可喷涂的货物数，下标为等级（game_data.js「喷涂次数」同源）。
 * 游戏里喷涂机取 `ItemProto.HpMax` 作为喷涂次数，每喷 1 个货物扣 1 次，与堆叠无关。
 *
 * ⚠️ Mk.II / Mk.III 的 `HpMax` 是 **25 / 75**，不是 24 / 60。
 * 首页计算器算出的 24/60 把「增产剂自身被喷涂一次」的额外加成也算进去了
 * （`extraIncCount`），本项目不建模自喷涂。分析与生产口径统一按游戏原始 `HpMax`。
 */
export const PROLIFERATOR_SPRAY_TIMES = [1, 12, 25, 75];

/** 信号格式：AAAABC = 速率4/喷涂1/层数1；BCAAAA = 喷涂1/层数1/速率4 */
export const SIGNAL_FORMAT = {AAAABC: 'AAAABC', BCAAAA: 'BCAAAA'};
export const DEFAULT_SIGNAL_FORMAT = SIGNAL_FORMAT.AAAABC;

/** 传送带证明/层数上限 */
export const MAX_STACK_LAYERS = 4;

/** 错误码（阶段 A 至少这些；其余为分析器内部细分） */
export const ANALYSIS_ERROR = {
    DENSE_MERGE_CANDIDATE: 'AN_E_DENSE_MERGE_CANDIDATE',
    DISPENSER_UNSUPPORTED: 'AN_E_DISPENSER_UNSUPPORTED',
    ITEM_AMBIGUOUS: 'AN_E_ITEM_AMBIGUOUS',
    ITEM_CONFLICT: 'AN_E_ITEM_CONFLICT',
    UNSUPPORTED_FLOW: 'AN_E_UNSUPPORTED_FLOW',
    UNKNOWN_RECIPE: 'AN_E_UNKNOWN_RECIPE',
    UNKNOWN_ITEM: 'AN_E_UNKNOWN_ITEM',
    MIXED_BELT: 'AN_E_MIXED_BELT',
    MULTI_PROLIFERATOR: 'AN_E_MULTI_PROLIFERATOR',
    UNSUPPORTED_BUILDING: 'AN_E_UNSUPPORTED_BUILDING',
    BROKEN_LINK: 'AN_E_BROKEN_LINK',
    MERGE_OVERFLOW: 'AN_E_MERGE_OVERFLOW',
    SLOT_CONFLICT: 'AN_E_SLOT_CONFLICT',
    INVALID_BLUEPRINT: 'AN_E_INVALID_BLUEPRINT',
};

/** 警告码（不中断分析） */
export const ANALYSIS_WARNING = {
    DENSE_UNVERIFIED: 'AN_W_DENSE_UNVERIFIED',
    SPRAYER_NO_BELT: 'AN_W_SPRAYER_NO_BELT',
    SPRAYER_NO_FEED: 'AN_W_SPRAYER_NO_FEED',
    PILER_NO_BELT: 'AN_W_PILER_NO_BELT',
    FACTORY_MISMATCH: 'AN_W_FACTORY_MISMATCH',
    /** 无配方建筑已按推断配方出产量（recipeId=0，证据唯一命中） */
    RECIPE_INFERRED: 'AN_W_RECIPE_INFERRED',
    /** 物流配送器远程段吞吐未建模（仅本地箱臂/带运力封顶） */
    DISPENSER_UNVERIFIED: 'AN_W_DISPENSER_UNVERIFIED',
    /** 配送器过滤物品与箱体相连带流实际物品不一致 */
    DISPENSER_FILTER_MISMATCH: 'AN_W_DISPENSER_FILTER_MISMATCH',
    INVALID_INSERTER_DISTANCE: 'AN_W_INVALID_INSERTER_DISTANCE',
    UNSORTED_FLOW: 'AN_W_UNSORTED_FLOW',
    STARVED_MACHINE: 'AN_W_STARVED_MACHINE',
    BELT_CAPPED: 'AN_W_BELT_CAPPED',
    MERGE_LAYER_MISMATCH: 'AN_W_MERGE_LAYER_MISMATCH',
    /** 并带上游喷涂状态不一致：混合流按未喷涂计算（不做分数建模） */
    MERGE_SPRAY_MISMATCH: 'AN_W_MERGE_SPRAY_MISMATCH',
    EXTERNAL_SUPPLY: 'AN_W_EXTERNAL_SUPPLY',
    OUTPUT_UNCONNECTED: 'AN_W_OUTPUT_UNCONNECTED',
    SPRAYER_FEED_DEFAULT: 'AN_W_SPRAYER_FEED_DEFAULT',
    /** 研究站上传模式部分原料未喷涂：喷涂增幅按最低等级计（有未喷涂原料时为 0） */
    LAB_PARTIAL_SPRAY: 'AN_W_LAB_PARTIAL_SPRAY',
    UNSUPPORTED_BUILDING: 'AN_W_UNSUPPORTED_BUILDING',
    POWER_UNCOVERED: 'AN_W_POWER_UNCOVERED',
    POWER_COVERAGE_HINT: 'AN_I_POWER_COVERAGE_HINT',
    POWER_MULTI_NETWORK: 'AN_W_POWER_MULTI_NETWORK',
    COLLISION_CONFLICT: 'AN_W_COLLISION_CONFLICT',
    COLLISION_UNVERIFIED: 'AN_W_COLLISION_UNVERIFIED',
    COLLISION_CONSERVATIVE: 'AN_W_COLLISION_CONSERVATIVE',
    /** 带段接近径向爬坡（原生 TooSteep）：垂直建造科技满足该要求，按提示处理 */
    BELT_TOO_STEEP: 'AN_I_BELT_TOO_STEEP',
    /** 物流塔间距不足（游戏 TowerTooClose，与碰撞盒无关的独立规则） */
    STATION_TOO_CLOSE: 'AN_W_STATION_TOO_CLOSE',
    /** 孤立带（未连接任何建筑的单独带格）：不参与物流，按提示处理 */
    ISOLATED_BELT: 'AN_I_ISOLATED_BELT',
    /** 检测到经分馏塔的氢回流环：按循环迭代稳态求解（汇总一条） */
    FRACTIONATOR_LOOP_CLOSED: 'AN_W_FRACTIONATOR_LOOP_CLOSED',
    /** 分馏塔未接未反应氢回流口：稳态停转 */
    FRACTIONATOR_NO_RETURN: 'AN_W_FRACTIONATOR_NO_RETURN',
};

/** 携带错误码的分析错误；analyze 捕获后转为 ok:false 报告 */
export class AnalysisError extends Error {
    /**
     * @param {string} code
     * @param {string} message
     * @param {Object} [details]
     */
    constructor(code, message, details = {}) {
        super(`${code}: ${message}`);
        this.name = 'AnalysisError';
        this.code = code;
        this.details = details;
    }
}

/**
 * 建筑分类（只看 itemId；机器/其它由 graph.js 结合 recipeId 与连接再判定）
 * @param {number} itemId
 * @returns {'belt'|'inserter'|'piler'|'splitter'|'monitor'|'sprayer'|'station'|'storage'|'orbital-collector'|'storage-tank'|'dispenser'|'power'|'extractor'|'fractionator'|'lab'|'defense'|'foundation'|'launcher'|'unknown'}
 */
export function buildingCategory(itemId) {
    if (BELT_ITEM_IDS.includes(itemId)) return 'belt';
    if (INSERTER_ITEM_IDS.includes(itemId)) return 'inserter';
    if (itemId === PILER_ITEM_ID) return 'piler';
    if (itemId === SPLITTER_ITEM_ID) return 'splitter';
    if (itemId === MONITOR_ITEM_ID) return 'monitor';
    if (itemId === SPRAYER_ITEM_ID) return 'sprayer';
    if (STATION_ITEM_IDS.includes(itemId)) return 'station';
    if (STORAGE_ITEM_IDS.includes(itemId)) return 'storage';
    if (itemId === ORBITAL_COLLECTOR_ITEM_ID) return 'orbital-collector';
    if (itemId === STORAGE_TANK_ITEM_ID) return 'storage-tank';
    if (itemId === DISPENSER_ITEM_ID) return 'dispenser';
    if (itemId >= POWER_ITEM_MIN && itemId <= POWER_ITEM_MAX) return 'power';
    if (EXTRACTOR_ITEM_IDS.includes(itemId)) return 'extractor';
    if (itemId === FRACTIONATOR_ITEM_ID) return 'fractionator';
    if (LAB_ITEM_IDS.includes(itemId)) return 'lab';
    if (itemId >= DEFENSE_ITEM_MIN && itemId <= DEFENSE_ITEM_MAX) return 'defense';
    if (itemId === EJECTOR_ITEM_ID || itemId === SILO_ITEM_ID) return 'launcher';
    if (itemId === FOUNDATION_ITEM_ID) return 'foundation';
    return 'unknown';
}

/**
 * 传送带等级（2001/2002/2003 → 1/2/3）；非传送带返回 0
 * @param {number} itemId
 * @returns {number}
 */
export function beltLevelOfItem(itemId) {
    const index = BELT_ITEM_IDS.indexOf(itemId);
    return index === -1 ? 0 : index + 1;
}

/**
 * 物理带速（件/min），不含集装层数。
 * @param {number} level 1..3
 * @returns {number}
 */
export function beltPhysicalSpeed(level) {
    if (level === 1) return 360;
    if (level === 2) return 720;
    if (level === 3) return 1800;
    throw new Error(`传送带等级 ${level} 无效，支持 1 到 3`);
}

/**
 * 运输带速 = 物理带速 × 集装层数。
 * @param {number} level 1..3
 * @param {number} layers 1..4
 * @returns {number}
 */
export function beltTransportCapacity(level, layers) {
    const safeLayers = Math.min(MAX_STACK_LAYERS, Math.max(1, Math.round(layers) || 1));
    return beltPhysicalSpeed(level) * safeLayers;
}

/**
 * 信号 C → 集装层数：0 仍为 1 层，超过 4 按 4 层。
 * @param {number} c
 * @returns {number}
 */
export function stackLayersFromSignal(c) {
    const n = Number.isFinite(c) ? Math.trunc(c) : 0;
    if (n <= 0) return 1;
    return Math.min(MAX_STACK_LAYERS, n);
}

/**
 * 信号 B（增产点数）→ 喷涂等级：0 无，1 一级，2..3 二级，4..9 三级。
 * @param {number} b
 * @returns {0|1|2|3}
 */
export function sprayLevelFromPoints(b) {
    const n = Number.isFinite(b) ? Math.trunc(b) : 0;
    if (n <= 0) return 0;
    if (n === 1) return 1;
    if (n <= 3) return 2;
    return 3;
}

/**
 * 解析传送带物品标记/信号（格式工具）。
 *
 * 注意：分析器 v1.1 起不读取 parameters[1]；本函数仅保留用于读取外部工具/测试格式，
 * 不参与静态流、喷涂或层数计算。
 *
 * parameters 语义（原生蓝图常见形式）：
 *   parameters[0] = 物品 ID（0/缺失 = 无物品标记）
 *   parameters[1] = 信号整数（0/缺失 = 无信号）；正数按全局六位格式解析。
 * 不足六位按格式补零；超过六位视为非法信号（hasSignal=false + invalid=true）。
 *
 * @param {number[]} parameters
 * @param {{format?: 'AAAABC'|'BCAAAA'}} [options]
 * @returns {{itemId: number, hasMarker: boolean, hasSignal: boolean, invalid: boolean,
 *            rawSignal: number, digits: string, speed: number|null, speedRaw: number,
 *            sprayPoints: number, sprayLevel: number, stackLayers: number, format: string}}
 */
export function parseBeltSignal(parameters = [], options = {}) {
    const format = options.format === SIGNAL_FORMAT.BCAAAA ? SIGNAL_FORMAT.BCAAAA : DEFAULT_SIGNAL_FORMAT;
    const markerMode = options.markerMode === 'rate' ? 'rate' : 'signal';
    const itemId = Number.isInteger(parameters[0]) && parameters[0] > 0 ? parameters[0] : 0;
    const rawSignal = Number.isInteger(parameters[1]) && parameters[1] > 0 ? parameters[1] : 0;
    const result = {
        itemId,
        hasMarker: itemId > 0,
        hasSignal: false,
        invalid: false,
        rawSignal,
        digits: '',
        speed: null,
        speedRaw: 0,
        sprayPoints: 0,
        sprayLevel: 0,
        stackLayers: 1,
        format,
        markerMode,
    };
    if (rawSignal === 0) return result;

    // 戴森球盒子等工具把 parameters[1] 写成“生成速度（件/min）”，不是六位信号；
    // 此时只取速度，喷涂 B / 层数 C 均按无信号默认处理。
    if (markerMode === 'rate') {
        result.speed = rawSignal;
        result.speedRaw = rawSignal;
        return result;
    }

    const digits = String(rawSignal);
    if (digits.length > 6) {
        result.invalid = true;
        return result;
    }
    const padded = format === SIGNAL_FORMAT.BCAAAA
        ? digits.padEnd(6, '0')
        : digits.padStart(6, '0');
    const at = (index) => Number(padded[index]) || 0;
    const rate = format === SIGNAL_FORMAT.BCAAAA
        ? Number(padded.slice(2)) || 0
        : Number(padded.slice(0, 4)) || 0;
    const b = format === SIGNAL_FORMAT.BCAAAA ? at(0) : at(4);
    const c = format === SIGNAL_FORMAT.BCAAAA ? at(1) : at(5);

    result.hasSignal = true;
    result.digits = padded;
    result.speedRaw = rate;
    // AAAA=0 视为“未给出生成速度”，由消费方按满运力处理；只有正数才是显式速度
    result.speed = rate > 0 ? rate : null;
    result.sprayPoints = b;
    result.sprayLevel = sprayLevelFromPoints(b);
    result.stackLayers = stackLayersFromSignal(c);
    return result;
}

/**
 * 分拣器等级（2011..2014 → 1..4）
 * @param {number} itemId
 * @returns {number}
 */
export function inserterLevelOfItem(itemId) {
    const index = INSERTER_ITEM_IDS.indexOf(itemId);
    return index === -1 ? 0 : index + 1;
}

// 分拣器原型：单程计时 STT（tick）与零科技每周期批量（与 layout/geometry.js 同源）
const INSERTER_STT_TICKS = [null, 20, 10, 5, 3];
const INSERTER_BATCH = [null, 1, 1, 1, 2];

/**
 * 分拣器额定运力（件/min）。
 * 普通分拣器按 level×跨度查几何公式（跨度 1/2/3 → 90/45/30、180/90/60、360/180/120）。
 * 白抓（2014）按“最高科技简化”：4 × 所连传送带物理带速，忽略跨度。
 *
 * @param {number} itemId 2011..2014
 * @param {number} distance 跨度 1..3（白抓忽略）
 * @param {number} [whiteBeltLevel] 白抓所连带级 1..3；缺省按 3
 * @returns {number}
 */
export function inserterCapacity(itemId, distance = 1, whiteBeltLevel = 3) {
    const level = inserterLevelOfItem(itemId);
    if (level === 0) return 0;
    if (level === 4) {
        const beltLevel = whiteBeltLevel >= 1 && whiteBeltLevel <= 3 ? whiteBeltLevel : 3;
        return beltPhysicalSpeed(beltLevel) * 4;
    }
    const span = distance >= 1 && distance <= 3 ? distance : 1;
    const batch = INSERTER_BATCH[level];
    const cycleTicks = 2 * (INSERTER_STT_TICKS[level] * span + batch - 1);
    return (batch * 3600) / cycleTicks;
}

/**
 * 配方满负荷速率（单台机器，speed 为机器 Speed 倍率）。
 * TimeSpend 单位是 tick（60/s）；速率 = 数量 × 3600 / TimeSpend × Speed。
 *
 * @param {{Items?: number[], ItemCounts?: number[], Results?: number[], ResultCounts?: number[], TimeSpend?: number}} recipe
 * @param {number} [machineSpeed]
 * @returns {{craftsPerMinute: number, inputs: Array<{itemId: number, perCraft: number}>,
 *            outputs: Array<{itemId: number, perCraft: number}>}}
 */
export function recipeFullRates(recipe, machineSpeed = 1) {
    const timeSpend = Number(recipe?.TimeSpend);
    const speed = Number.isFinite(machineSpeed) && machineSpeed > 0 ? machineSpeed : 1;
    if (!Number.isFinite(timeSpend) || timeSpend <= 0) {
        throw new AnalysisError(ANALYSIS_ERROR.UNKNOWN_RECIPE, '配方时间无效');
    }
    const craftsPerMinute = (3600 / timeSpend) * speed;
    const inputs = [];
    const outputs = [];
    const items = recipe?.Items || [];
    const itemCounts = recipe?.ItemCounts || [];
    const results = recipe?.Results || [];
    const resultCounts = recipe?.ResultCounts || [];
    for (let i = 0; i < items.length; i += 1) {
        if (items[i] > 0 && itemCounts[i] > 0) {
            inputs.push({itemId: items[i], perCraft: itemCounts[i]});
        }
    }
    for (let i = 0; i < results.length; i += 1) {
        if (results[i] > 0 && resultCounts[i] > 0) {
            outputs.push({itemId: results[i], perCraft: resultCounts[i]});
        }
    }
    return {craftsPerMinute, inputs, outputs};
}

/**
 * 增产倍率；无等级、或不是加速/增产模式时返回 1。
 * @param {number} level 0..3
 * @param {number} mode PRODUCTION_MODE
 * @returns {number}
 */
export function proliferatorMultiplier(level, mode) {
    const effect = PROLIFERATOR_EFFECTS[level];
    if (!effect) return 1;
    if (mode === PRODUCTION_MODE.SPEED) return effect.speed;
    if (mode === PRODUCTION_MODE.PRODUCT) return effect.product;
    return 1;
}

/**
 * 普通分拣器距离参数（parameters[0]）：非法/缺失按 1。
 * @param {number[]} parameters
 * @returns {{distance: number, invalid: boolean}}
 */
export function inserterDistance(parameters = []) {
    const raw = Number(parameters?.[0]);
    if (!Number.isFinite(raw)) return {distance: 1, invalid: false};
    const rounded = Math.round(raw);
    if (rounded < 1 || rounded > 3) return {distance: 1, invalid: true};
    return {distance: rounded, invalid: false};
}
