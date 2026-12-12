import test from 'node:test';
import assert from 'node:assert/strict';
import {createElement} from 'react';

import {analyzeBlueprint} from '../src/engine/blueprint/analysis/analyze.js';
import {
    createVanillaAnalysisContext, itemId, recipeId,
    makeDoc, belt, inserter, machine, sprayer, station,
} from './helpers/blueprint-fixture.js';
import {
    assignRunGraphLayers, assignRunGraphCrossOrder, layoutRunGraph,
} from '../src/blueprint-run-graph-layout.js';
import {buildRunGraph} from '../src/engine/blueprint/analysis/run-graph.js';
import {readFileSync} from 'node:fs';
import {decodeBlueprint, encodeBlueprint} from '../src/engine/blueprint/codec/index.js';
import {getViteServer, closeViteServer} from './helpers/vite-game-data.mjs';

const ctx = createVanillaAnalysisContext();
const IRON_ORE = itemId('铁矿');
const IRON_PLATE = itemId('铁块');
const IRON_RECIPE = recipeId('铁块', 1);
const COPPER_PLATE = itemId('铜块');
const MAGNET_RECIPE = recipeId('磁铁', 1);
const COIL = itemId('磁线圈');
const COIL_RECIPE = recipeId('磁线圈', 4);

function chain(startIndex, length, options = {}) {
    const buildings = [];
    for (let i = 0; i < length; i += 1) {
        const index = startIndex + i;
        buildings.push(belt(index, {
            ...options,
            x: (options.x || 0) + i,
            output: i < length - 1 ? index + 1 : (options.tailOutput ?? -1),
            parameters: i === 0 ? (options.parameters || []) : [],
        }));
    }
    return {buildings, first: startIndex, last: startIndex + length - 1};
}

// ---------------------------------------------------------------------------
// 引擎侧：buildRunGraph 经 analyzeBlueprint 产出
// ---------------------------------------------------------------------------

test('runGraph：按物品种类聚合——外部原料节点 + 产物节点带理论/铭牌/利用率，边为配方关系', () => {
    const buildings = [];
    const input = chain(1, 3, {y: 0, parameters: [IRON_ORE, 0]});
    const output = chain(10, 2, {y: 5});
    buildings.push(
        ...input.buildings, ...output.buildings,
        machine(100, {itemId: 2302, recipeId: IRON_RECIPE}),
        inserter(200, {from: input.last, to: 100}),
        inserter(201, {from: 100, to: output.first}),
    );
    const report = analyzeBlueprint(makeDoc(buildings), ctx);
    assert.equal(report.ok, true, report.message);

    const runGraph = report.diagnostics.runGraph;
    assert.ok(runGraph, '报告应包含 diagnostics.runGraph');
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(runGraph)), 'runGraph 必须可 JSON 序列化');

    const ore = runGraph.nodes.find((node) => node.itemId === IRON_ORE);
    const plate = runGraph.nodes.find((node) => node.itemId === IRON_PLATE);
    assert.ok(ore && plate, `节点应含原料与产物物品：${runGraph.nodes.map((n) => n.itemName)}`);
    assert.equal(ore.id, IRON_ORE);
    assert.equal(ore.itemName, '铁矿');
    assert.equal(ore.external, true);
    assert.equal(ore.producers, 0);
    // 外部节点铭牌 = 无头供料带运力上限（Mk.I 360/min），利用率 = 实供/铭牌
    assert.ok(Math.abs(ore.theoretical - 60) < 0.01, JSON.stringify(ore));
    assert.ok(Math.abs(ore.nameplate - 360) < 0.01, JSON.stringify(ore));
    assert.ok(Math.abs(ore.utilization - 60 / 360) < 1e-9, JSON.stringify(ore));
    assert.equal(ore.supplyBelts.length, 1, JSON.stringify(ore.supplyBelts));
    assert.equal(ore.supplyBelts[0].belt, 1);
    assert.ok(Math.abs(ore.supplyBelts[0].capacity - 360) < 0.01, JSON.stringify(ore.supplyBelts));
    assert.ok(Math.abs(ore.supplyBelts[0].flow - 60) < 0.01, JSON.stringify(ore.supplyBelts));
    assert.ok(Math.abs(ore.consumed - 60) < 0.01, JSON.stringify(ore));
    assert.equal(plate.itemName, '铁块');
    assert.equal(plate.external, false);
    assert.equal(plate.producers, 1);
    assert.ok(Math.abs(plate.theoretical - 60) < 0.01, JSON.stringify(plate));
    assert.ok(Math.abs(plate.nameplate - 60) < 0.01, JSON.stringify(plate));
    assert.ok(Math.abs(plate.utilization - 1) < 1e-9);

    const machineEdges = runGraph.edges.filter((edge) => edge.kind === 'machine');
    assert.equal(machineEdges.length, 1);
    assert.equal(machineEdges[0].from, ore.id);
    assert.equal(machineEdges[0].to, plate.id);
    assert.equal(machineEdges[0].count, 1);
    assert.ok(Math.abs(machineEdges[0].flow - 60) < 0.01, JSON.stringify(machineEdges[0]));
    assert.ok(machineEdges[0].machines.includes(100));
    assert.deepEqual(machineEdges[0].recipes, [IRON_RECIPE]);
});

test('runGraph：同物品多台机器聚合成一张卡（理论与铭牌求和、生产者计数）', () => {
    const inputA = chain(1, 3, {y: 0, parameters: [IRON_ORE, 0]});
    const inputB = chain(10, 3, {y: 1, parameters: [IRON_ORE, 0]});
    const output = chain(20, 2, {y: 5});
    const doc = makeDoc([
        ...inputA.buildings, ...inputB.buildings, ...output.buildings,
        machine(100, {itemId: 2302, recipeId: IRON_RECIPE}),
        machine(101, {itemId: 2302, recipeId: IRON_RECIPE, y: 1}),
        inserter(200, {from: inputA.last, to: 100}),
        inserter(201, {from: 100, to: output.first}),
        inserter(202, {from: inputB.last, to: 101}),
        inserter(203, {from: 101, to: output.first}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);

    const {nodes, edges} = report.diagnostics.runGraph;
    const plates = nodes.filter((node) => node.itemId === IRON_PLATE);
    assert.equal(plates.length, 1, '两台炉的铁块应只有一张卡');
    assert.equal(plates[0].producers, 2);
    assert.ok(Math.abs(plates[0].theoretical - 120) < 0.01, JSON.stringify(plates[0]));
    assert.ok(Math.abs(plates[0].nameplate - 120) < 0.01, JSON.stringify(plates[0]));
    assert.ok(Math.abs(plates[0].utilization - 1) < 1e-9);
    const ores = nodes.filter((node) => node.itemId === IRON_ORE);
    assert.equal(ores.length, 1);
    assert.equal(ores[0].external, true);
    // 两条无头供料带各 360 运力、链首各供 60：卡片聚合，逐带明细在 supplyBelts
    assert.equal(ores[0].supplyBelts.length, 2, JSON.stringify(ores[0].supplyBelts));
    assert.ok(Math.abs(ores[0].nameplate - 720) < 0.01, JSON.stringify(ores[0]));
    for (const sb of ores[0].supplyBelts) {
        assert.ok(Math.abs(sb.capacity - 360) < 0.01 && Math.abs(sb.flow - 60) < 0.01, JSON.stringify(sb));
    }
    const edge = edges.find((entry) => entry.from === IRON_ORE && entry.to === IRON_PLATE);
    assert.ok(edge, JSON.stringify(edges));
    assert.equal(edge.count, 2);
    assert.ok(Math.abs(edge.flow - 120) < 0.01, JSON.stringify(edge));
    assert.deepEqual(edge.machines, [100, 101]);
    assert.deepEqual(edge.recipes, [IRON_RECIPE]);
});

test('runGraph：内部产出不足时外部补差单列卡片，边流量按内/外拆分', () => {
    // 熔炉直行产铁块 60/min，两台齿轮机共需 90：物流塔只补 30。
    // 图上应有铁块生产卡（理论 60）+ 铁块@external 补差卡（实供 30、
    // 铭牌 = 塔出带运力 360×4 层 = 1440），两条边流量分别为 60 / 30，
    // 不能把塔补差记在内部生产边上（旧口径边显 90）。
    const GEAR = itemId('齿轮');
    const GEAR_RECIPE = recipeId('齿轮', 4);
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, parameters: [IRON_ORE, 0]}),
        inserter(2, {from: 1, to: 100, x: 1, y: 0, x2: 2, y2: 0}),
        machine(100, {x: 2, y: 0, itemId: 2302, recipeId: IRON_RECIPE}),
        inserter(3, {from: 100, to: 4, x: 2, y: 0, x2: 3, y2: 0}),
        belt(4, {x: 3, y: 0, parameters: [IRON_PLATE, 0], output: 5, outputToSlot: 1}),
        belt(6, {x: 3, y: 1, parameters: [IRON_PLATE, 0], input: 50, output: 5, outputToSlot: 2}),
        belt(5, {x: 4, y: 0}),
        inserter(7, {from: 5, to: 101, x: 4, y: 0, x2: 5, y2: 0}),
        inserter(8, {from: 5, to: 102, x: 4, y: 0, x2: 6, y2: 0}),
        machine(101, {x: 5, y: 0, itemId: 2303, recipeId: GEAR_RECIPE}),
        machine(102, {x: 6, y: 0, itemId: 2303, recipeId: GEAR_RECIPE}),
        belt(71, {x: 5, y: 1, parameters: [GEAR, 0]}),
        belt(72, {x: 6, y: 1, parameters: [GEAR, 0]}),
        inserter(401, {from: 101, to: 71, x: 5, y: 0, x2: 5, y2: 1}),
        inserter(402, {from: 102, to: 72, x: 6, y: 0, x2: 6, y2: 1}),
        station(50, {x: 3, y: 3, slots: [{itemId: IRON_PLATE, role: 1}]}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    const {nodes, edges} = report.diagnostics.runGraph;

    const plate = nodes.find((node) => node.id === IRON_PLATE);
    assert.ok(plate && plate.external === false, JSON.stringify(nodes));
    assert.ok(Math.abs(plate.theoretical - 60) < 0.01, JSON.stringify(plate));
    assert.ok(Math.abs(plate.nameplate - 60) < 0.01, JSON.stringify(plate));
    assert.ok(Math.abs(plate.consumed - 90) < 0.01, JSON.stringify(plate));

    const ext = nodes.find((node) => node.id === `${IRON_PLATE}@external`);
    assert.ok(ext, JSON.stringify(nodes.map((n) => n.id)));
    assert.equal(ext.external, true);
    assert.equal(ext.mixedExternal, true);
    assert.ok(Math.abs(ext.theoretical - 30) < 0.01, JSON.stringify(ext));
    assert.ok(Math.abs(ext.consumed - 30) < 0.01, JSON.stringify(ext));
    assert.ok(Math.abs(ext.nameplate - 1440) < 0.01, JSON.stringify(ext));
    // 卡面利用率取最忙供带压力（实供归属量 ÷ 运力）：站带实供 30（链首满额 90 含回压滞留不计）
    assert.ok(Math.abs(ext.utilization - 30 / 1440) < 1e-9, JSON.stringify(ext));
    assert.equal(ext.supplyBelts.length, 1, JSON.stringify(ext.supplyBelts));
    assert.equal(ext.supplyBelts[0].belt, 6);
    assert.ok(Math.abs(ext.supplyBelts[0].flow - 30) < 0.01, JSON.stringify(ext.supplyBelts));

    const gearNode = nodes.find((node) => node.itemId === GEAR);
    const internalEdge = edges.find((edge) => edge.from === IRON_PLATE && edge.to === gearNode.id);
    const externalEdge = edges.find((edge) => edge.from === `${IRON_PLATE}@external` && edge.to === gearNode.id);
    assert.ok(internalEdge && externalEdge, JSON.stringify(edges));
    assert.ok(Math.abs(internalEdge.flow - 60) < 0.01, JSON.stringify(internalEdge));
    assert.ok(Math.abs(externalEdge.flow - 30) < 0.01, JSON.stringify(externalEdge));
});

test('runGraph：无人生产也无人消耗的纯过带物品不进图（不再按带链成卡）', () => {
    const src = chain(1, 3, {y: 0, parameters: [IRON_ORE, 0]});
    const doc = makeDoc([
        ...src.buildings,
        belt(20, {x: 10, y: 5, parameters: [IRON_ORE, 0]}),
        inserter(30, {from: src.last, to: 20}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);

    const runGraph = report.diagnostics.runGraph;
    assert.equal(runGraph.nodes.length, 0, JSON.stringify(runGraph.nodes));
    assert.equal(runGraph.edges.length, 0);
});

test('runGraph：未连接的孤机不产生自环边，节点 id 为物品 id', () => {
    // 机器 A → 机器 B 直连：双方都有一条腿在带上、一条腿直连，machine 边只在带端口之间
    const input = chain(1, 3, {y: 0, parameters: [IRON_ORE, 0]});
    const output = chain(10, 2, {y: 5});
    const doc = makeDoc([
        ...input.buildings, ...output.buildings,
        machine(100, {itemId: 2302, recipeId: IRON_RECIPE}),
        machine(101, {itemId: 2302, recipeId: IRON_RECIPE, x: 8, y: 8}),
        inserter(200, {from: input.last, to: 100}),
        inserter(201, {from: 100, to: output.first}),
        // 101 无任何分拣器连接：孤机不产生边
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    const runGraph = report.diagnostics.runGraph;
    assert.ok(runGraph.nodes.every((node) => Number.isInteger(node.id)));
    assert.ok(runGraph.edges.every((edge) => edge.from !== edge.to));
});

test('runGraph：堆叠研究站按原始建筑数计台数（非聚合台数）', () => {
    const DIAMOND = itemId('金刚石');
    const TITANIUM_CRYSTAL = itemId('钛晶石');
    const MATRIX = itemId('结构矩阵');
    const in1 = chain(1, 3, {x: 8, y: 0, parameters: [DIAMOND, 0]});
    const in2 = chain(10, 3, {x: 8, y: 2, parameters: [TITANIUM_CRYSTAL, 0]});
    const doc = makeDoc([
        ...in1.buildings, ...in2.buildings,
        machine(100, {itemId: 2901, recipeId: 27, x: 10, y: 1, z: 0}),
        {...machine(101, {itemId: 2901, recipeId: 27, x: 10, y: 1, z: 3}), inputObjIdx: 100, inputFromSlot: 15},
        inserter(200, {from: in1.last, to: 100, x: 10, y: 0, x2: 10, y2: 1}),
        inserter(201, {from: in2.last, to: 100, x: 10, y: 2, x2: 10, y2: 1}),
        belt(20, {x: 10, y: 5, output: 21}),
        belt(21, {x: 11, y: 5}),
        inserter(202, {from: 100, to: 20, x: 10, y: 2, x2: 10, y2: 4}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    const node = report.diagnostics.runGraph.nodes.find((n) => n.itemId === MATRIX);
    assert.ok(node, JSON.stringify(report.diagnostics.runGraph.nodes));
    // 两层堆叠 = 两台原始建筑；理论/铭牌仍是整栈聚合量（2 × 7.5 = 15/min）
    assert.equal(node.producers, 2);
    assert.ok(Math.abs(node.theoretical - 15) < 0.01, JSON.stringify(node));
    assert.ok(Math.abs(node.nameplate - 15) < 0.01, JSON.stringify(node));
});

test('runGraph：磁铁直连磁线圈——直连物品与带供物品一样按种类聚合显示', () => {
    const ore = chain(1, 3, {y: 0, parameters: [IRON_ORE, 0]});
    const copper = chain(10, 3, {y: 3, parameters: [COPPER_PLATE, 0]});
    const output = chain(20, 2, {y: 6});
    const doc = makeDoc([
        ...ore.buildings, ...copper.buildings, ...output.buildings,
        machine(100, {itemId: 2302, recipeId: MAGNET_RECIPE}),
        machine(110, {itemId: 2303, recipeId: COIL_RECIPE, y: 6}),
        inserter(200, {from: ore.last, to: 100}),
        inserter(210, {from: copper.last, to: 110}),
        inserter(300, {from: 100, to: 110, distance: 2}),
        inserter(301, {from: 110, to: output.first, filterId: COIL}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    const {nodes, edges} = report.diagnostics.runGraph;
    const nodeName = (id) => nodes.find((node) => node.id === id).itemName;

    // 磁铁按物品种类只有一张卡（直连不单独成卡），理论/铭牌均按炉子聚合
    const magnets = nodes.filter((node) => node.itemName === '磁铁');
    assert.equal(magnets.length, 1, `磁铁应只有一张卡：${nodes.map((n) => n.itemName)}`);
    const magnet = magnets[0];
    assert.equal(magnet.external, false);
    assert.equal(magnet.producers, 1);
    assert.ok(Math.abs(magnet.theoretical - 40) < 0.01, JSON.stringify(magnet));
    assert.ok(Math.abs(magnet.nameplate - 40) < 0.01, JSON.stringify(magnet));
    assert.ok(Math.abs(magnet.utilization - 1) < 1e-9);
    assert.ok(Math.abs(magnet.consumed - 40) < 0.01, JSON.stringify(magnet));

    const machineEdges = edges.filter((edge) => edge.kind === 'machine');
    const intoMagnet = machineEdges.find((edge) => edge.to === magnet.id);
    const outOfMagnet = machineEdges.find((edge) => edge.from === magnet.id);
    assert.ok(intoMagnet && outOfMagnet, JSON.stringify(machineEdges));
    assert.equal(nodeName(intoMagnet.from), '铁矿');
    assert.deepEqual(intoMagnet.machines, [100]);
    assert.deepEqual(intoMagnet.recipes, [MAGNET_RECIPE]);
    assert.ok(Math.abs(intoMagnet.flow - 40) < 0.01, JSON.stringify(intoMagnet));
    assert.equal(nodeName(outOfMagnet.to), '磁线圈');
    assert.deepEqual(outOfMagnet.machines, [110]);
    assert.deepEqual(outOfMagnet.recipes, [COIL_RECIPE]);
    assert.ok(Math.abs(outOfMagnet.flow - 40) < 0.01, JSON.stringify(outOfMagnet));
    // 铜块是外部供料：保留节点，铭牌为供料带运力（Mk.I 360）、利用率按实供算，配方边照常连到磁线圈
    const copperNode = nodes.find((node) => node.itemName === '铜块');
    assert.ok(copperNode, JSON.stringify(nodes));
    assert.equal(copperNode.external, true);
    assert.ok(Math.abs(copperNode.nameplate - 360) < 0.01, JSON.stringify(copperNode));
    // 利用率取最忙带压力（实供归属 20/运力 360；链首满额流量不计回压滞留）
    assert.ok(Math.abs(copperNode.utilization - 20 / 360) < 1e-9, JSON.stringify(copperNode));
    assert.ok(Math.abs(copperNode.consumed - 20) < 0.01, JSON.stringify(copperNode));
    const copperEdge = machineEdges.find((edge) =>
        nodeName(edge.from) === '铜块' && edge.to === outOfMagnet.to);
    assert.ok(copperEdge, JSON.stringify(machineEdges));
    assert.deepEqual(copperEdge.machines, [110]);
});

// ---------------------------------------------------------------------------
// 展示层：SCC 分层 + 重心排序 + 方向变换（纯函数）
// ---------------------------------------------------------------------------

test('layout：链式 run 分层为 0/1/2', () => {
    const nodes = [{id: 1}, {id: 2}, {id: 3}];
    const edges = [{from: 1, to: 2, kind: 'machine'}, {from: 2, to: 3, kind: 'machine'}];
    const {layerOf, cycleGroups} = assignRunGraphLayers(nodes, edges);
    assert.equal(layerOf.get(1), 0);
    assert.equal(layerOf.get(2), 1);
    assert.equal(layerOf.get(3), 2);
    assert.equal(cycleGroups.length, 0);
});

test('layout：下移优化把节点推到后继前一层（跨层边缩短）', () => {
    // S->M、S->A->B->C、M->C：M 按最长路初始在第 1 层，直连 C 让它可下移到第 2 层
    const nodes = [{id: 1}, {id: 2}, {id: 3}, {id: 4}, {id: 5}];
    const edges = [
        {from: 1, to: 2, kind: 'machine'}, {from: 1, to: 3, kind: 'machine'},
        {from: 3, to: 4, kind: 'machine'}, {from: 4, to: 5, kind: 'machine'},
        {from: 2, to: 5, kind: 'machine'},
    ];
    const {layerOf} = assignRunGraphLayers(nodes, edges);
    assert.equal(layerOf.get(1), 0);
    assert.equal(layerOf.get(2), 2);
    assert.equal(layerOf.get(5), 3);
});

test('layout：连续对齐让后继节点对齐到前驱的 cross（不再按层独立居中）', () => {
    const nodes = [{id: 1}, {id: 2}, {id: 3}, {id: 4}, {id: 5}, {id: 6}];
    const edges = [
        {from: 1, to: 3, kind: 'machine'}, {from: 2, to: 4, kind: 'machine'},
        {from: 1, to: 5, kind: 'machine'}, {from: 3, to: 6, kind: 'machine'},
    ];
    const {positions} = layoutRunGraph(nodes, edges, {direction: 'TB'});
    // 6 在第 2 层只有前驱 3，应与 3 同列；旧槽位居中会把 6 放在整层中央
    assert.ok(Math.abs(positions.get(6).x - positions.get(3).x) < 1,
        `6.x=${positions.get(6).x} 3.x=${positions.get(3).x}`);
});

test('layout：firstLayerOrder 指定首层槽位顺序（拖动换位持久化）', () => {
    const nodes = [{id: 1}, {id: 2}, {id: 3}];
    const edges = [
        {from: 1, to: 3, kind: 'machine'}, {from: 2, to: 3, kind: 'machine'},
    ];
    const plain = layoutRunGraph(nodes, edges, {direction: 'TB'});
    const custom = layoutRunGraph(nodes, edges, {direction: 'TB', firstLayerOrder: [2, 1]});
    assert.ok(plain.positions.get(1).x < plain.positions.get(2).x);
    assert.ok(custom.positions.get(2).x < custom.positions.get(1).x);
    assert.deepEqual(custom.firstLayerIds.slice().sort((a, b) => a - b), [1, 2]);
});

test('layout：layerOrders 可指定任意层（非首层）槽位顺序并给出 rankOf/layersByRank', () => {
    const nodes = [{id: 1}, {id: 2}, {id: 3}, {id: 4}];
    const edges = [
        {from: 1, to: 3, kind: 'machine'}, {from: 2, to: 4, kind: 'machine'},
    ];
    const plain = layoutRunGraph(nodes, edges, {direction: 'TB'});
    const custom = layoutRunGraph(nodes, edges, {direction: 'TB', layerOrders: {1: [4, 3]}});
    assert.ok(plain.positions.get(3).x < plain.positions.get(4).x);
    assert.ok(custom.positions.get(4).x < custom.positions.get(3).x);
    assert.equal(custom.rankOf.get(3), 1);
    assert.equal(custom.rankOf.get(1), 0);
    assert.deepEqual(custom.layersByRank[1].slice().sort((a, b) => a - b), [3, 4]);
});

test('runGraph：同物品不同配方拆卡，producerTypes 按设备简称计数（同配方内去等级、同名合并）', () => {
    const items = new Map([
        [9001, {Name: '熔炉'}], [9002, {Name: '制造台 Mk.II'}], [9003, {Name: '制造台 Mk.I'}], [1001, {Name: '铁块'}],
    ]);
    const graph = {machines: new Map([
        [1, {index: 1, itemId: 9001, recipeId: 1, rate: 1, stackIndexes: [1, 2]}],
        [2, {index: 2, itemId: 9002, recipeId: 2, rate: 0.5, stackIndexes: [3]}],
        [3, {index: 3, itemId: 9003, recipeId: 2, rate: 1, stackIndexes: [4]}],
    ])};
    const effects = new Map([
        [1, {fullInputs: new Map(), fullOutputs: new Map([[1001, 60]])}],
        [2, {fullInputs: new Map(), fullOutputs: new Map([[1001, 30]])}],
        [3, {fullInputs: new Map(), fullOutputs: new Map([[1001, 30]])}],
    ]);
    const flow = {produced: new Map([[1001, 165]]), consumed: new Map()};
    const {nodes} = buildRunGraph({graph, flow, items, effects});
    // 配方 1（熔炉）与配方 2（制造台 Mk.I/II 同配方合并）各一张卡，id 为 物品@配方
    const byRecipe = new Map(nodes.filter((n) => n.itemId === 1001).map((n) => [n.recipeId, n]));
    assert.equal(byRecipe.size, 2, JSON.stringify(nodes));
    assert.equal(byRecipe.get(1).id, '1001@1');
    assert.equal(byRecipe.get(1).producers, 2);
    assert.deepEqual(byRecipe.get(1).producerTypes, [
        {itemId: 9001, name: '熔炉', count: 2},
    ]);
    assert.equal(byRecipe.get(2).id, '1001@2');
    assert.equal(byRecipe.get(2).producers, 2);
    assert.deepEqual(byRecipe.get(2).producerTypes, [
        {itemId: 9002, name: '制造台', count: 2},
    ]);
    // 理论产量按物品级账对两组守恒分摊（165 = 60 份额 + 45 份额之和按比例）
    const totalTheoretical = byRecipe.get(1).theoretical + byRecipe.get(2).theoretical;
    assert.ok(Math.abs(totalTheoretical - 165) < 1e-9, `${totalTheoretical}`);
});

test('layout：跨层边被中间卡片阻挡时生成绕行 path（多段且采样点不穿卡）', () => {
    const nodes = [{id: 1}, {id: 2}, {id: 3}];
    const edges = [
        {from: 1, to: 2, kind: 'machine'}, {from: 2, to: 3, kind: 'machine'},
        {from: 1, to: 3, kind: 'machine'},
    ];
    const {positions, edgePaths} = layoutRunGraph(nodes, edges, {direction: 'TB'});
    const direct = edgePaths[2];
    assert.ok(direct?.startsWith('M'), String(direct));
    assert.ok((direct.match(/\bC\b/g) || []).length >= 2, direct);
    const nums = direct.match(/-?\d+(?:\.\d+)?/g).map(Number);
    // 端点贴卡边：起点在节点 1 下沿中心，终点在节点 3 上沿中心（卡片 168×76）
    assert.ok(Math.abs(nums[0] - positions.get(1).x) < 1, direct);
    assert.ok(Math.abs(nums[1] - (positions.get(1).y + 38)) < 1, direct);
    assert.ok(Math.abs(nums[nums.length - 2] - positions.get(3).x) < 1, direct);
    assert.ok(Math.abs(nums[nums.length - 1] - (positions.get(3).y - 38)) < 1, direct);
    // 采样所有贝塞尔段，断言不进入节点 2 卡片（内缩 4px）
    const rect = positions.get(2);
    const commands = [...direct.matchAll(/([MC])\s*([^MC]+)/g)];
    let current = null;
    for (const [, cmd, body] of commands) {
        const v = body.match(/-?\d+(?:\.\d+)?/g).map(Number);
        if (cmd === 'M') { current = [v[0], v[1]]; continue; }
        const [x1, y1, x2, y2, x3, y3] = v;
        for (let t = 0; t <= 1.0001; t += 0.05) {
            const u = 1 - t;
            const x = u ** 3 * current[0] + 3 * u ** 2 * t * x1 + 3 * u * t ** 2 * x2 + t ** 3 * x3;
            const y = u ** 3 * current[1] + 3 * u ** 2 * t * y1 + 3 * u * t ** 2 * y2 + t ** 3 * y3;
            assert.ok(!(x > rect.x - 80 && x < rect.x + 80 && y > rect.y - 34 && y < rect.y + 34),
                `采样点 (${x},${y}) 穿过节点 2 卡片，path=${direct}`);
        }
        current = [x3, y3];
    }
});

test('layout：生产回路 SCC 同层绘制，外层节点按缩点 DAG 分层', () => {
    const nodes = [{id: 1}, {id: 2}, {id: 3}, {id: 4}];
    const edges = [
        {from: 1, to: 2, kind: 'machine'},
        {from: 2, to: 3, kind: 'machine'},
        {from: 3, to: 1, kind: 'machine'},
        {from: 4, to: 1, kind: 'machine'},
    ];
    const {layerOf, cycleGroups} = assignRunGraphLayers(nodes, edges);
    assert.equal(layerOf.get(1), layerOf.get(2));
    assert.equal(layerOf.get(2), layerOf.get(3));
    assert.equal(layerOf.get(4) + 1, layerOf.get(1));
    assert.equal(cycleGroups.length, 1);
    assert.deepEqual(cycleGroups[0].slice().sort((a, b) => a - b), [1, 2, 3]);
});

test('layout：同样输入两次结果逐字节一致（确定性）', () => {
    const nodes = [{id: 1}, {id: 2}, {id: 3}, {id: 4}];
    const edges = [
        {from: 1, to: 3, kind: 'machine'},
        {from: 2, to: 3, kind: 'machine'},
        {from: 3, to: 4, kind: 'machine'},
    ];
    const first = layoutRunGraph(nodes, edges, {direction: 'TB'});
    const second = layoutRunGraph(nodes, edges, {direction: 'TB'});
    assert.deepEqual([...first.positions], [...second.positions]);
    assert.deepEqual(first.cycleGroups, second.cycleGroups);
    assert.deepEqual(first.layerOf, second.layerOf);
    assert.ok(first.width > 0 && first.height > 0);
});

test('layout：TB 与 LR 方向互换 along/cross 轴', () => {
    const nodes = [{id: 1}, {id: 2}];
    const edges = [{from: 1, to: 2, kind: 'machine'}];
    const tb = layoutRunGraph(nodes, edges, {direction: 'TB'});
    const lr = layoutRunGraph(nodes, edges, {direction: 'LR'});
    // TB：层级沿 y 增长；LR：层级沿 x 增长
    assert.ok(tb.positions.get(2).y > tb.positions.get(1).y, 'TB 下游应在下方');
    assert.ok(lr.positions.get(2).x > lr.positions.get(1).x, 'LR 下游应在右方');
    // 横向布局的层内间距按卡片高度（76）而不是宽度（168），整体应更扁更宽
    assert.ok(lr.width > tb.width);
    assert.ok(lr.height < tb.height);
});

test('layout：无邻居节点保持层内位置，不被推到层尾', () => {
    // 1 无后继，2 有后继；初始顺序按 id 为 [1, 2]，反向重心扫描不应把 1 挤到 2 后面
    const nodes = [{id: 1}, {id: 2}, {id: 3}];
    const edges = [{from: 2, to: 3, kind: 'machine'}];
    const cross = assignRunGraphCrossOrder(nodes, edges, assignRunGraphLayers(nodes, edges).layerOf);
    assert.equal(cross.get(1), 0);
    assert.equal(cross.get(2), 1);
});

test('layout：重心排序把共享前驱的节点排在一起（确定性平局按 id）', () => {
    const nodes = [{id: 1}, {id: 2}, {id: 3}, {id: 4}];
    const edges = [
        {from: 1, to: 3, kind: 'machine'},
        {from: 2, to: 4, kind: 'machine'},
        {from: 3, to: 4, kind: 'machine'},
    ];
    const cross = assignRunGraphCrossOrder(nodes, edges, assignRunGraphLayers(nodes, edges).layerOf);
    assert.equal(cross.get(1), 0);
    assert.equal(cross.get(2), 1);
    assert.ok(Number.isInteger(cross.get(3)) && Number.isInteger(cross.get(4)));
});

// ---------------------------------------------------------------------------
// 渲染冒烟：组件能在 SSR 下无崩溃输出 SVG 与卡片（不校验样式）
// ---------------------------------------------------------------------------

const SAMPLE_RUN_GRAPH = {
    nodes: [
        {id: 1001, itemId: 1001, itemName: '铁矿', theoretical: 0, nameplate: 0,
            utilization: null, consumed: 120, producers: 0, external: true},
        {id: 1002, itemId: 1002, itemName: '铁块', theoretical: 60, nameplate: 120,
            utilization: 0.5, consumed: 0, producers: 2, external: false},
        // 原始利用率 99.996%：一位小数显示为 100.0%，边框应与显示一致判红色
        {id: 1999, itemId: 1999, itemName: '结构矩阵', theoretical: 149.994, nameplate: 150,
            utilization: 0.99996, consumed: 0, producers: 2, external: false},
    ],
    edges: [{from: 1001, to: 1002, kind: 'machine', count: 2, flow: 120, machines: [100, 101], recipes: []}],
};

test('渲染冒烟：BlueprintRunGraph SSR 输出 SVG 与连线标题', async () => {
    const server = await getViteServer();
    const {renderToString} = await import('react-dom/server'); // CJS 直连，vite runner 加载不了 server.node.js
    const {default: BlueprintRunGraph} = await server.ssrLoadModule('/src/BlueprintRunGraph.jsx');
    const html = renderToString(createElement(BlueprintRunGraph, {runGraph: SAMPLE_RUN_GRAPH}));
    assert.ok(html.includes('<svg'), '应渲染 SVG 连线层');
    assert.ok(html.includes('配方关系'), '应包含图例');
    assert.ok(html.includes('理论') && html.includes('60'), '应渲染理论产量（SSR 文本节点间有注释分隔）');
    assert.ok(html.includes('50.0%'), '应渲染利用率（保留一位小数）');
    assert.ok(html.includes('100.0%'), '99.996% 应按一位小数显示为 100.0%');
    assert.ok(html.includes('border-color:#e03131'), '显示 100.0% 的卡片边框应为红色');
    assert.ok(html.includes('内部生产*2'), '生产者台数应以 *N 形式显示在卡片徽标里');
    assert.ok(html.includes('stroke="#4a9eff"'), '引线应按原料物品分色（首个源物品为第一色）');
    assert.ok(!html.includes('<marker'), '引线不再用箭头标记');
    assert.ok(html.includes('<circle'), '引线出点应画同色圆点');
    assert.ok(html.includes('铁矿'), '应渲染卡片物品名');
});

test('渲染冒烟：空 runGraph 显示占位文案', async () => {
    const server = await getViteServer();
    const {renderToString} = await import('react-dom/server');
    const {default: BlueprintRunGraph} = await server.ssrLoadModule('/src/BlueprintRunGraph.jsx');
    const html = renderToString(createElement(BlueprintRunGraph, {runGraph: {nodes: [], edges: []}}));
    assert.ok(html.includes('没有可分析的物品'));
});

test.after(async () => {
    await closeViteServer();
});

test('渲染冒烟：真实蓝图样本（refinery-same-side）的 runGraph 可渲染', async () => {
    const server = await getViteServer();
    const {renderToString} = await import('react-dom/server');
    const {default: BlueprintRunGraph} = await server.ssrLoadModule('/src/BlueprintRunGraph.jsx');
    const fixture = readFileSync(new URL('./fixtures/blueprint/refinery-same-side.txt', import.meta.url), 'utf8').trim();
    const doc = decodeBlueprint(fixture);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);
    const runGraph = report.diagnostics.runGraph;
    assert.ok(runGraph.nodes.length > 0);
    assert.ok(runGraph.edges.length > 0);
    const html = renderToString(createElement(BlueprintRunGraph, {runGraph}));
    assert.ok(html.includes('<svg'));
    assert.ok(html.includes(runGraph.nodes[0].itemName), '应渲染真实物品名');
});

test('blueprintFingerprint：信封时间/名称不同但建筑相同 → 指纹相同（去重依据）', async () => {
    const server = await getViteServer();
    const {blueprintFingerprint} = await server.ssrLoadModule('/src/BlueprintViewerPage.jsx');
    const fixture = readFileSync(new URL('./fixtures/blueprint/refinery-same-side.txt', import.meta.url), 'utf8').trim();
    const doc = decodeBlueprint(fixture);
    const variantDoc = {...doc, name: '改名', createdAt: '2020-01-01T00:00:00.000Z'};
    const variant = decodeBlueprint(encodeBlueprint(variantDoc, doc.envelopeVersion ?? 1).blueprint, true);
    assert.equal(blueprintFingerprint(variant), blueprintFingerprint(doc));
    const changed = {...doc, buildings: doc.buildings.slice(1)};
    assert.notEqual(blueprintFingerprint(changed), blueprintFingerprint(doc));
});

test('runGraph：同物品两配方（粒子容器 99/100）端到端拆两卡且边各接对应配方节点', () => {
    const CONTAINER = itemId('粒子容器');
    const TURBINE_ITEM = itemId('电磁涡轮');
    const MAGNET_STONE = itemId('单极磁石');
    const GRAPHITE = itemId('石墨烯');
    const buildings = [];
    const feed = (start, item, y) => {
        const c = chain(start, 2, {y, parameters: [item, 0]});
        buildings.push(...c.buildings);
        return c.last;
    };
    const turbineBelt = feed(1, TURBINE_ITEM, 0);
    const copperBelt = feed(3, COPPER_PLATE, 1);
    const graphiteBelt = feed(5, GRAPHITE, 2);
    const stoneBelt = feed(7, MAGNET_STONE, 3);
    const outA = chain(20, 2, {y: 9});
    const outB = chain(30, 2, {y: 10});
    buildings.push(
        ...outA.buildings, ...outB.buildings,
        machine(401, {x: 0, y: 5, itemId: 2303, recipeId: recipeId('粒子容器', 4)}),
        machine(402, {x: 3, y: 5, itemId: 2303, recipeId: recipeId('粒子容器（高效）', 4)}),
        inserter(501, {from: turbineBelt, to: 401}),
        inserter(502, {from: copperBelt, to: 401}),
        inserter(503, {from: graphiteBelt, to: 401}),
        inserter(504, {from: stoneBelt, to: 402}),
        inserter(505, {from: copperBelt, to: 402}),
        inserter(506, {from: 401, to: outA.first}),
        inserter(507, {from: 402, to: outB.first}),
    );
    const report = analyzeBlueprint(makeDoc(buildings), ctx);
    assert.equal(report.ok, true, report.message);
    const containerNodes = report.diagnostics.runGraph.nodes.filter((n) => n.itemId === CONTAINER);
    assert.equal(containerNodes.length, 2, JSON.stringify(containerNodes));
    assert.deepEqual(containerNodes.map((n) => n.id).sort(), [`${CONTAINER}@100`, `${CONTAINER}@99`]);
    for (const node of containerNodes) {
        assert.ok(node.theoretical > 0 && node.nameplate > 0, JSON.stringify(node));
        assert.equal(node.producers, 1);
    }
    const edgeKeys = new Set(report.diagnostics.runGraph.edges.map((e) => `${e.from}->${e.to}`));
    assert.ok(edgeKeys.has(`${TURBINE_ITEM}->${CONTAINER}@99`), [...edgeKeys].join(' '));
    assert.ok(edgeKeys.has(`${MAGNET_STONE}->${CONTAINER}@100`), [...edgeKeys].join(' '));
    assert.ok(!edgeKeys.has(`${TURBINE_ITEM}->${CONTAINER}@100`));
    assert.ok(!edgeKeys.has(`${MAGNET_STONE}->${CONTAINER}@99`));
});

test('runGraph：物品由喷涂生效的增产/加速机器生产时节点带 proliferatorMode（卡片外圈色依据）', () => {
    const smelterDoc = (mode, withSprayer) => {
        const input = chain(1, 3, {y: 0, parameters: [IRON_ORE, 0]});
        const output = chain(10, 2, {y: 5});
        const buildings = [
            ...input.buildings, ...output.buildings,
            machine(100, {itemId: 2302, recipeId: IRON_RECIPE, productionMode: mode}),
            inserter(200, {from: input.last, to: 100}),
            inserter(201, {from: 100, to: output.first}),
        ];
        if (withSprayer) {
            buildings.push(
                sprayer(300, {x: 2, y: 0, z: 0}),
                belt(301, {x: 10, y: 0, z: 0, parameters: [1143, 0], output: 300}),
            );
        }
        return makeDoc(buildings);
    };
    const plateModeOf = (doc) => {
        const report = analyzeBlueprint(doc, ctx);
        assert.equal(report.ok, true, report.message);
        return report.diagnostics.runGraph.nodes.find((node) => node.itemId === IRON_PLATE)?.proliferatorMode;
    };
    // mode 0 = 额外产出（增产）且喷涂生效 → 2；mode 1 = 加速且喷涂生效 → 1；无喷涂 → null
    assert.equal(plateModeOf(smelterDoc(0, true)), 2);
    assert.equal(plateModeOf(smelterDoc(1, true)), 1);
    assert.equal(plateModeOf(smelterDoc(0, false)), null);
});
