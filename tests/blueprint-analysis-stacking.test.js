import test from 'node:test';
import assert from 'node:assert/strict';

import {buildAnalysisGraph, parseStationInfo} from '../src/engine/blueprint/analysis/graph.js';
import {attachBeltDevices, resolveSprayLevels} from '../src/engine/blueprint/analysis/spray.js';
import {advanceCell, headState, indexBeltDevices} from '../src/engine/blueprint/analysis/stacking.js';
import {
    createVanillaAnalysisContext, itemId,
    makeDoc, belt, piler, station, sprayer,
} from './helpers/blueprint-fixture.js';

const ctx = createVanillaAnalysisContext();
const IRON_ORE = itemId('铁矿');

function graphOf(buildings) {
    const graph = buildAnalysisGraph(makeDoc(buildings), ctx);
    attachBeltDevices(graph);
    return graph;
}

test('无信号无头带默认 1 层；物流塔出带默认 4 层', () => {
    const graph = graphOf([
        belt(1, {}),
        belt(2, {input: 10}),
        station(10, {slots: [{itemId: IRON_ORE, role: 1}]}),
    ]);
    assert.equal(headState(graph.belts.get(1), {}).layers, 1);
    assert.equal(headState(graph.belts.get(2), {}).layers, 4);
});

test('塔硬编码输出堆叠优先于科技上限参数；跟随科技时按参数', () => {
    const hardcoded = station(10, {slots: [{itemId: IRON_ORE, role: 1}]});
    hardcoded.parameters[328] = 2; // 官方 pilerCount 写死 2 层
    const graph = graphOf([
        belt(2, {input: 10}),
        hardcoded,
    ]);
    assert.equal(graph.stations.get(10).pilerCount, 2);
    // 参数（科技上限）=4 时仍按硬编码 2；参数=1 时也不改硬编码
    assert.equal(headState(graph.belts.get(2), {stationLayers: 4, stationPilerCount: graph.stations.get(10).pilerCount}).layers, 2);
    assert.equal(headState(graph.belts.get(2), {stationLayers: 1, stationPilerCount: 2}).layers, 2);

    const followTech = graphOf([
        belt(2, {input: 10}),
        station(10, {slots: [{itemId: IRON_ORE, role: 1}]}),
    ]);
    assert.equal(followTech.stations.get(10).pilerCount, 0);
    assert.equal(headState(followTech.belts.get(2), {stationLayers: 2, stationPilerCount: 0}).layers, 2);
    assert.equal(headState(followTech.belts.get(2), {stationLayers: 4, stationPilerCount: 0}).layers, 4);
});

test('parseStationInfo：按官方布局解析槽位与塔级设置（信息面板展示源）', () => {
    const parameters = new Array(2048).fill(0);
    // 槽位 0：铁矿(本地供应/远程需求/上限2000/保持半仓/增产50%)
    parameters[0] = IRON_ORE;
    parameters[1] = 1;
    parameters[2] = 2;
    parameters[3] = 2000;
    parameters[4] = 2;
    parameters[5] = 50000;
    // 塔级（320 起）：航程/保有量/堆叠/自动补充
    parameters[321] = 120000000; // 无人机航程 1.2m（×1e8 编码）
    parameters[322] = 30; // 运输船航程 30×100 m
    parameters[323] = 1; // 含轨道采集器
    parameters[324] = 6; // 翘曲距离
    parameters[325] = -1; // 不强制翘曲
    parameters[326] = 5; // 运输机保有量
    parameters[328] = 3; // 输出堆叠写死 3
    parameters[330] = 1; // 无人机自动补充开
    const info = parseStationInfo(parameters, 2103);
    assert.equal(info.slots.length, 12);
    assert.deepEqual(info.slots[0], {
        itemId: IRON_ORE, localLogic: 1, remoteLogic: 2, max: 2000, keepMode: 2, keepIncRatio: 0.5,
    });
    assert.equal(info.slots[1].itemId, 0);
    assert.equal(info.pilerCount, 3);
    assert.equal(info.tripRangeDrones, 1.2);
    assert.equal(info.tripRangeShips, 3000);
    assert.equal(info.includeOrbitCollector, true);
    assert.equal(info.warpEnableDist, 6);
    assert.equal(info.warperNecessary, false);
    assert.equal(info.deliveryDrones, 5);
    assert.equal(info.droneAutoReplenish, true);
    assert.equal(info.shipAutoReplenish, false);
    assert.equal(parseStationInfo(parameters, 2104).slots.length, 10);
    assert.equal(parseStationInfo([], 2103).pilerCount, 0);
});

test('标记代号不参与层数：无头带仍 1 层，塔出带仍 4 层', () => {
    const graph = graphOf([
        belt(1, {parameters: [IRON_ORE, 4]}), // 旧 C=4 标记，不再读取
        belt(2, {parameters: [IRON_ORE, 0], input: 10}), // 塔出带 → 默认 4
        belt(3, {parameters: [IRON_ORE, 9]}), // 旧 C=9 标记，不再读取
        belt(4, {parameters: [IRON_ORE, 1], input: 10}), // 塔出带即使标记 C=1 也按 4
        station(10, {slots: [{itemId: IRON_ORE, role: 1}]}),
    ]);
    assert.equal(headState(graph.belts.get(1), {}).layers, 1);
    assert.equal(headState(graph.belts.get(2), {}).layers, 4);
    assert.equal(headState(graph.belts.get(3), {}).layers, 1);
    assert.equal(headState(graph.belts.get(4), {}).layers, 4);
});

test('自动集装机 1→2、2→4，封顶 4', () => {
    const graph = graphOf([
        belt(1, {x: 0, y: 0}),
        piler(2, {x: 0, y: 0}),
    ]);
    const devices = indexBeltDevices(graph);
    let state = headState(graph.belts.get(1), {});
    assert.equal(state.layers, 1);
    state = advanceCell(graph.belts.get(1), state, devices, {});
    assert.equal(state.layers, 2);
    assert.equal(state.capacity, 720);

    const graph2 = graphOf([
        belt(1, {x: 0, y: 0}),
        piler(2, {x: 0, y: 0}),
        piler(3, {x: 0, y: 0}),
        piler(4, {x: 0, y: 0}),
    ]);
    const devices2 = indexBeltDevices(graph2);
    let state2 = headState(graph2.belts.get(1), {});
    for (let i = 0; i < 3; i += 1) {
        state2 = advanceCell(graph2.belts.get(1), state2, devices2, {});
    }
    assert.equal(state2.layers, 4);
    assert.equal(state2.capacity, 360 * 4);
});

test('喷涂机贴带后，advanceCell 输出该格及其下游的喷涂等级', () => {
    const graph = graphOf([
        belt(1, {x: 0, y: 0}),
        belt(2, {x: 5, y: 0, parameters: [1143, 0], output: 3}),
        sprayer(3, {x: 0, y: 0}),
    ]);
    resolveSprayLevels(graph, new Map());
    const devices = indexBeltDevices(graph);
    let state = headState(graph.belts.get(1), {});
    state = advanceCell(graph.belts.get(1), state, devices, {});
    assert.equal(state.sprayLevel, 3);
    assert.deepEqual(devices.sprayers.get(1), [3]);
});

test('链中段标记代号不改变层数', () => {
    const graph = graphOf([
        belt(1, {output: 2}),
        belt(2, {parameters: [IRON_ORE, 4]}), // 旧 C=4 标记，不再读取
    ]);
    const devices = indexBeltDevices(graph);
    let state = headState(graph.belts.get(1), {});
    assert.equal(state.layers, 1);
    state = advanceCell(graph.belts.get(1), state, devices, {});
    assert.equal(state.layers, 1);
    state = advanceCell(graph.belts.get(2), state, devices, {});
    assert.equal(state.layers, 1);
});

// ---------------------------------------------------------------------------
// 塔出带堆叠层数可配（分析/渲染全图口径；生成蓝图仍按 4 层硬编码）
// ---------------------------------------------------------------------------

test('塔出带层数可按全图参数下调：headState stationLayers', () => {
    const graph = graphOf([
        belt(2, {input: 10}),
        station(10, {slots: [{itemId: IRON_ORE, role: 1}]}),
    ]);
    const beltNode = graph.belts.get(2);
    // 默认（不传）= 4 层
    assert.equal(headState(beltNode, {}).layers, 4);
    // 显式传值按值生效
    assert.equal(headState(beltNode, {stationLayers: 1}).layers, 1);
    assert.equal(headState(beltNode, {stationLayers: 2}).layers, 2);
    assert.equal(headState(beltNode, {stationLayers: 3}).layers, 3);
    // 越界/非法值钳到 1..4
    assert.equal(headState(beltNode, {stationLayers: 0}).layers, 1);
    assert.equal(headState(beltNode, {stationLayers: 99}).layers, 4);
    assert.equal(headState(beltNode, {stationLayers: NaN}).layers, 4);
});

test('塔出带层数不影响无头带（仍为 1 层）', () => {
    const graph = graphOf([belt(1, {})]);
    assert.equal(headState(graph.belts.get(1), {stationLayers: 4}).layers, 1);
    assert.equal(headState(graph.belts.get(1), {stationLayers: 1}).layers, 1);
});
