import test from 'node:test';
import assert from 'node:assert/strict';

import {optimizeBlueprint} from '../src/engine/blueprint/analysis/optimize.js';
import {regeneratePowerCoverage} from '../src/engine/blueprint/analysis/power-repair.js';
import {analyzeBlueprint} from '../src/engine/blueprint/analysis/analyze.js';
import {decodeBlueprint} from '../src/engine/blueprint/codec/index.js';
import {
    createVanillaAnalysisContext, itemId, recipeId,
    makeDoc, belt, inserter, machine, powerPole,
} from './helpers/blueprint-fixture.js';

const ctx = createVanillaAnalysisContext();
const IRON_ORE = itemId('铁矿');
const IRON_PLATE = itemId('铁块');
const IRON_RECIPE = recipeId('铁块', 1);

function chain(start, length, {x = 0, y = 0, itemId: beltItem = 2001, parameters = []} = {}) {
    const buildings = [];
    for (let i = 0; i < length; i += 1) {
        const index = start + i;
        buildings.push(belt(index, {
            itemId: beltItem,
            x: x + i,
            y,
            output: i < length - 1 ? index + 1 : -1,
            parameters: i === 0 ? parameters : [],
        }));
    }
    return {buildings, first: start, last: start + length - 1};
}

/** 4 台熔炉共享一条 Mk.I 铁矿输入带：满负荷需求 420 > 360，触发供应不足。 */
function makeMixedRowDoc({machineItems = [2315, 2315, 2315, 2302], inputLevels = [3, 3, 3, 3]} = {}) {
    const input = chain(1, 24, {y: 0, parameters: [IRON_ORE, 0]});
    const buildings = [...input.buildings];
    for (let i = 0; i < 4; i += 1) {
        const output = chain(100 + i * 5, 2, {y: 5 + i * 3});
        const mx = i * 4;
        const my = 2.5;
        buildings.push(...output.buildings);
        buildings.push(machine(200 + i, {
            itemId: machineItems[i], recipeId: IRON_RECIPE, x: mx, y: my,
        }));
        buildings.push(inserter(300 + i, {
            level: inputLevels[i],
            from: input.first + 2 + i * 4, to: 200 + i,
            x: 2 + i * 4, y: 0, x2: mx, y2: my, distance: 2,
        }));
        buildings.push(inserter(400 + i, {
            level: 3, from: 200 + i, to: output.first,
            x: mx, y: my, x2: 0, y2: 5 + i * 3, distance: 2,
        }));
    }
    buildings.push(powerPole(500, {x: 6, y: 5}));
    return makeDoc(buildings);
}

test('设备等级调换：只交换现有等级位置，高等级移到最远端', () => {
    const doc = makeMixedRowDoc();
    const beforeItems = doc.buildings
        .filter((building) => building.index >= 200 && building.index < 204)
        .sort((a, b) => a.localOffset.x - b.localOffset.x)
        .map((building) => building.itemId);
    assert.deepEqual(beforeItems, [2315, 2315, 2315, 2302]);

    const result = optimizeBlueprint(doc, ctx, {
        includeBelts: false,
        includeInserters: false,
        includeMachineSwaps: true,
        powerRepair: 'off',
        maxRounds: 1,
    });
    assert.equal(result.ok, true, result.message);
    const decoded = decodeBlueprint(result.blueprint, true);
    const afterItems = decoded.buildings
        .filter((building) => building.index >= 200 && building.index < 204)
        .sort((a, b) => a.localOffset.x - b.localOffset.x)
        .map((building) => building.itemId);
    assert.deepEqual(afterItems, [2302, 2315, 2315, 2315], '高等级应到最远端');
    assert.deepEqual([...afterItems].sort(), [...beforeItems].sort(), '等级多重集必须保持不变');
    assert.ok(result.diff.some((entry) => entry.kind === 'machine' && entry.change === 'modified'));
    assert.ok(result.modules.find((entry) => entry.id === 'machineSwap')?.changes > 0);
    const plate = result.after.products.find((product) => product.itemId === IRON_PLATE && product.kind === 'final');
    assert.ok(plate && plate.rate > 0);
});

test('分拣器等级调换：只交换等级位置，低等级到上游，等级数量不变', () => {
    const doc = makeMixedRowDoc({inputLevels: [4, 3, 4, 3]});
    const result = optimizeBlueprint(doc, ctx, {
        includeBelts: false,
        includeInserters: false,
        includeInserterSwaps: true,
        powerRepair: 'off',
        maxRounds: 1,
    });
    assert.equal(result.ok, true, result.message);
    const decoded = decodeBlueprint(result.blueprint, true);
    const inputArms = decoded.buildings
        .filter((building) => building.index >= 300 && building.index < 304)
        .sort((a, b) => a.localOffset.x - b.localOffset.x);
    assert.deepEqual(inputArms.map((building) => building.itemId), [2013, 2013, 2014, 2014]);
    assert.deepEqual(
        inputArms.map((building) => building.itemId).sort(),
        [2013, 2013, 2014, 2014].sort(),
        '分拣器等级多重集必须保持不变',
    );
    assert.ok(result.diff.some((entry) => entry.kind === 'inserter'));
    assert.ok(result.modules.find((entry) => entry.id === 'inserterSwap')?.changes > 0);
});

test('电力补塔：无电塔蓝图自动补 2201 并保持产物', () => {
    const input = chain(1, 3, {y: 0, parameters: [IRON_ORE, 0]});
    const output = chain(10, 2, {y: 5});
    const doc = makeDoc([
        ...input.buildings,
        ...output.buildings,
        machine(100, {itemId: 2302, recipeId: IRON_RECIPE, x: 0, y: 2.5}),
        inserter(200, {level: 3, from: input.last, to: 100, x: 2, y: 0, x2: 2, y2: 2.5}),
        inserter(201, {level: 3, from: 100, to: output.first, x: 2, y: 2.5, x2: 0, y2: 5}),
    ]);
    const result = optimizeBlueprint(doc, ctx, {
        includeBelts: false,
        includeInserters: false,
        powerRepair: 'warning',
        maxRounds: 1,
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.verified, true);
    assert.ok(result.after.power?.ok, '补塔后应通过供电覆盖/单网');
    assert.ok(result.after.power.poles > 0);
    assert.ok(result.diff.some((entry) => entry.kind === 'power' && entry.change === 'added'));
    const added = result.modules.find((entry) => entry.id === 'powerRepair');
    assert.ok(added?.added > 0 || added?.changes > 0);
    const plate = result.after.products.find((product) => product.itemId === IRON_PLATE && product.kind === 'final');
    assert.ok(plate && Math.abs(plate.rate - 60) < 1e-6);
});

test('电力补塔：warning 不修宽口径提示，hint 模式连提示一起修', () => {
    // 已有电塔 x=0，消费者 x=9：宽口径未覆盖、窄口径覆盖。
    const input = chain(20, 3, {x: 9, y: 0, parameters: [IRON_ORE, 0]});
    const output = chain(30, 2, {x: 9, y: 5});
    const doc = makeDoc([
        ...input.buildings,
        ...output.buildings,
        machine(100, {itemId: 2302, recipeId: IRON_RECIPE, x: 9, y: 2.5}),
        inserter(200, {level: 3, from: input.first, to: 100, x: 9, y: 0, x2: 9, y2: 2.5}),
        inserter(201, {level: 3, from: 100, to: output.first, x: 9, y: 2.5, x2: 9, y2: 5}),
        powerPole(500, {x: 0, y: 0}),
    ]);
    const warning = optimizeBlueprint(doc, ctx, {
        includeBelts: false,
        includeInserters: false,
        powerRepair: 'warning',
        maxRounds: 1,
    });
    assert.equal(warning.ok, true, warning.message);
    assert.equal(warning.diff.some((entry) => entry.kind === 'power'), false,
        'warning 模式不应为仅宽口径提示加塔');

    const hint = optimizeBlueprint(doc, ctx, {
        includeBelts: false,
        includeInserters: false,
        powerRepair: 'hint',
        maxRounds: 1,
    });
    assert.equal(hint.ok, true, hint.message);
    assert.ok(hint.diff.some((entry) => entry.kind === 'power' && entry.change === 'added'));
    assert.equal(hint.after.power?.uncoveredHint, 0);
    assert.equal(hint.after.power?.uncoveredWarning, 0);
});

test('电力补塔：warning 模式把窄口径多电网桥接成单网', () => {
    const input = chain(1, 3, {y: 0, parameters: [IRON_ORE, 0]});
    const output = chain(10, 2, {y: 5});
    const doc = makeDoc([
        ...input.buildings,
        ...output.buildings,
        machine(100, {itemId: 2302, recipeId: IRON_RECIPE, x: 0, y: 2.5}),
        inserter(200, {level: 3, from: input.last, to: 100, x: 2, y: 0, x2: 2, y2: 2.5}),
        inserter(201, {level: 3, from: 100, to: output.first, x: 2, y: 2.5, x2: 0, y2: 5}),
        powerPole(500, {x: 0, y: 0}),
        powerPole(501, {x: 0, y: 18.2}),
    ]);
    const before = optimizeBlueprint(doc, ctx, {
        includeBelts: false,
        includeInserters: false,
        powerRepair: 'off',
        maxRounds: 1,
    });
    assert.equal(before.ok, true, before.message);
    assert.ok(before.after.power.networks > 1, '样本应存在多电网');

    const result = optimizeBlueprint(doc, ctx, {
        includeBelts: false,
        includeInserters: false,
        powerRepair: 'warning',
        maxRounds: 1,
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.after.power.networks, 1);
    assert.ok(result.after.power.ok);
    assert.ok(result.diff.some((entry) => entry.kind === 'power' && entry.change === 'added'));
});

test('电力重建：删除全部旧电塔，用最小覆盖重建并保持产物', () => {
    const input = chain(1, 3, {y: 0, parameters: [IRON_ORE, 0]});
    const output = chain(10, 2, {y: 5});
    const doc = makeDoc([
        ...input.buildings,
        ...output.buildings,
        machine(100, {itemId: 2302, recipeId: IRON_RECIPE, x: 0, y: 2.5}),
        inserter(200, {level: 3, from: input.last, to: 100, x: 2, y: 0, x2: 2, y2: 2.5}),
        inserter(201, {level: 3, from: 100, to: output.first, x: 2, y: 2.5, x2: 0, y2: 5}),
        powerPole(500, {x: 5, y: 5}),
        powerPole(501, {x: 20, y: 20}),
        powerPole(502, {x: 30, y: 30}),
    ]);
    const result = optimizeBlueprint(doc, ctx, {
        includeBelts: false,
        includeInserters: false,
        powerRepair: 'regenerate-warning',
        maxRounds: 1,
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.verified, true);
    assert.equal(result.before.power.poles, 3);
    assert.ok(result.after.power.poles < 3, '重建后应减少电塔数量');
    assert.ok(result.after.power.ok);
    const powerDiff = result.diff.filter((entry) => entry.kind === 'power');
    assert.ok(powerDiff.some((entry) => entry.change === 'removed'));
    assert.ok(powerDiff.some((entry) => entry.change === 'added'));
    const module = result.modules.find((entry) => entry.id === 'powerRegenerate');
    assert.ok(module);
    assert.ok(module.removed >= 3);
    assert.ok(module.added > 0);
    const plate = result.after.products.find((product) => product.itemId === IRON_PLATE && product.kind === 'final');
    assert.ok(plate && plate.rate > 0);

    // 对重建结果再次重建应幂等。
    const decoded = decodeBlueprint(result.blueprint, true);
    const again = optimizeBlueprint(decoded, ctx, {
        includeBelts: false,
        includeInserters: false,
        powerRepair: 'regenerate-warning',
        maxRounds: 1,
    });
    assert.equal(again.ok, true, again.message);
    assert.equal(again.diff.filter((entry) => entry.kind === 'power').length, 0);
    assert.equal(again.after.power.poles, result.after.power.poles);
});


test('电力重建：没有消费者时删除全部旧电塔', () => {
    const doc = makeDoc([
        belt(1, {x: 0, y: 0, parameters: [IRON_ORE, 0]}),
        powerPole(500, {x: 5, y: 5}),
    ]);
    const report = analyzeBlueprint(doc, ctx);
    const result = regeneratePowerCoverage(doc, report, ctx, new Map(), {powerRepair: 'warning'});
    assert.ok(result?.doc);
    assert.equal(result.removed, 1);
    assert.equal(result.added, 0);
    assert.equal(result.doc.buildings.filter((building) => building.itemId === 2201).length, 0);
});

test('电力重建：多 Area 拒绝删除旧塔', () => {
    const input = chain(1, 3, {y: 0, parameters: [IRON_ORE, 0]});
    const output = chain(10, 2, {y: 5});
    const area = {
        index: 0, parentIndex: -1, tropicAnchor: 0, areaSegments: 200,
        anchorLocalOffsetX: 0, anchorLocalOffsetY: 0, width: 100, height: 100,
    };
    const doc = makeDoc([
        ...input.buildings,
        ...output.buildings,
        machine(100, {itemId: 2302, recipeId: IRON_RECIPE, x: 0, y: 2.5}),
        inserter(200, {level: 3, from: input.last, to: 100, x: 2, y: 0, x2: 2, y2: 2.5}),
        inserter(201, {level: 3, from: 100, to: output.first, x: 2, y: 2.5, x2: 0, y2: 5}),
        powerPole(500, {x: 5, y: 5}),
    ], [area, {...area, index: 1}]);
    const result = optimizeBlueprint(doc, ctx, {
        includeBelts: false,
        includeInserters: false,
        powerRepair: 'regenerate-warning',
        maxRounds: 1,
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.diff.some((entry) => entry.kind === 'power'), false);
    assert.ok(result.warnings.some((warning) => warning.includes('多 Area')));
});

test('电力重建：hint 口径按宽格距重建并消除提示', () => {
    const input = chain(1, 3, {y: 0, parameters: [IRON_ORE, 0]});
    const output = chain(10, 2, {y: 5});
    const doc = makeDoc([
        ...input.buildings,
        ...output.buildings,
        machine(100, {itemId: 2302, recipeId: IRON_RECIPE, x: 0, y: 2.5}),
        inserter(200, {level: 3, from: input.last, to: 100, x: 2, y: 0, x2: 2, y2: 2.5}),
        inserter(201, {level: 3, from: 100, to: output.first, x: 2, y: 2.5, x2: 0, y2: 5}),
        powerPole(500, {x: 20, y: 20}),
    ]);
    const result = optimizeBlueprint(doc, ctx, {
        includeBelts: false,
        includeInserters: false,
        powerRepair: 'regenerate-hint',
        maxRounds: 1,
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.after.power.ok, true);
    assert.equal(result.after.power.uncoveredWarning, 0);
    assert.equal(result.after.power.uncoveredHint, 0);
    assert.equal(result.after.power.networksWide, 1);
    assert.ok(result.diff.some((entry) => entry.kind === 'power' && entry.change === 'removed'));
    assert.ok(result.diff.some((entry) => entry.kind === 'power' && entry.change === 'added'));
});
