import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {getViteServer, closeViteServer} from './helpers/vite-game-data.mjs';

const server = await getViteServer();
const {get_game_data} = await server.ssrLoadModule('/src/game_data.js');
const {generateBlueprint} = await server.ssrLoadModule('/src/engine/blueprint/layout/generate.js');
const {decodeBlueprint} = await server.ssrLoadModule('/src/engine/blueprint/codec/index.js');
const pitch = await server.ssrLoadModule('/src/engine/blueprint/layout/density/fractional-pitch.js');
const {ITEM_MODEL_INDEX} = await server.ssrLoadModule('/src/engine/blueprint/preview/catalog.js');
const {getDefaultColliderCatalog} = await server.ssrLoadModule('/src/engine/blueprint/analysis/collision/catalog.js');

test.after(async () => {
    await closeViteServer();
});

const rawData = JSON.parse(readFileSync(new URL('../data/Vanilla.json', import.meta.url), 'utf8'));
const catalog = getDefaultColliderCatalog();
const GRID = 2 * Math.PI / 5;

function generateOptions(needs, density) {
    return {
        gameData: get_game_data('Vanilla'),
        schemeData: {item_recipe_choices: {}, scheme_for_recipe: [], selected_fuel: '无'},
        settings: {},
        needs,
        sprayCosts: null,
        rawData,
        tier: 1,
        beltLv: 1,
        inserterLv: 1,
        density,
    };
}

// ---------------------------------------------------------------------------
// compressRowPitch 纯函数
// ---------------------------------------------------------------------------

test('machineRowExtentMeters：熔炉沿行碰撞宽约 2.31 格', () => {
    const extent = pitch.machineRowExtentMeters(catalog, 2302, ITEM_MODEL_INDEX[2302], 0);
    assert.ok(Number.isFinite(extent));
    assert.ok(Math.abs(extent / GRID - 2.31) < 0.05, `实际 ${extent / GRID}`);
});

test('compressRowPitch：熔炉 3 车道受分拣器约束压到 ~2.53 格', () => {
    const plan = {spacing: 3, size: {along: 3}, geo: {yaw: 0}, count: 10, inLanes: [1, 2, 3], outLanes: [1]};
    const result = pitch.compressRowPitch(plan, {catalog, itemId: 2302, modelIndex: ITEM_MODEL_INDEX[2302]});
    assert.ok(result, '熔炉行应可压缩');
    assert.ok(Math.abs(result.spacing - 2.533) < 0.01, `实际 ${result.spacing}`);
    assert.ok(result.rowSpan < (10 - 1) * 3 + 3, '行跨度应收窄');
    assert.ok(result.laneEnd < (10 - 1) * 3 + 1 + 1, '车道末端应前移');
});

test('compressRowPitch：单车道行按碰撞盒下限压缩（熔炉 ~2.49）', () => {
    const plan = {spacing: 3, size: {along: 3}, geo: {yaw: 0}, count: 10, inLanes: [1], outLanes: []};
    const result = pitch.compressRowPitch(plan, {catalog, itemId: 2302, modelIndex: ITEM_MODEL_INDEX[2302]});
    assert.ok(result);
    assert.ok(Math.abs(result.spacing - 2.489) < 0.02, `实际 ${result.spacing}`);
});

test('compressRowPitch：精炼厂 yaw270 7 → ~5.9 格', () => {
    const plan = {spacing: 7, size: {along: 5}, geo: {yaw: 270}, count: 4, inLanes: [1, 2], outLanes: [1, 2]};
    const result = pitch.compressRowPitch(plan, {catalog, itemId: 2308, modelIndex: ITEM_MODEL_INDEX[2308]});
    assert.ok(result);
    assert.ok(Math.abs(result.spacing - 5.905) < 0.02, `实际 ${result.spacing}`);
});

test('compressRowPitch：无碰撞数据 / 无收益时返回 null', () => {
    const plan = {spacing: 3, size: {along: 3}, geo: {yaw: 0}, count: 10, inLanes: [1], outLanes: []};
    assert.equal(pitch.compressRowPitch(plan, {catalog: null, itemId: 2302, modelIndex: 62}), null);
    // 已达下限：spacing 2.05 再压无 0.25 格收益
    const tight = {spacing: 2.1, size: {along: 3}, geo: {yaw: 0}, count: 10, inLanes: [1], outLanes: []};
    assert.equal(pitch.compressRowPitch(tight, {catalog, itemId: 2302, modelIndex: ITEM_MODEL_INDEX[2302]}), null);
});

// ---------------------------------------------------------------------------
// 端到端：模块开/关
// ---------------------------------------------------------------------------

test('端到端：fractionalPitch 生成分数坐标机器且预检/编码通过，宽度不增', async () => {
    // 齿轮行默认走双排（双排不压缩）——关双排让机器行保持单排，节距压缩才生效。
    // 压缩后的行必须按实际粘贴纬度判定碰撞；未勾选档内最窄口径时高纬会碰撞，
    // 生成器会整体回退标准节距（另有用例覆盖），这里同时开启 anchorBasis 验证模块本身。
    const base = await generateBlueprint(generateOptions([{id: '齿轮', count: 10}], {doubleRow: false}));
    assert.equal(base.ok, true, base.message);
    const compressed = await generateBlueprint(
        generateOptions([{id: '齿轮', count: 10}], {doubleRow: false, fractionalPitch: true, anchorBasis: true}));
    assert.equal(compressed.ok, true, compressed.message);

    const doc = decodeBlueprint(compressed.blueprint, true);
    const machines = doc.buildings.filter((b) => b.itemId >= 2302 && b.itemId <= 2319);
    assert.equal(machines.length, 24);
    const fractional = machines.filter((b) => Math.abs(b.localOffset.x - Math.round(b.localOffset.x)) > 1e-3);
    assert.ok(fractional.length > 0, '应有分数 x 坐标的机器');
    // 分数坐标经过 float32 编码往返后仍与带格/分拣器端点自洽（编码自检已保证）
    assert.equal(compressed.verified, true);
    assert.ok(compressed.stats.width < base.stats.width, `压缩后宽度 ${compressed.stats.width} 应 < 基线 ${base.stats.width}`);
    assert.ok(compressed.stats.pitchCompressedRows > 0, 'stats 应记录压缩行数');
    const decodedDescription = doc.description || '';
    assert.ok(decodedDescription.includes('小数节距'), decodedDescription);

    // 默认（模块关）不产生分数坐标
    const baseDoc = decodeBlueprint(base.blueprint, true);
    const baseMachines = baseDoc.buildings.filter((b) => b.itemId >= 2302 && b.itemId <= 2319);
    assert.ok(baseMachines.every((b) => Number.isInteger(b.localOffset.x)));
});

test('端到端：anchorBasis 按推荐基准生成——描述含基准纬度、预检按该口径', async () => {
    const result = await generateBlueprint(
        generateOptions([{id: '齿轮', count: 10}], {anchorBasis: true}));
    assert.equal(result.ok, true, result.message);
    assert.equal(result.verified, true);
    const doc = decodeBlueprint(result.blueprint, true);
    assert.ok((doc.description || '').includes('推荐基准'), doc.description);
    assert.equal(result.stats.densityModules?.anchorBasis, true);
    assert.ok(result.stats.poles > 0);
    // 第 1 档跨赤道带推荐行≈赤道，格距与保守口径相同；电杆不少于保守口径
    const base = await generateBlueprint(generateOptions([{id: '齿轮', count: 10}], {}));
    assert.ok(result.stats.poles >= base.stats.poles,
        `基准口径电杆 ${result.stats.poles} 应 ≥ 保守口径 ${base.stats.poles}`);
});

test('端到端：两模块同时开启仍可通过（互不冲突：双排行不压缩）', async () => {
    const result = await generateBlueprint(
        generateOptions([{id: '齿轮', count: 10}], {fractionalPitch: true, anchorBasis: true}));
    assert.equal(result.ok, true, result.message);
    assert.equal(result.verified, true);
});

test('端到端：未勾选时碰撞按档内最窄口径——压缩行回退标准布局并提示', async () => {
    // 第 1 档跨赤道带含高纬行；压缩行在档内最窄东西格距下会碰撞，
    // 因此默认（可整档任意粘贴）必须回退标准节距，而不是按赤道格距放行。
    const result = await generateBlueprint(
        generateOptions([{id: '齿轮', count: 10}], {doubleRow: false, fractionalPitch: true}));
    assert.equal(result.ok, true, result.message);
    assert.equal(result.stats.pitchCompressedRows, 0);
    assert.ok(result.warnings.some((warning) => warning.includes('密铺模块未通过预检')),
        JSON.stringify(result.warnings));
});
