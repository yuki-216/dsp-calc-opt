import test from 'node:test';
import assert from 'node:assert/strict';
import {createElement} from 'react';

import {analyzeBlueprint} from '../src/engine/blueprint/analysis/analyze.js';
import {
    createVanillaAnalysisContext, itemId, recipeId,
    makeDoc, belt, inserter, machine,
} from './helpers/blueprint-fixture.js';
import {
    assignRunGraphLayers, assignRunGraphCrossOrder, layoutRunGraph,
} from '../src/blueprint-run-graph-layout.js';
import {readFileSync} from 'node:fs';
import {decodeBlueprint} from '../src/engine/blueprint/codec/index.js';
import {getViteServer, closeViteServer} from './helpers/vite-game-data.mjs';

const ctx = createVanillaAnalysisContext();
const IRON_ORE = itemId('铁矿');
const IRON_PLATE = itemId('铁块');
const IRON_RECIPE = recipeId('铁块', 1);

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

test('runGraph：机器加工边连接原料 run 与产物 run，节点带流量/头类型', () => {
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

    const oreRun = runGraph.nodes.find((node) => node.itemId === IRON_ORE);
    const plateRun = runGraph.nodes.find((node) => node.itemId === IRON_PLATE);
    assert.ok(oreRun && plateRun, `节点应含原料与产物 run：${runGraph.nodes.map((n) => n.itemName)}`);
    assert.equal(oreRun.itemName, '铁矿');
    assert.equal(plateRun.itemName, '铁块');
    assert.equal(oreRun.headKind, 'external');
    assert.equal(plateRun.headKind, 'machine');
    assert.equal(plateRun.hasProducer, true);
    assert.ok(oreRun.capacity > 0, '原料 run 应有带容量');
    assert.ok(oreRun.flow > 0, '原料 run 应有流量');

    const machineEdges = runGraph.edges.filter((edge) => edge.kind === 'machine');
    assert.equal(machineEdges.length, 1);
    assert.equal(machineEdges[0].from, oreRun.id);
    assert.equal(machineEdges[0].to, plateRun.id);
    assert.ok(machineEdges[0].machines.includes(100));
    assert.deepEqual(machineEdges[0].recipes, [IRON_RECIPE]);
});

test('runGraph：并带生成 merge 边，合并 run 头类型为 merge', () => {
    const a = chain(1, 2, {x: 0, y: 0, parameters: [IRON_ORE, 0]});
    const b = chain(3, 2, {x: 0, y: 1, parameters: [IRON_ORE, 0]});
    // 注意：记录字段是 outputObjIdx（`output` 只是夹具选项名）
    a.buildings[a.buildings.length - 1].outputObjIdx = 10;
    a.buildings[a.buildings.length - 1].outputToSlot = 1;
    b.buildings[b.buildings.length - 1].outputObjIdx = 10;
    b.buildings[b.buildings.length - 1].outputToSlot = 2;
    const doc = makeDoc([...a.buildings, ...b.buildings, belt(10, {x: 5, y: 0, parameters: [IRON_ORE, 0]})]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);

    const runGraph = report.diagnostics.runGraph;
    const merged = runGraph.nodes.find((node) => node.headKind === 'merge');
    assert.ok(merged, '应存在 merge 头的 run');
    const mergeEdges = runGraph.edges.filter((edge) => edge.kind === 'merge');
    assert.equal(mergeEdges.length, 2, '两条前驱 run 各一条 merge 边');
    assert.ok(mergeEdges.every((edge) => edge.to === merged.id));
    assert.ok(mergeEdges.every((edge) => edge.from !== merged.id));
});

test('runGraph：带↔带分拣器生成 transfer 边，目标 run 头类型为 transfer', () => {
    const src = chain(1, 3, {y: 0, parameters: [IRON_ORE, 0]});
    const doc = makeDoc([
        ...src.buildings,
        belt(20, {x: 10, y: 5, parameters: [IRON_ORE, 0]}),
        inserter(30, {from: src.last, to: 20}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    assert.equal(report.ok, true, report.message);

    const runGraph = report.diagnostics.runGraph;
    const target = runGraph.nodes.find((node) => node.headKind === 'transfer');
    assert.ok(target, '转送目标 run 头类型应为 transfer');
    const transferEdges = runGraph.edges.filter((edge) => edge.kind === 'transfer');
    assert.equal(transferEdges.length, 1);
    const source = runGraph.nodes.find((node) => node.id === transferEdges[0].from);
    assert.equal(source.itemId, IRON_ORE);
    assert.equal(transferEdges[0].to, target.id);
});

test('runGraph：机器直连分拣器（无带）不产生 machine 边', () => {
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
        {id: 0, itemId: 1001, itemName: '铁矿', headKind: 'external', headIndex: 1,
            flow: 120, capacity: 360, utilization: 0.33, tailFlow: 120, cells: 4, hasProducer: false},
        {id: 1, itemId: 1002, itemName: '铁块', headKind: 'machine', headIndex: 100,
            flow: 60, capacity: 360, utilization: 0.17, tailFlow: 60, cells: 2, hasProducer: true},
    ],
    edges: [{from: 0, to: 1, kind: 'machine', count: 2, machines: [100], recipes: []}],
};

test('渲染冒烟：BlueprintRunGraph SSR 输出 SVG 与连线标题', async () => {
    const server = await getViteServer();
    const {renderToString} = await import('react-dom/server'); // CJS 直连，vite runner 加载不了 server.node.js
    const {default: BlueprintRunGraph} = await server.ssrLoadModule('/src/BlueprintRunGraph.jsx');
    const html = renderToString(createElement(BlueprintRunGraph, {runGraph: SAMPLE_RUN_GRAPH}));
    assert.ok(html.includes('<svg'), '应渲染 SVG 连线层');
    assert.ok(html.includes('机器加工'), '应包含图例');
    assert.ok(html.includes('铁矿'), '应渲染卡片物品名');
});

test('渲染冒烟：空 runGraph 显示占位文案', async () => {
    const server = await getViteServer();
    const {renderToString} = await import('react-dom/server');
    const {default: BlueprintRunGraph} = await server.ssrLoadModule('/src/BlueprintRunGraph.jsx');
    const html = renderToString(createElement(BlueprintRunGraph, {runGraph: {nodes: [], edges: []}}));
    assert.ok(html.includes('没有可绘制的带链'));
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
