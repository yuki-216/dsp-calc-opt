import test from 'node:test';
import assert from 'node:assert/strict';

import {buildAnalysisGraph} from '../src/engine/blueprint/analysis/graph.js';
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

test('信号 C 覆盖默认：C=0 → 1 层，C=4 → 4 层，C>4 封顶 4', () => {
    const graph = graphOf([
        belt(1, {parameters: [IRON_ORE, 4]}), // 000004: C=4
        belt(2, {parameters: [IRON_ORE, 0], input: 10}), // 无信号 → 塔默认 4
        belt(3, {parameters: [IRON_ORE, 9]}), // 000009: C=9 → 4
        station(10, {slots: [{itemId: IRON_ORE, role: 1}]}),
    ]);
    assert.equal(headState(graph.belts.get(1), {}).layers, 4);
    assert.equal(headState(graph.belts.get(2), {}).layers, 4);
    assert.equal(headState(graph.belts.get(3), {}).layers, 4);

    // C=0 显式信号 → 1 层
    const graph0 = graphOf([belt(1, {parameters: [IRON_ORE, 1]})]); // 000001: C=1
    assert.equal(headState(graph0.belts.get(1), {}).layers, 1);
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
    resolveSprayLevels(graph, new Map(), ctx);
    const devices = indexBeltDevices(graph);
    let state = headState(graph.belts.get(1), {});
    state = advanceCell(graph.belts.get(1), state, devices, {});
    assert.equal(state.sprayLevel, 3);
    assert.deepEqual(devices.sprayers.get(1), [3]);
});

test('带信号 C 在链中段重新声明层数', () => {
    const graph = graphOf([
        belt(1, {output: 2}),
        belt(2, {parameters: [IRON_ORE, 4]}), // 中段 C=4
    ]);
    const devices = indexBeltDevices(graph);
    let state = headState(graph.belts.get(1), {});
    assert.equal(state.layers, 1);
    state = advanceCell(graph.belts.get(1), state, devices, {});
    assert.equal(state.layers, 1);
    state = advanceCell(graph.belts.get(2), state, devices, {});
    assert.equal(state.layers, 4);
});
