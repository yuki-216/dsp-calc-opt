import test from 'node:test';
import assert from 'node:assert/strict';

import {buildAnalysisGraph} from '../src/engine/blueprint/analysis/graph.js';
import {analyzePower, estimateInserterPower} from '../src/engine/blueprint/analysis/power.js';
import {ANALYSIS_WARNING} from '../src/engine/blueprint/analysis/rules.js';
import {
    createVanillaAnalysisContext, itemId, recipeId,
    makeDoc, belt, machine, inserter, station, sprayer, storage, powerPole,
} from './helpers/blueprint-fixture.js';

const ctx = createVanillaAnalysisContext();
const IRON_RECIPE = recipeId('铁块', 1);

function graphOf(buildings) {
    return buildAnalysisGraph(makeDoc(buildings), ctx);
}

test('电塔覆盖与单电网', () => {
    const power = analyzePower(graphOf([
        powerPole(1, {x: 0, y: 0}),
        machine(10, {itemId: 2302, recipeId: IRON_RECIPE, x: 8, y: 0}),
    ]));
    assert.equal(power.ok, true);
    assert.equal(power.poles, 1);
    assert.equal(power.consumers, 1);
    assert.equal(power.networks, 1);
    assert.equal(power.uncovered.length, 0);
});

test('9 格≈11.31 m：宽格距未覆盖属提示，不是警告', () => {
    const power = analyzePower(graphOf([
        powerPole(1, {x: 0, y: 0}),
        machine(10, {itemId: 2302, recipeId: IRON_RECIPE, x: 9, y: 0}),
    ]));
    assert.equal(power.uncoveredWarning.length, 0);
    assert.equal(power.uncoveredHint.length, 1);
    assert.equal(power.uncoveredHint[0].index, 10);
    assert.equal(power.ok, true);
    assert.equal(power.warnings.some((warning) => warning.code === 'AN_W_POWER_POSITION_APPROX'), false);
});

test('南北向 9 格≈11.31 m：窄格距仍未覆盖 → 警告', () => {
    const power = analyzePower(graphOf([
        powerPole(1, {x: 0, y: 0}),
        machine(10, {itemId: 2302, recipeId: IRON_RECIPE, x: 0, y: 9}),
    ]));
    assert.equal(power.uncoveredWarning.length, 1);
    assert.equal(power.ok, false);
    assert.ok(power.warnings.some((warning) => warning.code === ANALYSIS_WARNING.POWER_UNCOVERED));
});

test('电塔连接：东西向宽口径可提示，南北向确定断开才警告', () => {
    const eastWest = analyzePower(graphOf([
        powerPole(1, {x: 0, y: 0}),
        powerPole(2, {x: 18.2, y: 0}),
    ]));
    assert.equal(eastWest.networksNarrow, 1);
    assert.equal(eastWest.networksWide, 2);
    assert.equal(eastWest.ok, true);
    assert.ok(eastWest.warnings.some((warning) => warning.code === ANALYSIS_WARNING.POWER_COVERAGE_HINT));

    const northSouth = analyzePower(graphOf([
        powerPole(1, {x: 0, y: 0}),
        powerPole(2, {x: 0, y: 18.2}),
    ]));
    assert.equal(northSouth.networksNarrow, 2);
    assert.equal(northSouth.ok, false);
    assert.ok(northSouth.warnings.some((warning) => warning.code === ANALYSIS_WARNING.POWER_MULTI_NETWORK));
});

test('电力覆盖忽略高度：z 很大仍按水平网格距离判定', () => {
    const power = analyzePower(graphOf([
        powerPole(1, {x: 0, y: 0, z: 0}),
        machine(10, {itemId: 2302, recipeId: IRON_RECIPE, x: 8, y: 0, z: 100}),
    ]));
    assert.equal(power.uncovered.length, 0, '原生把节点/消费者归一化到同一球面，高度不参与');
});

test('单 Area 按最宽纬向落位：160 段带的东西格距大于 1.2566 m', () => {
    const area = {
        index: 0, parentIndex: -1, tropicAnchor: 0, areaSegments: 160,
        anchorLocalOffsetX: 0, anchorLocalOffsetY: 0, width: 50, height: 20,
    };
    const graphOfArea = (buildings) => buildAnalysisGraph(makeDoc(buildings, [area]), ctx);

    const inside = analyzePower(graphOfArea([
        powerPole(1, {x: 0, y: 0}),
        machine(10, {itemId: 2302, recipeId: IRON_RECIPE, x: 7, y: 0}),
    ]));
    assert.equal(inside.uncovered.length, 0);

    const outside = analyzePower(graphOfArea([
        powerPole(1, {x: 0, y: 0}),
        machine(10, {itemId: 2302, recipeId: IRON_RECIPE, x: 8, y: 0}),
    ]));
    assert.equal(outside.uncoveredWarning.length, 0);
    assert.equal(outside.uncoveredHint.length, 1);
    assert.equal(outside.placement.mode, 'single-area-wide-narrow');
    assert.equal(outside.placement.areaSegments, 160);
    assert.ok(outside.placement.eastWestMetersWide > 1.3);
    assert.ok(Math.abs(outside.placement.widestLatitude) > 0.4);
});

test('消费者类型：机器/分拣器/物流塔/喷涂机/监测器', () => {
    const buildings = [
        powerPole(1, {x: 0, y: 0}),
        machine(10, {itemId: 2302, recipeId: IRON_RECIPE, x: 1, y: 0}),
        belt(20, {x: 2, y: 0, parameters: [itemId('铁矿'), 0]}),
        inserter(11, {x: 2, y: 0, from: 20, to: 10}),
        station(12, {x: 3, y: 0}),
        sprayer(13, {x: 4, y: 0}),
        {...storage(14, {x: 5, y: 0}), itemId: 2030, modelIndex: 208},
    ];
    const power = analyzePower(graphOf(buildings));
    assert.equal(power.consumers, 5);
    assert.equal(power.counts.machine, 1);
    assert.equal(power.counts.inserter, 1);
    assert.equal(power.counts.station, 1);
    assert.equal(power.counts.sprayer, 1);
    assert.equal(power.counts.monitor, 1);
});

test('无电塔但有消费者 → 全部未覆盖并给出警告', () => {
    const power = analyzePower(graphOf([
        machine(10, {itemId: 2302, recipeId: IRON_RECIPE, x: 0, y: 0}),
    ]));
    assert.equal(power.ok, false);
    assert.equal(power.uncovered.length, 1);
    assert.ok(power.warnings.some((warning) => warning.code === ANALYSIS_WARNING.POWER_UNCOVERED));
});

test('分拣器平均功耗：待机+工作占比，白抓设备端容量600', () => {
    const graph = {
        inserters: new Map([
            [1, {index: 1, itemId: 2011, invalid: false}],
            [2, {index: 2, itemId: 2011, invalid: false}],
            [3, {index: 3, itemId: 2012, invalid: false}],
            [4, {index: 4, itemId: 2014, invalid: false, from: {kind: 'machine'}, to: {kind: 'belt'}}],
        ]),
    };
    const {inserters} = estimateInserterPower(graph, [
        {index: 1, utilization: 0.5}, // 9 + (18-9)*0.5 = 13.5
        {index: 2, utilization: 1},   // 18
        {index: 3, utilization: 0.5}, // 9 + (36-9)*0.5 = 22.5
        {index: 4, utilization: 0},   // 9（白抓空闲）
    ]);
    assert.equal(inserters.count, 4);
    assert.equal(inserters.totalKw, 63);
    assert.equal(inserters.idleOnlyKw, 36);
    assert.equal(inserters.fullWorkKw, 216);
    const mk1 = inserters.byLevel.find((entry) => entry.itemId === 2011);
    assert.equal(mk1.count, 2);
    assert.equal(mk1.averageDuty, 0.75);
    assert.equal(mk1.totalKw, 31.5);
    assert.equal(inserters.unverified.length, 0);
    const white = inserters.byLevel.find((entry) => entry.itemId === 2014);
    assert.equal(white.workKw, 144);
    assert.equal(white.capacityBasis, 'device 600 / belt-belt 4x');
});

test('白抓设备端耗电容量按600/min：flow 300 → 0.5', () => {
    const graph = {
        inserters: new Map([[1, {
            index: 1, itemId: 2014, invalid: false,
            from: {kind: 'machine'}, to: {kind: 'belt'},
        }]]),
    };
    const {inserters} = estimateInserterPower(graph, [{index: 1, flow: 300, capacity: 7200}]);
    // 设备端忽略 7200 容量，duty=300/600=0.5 → 9+(144-9)*0.5=76.5
    assert.equal(inserters.totalKw, 76.5);
    assert.equal(inserters.byLevel[0].averageDuty, 0.5);
});

test('白抓带↔带用4×带速容量：Mk.III flow 3600 → 0.5', () => {
    const graph = {
        inserters: new Map([[1, {
            index: 1, itemId: 2014, invalid: false,
            from: {kind: 'belt', index: 10}, to: {kind: 'belt', index: 11},
        }]]),
    };
    const {inserters} = estimateInserterPower(graph, [{index: 1, flow: 3600, capacity: 7200}]);
    assert.equal(inserters.totalKw, 76.5);
    assert.equal(inserters.byLevel[0].averageDuty, 0.5);
});

test('白抓设备端 flow 超过600按满载144kW', () => {
    const graph = {
        inserters: new Map([[1, {
            index: 1, itemId: 2014, invalid: false,
            from: {kind: 'machine'}, to: {kind: 'belt'},
        }]]),
    };
    const {inserters} = estimateInserterPower(graph, [{index: 1, flow: 900, capacity: 7200}]);
    assert.equal(inserters.totalKw, 144);
});

test('卫星配电站按官方半径供电（覆盖 26.5m / 连接 53.5m），且计入节点数', () => {
    const substation = (index, options = {}) => {
        const pole = powerPole(index, options);
        pole.itemId = 2212;
        pole.modelIndex = 68;
        return pole;
    };
    // 机器在 x=20（≈25.1m）：超出电塔 10.5m，但落在配电站 26.5m 覆盖内
    const covered = analyzePower(graphOf([
        substation(1, {x: 0, y: 0}),
        machine(10, {itemId: 2302, recipeId: IRON_RECIPE, x: 20, y: 0}),
    ]));
    assert.equal(covered.poles, 1);
    assert.equal(covered.substations, 1);
    assert.equal(covered.uncovered.length, 0);
    assert.equal(covered.ok, true);
    // x=25（≈31.4m）超出配电站覆盖 → 仍警告
    const far = analyzePower(graphOf([
        substation(1, {x: 0, y: 0}),
        machine(10, {itemId: 2302, recipeId: IRON_RECIPE, x: 25, y: 0}),
    ]));
    assert.equal(far.uncoveredWarning.length, 1);
    // 配电站与 30 格（≈37.7m）外的电塔：按较大连接距离 53.5m 连边，单电网
    const linked = analyzePower(graphOf([
        substation(1, {x: 0, y: 0}),
        powerPole(2, {x: 30, y: 0}),
        machine(10, {itemId: 2302, recipeId: IRON_RECIPE, x: 20, y: 0}),
    ]));
    assert.equal(linked.substations, 1);
    assert.equal(linked.networks, 1);
    assert.equal(linked.ok, true);
});

test('分拣器无流量时按待机功率计算', () => {
    const graph = {inserters: new Map([[1, {index: 1, itemId: 2013, invalid: false}]])};
    const {inserters} = estimateInserterPower(graph, []);
    assert.equal(inserters.totalKw, 9);
    assert.equal(inserters.byLevel[0].averageDuty, 0);
});
