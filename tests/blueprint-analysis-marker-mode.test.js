import test from 'node:test';
import assert from 'node:assert/strict';

import {analyzeBlueprint} from '../src/engine/blueprint/analysis/analyze.js';
import {ANALYSIS_ERROR} from '../src/engine/blueprint/analysis/rules.js';
import {
    createVanillaAnalysisContext, itemId, recipeId,
    makeDoc, belt, inserter, machine,
} from './helpers/blueprint-fixture.js';

const ctx = createVanillaAnalysisContext();
const IRON_ORE = itemId('铁矿');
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

/** 两条独立产线：原料带速率 30 与 60；信号模式下会解析出 B=3/B=6 两个喷涂等级 */
function makeRateBlueprint(description) {
    const buildings = [];
    for (const [offset, rate] of [[0, 30], [1, 60]]) {
        const input = chain(1 + offset * 100, 3, {x: offset * 20, parameters: [IRON_ORE, rate]});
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

test('戴森球盒子蓝图：parameters[1]=速率，不误判为喷涂等级', () => {
    const report = analyzeBlueprint(makeRateBlueprint('戴森球盒子生成；需确认所有原料及副产物出口'), ctx);
    assert.equal(report.ok, true, report.message);
    assert.equal(report.spray.level, 0);
    assert.equal(report.diagnostics.markerMode, 'rate');
    const plate = report.products.find((product) => product.itemId === itemId('铁块'));
    assert.ok(plate);
    // 两条产线分别供 30/60，合计 90
    assert.ok(Math.abs(plate.rate - 90) < 1e-6, `实际 ${plate.rate}`);
});

test('普通描述仍按六位信号：30/60 被解析成 B=3/B=6 → 多喷涂等级', () => {
    const report = analyzeBlueprint(makeRateBlueprint('普通测试蓝图'), ctx);
    assert.equal(report.ok, false);
    assert.equal(report.code, ANALYSIS_ERROR.MULTI_PROLIFERATOR);
    assert.equal(report.diagnostics.markerMode, 'signal');
});

test('显式 markerMode=rate 可覆盖描述', () => {
    const rateCtx = {...ctx, markerMode: 'rate'};
    const report = analyzeBlueprint(makeRateBlueprint('普通测试蓝图'), rateCtx);
    assert.equal(report.ok, true, report.message);
    assert.equal(report.spray.level, 0);
});
