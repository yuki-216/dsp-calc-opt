/**
 * 蓝图分析测试夹具：合成 Document 与常用建筑构造器。
 * 用法：
 *   const ctx = createVanillaAnalysisContext();
 *   const doc = makeDoc([belt(1, {...}), machine(2, {...}), ...]);
 */

import {readFileSync} from 'node:fs';
import {createAnalysisContext} from '../../src/engine/blueprint/analysis/analyze.js';
import {ITEM_MODEL_INDEX} from '../../src/engine/blueprint/preview/catalog.js';

const RAW = JSON.parse(readFileSync(new URL('../../data/Vanilla.json', import.meta.url), 'utf8'));

/** Vanilla 数据构造的分析上下文（全测试共享） */
export function createVanillaAnalysisContext(options) {
    return createAnalysisContext(RAW, options);
}

/** 原始数据快照（需要配方 ID / 物品 ID 时使用） */
export const VANILLA = RAW;

/** 物品 ID（按名称） */
export function itemId(name) {
    const found = RAW.items.find((item) => item.Name === name);
    if (!found) throw new Error(`测试数据缺少物品：${name}`);
    return found.ID;
}

/** 配方 ID（按名称，可限定 Type） */
export function recipeId(name, type) {
    const found = RAW.recipes.find((recipe) => recipe.Name === name && (type === undefined || recipe.Type === type));
    if (!found) throw new Error(`测试数据缺少配方：${name}`);
    return found.ID;
}

function point(x = 0, y = 0, z = 0) {
    return {x, y, z};
}

/** 传送带记录 */
export function belt(index, options = {}) {
    const {
        itemId: beltItem = 2001,
        x = 0, y = 0, z = 0, yaw = 0,
        output = -1, input = -1,
        outputToSlot = 0, inputFromSlot = -1,
        parameters = [],
        areaIndex = 0,
        modelIndex = beltItem - 1966,
    } = options;
    return {
        num: -102, recordLayout: 'v2', index, itemId: beltItem, modelIndex, areaIndex,
        localOffset: point(x, y, z), yaw, tilt: 0, pitch: 0,
        localOffset2: point(x, y, z), yaw2: yaw, tilt2: 0, pitch2: 0,
        outputObjIdx: output, inputObjIdx: input,
        outputToSlot, inputFromSlot, outputFromSlot: 0, inputToSlot: 1,
        outputOffset: 0, inputOffset: 0, recipeId: 0, filterId: 0,
        parameters: [...parameters], content: '',
    };
}

/** 分拣器记录 */
export function inserter(index, options = {}) {
    const {
        level = 1,
        itemId: levelItem,
        from = -1, to = -1,
        distance = 1,
        filterId = 0,
        x = 0, y = 0, z = 0,
        x2 = x, y2 = y, z2 = z,
        areaIndex = 0,
        parameters,
    } = options;
    const insItem = levelItem || 2010 + level;
    return {
        num: -102, recordLayout: 'v2', index, itemId: insItem, modelIndex: ITEM_MODEL_INDEX[insItem] ?? (40 + level), areaIndex,
        localOffset: point(x, y, z), yaw: 0, tilt: 0, pitch: 0,
        localOffset2: point(x2, y2, z2), yaw2: 0, tilt2: 0, pitch2: 0,
        outputObjIdx: to, inputObjIdx: from,
        outputToSlot: -1, inputFromSlot: -1, outputFromSlot: 0, inputToSlot: -1,
        outputOffset: 0, inputOffset: 0, recipeId: 0, filterId,
        parameters: parameters || [distance], content: '',
    };
}

/** 机器记录 */
export function machine(index, options = {}) {
    const {
        itemId: machineItem = 2302,
        recipeId: recipe = 0,
        x = 0, y = 0, z = 0,
        productionMode = 0,
        areaIndex = 0,
        parameters,
    } = options;
    return {
        num: -102, recordLayout: 'v2', index, itemId: machineItem, modelIndex: ITEM_MODEL_INDEX[machineItem] ?? 62, areaIndex,
        localOffset: point(x, y, z), yaw: 0, tilt: 0, pitch: 0,
        localOffset2: point(x, y, z), yaw2: 0, tilt2: 0, pitch2: 0,
        outputObjIdx: -1, inputObjIdx: -1,
        outputToSlot: 0, inputFromSlot: -1, outputFromSlot: 0, inputToSlot: 1,
        outputOffset: 0, inputOffset: 0, recipeId: recipe, filterId: 0,
        parameters: parameters || [productionMode], content: '',
    };
}

/**
 * 物流塔记录；slots 为 [{itemId, role}]，role 1=供应，2=需求。
 */
export function station(index, options = {}) {
    const {
        itemId: stationItem = 2103,
        x = 0, y = 0, z = 0,
        slots = [],
        areaIndex = 0,
    } = options;
    const parameters = new Array(2048).fill(0);
    slots.forEach((slot, slotIndex) => {
        parameters[slotIndex * 6] = slot.itemId || 0;
        parameters[slotIndex * 6 + 1] = slot.role || 0;
    });
    return {
        num: -102, recordLayout: 'v2', index, itemId: stationItem, modelIndex: ITEM_MODEL_INDEX[stationItem] ?? 49, areaIndex,
        localOffset: point(x, y, z), yaw: 0, tilt: 0, pitch: 0,
        localOffset2: point(x, y, z), yaw2: 0, tilt2: 0, pitch2: 0,
        outputObjIdx: -1, inputObjIdx: -1,
        outputToSlot: 0, inputFromSlot: 0, outputFromSlot: 0, inputToSlot: 0,
        outputOffset: 0, inputOffset: 0, recipeId: 0, filterId: 0,
        parameters, content: '',
    };
}

/** 储物仓记录 */
export function storage(index, options = {}) {
    const {x = 0, y = 0, z = 0, itemId: storageItem = 2101, areaIndex = 0} = options;
    return {
        num: -102, recordLayout: 'v2', index, itemId: storageItem, modelIndex: ITEM_MODEL_INDEX[storageItem] ?? 51, areaIndex,
        localOffset: point(x, y, z), yaw: 0, tilt: 0, pitch: 0,
        localOffset2: point(x, y, z), yaw2: 0, tilt2: 0, pitch2: 0,
        outputObjIdx: -1, inputObjIdx: -1,
        outputToSlot: 0, inputFromSlot: 0, outputFromSlot: 0, inputToSlot: 0,
        outputOffset: 0, inputOffset: 0, recipeId: 0, filterId: 0,
        parameters: [], content: '',
    };
}

/** 喷涂机记录（位置与所喷带格重合） */
export function sprayer(index, options = {}) {
    const {x = 0, y = 0, z = 0, areaIndex = 0, inputFromSlot = 15, outputToSlot = 14} = options;
    return {
        num: -102, recordLayout: 'v2', index, itemId: 2313, modelIndex: 120, areaIndex,
        localOffset: point(x, y, z), yaw: 0, tilt: 0, pitch: 0,
        localOffset2: point(x, y, z), yaw2: 0, tilt2: 0, pitch2: 0,
        outputObjIdx: -1, inputObjIdx: -1,
        outputToSlot, inputFromSlot, outputFromSlot: 15, inputToSlot: 14,
        outputOffset: 0, inputOffset: 0, recipeId: 0, filterId: 0,
        parameters: [], content: '',
    };
}

/** 电力感应塔记录（2201） */
export function powerPole(index, options = {}) {
    const {x = 0, y = 0, z = 0, areaIndex = 0} = options;
    return {
        num: -102, recordLayout: 'v2', index, itemId: 2201, modelIndex: 44, areaIndex,
        localOffset: point(x, y, z), yaw: 0, tilt: 0, pitch: 0,
        localOffset2: point(x, y, z), yaw2: 0, tilt2: 0, pitch2: 0,
        outputObjIdx: -1, inputObjIdx: -1,
        outputToSlot: 0, inputFromSlot: 0, outputFromSlot: 0, inputToSlot: 0,
        outputOffset: 0, inputOffset: 0, recipeId: 0, filterId: 0,
        parameters: [], content: '',
    };
}

/** 自动集装机记录 */
export function piler(index, options = {}) {
    const {x = 0, y = 0, z = 0, areaIndex = 0} = options;
    return {
        num: -102, recordLayout: 'v2', index, itemId: 2040, modelIndex: 257, areaIndex,
        localOffset: point(x, y, z), yaw: 0, tilt: 0, pitch: 0,
        localOffset2: point(x, y, z), yaw2: 0, tilt2: 0, pitch2: 0,
        outputObjIdx: -1, inputObjIdx: -1,
        outputToSlot: 0, inputFromSlot: 0, outputFromSlot: 0, inputToSlot: 0,
        outputOffset: 0, inputOffset: 0, recipeId: 0, filterId: 0,
        parameters: [], content: '',
    };
}

/** 构造最小 Document */
export function makeDoc(buildings, areas = null) {
    return {
        envelopeVersion: 1,
        binaryVersion: 2,
        name: '分析测试',
        description: '',
        author: '',
        gameVersion: '0.10.35.29151',
        createdAt: '',
        checksum: '',
        checksumValid: true,
        cursorOffset: {x: 0, y: 0},
        cursorTargetArea: 0,
        dragBoxSize: {x: 10, y: 10},
        primaryAreaIndex: 0,
        areas: areas || [{
            index: 0, parentIndex: -1, tropicAnchor: 0, areaSegments: 200,
            anchorLocalOffsetX: 0, anchorLocalOffsetY: 0, width: 100, height: 100,
        }],
        buildings,
        patch: 1,
        reform: null,
        trailingBytes: 0,
        rawTail: new Uint8Array(0),
        envelopeFields: [],
        originalGzip: new Uint8Array(0),
        summary: {buildingCount: buildings.length, areaCount: 1, itemCounts: {}},
    };
}
