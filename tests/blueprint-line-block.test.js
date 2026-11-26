import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {getViteServer, closeViteServer} from './helpers/vite-game-data.mjs';
import {buildCorridorBlock, corridorBlockDocument} from '../src/engine/blueprint/layout/v3/blocks.js';
import {encodeBlueprint, decodeBlueprint, withItemIcons} from '../src/engine/blueprint/codec/index.js';

const server = await getViteServer();
const {createAnalysisContext} = await server.ssrLoadModule('/src/engine/blueprint/analysis/analyze.js');
const {buildAnalysisGraph} = await server.ssrLoadModule('/src/engine/blueprint/analysis/graph.js');
const {analyzeCollision} = await server.ssrLoadModule('/src/engine/blueprint/analysis/collision/analyze-collision.js');
const {getDefaultColliderCatalog} = await server.ssrLoadModule('/src/engine/blueprint/analysis/collision/catalog.js');

test.after(async () => {
    await closeViteServer();
});

const rawData = JSON.parse(readFileSync(new URL('../data/Vanilla.json', import.meta.url), 'utf8'));
const TITANIUM_CRYSTAL = rawData.items.find((i) => i.Name === '钛晶石').ID;

test('产线块：钛晶石三接口走廊直带（用户骨架参数化）', () => {
    const block = buildCorridorBlock({
        count: 3,
        spacing: 4,
        machineItemId: 2303,
        recipeId: 26,
        inputs: [
            {item: '钛块', rate: 180},
            {item: '有机晶体', rate: 60},
        ],
        output: {item: '钛晶石', rate: 60},
        beltLevel: 1,
        inserterLevels: [1],
        safety: 0.85,
    });
    // 块几何：宽 13（x 1..13）、高 10；接口 = 2 入（东端）+ 1 出（西端）
    assert.equal(block.width, 13);
    assert.equal(block.height, 10);
    assert.deepEqual(block.interfaces.map((i) => [i.kind, i.item, i.x, i.y]), [
        ['in', '钛块', 13, 4],
        ['in', '有机晶体', 13, 5],
        ['out', '钛晶石', 1, 6],
    ]);
    assert.equal(block.inserters.in, 6, '下排每台 2 个输入分拣器');
    assert.equal(block.inserters.out, 3, '上排每台 1 个输出分拣器');

    // 编码 → 严格自解码
    let doc = corridorBlockDocument(block, {name: '钛晶石-三接口产线块'});
    doc = withItemIcons(doc, [TITANIUM_CRYSTAL]);
    const encoded = encodeBlueprint(doc, 1);
    assert.equal(encoded.verified, true, '编码后必须严格自解码');

    const decoded = decodeBlueprint(encoded.blueprint, true);
    const buildings = decoded.buildings;
    // 机器：下排 (4/8/12, 2)、上排 (3/7/11, 8)，全部 yaw 180
    const machines = buildings.filter((b) => b.itemId === 2303);
    assert.equal(machines.length, 6);
    const lower = machines.filter((b) => b.localOffset.y === 2).map((b) => b.localOffset.x).sort((a, b) => a - b);
    const upper = machines.filter((b) => b.localOffset.y === 8).map((b) => b.localOffset.x).sort((a, b) => a - b);
    assert.deepEqual(lower.map((x) => Math.round(x)), [4, 8, 12]);
    assert.deepEqual(upper.map((x) => Math.round(x)), [3, 7, 11], '上排错位一格');
    assert.ok(machines.every((b) => Math.abs(b.yaw - 180) < 1e-6));
    assert.ok(machines.every((b) => b.recipeId === 26));

    // 三条直带：各 13 格、全部向西（yaw 270）、逐格东→西链
    const belts = buildings.filter((b) => b.itemId >= 2001 && b.itemId <= 2003);
    assert.equal(belts.length, 39, '3 条带 × 13 格');
    for (const y of [4, 5, 6]) {
        const lane = belts.filter((b) => b.localOffset.y === y)
            .sort((a, b) => a.localOffset.x - b.localOffset.x);
        assert.equal(lane.length, 13);
        assert.deepEqual(lane.map((b) => Math.round(b.localOffset.x)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
        assert.ok(lane.every((b) => Math.abs(b.yaw - 270) < 1e-6), `y=${y} 应向西流`);
        // 西端无下游、其余指向 x−1
        assert.equal(lane[0].outputObjIdx, -1);
        for (let i = 1; i < lane.length; i += 1) {
            assert.equal(lane[i].outputObjIdx, lane[i - 1].index, '带链应逐格向西');
        }
    }

    // 分拣器：下排输入跨度 1/2、上排输出跨度 1；端点顺序与机器端槽位
    const inserters = buildings.filter((b) => b.itemId >= 2011 && b.itemId <= 2014);
    assert.equal(inserters.length, 9);
    assert.equal(inserters.every((b) => b.itemId === 2011), true, '10~20/min 份额全部 Mk.I');
    const spans = inserters.map((b) => b.parameters[0]).sort();
    assert.deepEqual(spans, [1, 1, 1, 1, 1, 1, 2, 2, 2], '输入带B 跨度 2，其余跨度 1');
    for (const ins of inserters) {
        if (ins.localOffset.y === 5) {
            // 有机晶体输入抓：带端 (x,5) → 机器端 (x,2.875)
            assert.ok(Math.abs(ins.localOffset2.y - 2.875) < 1e-3);
            assert.equal(ins.outputToSlot, 7);
        } else if (ins.localOffset.y === 4) {
            assert.ok(Math.abs(ins.localOffset2.y - 2.875) < 1e-3);
            assert.equal(ins.outputToSlot, 8);
        } else {
            // 上排输出抓：机器端 (x,7.125) → 带端 (x,6)
            assert.ok(Math.abs(ins.localOffset.y - 7.125) < 1e-3, JSON.stringify(ins.localOffset));
            assert.equal(ins.inputFromSlot, 0);
        }
        // yaw 与两端方向一致（整数带格 vs 分数槽位会有 ~10° 的合理偏角）
        const dirYaw = (Math.atan2(ins.localOffset2.x - ins.localOffset.x,
            ins.localOffset2.y - ins.localOffset.y) * 180) / Math.PI;
        const gap = Math.abs((((ins.yaw - dirYaw) % 360) + 360) % 360);
        assert.ok(Math.min(gap, 360 - gap) < 1,
            `分拣器 yaw ${ins.yaw} 应与端点方向 ${dirYaw.toFixed(2)}° 一致`);
    }

    // 离线碰撞（native 口径）：直带+分拣器应无冲突
    const ctx = createAnalysisContext(rawData);
    const graph = buildAnalysisGraph(decoded, ctx);
    const collision = analyzeCollision(graph, {catalog: getDefaultColliderCatalog()});
    assert.equal(collision.ok, true, JSON.stringify(collision.conflicts));

    // 打印样本蓝图串（可直接在游戏内粘贴，与手绘骨架同几何 + 分拣器）
    console.log('SAMPLE_BLUEPRINT=' + encoded.blueprint);
});
