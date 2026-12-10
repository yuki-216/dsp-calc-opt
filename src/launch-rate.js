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

export function launchSprayMultiplier(level) {
    const index = Math.max(0, Math.min(10, Math.floor(Number(level)) || 0));
    return 1 + LAUNCH_ACC_TABLE_MILLI[index];
}

/** 发射速率目标（件/min）所需发射设备台数（进1法） */
export function launchDeviceCount(rate, launchName, sprayLevel = 0) {
    const spec = LAUNCH_ITEMS[launchName];
    const value = Number(rate) || 0;
    if (!spec || value <= 0) return 0;
    return Math.ceil(value / (spec.baseRatePerMinute * launchSprayMultiplier(sprayLevel)));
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
