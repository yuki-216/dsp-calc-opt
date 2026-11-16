import test from 'node:test';
import assert from 'node:assert/strict';

import {planDoubleRow, doubleRowEligible} from '../src/engine/blueprint/layout/density/double-row.js';
import {ROW_GEOMETRY} from '../src/engine/blueprint/layout/geometry.js';

function basePlan({nIn = 2, nOut = 2, spacing = 4} = {}) {
    const halfAcross = 1;
    const mY = 5;
    const inLanes = Array.from({length: nIn}, (_, k) => ({
        item: `in${k}`, rate: 60, k, dist: k + 1, mode: 'source',
        y: mY - halfAcross - 1 - k,
    }));
    const outLanes = Array.from({length: nOut}, (_, k) => ({
        item: `out${k}`, rate: 60, k, dist: k + 1, mode: 'leftover',
        y: mY + halfAcross + 1 + k,
    }));
    return {
        geo: ROW_GEOMETRY[2], halfAcross, spacing,
        size: {along: 3, across: 3},
        mY, inLanes, outLanes,
    };
}

function specsOf(capacities) {
    return capacities.map((capacity, index) => ({
        levelIndex: index % 2, capacity, itemId: 2303 + (index % 2),
    }));
}

test('planDoubleRow:下排 ceil / 上排 floor，多输入嵌套 U 列、多输出上下错位', () => {
    const specs = specsOf([1, 1, 2, 2]);
    const row = {
        kind: 2, count: 4, mainItem: '齿轮',
        inputs: {in0: 120, in1: 120}, outputs: {out0: 120, out1: 120},
    };
    const plan = planDoubleRow(row, basePlan(), {specs, actualUnits: 4, density: {}});
    assert.ok(plan);
    assert.equal(plan.lowerCount, 2);
    assert.equal(plan.upperCount, 2);
    assert.equal(plan.mYUpper, 10); // 输出带栈中心镜像：mY=5, out y=7/8, axis=7.5
    assert.deepEqual(plan.inputs.map((lane) => lane.uCol), [-1, -2]);
    assert.deepEqual(plan.inputs.map((lane) => lane.armOffset), [-1, 0]);
    assert.deepEqual(plan.outputs.map((lane) => [lane.lowerOffset, lane.upperOffset]),
        [[-1, 0], [0, 1]]);
    // 路线：下排东→西，上排西→东；高等级落在上排东端。
    const upperEast = plan.machines.find((machine) => machine.side === 'upper' && machine.i === 1);
    assert.equal(upperEast.spec.capacity, 2);
    const weightSum = plan.machines.reduce((sum, machine) => sum + machine.weight, 0);
    assert.ok(Math.abs(weightSum - 1) < 1e-9);
});

test('planDoubleRow:奇数台多出的一台在下排东端', () => {
    const specs = specsOf([1, 1, 1]);
    const row = {kind: 2, count: 3, mainItem: '齿轮', inputs: {in0: 60, in1: 60}, outputs: {out0: 60}};
    const plan = planDoubleRow(row, basePlan({nIn: 2, nOut: 1}), {specs, actualUnits: 3, density: {}});
    assert.ok(plan);
    assert.equal(plan.lowerCount, 2);
    assert.equal(plan.upperCount, 1);
    assert.equal(plan.machines.filter((machine) => machine.side === 'lower').length, 2);
    assert.equal(plan.machines.filter((machine) => machine.side === 'upper').length, 1);
});

test('planDoubleRow:类型/台数/回流/超额道数不满足时返回 null', () => {
    const specs = specsOf([1, 1]);
    const okRow = {kind: 2, count: 2, mainItem: '齿轮', inputs: {in0: 60}, outputs: {out0: 60}};
    const okPlan = basePlan({nIn: 1, nOut: 1});
    assert.equal(doubleRowEligible(okRow, okPlan), true);
    assert.ok(planDoubleRow(okRow, okPlan, {specs, actualUnits: 2, density: {}}));
    assert.equal(planDoubleRow({...okRow, kind: 3}, okPlan, {specs, actualUnits: 2, density: {}}), null);
    assert.equal(planDoubleRow({...okRow, count: 1}, okPlan, {specs: specs.slice(0, 1), actualUnits: 1, density: {}}), null);
    assert.equal(planDoubleRow({...okRow, inputs: {out0: 1}}, okPlan, {specs, actualUnits: 2, density: {}}), null);
    const tooMany = basePlan({nIn: 4, nOut: 1});
    assert.equal(planDoubleRow(okRow, tooMany, {specs, actualUnits: 2, density: {}}), null);
});
