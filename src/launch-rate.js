/**
 * 计算器发射目标口径（与蓝图分析器发射器建模同源，见 docs/蓝图分析器.md §2/§7）：
 * 电磁弹射器吃太阳帆、垂直发射井吃小型运载火箭，基础发射速率 30 / 7.5 件/min
 * （反编译 EjectorDesc chargeFrame=60+coldFrame=60、SiloDesc 240+240，3600/(charge+cold)）；
 * 喷涂加速 = 1 + Cargo.accTableMilli[等级]，等级沿用页面增产剂设置（Q17-a：不单开）。
 */
export const LAUNCH_BULLETS = {
    '太阳帆': {deviceName: '电磁轨道弹射器', baseRatePerMinute: 30},
    '小型运载火箭': {deviceName: '垂直发射井', baseRatePerMinute: 7.5},
};

/** Cargo.accTableMilli（喷涂使发射充放电加速的加成表，增产等级 0..10） */
export const LAUNCH_ACC_TABLE_MILLI = [0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.25, 2.5];

export function launchSprayMultiplier(level) {
    const index = Math.max(0, Math.min(10, Math.floor(Number(level)) || 0));
    return 1 + LAUNCH_ACC_TABLE_MILLI[index];
}

/** 发射速率目标（件/min）所需发射设备台数（进1法） */
export function launchDeviceCount(rate, bulletName, sprayLevel = 0) {
    const spec = LAUNCH_BULLETS[bulletName];
    const value = Number(rate) || 0;
    if (!spec || value <= 0) return 0;
    return Math.ceil(value / (spec.baseRatePerMinute * launchSprayMultiplier(sprayLevel)));
}
