import test from 'node:test';
import assert from 'node:assert/strict';

import {nativePreflight} from '../src/engine/blueprint/layout/preflight.js';
import {
    VANILLA, itemId, recipeId,
    makeDoc, belt, inserter, machine, powerPole,
} from './helpers/blueprint-fixture.js';

const IRON_ORE = itemId('铁矿');
const IRON_RECIPE = recipeId('铁块', 1);

test('合法蓝图通过原生预检', () => {
    const doc = makeDoc([
        powerPole(1, {x: 5, y: 8}),
        machine(2, {itemId: 2302, recipeId: IRON_RECIPE, x: 5, y: 5}),
        belt(3, {x: 5, y: 3, parameters: [IRON_ORE, 0]}),
        inserter(4, {from: 3, to: 2, x: 5, y: 3, x2: 5, y2: 4, distance: 1}),
    ]);
    const result = nativePreflight(doc, VANILLA);
    assert.equal(result.ok, true, result.message);
    assert.equal(result.stats.denseCandidates, 0);
});

test('同模型建筑 0.2m 桶内 → GEN_E_DENSITY_MERGE', () => {
    const doc = makeDoc([
        machine(1, {itemId: 2302, recipeId: IRON_RECIPE, x: 10, y: 10}),
        machine(2, {itemId: 2302, recipeId: IRON_RECIPE, x: 10.05, y: 10}),
    ]);
    const result = nativePreflight(doc, VANILLA);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'GEN_E_DENSITY_MERGE');
});

test('静态建筑重叠 → GEN_E_COLLISION', () => {
    const doc = makeDoc([
        machine(1, {itemId: 2303, recipeId: IRON_RECIPE, x: 10, y: 10}),
        machine(2, {itemId: 2303, recipeId: IRON_RECIPE, x: 10, y: 10}),
    ]);
    const result = nativePreflight(doc, VANILLA);
    assert.equal(result.ok, false);
    assert.ok(['GEN_E_DENSITY_MERGE', 'GEN_E_COLLISION'].includes(result.code));
});

test('带→带距离超过 2.30 m → GEN_E_BELT_SPAN', () => {
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, output: 2, parameters: [IRON_ORE, 0]}),
        belt(2, {x: 10, y: 0}),
    ]);
    const result = nativePreflight(doc, VANILLA);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'GEN_E_BELT_SPAN');
});

test('分拣器机器端槽位偏差超限 → GEN_E_INSERTER_GEOMETRY', () => {
    const doc = makeDoc([
        machine(1, {itemId: 2303, recipeId: IRON_RECIPE, x: 10, y: 10}),
        belt(2, {x: 10, y: 6, parameters: [IRON_ORE, 0]}),
        // 头端点远离机器槽位（slot 0 在机器西南角附近）
        {...inserter(3, {from: 2, to: 1, x: 10, y: 6, x2: 12, y2: 8, distance: 3}), outputToSlot: 0},
    ]);
    const result = nativePreflight(doc, VANILLA);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'GEN_E_INSERTER_GEOMETRY');
});

test('无电塔 → GEN_E_POWER', () => {
    const doc = makeDoc([
        machine(1, {itemId: 2303, recipeId: IRON_RECIPE, x: 10, y: 10}),
    ]);
    const result = nativePreflight(doc, VANILLA);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'GEN_E_POWER');
});
