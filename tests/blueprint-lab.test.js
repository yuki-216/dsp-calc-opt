import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {getViteServer, closeViteServer} from './helpers/vite-game-data.mjs';

const server = await getViteServer();
const {get_game_data} = await server.ssrLoadModule('/src/game_data.js');
const {generateBlueprint} = await server.ssrLoadModule('/src/engine/blueprint/layout/generate.js');
const {decodeBlueprint} = await server.ssrLoadModule('/src/engine/blueprint/codec/index.js');
const {analyzeBlueprint, createAnalysisContext} = await server.ssrLoadModule('/src/engine/blueprint/analysis/analyze.js');

test.after(async () => {
    await closeViteServer();
});

const rawData = JSON.parse(readFileSync(new URL('../data/Vanilla.json', import.meta.url), 'utf8'));
const RAW_INPUTS = [
    '铁矿', '铜矿', '硅石', '钛石', '石矿', '煤矿', '原油', '水', '氢', '氘核',
    '可燃冰', '临界光子', '单极磁石', '光栅石', '刺笋结晶', '金伯利矿', '分形硅石',
    '有机晶体', '硫酸', '海水',
];

function options(needs, {mineralize = [], settings = {}, ...rest} = {}) {
    const mineralizeList = {};
    for (const name of [...RAW_INPUTS, ...mineralize]) mineralizeList[name] = true;
    return {
        gameData: get_game_data('Vanilla'),
        schemeData: {item_recipe_choices: {}, scheme_for_recipe: [], selected_fuel: '无'},
        settings: {is_time_unit_minute: true, mineralize_list: mineralizeList, ...settings},
        needs,
        sprayCosts: null,
        rawData,
        tier: 1,
        beltLv: 1,
        inserterLv: 1,
        ...rest,
    };
}

function labsOf(doc) {
    return doc.buildings.filter((building) => building.itemId === 2901 || building.itemId === 2902);
}

function labAnalysis(report) {
    return (report.diagnostics?.machineRates || [])
        .filter((machine) => machine.itemId === 2901 || machine.itemId === 2902);
}

test('研究站：电磁矩阵 60/min → 3 层单栈，底层接带，上层垂直链，分析聚合 3×', async () => {
    const result = await generateBlueprint(options([{id: '电磁矩阵', count: 60}]));
    assert.equal(result.ok, true, result.code ? `${result.code}: ${result.message}` : result.message);
    assert.equal(result.verified, true);
    assert.equal(result.stats.labStacks, 1);
    assert.equal(result.stats.labLayers, 3);
    assert.equal(result.stats.labMaxLayers, 3);
    assert.ok(result.stats.stubs.some((stub) => stub.item === '电磁矩阵' && stub.kind === 'out'));

    const doc = decodeBlueprint(result.blueprint, true);
    const labs = labsOf(doc).sort((a, b) => a.index - b.index);
    assert.equal(labs.length, 3, '3 层研究站建筑');
    assert.deepEqual(labs.map((lab) => lab.localOffset.z), [0, 3, 6]);
    assert.equal(new Set(labs.map((lab) => `${lab.localOffset.x},${lab.localOffset.y}`)).size, 1, '同轴堆叠');
    assert.ok(labs.every((lab) => lab.recipeId === 9));
    assert.ok(labs.every((lab) => lab.parameters[0] === 1), '参数 mode0=1 生产模式');
    assert.equal(labs[0].inputObjIdx, -1, '底层不指向上层');
    assert.equal(labs[1].inputObjIdx, labs[0].index);
    assert.equal(labs[2].inputObjIdx, labs[1].index);
    for (const lab of labs.slice(1)) {
        assert.equal(lab.inputFromSlot, 15);
        assert.equal(lab.inputToSlot, 14);
        assert.equal(lab.outputFromSlot, 15);
        assert.equal(lab.outputToSlot, 14);
    }
    const upperIndexes = new Set(labs.slice(1).map((lab) => lab.index));
    const inserters = doc.buildings.filter((building) => building.itemId >= 2011 && building.itemId <= 2014);
    assert.ok(inserters.length > 0);
    assert.ok(inserters.every((inserter) => !upperIndexes.has(inserter.inputObjIdx)
        && !upperIndexes.has(inserter.outputObjIdx)), '上层研究站不接分拣器');

    const report = analyzeBlueprint(doc, createAnalysisContext(rawData));
    assert.equal(report.ok, true, report.message);
    const labMachines = labAnalysis(report);
    assert.equal(labMachines.length, 1, '整栈聚合为一个虚拟机器');
    assert.equal(labMachines[0].stackSize, 3);
    assert.deepEqual(labMachines[0].stackIndexes, labs.map((lab) => lab.index));
    assert.ok(report.products.some((product) => product.itemId === 6001 && Math.abs(product.rate - 60) < 1e-6));
    assert.ok((doc.description || '').includes('研究站：1 栈 / 3 层'));
});

test('研究站：600/min 双排 → 2 栈×15 层，上下两排各一栈，分析 600/min', async () => {
    const result = await generateBlueprint(options(
        [{id: '电磁矩阵', count: 600}],
        {mineralize: ['电路板', '磁线圈']},
    ));
    assert.equal(result.ok, true, result.code ? `${result.code}: ${result.message}` : result.message);
    assert.equal(result.stats.labStacks, 2);
    assert.equal(result.stats.labLayers, 30);
    assert.equal(result.stats.labMaxLayers, 15);
    assert.ok(result.stats.doubleRows >= 1, '研究站应走双排');

    const doc = decodeBlueprint(result.blueprint, true);
    const labs = labsOf(doc);
    assert.equal(labs.length, 30);
    const positions = [...new Set(labs.map((lab) => `${lab.localOffset.x},${lab.localOffset.y}`))];
    assert.equal(positions.length, 2, '上下两排各一个栈');
    assert.deepEqual([...new Set(labs.map((lab) => lab.localOffset.z))].sort((a, b) => a - b),
        Array.from({length: 15}, (_, index) => index * 3));
    const report = analyzeBlueprint(doc, createAnalysisContext(rawData));
    assert.equal(report.ok, true, report.message);
    const labMachines = labAnalysis(report);
    assert.equal(labMachines.length, 2);
    assert.ok(labMachines.every((machine) => machine.stackSize === 15));
    assert.ok(report.products.some((product) => product.itemId === 6001 && Math.abs(product.rate - 600) < 1e-6));
});

test('研究站：宇宙矩阵 120/min（6 进 1 出）→ 配对共享出口 + 二层跨带，分析 120/min', async () => {
    const result = await generateBlueprint(options(
        [{id: '宇宙矩阵', count: 120}],
        {mineralize: ['电磁矩阵', '能量矩阵', '结构矩阵', '信息矩阵', '引力矩阵', '反物质', '电路板', '磁线圈', '处理器', '量子芯片']},
    ));
    assert.equal(result.ok, true, result.code ? `${result.code}: ${result.message}` : result.message);
    assert.equal(result.verified, true);
    assert.equal(result.stats.labStacks, 2);
    assert.equal(result.stats.labLayers, 30);
    assert.equal(result.stats.stubs.filter((stub) => stub.kind === 'in').length, 6, '6 条输入总线');
    assert.equal(result.stats.stubs.filter((stub) => stub.kind === 'out').length, 1, '每对共用一条出口');

    const doc = decodeBlueprint(result.blueprint, true);
    const labs = labsOf(doc);
    assert.equal(labs.length, 30);
    assert.equal(new Set(labs.map((lab) => lab.localOffset.x)).size, 2, '两栈并排配对');
    assert.ok(labs.every((lab) => lab.localOffset.y === labs[0].localOffset.y));
    const elevated = doc.buildings.filter((building) => building.itemId >= 2001 && building.itemId <= 2003
        && building.localOffset.z > 0);
    assert.ok(elevated.length > 0, '应有 z>0 的二层跨带');
    assert.ok(elevated.some((belt) => belt.localOffset.z === 1), '共享出口应抬到 z=1');
    assert.ok(elevated.some((belt) => belt.localOffset.z > 0 && belt.localOffset.z < 1), '应有 0<z<1 斜坡');

    const report = analyzeBlueprint(doc, createAnalysisContext(rawData));
    assert.equal(report.ok, true, report.message);
    const labMachines = labAnalysis(report);
    assert.equal(labMachines.length, 2);
    assert.ok(labMachines.every((machine) => machine.stackSize === 15));
    assert.ok(report.products.some((product) => product.itemId === 6006 && Math.abs(product.rate - 120) < 1e-6));
});

test('研究站链路输入：电磁矩阵行 link 到宇宙矩阵配对塔，产量守恒', async () => {
    const result = await generateBlueprint(options(
        [{id: '宇宙矩阵', count: 120}],
        {mineralize: ['能量矩阵', '结构矩阵', '信息矩阵', '引力矩阵', '反物质', '电路板', '磁线圈', '处理器', '量子芯片']},
    ));
    assert.equal(result.ok, true, result.code ? `${result.code}: ${result.message}` : result.message);
    assert.equal(result.stats.labStacks, 3, '电磁矩阵 1 栈 + 宇宙矩阵 2 栈');
    assert.equal(result.stats.labLayers, 36, '6 + 15 + 15 层');
    assert.ok(!result.stats.stubs.some((stub) => stub.item === '电磁矩阵'), '电磁矩阵应走行间 link，不成为带端接口');

    const doc = decodeBlueprint(result.blueprint, true);
    const report = analyzeBlueprint(doc, createAnalysisContext(rawData));
    assert.equal(report.ok, true, report.message);
    assert.ok(report.products.some((product) => product.itemId === 6006 && Math.abs(product.rate - 120) < 1e-6));
    assert.ok(report.products.some((product) => product.itemId === 6001
        && product.kind === 'intermediate' && Math.abs(product.rate - 120) < 1e-6));
    const labMachines = labAnalysis(report);
    assert.deepEqual(labMachines.map((machine) => machine.stackSize).sort((a, b) => a - b), [6, 15, 15]);
});

test('研究站配对塔：第 4 档窄带同样可生成（按档内最窄格距抬格后侧口仍可达）', async () => {
    const result = await generateBlueprint(options(
        [{id: '宇宙矩阵', count: 120}],
        {
            mineralize: ['电磁矩阵', '能量矩阵', '结构矩阵', '信息矩阵', '引力矩阵', '反物质', '电路板', '磁线圈', '处理器', '量子芯片'],
            tier: 4,
        },
    ));
    assert.equal(result.ok, true, result.code ? `${result.code}: ${result.message}` : result.message);
    assert.equal(result.stats.labStacks, 2);
    assert.equal(result.stats.tier, 4);
});

test('研究站层数设置：3 层/栈时 600/min 电磁矩阵分成 10 栈', async () => {
    const result = await generateBlueprint(options(
        [{id: '电磁矩阵', count: 600}],
        {mineralize: ['电路板', '磁线圈'], settings: {stack_research_lab: 3}},
    ));
    assert.equal(result.ok, true, result.code ? `${result.code}: ${result.message}` : result.message);
    assert.equal(result.stats.labStacks, 10);
    assert.equal(result.stats.labLayers, 30);
    assert.equal(result.stats.labMaxLayers, 3);
    const doc = decodeBlueprint(result.blueprint, true);
    const report = analyzeBlueprint(doc, createAnalysisContext(rawData));
    assert.equal(report.ok, true, report.message);
    assert.equal(labAnalysis(report).length, 10);
});
