/**
 * 布局密度技术注册/选择。
 *
 * 首版只有“相向双排”，默认启用且不提供 UI 开关；后续密集技巧（低层带、
 * 同侧臂、折行、街道等）作为独立模块从这里挂载，并按用户选项启用。
 */

import {doubleRowEligible, planDoubleRow} from './double-row.js';

export {doubleRowEligible, planDoubleRow};

export const DENSITY_TECHNIQUES = [
    {
        id: 'double-row',
        name: '相向双排',
        mandatory: true,
        plan: planDoubleRow,
        eligible: doubleRowEligible,
    },
];

/**
 * 为一行选择密度 plan。当前只在双排合法时返回双排；否则 null（单排回退）。
 * @param {Object} row
 * @param {Object} basePlan
 * @param {Object} context {specs, actualUnits, density}
 */
export function selectDensityPlan(row, basePlan, context = {}) {
    if (context.density?.doubleRow === false) return null;
    for (const technique of DENSITY_TECHNIQUES) {
        const plan = technique.plan(row, basePlan, context);
        if (plan) return plan;
    }
    return null;
}
