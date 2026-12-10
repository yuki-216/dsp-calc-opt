import test from 'node:test';
import assert from 'node:assert/strict';

import {buildAnalysisGraph} from '../src/engine/blueprint/analysis/graph.js';
import {attachBeltDevices, resolveSprayLevels} from '../src/engine/blueprint/analysis/spray.js';
import {ANALYSIS_ERROR, ANALYSIS_WARNING} from '../src/engine/blueprint/analysis/rules.js';
import {
    createVanillaAnalysisContext,
    makeDoc, belt, inserter, sprayer,
} from './helpers/blueprint-fixture.js';

const ctx = createVanillaAnalysisContext();
// 增产剂 Mk.I/II/III（物品名含 U+00A0，按 ID 固定）
const MK1 = 1141;
const MK3 = 1143;

function resolve(buildings) {
    const graph = buildAnalysisGraph(makeDoc(buildings), ctx);
    attachBeltDevices(graph);
    const spray = resolveSprayLevels(graph, new Map());
    return {graph, spray};
}

function assertAnalysisError(fn, code) {
    assert.throws(fn, (error) => {
        assert.equal(error.name, 'AnalysisError');
        assert.equal(error.code, code, error.message);
        return true;
    });
}

test('有效喷涂机：供料带 [1143,0] → 三级', () => {
    const {graph, spray} = resolve([
        belt(1, {x: 0, y: 0, z: 0}),
        belt(2, {x: 5, y: 0, z: 0, parameters: [MK3, 0], output: 3}),
        sprayer(3, {x: 0, y: 0, z: 0}),
    ]);
    assert.equal(graph.sprayers.get(3).attachedBelt, 1);
    assert.equal(graph.sprayers.get(3).effective, true);
    assert.equal(graph.sprayers.get(3).level, 3);
    assert.equal(spray.level, 3);
    assert.equal(spray.sources[0].kind, 'sprayer');
    assert.equal(spray.sources[0].feedBeltIndex, 2, '供料带 index 应带出（预览补增产剂货喷涂标记用）');
});

test('供料带无物品标记 → 按全局 Mk.III 默认', () => {
    const {graph, spray} = resolve([
        belt(1, {x: 0, y: 0, z: 0}),
        belt(4, {x: 6, y: 0, z: 0, output: 3}),
        sprayer(3, {x: 0, y: 0, z: 0}),
    ]);
    // 供料带 4 无标记，按 Mk.III 默认
    assert.equal(graph.sprayers.get(3).effective, true);
    assert.equal(graph.sprayers.get(3).level, 3);
    assert.equal(spray.level, 3);
});

test('无供料喷涂机 → 无效 + 警告，不产生喷涂等级', () => {
    const {graph, spray} = resolve([
        belt(1, {x: 0, y: 0, z: 0}),
        sprayer(3, {x: 0, y: 0, z: 0}),
    ]);
    assert.equal(graph.sprayers.get(3).effective, false);
    assert.equal(spray.level, 0);
    assert.ok(graph.warnings.some((warning) => warning.code === ANALYSIS_WARNING.SPRAYER_NO_FEED));
});

test('喷涂机不在带上 → 无效 + 警告', () => {
    const {graph} = resolve([
        belt(1, {x: 0, y: 0, z: 0}),
        sprayer(3, {x: 20, y: 0, z: 0}),
    ]);
    assert.equal(graph.sprayers.get(3).attachedBelt, null);
    assert.ok(graph.warnings.some((warning) => warning.code === ANALYSIS_WARNING.SPRAYER_NO_BELT));
});

test('喷涂机供料也可由分拣器 FilterID 提供', () => {
    const {graph, spray} = resolve([
        belt(1, {x: 0, y: 0, z: 0}),
        belt(2, {x: 5, y: 0, z: 0, parameters: [MK1, 0]}),
        sprayer(3, {x: 0, y: 0, z: 0}),
        inserter(4, {from: 2, to: 3, filterId: MK1}),
    ]);
    assert.equal(graph.sprayers.get(3).effective, true);
    assert.equal(graph.sprayers.get(3).level, 1);
    assert.equal(spray.level, 1);
});

test('带标记代号不再提供喷涂等级', () => {
    const {spray} = resolve([
        belt(1, {parameters: [1007, 20]}), // 旧 B=2 信号，不再读取
    ]);
    assert.equal(spray.level, 0);
    assert.equal(spray.sources.length, 0);
});

test('多个有效喷涂机等级 → AN_E_MULTI_PROLIFERATOR', () => {
    assertAnalysisError(() => resolve([
        belt(1, {x: 0, y: 0, z: 0}),
        belt(2, {x: 5, y: 0, z: 0, parameters: [MK3, 0], output: 3}),
        sprayer(3, {x: 0, y: 0, z: 0}),
        belt(4, {x: 10, y: 0, z: 0}),
        belt(5, {x: 15, y: 0, z: 0, parameters: [MK1, 0], output: 6}),
        sprayer(6, {x: 10, y: 0, z: 0}),
    ]), ANALYSIS_ERROR.MULTI_PROLIFERATOR);
});

test('原生贴带：addon0=货物带，addon1=高处供料带', () => {
    const {graph, spray} = resolve([
        belt(1, {x: 10, y: 10, z: 0, output: 2, yaw: 0}),
        belt(2, {x: 10, y: 11, z: 0, yaw: 0}),
        // 供料带：Unity addon1 逻辑中心 (0,1.3333,-1.25) → 蓝图 (10, 8.75, 1.3333)，方向东西
        // 网格坐标：addon1 的 1.25 m 偏移≈1 格，1.3333 m 高度≈1 个 z 单位
        belt(3, {x: 10, y: 9, z: 1, output: 4, yaw: 90, parameters: [1142, 0]}),
        belt(4, {x: 11, y: 9, z: 1, yaw: 90}),
        sprayer(5, {x: 10, y: 10, z: 0}),
    ]);
    assert.equal(graph.sprayers.get(5).cargoBelt, 1);
    assert.equal(graph.sprayers.get(5).feedBelt, 3);
    assert.equal(graph.sprayers.get(5).effective, true);
    assert.equal(graph.sprayers.get(5).level, 2);
    assert.equal(spray.level, 2);
});
