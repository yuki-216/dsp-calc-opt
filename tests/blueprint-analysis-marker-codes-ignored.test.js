import test from 'node:test';
import assert from 'node:assert/strict';

import {analyzeBlueprint} from '../src/engine/blueprint/analysis/analyze.js';
import {
    createVanillaAnalysisContext, itemId, recipeId,
    makeDoc, belt, inserter, machine,
} from './helpers/blueprint-fixture.js';

const ctx = createVanillaAnalysisContext();
const IRON_ORE = itemId('铁矿');
const IRON_PLATE = itemId('铁块');
const IRON_RECIPE = recipeId('铁块', 1);

function chain(start, length, {x = 0, y = 0, parameters = []} = {}) {
    const buildings = [];
    for (let i = 0; i < length; i += 1) {
        const index = start + i;
        buildings.push(belt(index, {
            x: x + i,
            y,
            output: i < length - 1 ? index + 1 : -1,
            parameters: i === 0 ? parameters : [],
        }));
    }
    return {buildings, first: start, last: start + length - 1};
}

/** 两条独立产线：原料带第二位分别为 30 与 60（速率或旧信号数字） */
function makeMarkerBlueprint(description, secondValues = [30, 60]) {
    const buildings = [];
    for (const [offset, second] of secondValues.entries()) {
        const input = chain(1 + offset * 100, 3, {x: offset * 20, parameters: [IRON_ORE, second]});
        const output = chain(10 + offset * 100, 2, {x: offset * 20, y: 5});
        buildings.push(
            ...input.buildings, ...output.buildings,
            machine(1000 + offset, {itemId: 2302, recipeId: IRON_RECIPE, x: offset * 20, y: 2.5}),
            inserter(2000 + offset, {
                from: input.last, to: 1000 + offset,
                x: offset * 20 + 2, y: 0, x2: offset * 20, y2: 2.5,
            }),
            inserter(3000 + offset, {
                from: 1000 + offset, to: output.first,
                x: offset * 20, y: 2.5, x2: offset * 20, y2: 5,
            }),
        );
    }
    const doc = makeDoc(buildings);
    doc.description = description;
    return doc;
}

function assertFullBelt(report) {
    assert.equal(report.ok, true, report.message);
    assert.equal(report.spray.level, 0);
    assert.equal(Object.hasOwn(report.diagnostics, 'markerMode'), false);
    const plate = report.products.find((product) => product.itemId === IRON_PLATE);
    assert.ok(plate, '应产出铁块');
    // 两条产线各受机器需求限制为 60/min；原料标记第二位不参与供料
    assert.ok(Math.abs(plate.rate - 120) < 1e-6, `实际 ${plate.rate}`);
}

test('戴森球盒子速率标记：parameters[1] 不参与供料', () => {
    assertFullBelt(analyzeBlueprint(makeMarkerBlueprint('戴森球盒子生成；需确认所有原料及副产物出口'), ctx));
});

test('普通六位信号：parameters[1] 不再解析为喷涂/层数', () => {
    assertFullBelt(analyzeBlueprint(makeMarkerBlueprint('普通测试蓝图'), ctx));
});

test('旧 markerMode 选项不再影响分析', () => {
    const rateCtx = {...ctx, markerMode: 'rate'};
    assertFullBelt(analyzeBlueprint(makeMarkerBlueprint('普通测试蓝图'), rateCtx));
});
