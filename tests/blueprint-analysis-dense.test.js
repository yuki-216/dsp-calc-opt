import test from 'node:test';
import assert from 'node:assert/strict';

import {buildAnalysisGraph} from '../src/engine/blueprint/analysis/graph.js';
import {findDenseMergeCandidates} from '../src/engine/blueprint/analysis/dense-candidates.js';
import {analyzeBlueprint} from '../src/engine/blueprint/analysis/analyze.js';
import {ANALYSIS_ERROR} from '../src/engine/blueprint/analysis/rules.js';
import {
    createVanillaAnalysisContext, recipeId,
    makeDoc, belt, machine,
} from './helpers/blueprint-fixture.js';

const ctx = createVanillaAnalysisContext();

test('近重合带节点 → 候选合并', () => {
    const graph = buildAnalysisGraph(makeDoc([
        belt(1, {x: 10, y: 10, z: 0}),
        belt(2, {x: 10.05, y: 10, z: 0}),
    ]), ctx);
    const {candidates} = findDenseMergeCandidates(graph);
    assert.equal(candidates.length > 0, true);
    assert.deepEqual(candidates[0].a, 2);
    assert.deepEqual(candidates[0].b, 1);
});

test('独立平行带（间距 0.6 m）不误报', () => {
    const graph = buildAnalysisGraph(makeDoc([
        belt(1, {x: 0, y: 0, z: 0}),
        belt(2, {x: 0, y: 0.6, z: 0}),
        belt(3, {x: 0, y: 1.2, z: 0}),
    ]), ctx);
    const {candidates} = findDenseMergeCandidates(graph);
    assert.equal(candidates.length, 0);
});

test('模型序号与 itemId 不匹配：按 modelIndex 仍判候选，并标记未验证', () => {
    const graph = buildAnalysisGraph(makeDoc([
        belt(1, {x: 10, y: 10, z: 0, modelIndex: 999}),
        belt(2, {x: 10.05, y: 10, z: 0, modelIndex: 999}),
    ]), ctx);
    const {candidates, unverifiedBelts} = findDenseMergeCandidates(graph);
    assert.ok(candidates.length > 0);
    assert.equal(unverifiedBelts.length, 2);
});

test('命中候选 → analyzeBlueprint 整图拒绝且不输出产量', () => {
    const report = analyzeBlueprint(makeDoc([
        belt(1, {x: 0, y: 0, z: 0, parameters: [1001, 0]}),
        belt(2, {x: 0.05, y: 0, z: 0, parameters: [1001, 0]}),
    ]), ctx);
    assert.equal(report.ok, false);
    assert.equal(report.code, ANALYSIS_ERROR.DENSE_MERGE_CANDIDATE);
    assert.deepEqual(report.products, []);
    assert.equal(report.diagnostics.denseCandidates.length > 0, true);
    assert.equal(report.unsupported.length, 1);
});

test('同模型非带建筑在 0.2m 桶内 → 候选合并（原生对非带不做距离判断）', () => {
    const ctx2 = createVanillaAnalysisContext();
    const graph = buildAnalysisGraph(makeDoc([
        machine(1, {itemId: 2303, recipeId: recipeId('铁块', 1), x: 10, y: 10}),
        machine(2, {itemId: 2303, recipeId: recipeId('铁块', 1), x: 10.05, y: 10}),
    ]), ctx2);
    const {candidates} = findDenseMergeCandidates(graph);
    assert.ok(candidates.some((entry) => entry.kind === 'building'));
});
