/**
 * 分拣器选级（生成器与优化器共用）。
 *
 * 口径：
 *  - 生成器按“满速需求 / 安全线”选最低允许等级；末台残余不在生成阶段处理，
 *    由生成后的分析优化器在设备调换之后定向降级。
 *  - 优化器降级同样使用 safety（容量 ≥ 实际流量 / safety）。
 *  - 缓存只在单次 generateBlueprint / optimizeBlueprint 内创建，不跨请求、不挂 ctx。
 */

import {inserterCapacityPerMinute, normalizeAllowedLevels} from './layout/geometry.js';

export const DEFAULT_SAFETY = 0.85;
export const INSERTER_ITEM_BASE = 2010;

/** 安全线归一化：非法值回退 0.85 */
export function normalizeSafety(value, fallback = DEFAULT_SAFETY) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 && number <= 1 ? number : fallback;
}

/** 等级额定容量（L1–L3 与游戏公式一致；L4 保留生成器几何兜底） */
export function capacityForLevel(level, distance) {
    return inserterCapacityPerMinute(level, distance);
}

/**
 * 在允许等级中选满足 `requiredRate / safety` 的最低等级。
 * @param {{requiredRate:number, distance:number, allowedLevels:number[],
 *          safety?:number}} params
 * @returns {{level:number, capacity:number, required:number}|null}
 */
export function selectLowestFeasibleLevel({requiredRate, distance, allowedLevels, safety = DEFAULT_SAFETY}) {
    const rate = Math.max(0, Number(requiredRate) || 0);
    const required = rate / normalizeSafety(safety);
    const levels = normalizeAllowedLevels(allowedLevels, 1, 4);
    for (const level of levels) {
        const capacity = capacityForLevel(level, distance);
        if (capacity + 1e-9 >= required) return {level, capacity, required};
    }
    return null;
}

/**
 * 生成器单臂选型：满速 + 安全线；允许集合内都不够时按既有语义升到集装（L4）并标记 escalated。
 * 与 geometry.planSingleInserterArm 的区别：多了 safety，required 保留原需求，requiredSafe 是
 * 除安全线后的判定需求。
 */
export function planGeneratorInserterArm(rate, distance, allowedLevels, safety = DEFAULT_SAFETY) {
    const levels = normalizeAllowedLevels(allowedLevels, 1, 4);
    const preferredMax = levels.length ? levels[levels.length - 1] : 4;
    const required = Math.max(0, Number(rate) || 0);
    const requiredSafe = required / normalizeSafety(safety);
    if (!(required > 1e-9)) {
        return {
            level: 0, escalated: false, overCapacity: false, preferredMax,
            capacity: 0, required, requiredSafe: 0,
        };
    }
    const selected = selectLowestFeasibleLevel({
        requiredRate: required,
        distance,
        allowedLevels: levels.length ? levels : [4],
        safety,
    });
    if (selected) {
        return {
            level: selected.level,
            escalated: false,
            overCapacity: false,
            preferredMax,
            capacity: selected.capacity,
            required,
            requiredSafe,
        };
    }
    const capacity = capacityForLevel(4, distance);
    return {
        level: 4,
        escalated: true,
        overCapacity: capacity + 1e-9 < requiredSafe,
        preferredMax,
        capacity,
        required,
        requiredSafe,
    };
}

/** 单次生成/优化运行的选级缓存 */
export function createSizingCache() {
    return new Map();
}

/**
 * 选级缓存键：run/row 身份 + 设备等级 + 方向 + 距离 + 允许集合 + 安全线 + 需求。
 * context 预留堆叠/带相对格数等真实摆放维度，当前生成器暂无对应输入。
 */
export function sizingKey({
    runKey, deviceItemId, direction, distance, allowedLevels, safety, requiredRate, context = '',
}) {
    const levels = normalizeAllowedLevels(allowedLevels, 1, 4).join(',');
    const rate = Number(requiredRate) || 0;
    return [
        'inserter-sizing-v1',
        runKey ?? '',
        deviceItemId ?? '',
        direction ?? '',
        distance ?? '',
        levels,
        normalizeSafety(safety),
        rate.toPrecision(12),
        context,
    ].join('|');
}
