import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {getViteServer, closeViteServer} from './helpers/vite-game-data.mjs';

const server = await getViteServer();
const {get_game_data} = await server.ssrLoadModule('/src/game_data.js');
const {generateBlueprint} = await server.ssrLoadModule('/src/engine/blueprint/layout/generate.js');
const {decodeBlueprint} = await server.ssrLoadModule('/src/engine/blueprint/codec/index.js');

test.after(async () => {
    await closeViteServer();
});

const rawData = JSON.parse(readFileSync(new URL('../data/Vanilla.json', import.meta.url), 'utf8'));

test('端到端:齿轮×10 → 严格编码通过 + 解码往返 + 设备数一致', async () => {
    const result = await generateBlueprint({
        gameData: get_game_data('Vanilla'),
        schemeData: {item_recipe_choices: {}, scheme_for_recipe: [], selected_fuel: '无'},
        settings: {},
        needs: [{id: '齿轮', count: 10}],
        sprayCosts: null,
        rawData,
        tier: 1,
        beltLv: 1,
        inserterLv: 1,
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.verified, true, 'encodeBlueprint 严格自检必须通过');

    // 解码往返：建筑数与 Area 元数据
    const doc = decodeBlueprint(result.blueprint, true);
    assert.equal(doc.buildings.length, result.stats.buildingCount);
    assert.equal(doc.areas.length, 1);
    assert.equal(doc.areas[0].areaSegments, 200); // 第 1 档
    assert.equal(doc.areas[0].width, result.stats.width);
    assert.equal(doc.areas[0].height, result.stats.height);
    assert.equal(doc.areas[0].parentIndex, -1);
    assert.equal(doc.areas[0].anchorLocalOffsetX, 0);
    assert.equal(doc.areas[0].anchorLocalOffsetY, 0);

    // 设备数与整数化口径一致:齿轮 13.33→ceil 14 台制造台 Mk.I;
    // 排除电力重算后铁块由电弧熔炉冶炼(10 台),铁矿由挖矿机(不入图)
    const machines = doc.buildings.filter(b => b.itemId >= 2302 && b.itemId <= 2319);
    assert.equal(machines.length, 24);
    assert.equal(machines.filter(m => m.itemId === 2303).length, 14, '14 台制造台 Mk.I');
    assert.equal(machines.filter(m => m.itemId === 2302).length, 10, '10 台电弧熔炉');
    // recipeId 为游戏配方 ID（非引擎下标）：制造台→齿轮配方，熔炉→铁块配方
    const gearRaw = rawData.recipes.find(r => r.Name === '齿轮');
    const ironRaw = rawData.recipes.find(r => r.Name === '铁块' && r.Type === 1);
    assert.ok(machines.filter(m => m.itemId === 2303).every(m => m.recipeId === gearRaw.ID),
        `制造台 recipeId 应为 ${gearRaw.ID}`);
    assert.ok(machines.filter(m => m.itemId === 2302).every(m => m.recipeId === ironRaw.ID),
        `熔炉 recipeId 应为 ${ironRaw.ID}`);

    // 传送带/分拣器/电杆齐备,互连闭合（没有指向 -1 的行间链路断点由 stub 承担）
    assert.ok(doc.buildings.some(b => b.itemId >= 2001 && b.itemId <= 2003));
    assert.ok(doc.buildings.some(b => b.itemId >= 2011 && b.itemId <= 2014));
    assert.ok(doc.buildings.some(b => b.itemId === 2201));

    // 记录全部 v2、坐标非负且落在 Area 包围盒内
    assert.ok(doc.buildings.every(b => b.num <= -102));
    assert.ok(doc.buildings.every(b => b.localOffset.x >= 0 && b.localOffset.y >= 0));
    assert.ok(doc.buildings.every(b => b.localOffset.x < doc.areas[0].width && b.localOffset.y < doc.areas[0].height));

    // 描述含粘贴指引与接口说明
    assert.ok(doc.description.includes('建议粘贴'));
    assert.ok(doc.description.includes('第 1 档'));
    assert.ok(doc.description.includes('最小覆盖'));
    assert.ok(result.warnings.length === 0);
    assert.ok(result.stats.doubleRows >= 2, '熔炉/制造台行应优先生成双排');
    assert.ok(result.stats.poles > 0, '最终电力阶段应补 2201');
    assert.equal(result.stats.powerOptimal, true, '齿轮 10 的 72 个消费者应在精确搜索范围内');
});

test('端到端:电路板 10/s(600/min) — 多输入链可生成，source 行双排、link 走廊回退', async () => {
    const result = await generateBlueprint({
        gameData: get_game_data('Vanilla'),
        schemeData: {item_recipe_choices: {}, scheme_for_recipe: [], selected_fuel: '无'},
        settings: {},
        // count 单位=个/秒（settings 未开 is_time_unit_minute）：60/s→铁矿 3600/min
        // 超单带上限，会正确报 GEN_E_BELT_OVERFLOW；用 10/s（电路板 600/min）验证多输入链。
        needs: [{id: '电路板', count: 10}],
        sprayCosts: null,
        rawData,
        tier: 1,
        beltLv: 1,
        inserterLv: 4,
    });
    assert.equal(result.ok, true, result.message);
    // 需求 600/min：双排 link 走廊在该行序下交叉 → 回退链（外部原料双排 → 单排），
    // 回退是设计内的安全网；核心保证是结构合法与产量闭合。
    assert.ok((result.stats.doubleRows || 0) + (result.stats.singleRows || 0) >= 3);
    assert.ok(result.stats.poles > 0, '最终电力阶段应补 2201');
    assert.ok(result.warnings.some(w => w.includes('回退')));
    const doc = decodeBlueprint(result.blueprint, true);
    assert.equal(doc.buildings.length, result.stats.buildingCount);
});

test('端到端:超大需求 → 明确报错（带道溢出或纬带放不下），不静默欠配', async () => {
    const result = await generateBlueprint({
        gameData: get_game_data('Vanilla'),
        schemeData: {item_recipe_choices: {}, scheme_for_recipe: [], selected_fuel: '无'},
        settings: {},
        // 大需求（300/s）→ 铁矿 9000/min 超单带上限：修复单位断裂后先报带道溢出
        needs: [{id: '齿轮', count: 300}],
        sprayCosts: null,
        rawData,
        tier: 3,
        beltLv: 3,
        inserterLv: 4,
    });
    assert.equal(result.ok, false, '超大需求应有明确报错');
    assert.ok(
        result.code === 'GEN_E_BELT_OVERFLOW' || result.code === 'BAND_W_OVERFLOW',
        `实际 ${result.code}: ${result.message}`,
    );
});

test('端到端:发电强制排除——含电力需求也不产生燃料配方行', async () => {
    const result = await generateBlueprint({
        gameData: get_game_data('Vanilla'),
        schemeData: {item_recipe_choices: {}, scheme_for_recipe: [], selected_fuel: '煤'},
        settings: {},
        needs: [{id: '齿轮', count: 10}],
        sprayCosts: null,
        rawData,
        tier: 2,
        beltLv: 1,
        inserterLv: 1,
    });
    assert.equal(result.ok, true, result.message);
    const genBuildings = result.blueprint && ['火力发电厂'];
    const doc = decodeBlueprint(result.blueprint, true);
    assert.ok(!doc.buildings.some(b => b.itemId === 2204), '不应有火力发电厂(2204)');
    // 机器 recipeId 不应包含燃料配方 ID
    const fuelRaw = rawData.recipes.find(r => r.Name === '煤' && r.Type === 2);
    if (fuelRaw) {
        assert.ok(!doc.buildings.some(b => b.recipeId === fuelRaw.ID));
    }
    void genBuildings;
});
