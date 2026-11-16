/**
 * 布局密度技术注册/选择。
 *
 * 挂载的密铺模块（均可选、默认关闭，最终合法性由 nativePreflight 判定）：
 *  - double-row 相向双排（默认启用，历史行为）；
 *  - fractional-pitch 机器行小数节距（density.fractionalPitch）；
 *    后续候选：低亚层接驳带、分拣器端点偏移、折行带（见 docs/密铺技巧与模块清单.md）。
 */

import {doubleRowEligible, planDoubleRow} from './double-row.js';
import {compressRowPitch} from './fractional-pitch.js';

export {doubleRowEligible, planDoubleRow};
export {compressRowPitch, machineRowExtentMeters} from './fractional-pitch.js';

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
 * 为一行选择密度 plan。双排合法时返回双排 plan；否则按模块开关对单排计划
 * 做就地压缩（fractional-pitch），并返回 null（保持单排）。
 * @param {Object} row
 * @param {Object} basePlan
 * @param {Object} context {specs, actualUnits, density, catalog?, getItemId?}
 * @returns {Object|null} 双排 plan；单排时返回 null（basePlan 已可能被就地压缩）
 */
export function selectDensityPlan(row, basePlan, context = {}) {
    if (context.density?.doubleRow !== false) {
        for (const technique of DENSITY_TECHNIQUES) {
            const plan = technique.plan(row, basePlan, context);
            if (plan) return plan;
        }
    }
    if (context.density?.fractionalPitch === true) {
        const compressed = compressRowPitch(basePlan, {
            catalog: context.catalog,
            itemId: context.getItemId?.(row) ?? row.machineItemId,
            modelIndex: context.getModelIndex?.(row) ?? row.machineModelIndex,
        });
        if (compressed) {
            basePlan.spacing = compressed.spacing;
            basePlan.rowSpan = compressed.rowSpan;
            basePlan.laneEnd = compressed.laneEnd;
            basePlan.pitchCompressed = true;
        }
    }
    return null;
}
