import test from 'node:test';
import assert from 'node:assert/strict';

import {buildMachineRows} from '../src/engine/blueprint/layout/machine-rows.js';

// 最小 gameData：设施组 0 = 制造台三级(2303/2304/2305)，设施组 1 = 熔炉(2302)
function makeGameData() {
    return {
        recipe_data: [
            {原料: {铁块: 1}, 产物: {齿轮: 1}, 设施: 0},
            {原料: {铁矿: 1}, 产物: {铁块: 1}, 设施: 1},
        ],
        factory_data: {
            '0': [{名称: '制造台 Mk.I', 倍率: 0.75}, {名称: '制造台 Mk.II', 倍率: 1.5}, {名称: '制造台 Mk.III', 倍率: 3}],
            '1': [{名称: '电弧熔炉', 倍率: 1}],
        },
    };
}

const RAW_RECIPES = [
    {ID: 5, Factories: [2303, 2304, 2305]},
    {ID: 3, Factories: [2302]},
];

function makeEngineResult({buildingDetails, graphRecipes}) {
    return {
        buildingDetails,
        surplusByproducts: {},
        graph: {recipes: graphRecipes},
    };
}

function graphEntry(recipeIdx, {outputs, inputs, mainItem}) {
    return [String(recipeIdx), {recipeId: String(recipeIdx), outputs, inputs, mainItem, proliferatorInfo: {level: 0, mode: 0}}];
}

test('buildMachineRows:混排拆行——c=10.24 制造台 Mk.I compact → 9×Mk.I + 1×Mk.II 两行,占流比 0.9/0.1', () => {
    const result = makeEngineResult({
        buildingDetails: {齿轮: {factoryName: '制造台 Mk.I', 设备数量: 10.24, 执行次数: 20, 额定功率: 0.54}},
        graphRecipes: new Map([graphEntry(0, {outputs: {齿轮: 1}, inputs: {铁块: 1, 电力: 0.27}, mainItem: '齿轮'})]),
    });
    const {rows, warnings, excluded} = buildMachineRows(result, {
        gameData: makeGameData(),
        schemeData: {scheme_for_recipe: [{'建筑': 0}]},
        settings: {factory_optimize_mode: 'compact'},
        rawRecipes: RAW_RECIPES,
    });
    assert.equal(rows.length, 2);
    assert.deepEqual(warnings, []);
    assert.deepEqual(excluded, []);
    const [r0, r1] = rows;
    assert.equal(r0.machineItemId, 2303);
    assert.equal(r0.count, 9);
    assert.equal(r1.machineItemId, 2304);
    assert.equal(r1.count, 1);
    // 净流 = 单次净量 × 执行次数 × 占流比：齿轮 1×20×0.9=18 / 1×20×0.1=2
    assert.ok(Math.abs(r0.outputs['齿轮'] - 18) < 1e-9);
    assert.ok(Math.abs(r1.outputs['齿轮'] - 2) < 1e-9);
    assert.ok(Math.abs(r0.inputs['铁块'] - 18) < 1e-9);
    // 电力进输入（flow-graph 转电网）
    assert.ok(r0.inputs['电力'] > 0);
    // 游戏 ID 映射：recipe_data[0] ↔ raw.recipes[0].ID=5
    assert.equal(r0.gameRecipeId, 5);
    assert.equal(r0.productionIndex, 0);
    assert.equal(r1.productionIndex, 0); // 同一产线共用 productionIndex
});

test('buildMachineRows:mix 为 null(单等级设备)→ 单行 ceil', () => {
    const result = makeEngineResult({
        buildingDetails: {铁块: {factoryName: '电弧熔炉', 设备数量: 3.2, 执行次数: 3.2, 额定功率: 0.36}},
        graphRecipes: new Map([graphEntry(1, {outputs: {铁块: 1}, inputs: {铁矿: 1, 电力: 0.036}, mainItem: '铁块'})]),
    });
    const {rows} = buildMachineRows(result, {
        gameData: makeGameData(),
        schemeData: {scheme_for_recipe: [{'建筑': 0}]},
        settings: {},
        rawRecipes: RAW_RECIPES,
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].count, 4);
    assert.equal(rows[0].machineItemId, 2302);
    assert.equal(rows[0].gameRecipeId, 3);
});

test('buildMachineRows:排除项——采矿/分馏/萃取站不入图并给出原因', () => {
    const result = makeEngineResult({
        buildingDetails: {
            铁矿: {factoryName: '挖矿机', 设备数量: 5, 执行次数: 5, 额定功率: 0},
            重氢: {factoryName: '分馏塔', 设备数量: 4, 执行次数: 4, 额定功率: 0},
            原油: {factoryName: '原油萃取站', 设备数量: 2, 执行次数: 2, 额定功率: 0},
            齿轮: {factoryName: '制造台 Mk.I', 设备数量: 2, 执行次数: 2, 额定功率: 0.54},
        },
        graphRecipes: new Map([graphEntry(0, {outputs: {齿轮: 1}, inputs: {铁块: 1}, mainItem: '齿轮'})]),
    });
    const {rows, excluded} = buildMachineRows(result, {
        gameData: makeGameData(),
        schemeData: {scheme_for_recipe: []},
        settings: {},
        rawRecipes: RAW_RECIPES,
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].mainItem, '齿轮');
    assert.deepEqual(
        [...new Set(excluded.map(e => e.item))].sort(),
        [...new Set(['原油', '铁矿', '重氢'])].sort(),
    );
    assert.ok(excluded.every(e => e.reason.length > 0));
});

test('buildMachineRows:电力行不进机器行', () => {
    const result = makeEngineResult({
        buildingDetails: {
            电力: {factoryName: '火力发电厂', 设备数量: 2, 执行次数: 0, 额定功率: 2.16},
            齿轮: {factoryName: '制造台 Mk.I', 设备数量: 2, 执行次数: 2, 额定功率: 0.54},
        },
        graphRecipes: new Map([graphEntry(0, {outputs: {齿轮: 1}, inputs: {铁块: 1}, mainItem: '齿轮'})]),
    });
    const {rows} = buildMachineRows(result, {
        gameData: makeGameData(),
        schemeData: {scheme_for_recipe: []},
        settings: {},
        rawRecipes: RAW_RECIPES,
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].mainItem, '齿轮');
});

test('buildMachineRows:多产物配方回链走 displayMain 同规则', () => {
    // 精炼(原油→氢+精炼油)：主物品=精炼油(联产氢多余时 dm=精炼油)
    const graphRecipes = new Map([
        graphEntry(0, {outputs: {精炼油: 2, 氢: 1}, inputs: {原油: 3, 电力: 0.09}, mainItem: '精炼油'}),
    ]);
    const result = makeEngineResult({
        buildingDetails: {精炼油: {factoryName: '原油精炼厂', 设备数量: 2.2, 执行次数: 2.2, 额定功率: 0.96}},
        surplusByproducts: {氢: 2.2},
        graphRecipes,
    });
    const {rows} = buildMachineRows(result, {
        gameData: {
            recipe_data: [{原料: {原油: 3}, 产物: {精炼油: 2, 氢: 1}, 设施: 0}],
            factory_data: {'0': [{名称: '原油精炼厂', 倍率: 1}]},
        },
        schemeData: {scheme_for_recipe: []},
        settings: {},
        rawRecipes: [{ID: 9, Factories: [2308]}],
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].machineItemId, 2308);
    assert.equal(rows[0].kind, 3); // REFINERY
    assert.equal(rows[0].count, 3);
});
