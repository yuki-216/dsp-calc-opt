/**
 * 蓝图封面图标设置：按目标产物写入信封的五个图标槽。
 *
 * 移植自 dyson-sphere-box helper/blueprint/icons.go（MIT, DarkSKL）。
 * 边界：不生成图片、不改建筑数据；物品原型有效性由调用方保证。
 */

import {envelopeFields} from './encode.js';

/** 原生蓝图封面的图标槽数量 */
const ITEM_ICON_SLOTS = 5;

/** 按图标数量选择的原生布局编号；0 表示无图标，不可直接用数量替代布局编号 */
const ITEM_ICON_LAYOUTS = [0, 10, 20, 30, 40, 51];

/**
 * 返回已设置物品封面的文档副本；空列表清空封面。
 * 忽略非正值、保序去重、最多五项；不修改原信封切片。
 * @param {Document} d
 * @param {number[]} itemIds - 展示优先级排序的物品 ID
 * @returns {Document}
 */
export function withItemIcons(d, itemIds) {
    const fields = envelopeFields(d, d.envelopeVersion);
    for (let i = 0; i < ITEM_ICON_SLOTS; i++) {
        fields[2 + i] = '0';
    }
    const seen = new Set();
    let count = 0;
    for (const id of itemIds) {
        if (id <= 0 || seen.has(id)) continue;
        fields[2 + count] = String(id);
        seen.add(id);
        count += 1;
        if (count === ITEM_ICON_SLOTS) break;
    }
    fields[1] = String(ITEM_ICON_LAYOUTS[count]);
    return {...d, envelopeFields: fields};
}
