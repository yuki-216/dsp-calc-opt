import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {getViteServer, closeViteServer} from './helpers/vite-game-data.mjs';
import {analyzeBlueprint, createAnalysisContext} from '../src/engine/blueprint/analysis/analyze.js';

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
    // 封面只放最终需求物品，不混入中间产物
    const gearItem = rawData.items.find((item) => item.Name === '齿轮');
    assert.ok(gearItem);
    assert.deepEqual(doc.envelopeFields.slice(2, 7), [String(gearItem.ID), '0', '0', '0', '0']);
    assert.equal(doc.envelopeFields[1], '10');
    // 创建时间写当前本地时间，不再是 1970-01-01（.NET/Unix 纪元）
    const now = new Date();
    const localDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    assert.ok(doc.createdAt.startsWith(localDate), doc.createdAt);
    assert.notEqual(doc.envelopeFields[8], '621355968000000000');
    assert.ok(result.warnings.length === 0);
    assert.ok(result.stats.doubleRows >= 2, '熔炉/制造台行应优先生成双排');
    assert.ok(result.stats.poles > 0, '最终电力阶段应补 2201');
    assert.equal(result.stats.powerOptimal, true, '齿轮 10 的 72 个消费者应在精确搜索范围内');
});

test('端到端:分拣器端点顺序按输入→输出排列，yaw 与端点方向一致', async () => {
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
    const doc = decodeBlueprint(result.blueprint, true);
    const byIndex = new Map(doc.buildings.map((building) => [building.index, building]));
    const isBelt = (building) => building && building.itemId >= 2001 && building.itemId <= 2003;
    const isInserter = (building) => building && building.itemId >= 2011 && building.itemId <= 2014;
    const distance = (point, building) => Math.hypot(
        point.x - building.localOffset.x,
        point.y - building.localOffset.y,
        point.z - building.localOffset.z,
    );
    const yawGap = (value, expected) => {
        const diff = ((((value - expected) % 360) + 360) % 360);
        return Math.min(diff, 360 - diff);
    };
    const inserters = doc.buildings.filter(isInserter);
    assert.ok(inserters.length > 0);
    let southward = 0;
    for (const inserter of inserters) {
        const from = byIndex.get(inserter.inputObjIdx);
        const to = byIndex.get(inserter.outputObjIdx);
        assert.ok(from && to, `分拣器 ${inserter.index} 两端应指向建筑`);
        assert.ok(isBelt(from) !== isBelt(to), `分拣器 ${inserter.index} 应连接带与机器`);
        // localOffset 必须是输入端（机器出料时=机器，带进料时=带），localOffset2 是输出端。
        assert.ok(
            distance(inserter.localOffset, from) <= distance(inserter.localOffset2, from) + 0.05,
            `分拣器 ${inserter.index} localOffset 应在输入侧`,
        );
        assert.ok(
            distance(inserter.localOffset2, to) <= distance(inserter.localOffset, to) + 0.05,
            `分拣器 ${inserter.index} localOffset2 应在输出侧`,
        );
        const expectedYaw = (Math.atan2(
            inserter.localOffset2.x - inserter.localOffset.x,
            inserter.localOffset2.y - inserter.localOffset.y,
        ) * 180) / Math.PI;
        assert.ok(yawGap(inserter.yaw, expectedYaw) < 1,
            `分拣器 ${inserter.index} yaw ${inserter.yaw} 应与端点方向 ${expectedYaw.toFixed(2)}° 一致`);
        assert.ok(yawGap(inserter.yaw2, expectedYaw) < 1,
            `分拣器 ${inserter.index} yaw2 ${inserter.yaw2} 应与端点方向 ${expectedYaw.toFixed(2)}° 一致`);
        if (Math.abs(yawGap(inserter.yaw, 180)) < 1) southward += 1;
    }
    assert.ok(southward > 0, '双排布局应产生朝南的 180° 分拣器');
});

test('端到端:结构矩阵 60/min 金刚石链不被降级成外部接口', async () => {
    const result = await generateBlueprint({
        gameData: get_game_data('Vanilla'),
        schemeData: {item_recipe_choices: {金刚石: 2}, scheme_for_recipe: [], selected_fuel: '无'},
        settings: {
            is_time_unit_minute: true,
            mineralize_list: {钛石: true, 金伯利矿石: true, 有机晶体: true},
        },
        needs: [{id: '结构矩阵', count: 60}],
        sprayCosts: null,
        rawData,
        tier: 1,
        beltLevels: [1],
        inserterLevels: [1, 2, 3, 4],
        safety: 0.85,
        density: {},
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.stats.degraded, 0, '金刚石 link 不应被降级');
    assert.equal(result.stats.links, 3, '钛块/钛晶石/金刚石三条 link 都应保留');
    assert.ok(result.stats.router.astar >= 1, '三条 link 应走 A* 寻路');
    assert.ok(!result.stats.stubs.some((stub) => stub.item === '金刚石'),
        JSON.stringify(result.stats.stubs));

    const doc = decodeBlueprint(result.blueprint, true);
    const report = analyzeBlueprint(doc, createAnalysisContext(rawData));
    assert.equal(report.ok, true, report.message);
    assert.ok(!report.diagnostics.disconnectedItems?.length,
        JSON.stringify(report.diagnostics.disconnectedItems));
    assert.ok(!report.warnings.some((warning) => warning.code === 'AN_W_OUTPUT_UNCONNECTED'));

    // 输出道东端口 = 最东机器出料锚点：反向（西流）道的链头必须落在机器输出口附近，
    // 不允许外接全局东列在机器以东留死带（游戏内实测反馈“金刚石有从东侧来的传送带”）。
    const diamondRecipe = rawData.recipes.find((r) => r.Name === '金刚石（高效）');
    const diamondSmelters = doc.buildings
        .filter((b) => b.itemId === 2302 && b.recipeId === diamondRecipe.ID);
    const smelterEast = Math.max(...diamondSmelters.map((b) => b.localOffset.x)) + 2;
    const diamondId = rawData.items.find((i) => i.Name === '金刚石').ID;
    const diamondHeads = doc.buildings.filter((b) =>
        b.itemId >= 2001 && b.itemId <= 2003 && b.parameters[0] === diamondId);
    assert.ok(diamondHeads.length > 0, '金刚石输出道应有物品标记链头');
    assert.ok(diamondHeads.every((b) => b.localOffset.x <= smelterEast),
        `金刚石道链头应在机器输出口附近（≤${smelterEast}），实际 `
            + JSON.stringify(diamondHeads.map((b) => b.localOffset.x)));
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
    // 需求 600/min：共享物品（如铜块同时供电路板/磁线圈）按物品合并成一条共享道，
    // 主消费者直连、其余消费者用带↔带转送分支；A* 负责绕行/抬高跨带。
    assert.ok((result.stats.doubleRows || 0) + (result.stats.singleRows || 0) >= 3);
    assert.ok(result.stats.poles > 0, '最终电力阶段应补 2201');
    assert.ok(result.stats.router, '应记录 router 统计');
    assert.ok(!result.warnings.some((warning) => warning.includes('GEN_E')),
        JSON.stringify(result.warnings));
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

test('端到端:允许等级数组生效——只允许 Mk.III/集装时全部使用对应物品', async () => {
    const result = await generateBlueprint({
        gameData: get_game_data('Vanilla'),
        schemeData: {item_recipe_choices: {}, scheme_for_recipe: [], selected_fuel: '无'},
        settings: {},
        needs: [{id: '齿轮', count: 10}],
        sprayCosts: null,
        rawData,
        tier: 1,
        beltLevels: [3],
        inserterLevels: [4],
    });
    assert.equal(result.ok, true, result.message);
    const doc = decodeBlueprint(result.blueprint, true);
    const belts = doc.buildings.filter(b => b.itemId >= 2001 && b.itemId <= 2003);
    const inserters = doc.buildings.filter(b => b.itemId >= 2011 && b.itemId <= 2014);
    assert.ok(belts.length > 0);
    assert.ok(belts.every(b => b.itemId === 2003), '只允许 Mk.III 时应全部为 2003');
    assert.ok(inserters.length > 0);
    assert.ok(inserters.every(b => b.itemId === 2014), '只允许集装时应全部为 2014');
    assert.deepEqual(result.stats.beltLevels, [3]);
    assert.deepEqual(result.stats.inserterLevels, [4]);
    assert.equal(result.stats.beltLevelCounts[1], 0);
    assert.equal(result.stats.beltLevelCounts[3], belts.length);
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
