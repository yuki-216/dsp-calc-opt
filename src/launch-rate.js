/**
 * 计算器发射目标口径（与蓝图分析器发射器建模同源，见 docs/蓝图分析器.md §2/§7）：
 * 发射项是添加产物列表中的伪项（太阳帆发射/火箭发射），选中后按发射速率并入对应弹射物需求；
 * 电磁弹射器基础速率 30/min、垂直发射井 7.5/min（反编译 60+60 / 240+240 帧，3600/(charge+cold)）；
 * 喷涂加速 = 1 + Cargo.accTableMilli[等级]，等级沿用弹射物配方方案的增产剂设置（Q17-a：不单开）。
 */
export const LAUNCH_ITEMS = {
    '太阳帆发射': {bulletName: '太阳帆', deviceName: '电磁轨道弹射器', baseRatePerMinute: 30},
    '火箭发射': {bulletName: '小型运载火箭', deviceName: '垂直发射井', baseRatePerMinute: 7.5},
};

/** Cargo.accTableMilli（喷涂使发射充放电加速的加成表，增产等级 0..10） */
export const LAUNCH_ACC_TABLE_MILLI = [0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.25, 2.5];

/** 增产剂等级 → Ability（喷涂机窗口口径：Mk.I/II/III 的 Ability 为 1/2/4，非等级本身） */
export const LAUNCH_INC_ABILITY = [0, 1, 2, 4];

export function launchIncAbility(level) {
    const index = Math.max(0, Math.min(3, Math.floor(Number(level)) || 0));
    return LAUNCH_INC_ABILITY[index];
}

export function launchSprayMultiplier(level) {
    return 1 + LAUNCH_ACC_TABLE_MILLI[launchIncAbility(level)];
}

/** 发射设备理论台数（精确分数，与正常行工厂数显示同口径；进1只用于建筑统计与功率） */
export function launchDeviceCountExact(rate, launchName, sprayLevel = 0) {
    const spec = LAUNCH_ITEMS[launchName];
    const value = Number(rate) || 0;
    if (!spec || value <= 0) return 0;
    return value / (spec.baseRatePerMinute * launchSprayMultiplier(sprayLevel));
}

/** 发射速率目标（件/min）所需发射设备台数（进1法，物理部署口径） */
export function launchDeviceCount(rate, launchName, sprayLevel = 0) {
    const spec = LAUNCH_ITEMS[launchName];
    const value = Number(rate) || 0;
    if (!spec || value <= 0) return 0;
    return Math.ceil(value / (spec.baseRatePerMinute * launchSprayMultiplier(sprayLevel)));
}

/** Cargo.powerTable（喷涂增产使发射器工作功率增加的千分比增量，增产等级 0..10） */
export const LAUNCH_POWER_TABLE = [0, 300, 700, 1100, 1500, 1900, 2300, 2700, 3100, 3500, 3900];

/** 发射器工作功率（MW）：WorkEnergyPerTick=30000（×0.00006 换算），游戏内面板 1.8MW */
export const LAUNCH_WORK_POWER_MW = 1.8;
/** 发射器待机功率（MW）：IdleEnergyPerTick=1000（×0.00006 换算），游戏内面板 60kW */
export const LAUNCH_IDLE_POWER_MW = 0.06;

/**
 * 发射器工作峰值功率（MW）：反编译 SetRequiredEnergy(工作, 1000+powerTable[等级]) 为千分比档位，
 * 实际工作功率 = 工作功率 × 千分比/1000（未喷涂 1.8MW，Mk.III 喷涂 ×2.1 = 3.78MW）。
 */
export function launchPeakPowerMW(sprayLevel = 0) {
    return LAUNCH_WORK_POWER_MW * (1000 + LAUNCH_POWER_TABLE[launchIncAbility(sprayLevel)]) / 1000;
}

/** 发射器平均功率（MW）：待机与工作按利用率插值（利用率 = 实际发射速率 / 台数×单台容量） */
export function launchAveragePowerMW(rate, launchName, sprayLevel = 0) {
    const spec = LAUNCH_ITEMS[launchName];
    const value = Number(rate) || 0;
    if (!spec || value <= 0) return 0;
    const count = launchDeviceCount(value, launchName, sprayLevel);
    if (count <= 0) return 0;
    const capacity = spec.baseRatePerMinute * launchSprayMultiplier(sprayLevel);
    const utilization = Math.min(1, value / (count * capacity));
    return count * (LAUNCH_IDLE_POWER_MW * (1 - utilization) + launchPeakPowerMW(sprayLevel) * utilization);
}

/** 汇总各发射项的耗电与台数（rates/sprayLevels 按发射伪项名键入） */
export function launchPowerSummary(rates, sprayLevels) {
    let totalMW = 0;
    const counts = {};
    for (const [launchName, spec] of Object.entries(LAUNCH_ITEMS)) {
        const rate = Number(rates?.[launchName]) || 0;
        if (!(rate > 0)) continue;
        const level = sprayLevels?.[launchName] || 0;
        counts[spec.deviceName] = launchDeviceCount(rate, launchName, level);
        totalMW += launchAveragePowerMW(rate, launchName, level);
    }
    return {totalMW, counts};
}

/** 把需求字典中的发射伪项并入对应弹射物需求（伪项本身不入引擎），返回新字典。
 * 已矿化（视为原矿）的发射项不展开：视为外部发射供给（与正常行矿化后隐藏、走外部输入同口径）。 */
export function expandLaunchNeeds(needsDict, mineralizedLaunchNames = null) {
    const merged = {...(needsDict || {})};
    for (const [launchName, spec] of Object.entries(LAUNCH_ITEMS)) {
        const rate = Number(merged[launchName]) || 0;
        delete merged[launchName];
        if (rate > 0 && !mineralizedLaunchNames?.has(launchName)) {
            merged[spec.bulletName] = (Number(merged[spec.bulletName]) || 0) + rate;
        }
    }
    return merged;
}
