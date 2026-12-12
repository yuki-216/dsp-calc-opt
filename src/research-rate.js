/**
 * 计算器研究上传口径（与蓝图分析器上传模式同源，见 docs/蓝图分析器.md §5）：
 * 六糖上传是独立于糖生产需求的伪项目标（仿发射行）：`电磁矩阵上传` 等伪需求的速率即目标 hash/min
 * （每 hash 同步消耗各需求色矩阵、点数 1/色抽象），伪需求按速率并入对应糖需求。
 * 基准速率推导（游戏源码 LabComponent.InternalUpdateResearch）：每 tick（60/s）hashBytes 累加
 * power×10000×research_speed，除以 10000 得 hash/tick；默认 techSpeed=1（ABN_FreeModeConfig
 * 校验值）满电时 1 hash/tick ⇒ 60 hash/min/台、每色消耗 60 件/min/台（点数 1/色时）。
 * 增产剂效果：喷涂矩阵在游戏里按额外产出计额外 hash（增幅 Cargo.incTableMilli[等级]，不改变
 * 单次消耗件数）——在"目标 hash 速率"口径下实际消耗 = 目标/(1+增幅)，台数同步减少并抬升工作
 * 功率（1000+powerTable[等级]‰）；增产剂等级沿用研究行自身的方案设置（与普通行同口径）。
 * 设备等级效果：单台等效 hash 速率 ×实验室倍率（矩阵研究站 Speed 1 / 自演化研究站 Speed 3，
 * 与普通行工厂倍率同源）；游戏本体上传速率为全局科技速度，此处按计算器普通行倍率口径抽象。
 * 多色上传同速率同步：同一批研究站同时消耗所有上传糖，物理台数按最大单色速率计（共享池）。
 */
import {LAUNCH_POWER_TABLE, launchIncAbility} from './launch-rate.js';

/** 六色矩阵（糖）物品名，顺序与物品 ID 6001..6006 一致 */
export const RESEARCH_MATRICES = ['电磁矩阵', '能量矩阵', '结构矩阵', '信息矩阵', '引力矩阵', '宇宙矩阵'];

/** 六糖上传伪项（仿发射伪项）：伪项名 -> 糖物品与设备（图标由 ItemIcon 合成：糖图标+研究站角标） */
export const RESEARCH_UPLOAD_ITEMS = {
    '电磁矩阵上传': {matrixName: '电磁矩阵', deviceName: '矩阵研究站'},
    '能量矩阵上传': {matrixName: '能量矩阵', deviceName: '矩阵研究站'},
    '结构矩阵上传': {matrixName: '结构矩阵', deviceName: '矩阵研究站'},
    '信息矩阵上传': {matrixName: '信息矩阵', deviceName: '矩阵研究站'},
    '引力矩阵上传': {matrixName: '引力矩阵', deviceName: '矩阵研究站'},
    '宇宙矩阵上传': {matrixName: '宇宙矩阵', deviceName: '矩阵研究站'},
};

/** Cargo.incTableMilli（额外产出增幅，增产等级 0..10；等级经 Ability 映射后取表，与发射行同口径） */
export const RESEARCH_INC_TABLE_MILLI = [0, 0.125, 0.2, 0.225, 0.25, 0.275, 0.3, 0.325, 0.35, 0.375, 0.4];

/**
 * 实验室功率表（与工厂数据同源）：索引即设备等级（0=矩阵研究站，1=自演化研究站）。
 * 工作/待机能量（×0.00006 折 MW）：2901 为 8000/200、2902 为 32000/800；倍率为物品 Speed。
 */
export const LAB_FACTORY_POWER = [
    {workMW: 0.48, idleMW: 0.012, speed: 1},
    {workMW: 1.92, idleMW: 0.048, speed: 3},
];
/** 单台基础同步速率（hash/min/色，techSpeed=1、点数 1/色、倍率 1 时） */
export const LAB_BASE_RATE_PER_MINUTE = 60;

function labFactory(factoryIndex) {
    return LAB_FACTORY_POWER[Math.max(0, Math.min(LAB_FACTORY_POWER.length - 1, Math.floor(Number(factoryIndex)) || 0))];
}

/** 同步 hash 速率：各上传伪项速率的最大值（同一批研究站同步消耗，台数按最大单色计，见文件头共享池说明） */
export function researchSyncRate(sugarRates) {
    let sync = 0;
    for (const value of Object.values(sugarRates || {})) {
        const rate = Number(value) || 0;
        if (rate > sync) sync = rate;
    }
    return sync;
}

/** 喷涂增幅与功率乘区（单等级，等级经 Ability 映射后查 Cargo 表） */
export function researchSprayEffect(level) {
    const ability = launchIncAbility(level);
    return {
        bonus: RESEARCH_INC_TABLE_MILLI[ability],
        powerMultiplier: (1000 + LAUNCH_POWER_TABLE[ability]) / 1000,
    };
}

/** 单台等效 hash 速率（件/min/色）：基础 60 × 实验室倍率 × (1+喷涂增幅)（增产式额外 hash 折算） */
export function researchPerLabRate(sprayLevel = 0, factoryIndex = 0) {
    return LAB_BASE_RATE_PER_MINUTE * labFactory(factoryIndex).speed * (1 + researchSprayEffect(sprayLevel).bonus);
}

/** 实际矩阵消耗速率（件/min/色）：目标 hash 速率 ÷ (1+增幅)（额外 hash 不消耗额外矩阵） */
export function researchConsumptionRate(hashRate, sprayLevel = 0) {
    const value = Number(hashRate) || 0;
    if (!(value > 0)) return 0;
    return value / (1 + researchSprayEffect(sprayLevel).bonus);
}

/** 研究站理论台数（精确分数，与正常行工厂数显示同口径；进1只用于建筑统计与功率） */
export function researchDeviceCountExact(rate, sprayLevel = 0, factoryIndex = 0) {
    const value = Number(rate) || 0;
    if (!(value > 0)) return 0;
    return value / researchPerLabRate(sprayLevel, factoryIndex);
}

/** 同步速率目标（hash/min）所需研究站台数（进1法，物理部署口径） */
export function researchDeviceCount(rate, sprayLevel = 0, factoryIndex = 0) {
    const value = Number(rate) || 0;
    if (!(value > 0)) return 0;
    return Math.ceil(value / researchPerLabRate(sprayLevel, factoryIndex));
}

/** 研究站平均功率（MW）：待机与工作按利用率插值（利用率 = 实际消耗 ÷ 台数×单台消耗容量） */
export function researchAveragePowerMW(rate, sprayLevel = 0, factoryIndex = 0) {
    const value = Number(rate) || 0;
    if (!(value > 0)) return 0;
    const count = researchDeviceCount(value, sprayLevel, factoryIndex);
    if (count <= 0) return 0;
    const factory = labFactory(factoryIndex);
    const {powerMultiplier} = researchSprayEffect(sprayLevel);
    const utilization = Math.min(1, researchConsumptionRate(value, sprayLevel) / (count * LAB_BASE_RATE_PER_MINUTE * factory.speed));
    return count * (factory.idleMW * (1 - utilization) + factory.workMW * powerMultiplier * utilization);
}

/**
 * 汇总研究上传（sugarRates 按糖名键入，为各上传伪项的速率）：
 * 同步速率取最大单色，台数/耗电按共享池、喷涂增幅与实验室档位计。
 */
export function researchPowerSummary(sugarRates, sprayLevel = 0, factoryIndex = 0) {
    const syncRate = researchSyncRate(sugarRates);
    if (!(syncRate > 0)) {
        return {totalMW: 0, labs: 0, syncRate: 0, bonus: 0, consumptionRate: 0, perLabRate: 0, utilization: 0};
    }
    const labs = researchDeviceCount(syncRate, sprayLevel, factoryIndex);
    const perLabRate = researchPerLabRate(sprayLevel, factoryIndex);
    const consumptionRate = researchConsumptionRate(syncRate, sprayLevel);
    return {
        totalMW: researchAveragePowerMW(syncRate, sprayLevel, factoryIndex),
        labs,
        syncRate,
        bonus: researchSprayEffect(sprayLevel).bonus,
        consumptionRate,
        perLabRate,
        utilization: labs > 0 ? Math.min(1, syncRate / (labs * perLabRate)) : 0,
    };
}

/** 把需求字典中的上传伪项并入对应糖需求（伪项本身不入引擎）：每色需求 = 伪项速率 ÷ (1+增幅)，
 * 即目标 hash 速率下实际消耗的矩阵速率。已矿化（视为原矿）的上传伪项不展开：视为外部上传供给
 * （与发射伪项同口径）。 */
export function expandResearchNeeds(needsDict, mineralizedUploadNames = null, sprayLevel = 0) {
    const merged = {...(needsDict || {})};
    const divisor = 1 + researchSprayEffect(sprayLevel).bonus;
    for (const [uploadName, spec] of Object.entries(RESEARCH_UPLOAD_ITEMS)) {
        const rate = Number(merged[uploadName]) || 0;
        delete merged[uploadName];
        if (rate > 0 && !mineralizedUploadNames?.has(uploadName)) {
            merged[spec.matrixName] = (Number(merged[spec.matrixName]) || 0) + rate / divisor;
        }
    }
    return merged;
}
