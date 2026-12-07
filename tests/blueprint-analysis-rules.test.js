import test from 'node:test';
import assert from 'node:assert/strict';

import {
    beltPhysicalSpeed, beltTransportCapacity, inserterCapacity,
    parseBeltSignal, recipeFullRates, sprayLevelFromPoints, stackLayersFromSignal,
    PRODUCTION_MODE, proliferatorMultiplier, recipeAllowsExtraProduct, resolveProductionMode,
} from '../src/engine/blueprint/analysis/rules.js';

test('带信号 AAAABC：090004 = 900 速率/4 层/无喷涂', () => {
    const signal = parseBeltSignal([1007, 90004], {format: 'AAAABC'});
    assert.equal(signal.hasSignal, true);
    assert.equal(signal.speed, 900);
    assert.equal(signal.sprayPoints, 0);
    assert.equal(signal.sprayLevel, 0);
    assert.equal(signal.stackLayers, 4);
    assert.equal(signal.digits, '090004');
});

test('带信号 AAAABC：720001 = 7200 速率/1 层（钳制留给消费方）', () => {
    const signal = parseBeltSignal([1007, 720001], {format: 'AAAABC'});
    assert.equal(signal.speed, 7200);
    assert.equal(signal.stackLayers, 1);
    assert.equal(signal.speed > beltPhysicalSpeed(3), true);
});

test('带信号 BCAAAA：140900 = B1/C4/AAAA900', () => {
    const signal = parseBeltSignal([1007, 140900], {format: 'BCAAAA'});
    assert.equal(signal.hasSignal, true);
    assert.equal(signal.sprayPoints, 1);
    assert.equal(signal.sprayLevel, 1);
    assert.equal(signal.stackLayers, 4);
    assert.equal(signal.speed, 900);
});

test('参数第二位 0/缺失 = 无信号；0 作为速度 = 未给出生成速度', () => {
    const noSignal = parseBeltSignal([1007, 0]);
    assert.equal(noSignal.hasSignal, false);
    assert.equal(noSignal.stackLayers, 1);
    assert.equal(noSignal.speed, null);

    const empty = parseBeltSignal([]);
    assert.equal(empty.hasMarker, false);
    assert.equal(empty.hasSignal, false);

    const zeroSpeed = parseBeltSignal([1007, 4]);
    assert.equal(zeroSpeed.hasSignal, true);
    assert.equal(zeroSpeed.speed, null);
    assert.equal(zeroSpeed.stackLayers, 4);
});

test('C=0 按 1 层、C>4 按 4 层；B 映射 0/1/2..3/4..9', () => {
    assert.equal(stackLayersFromSignal(0), 1);
    assert.equal(stackLayersFromSignal(1), 1);
    assert.equal(stackLayersFromSignal(4), 4);
    assert.equal(stackLayersFromSignal(9), 4);

    assert.equal(sprayLevelFromPoints(0), 0);
    assert.equal(sprayLevelFromPoints(1), 1);
    assert.equal(sprayLevelFromPoints(2), 2);
    assert.equal(sprayLevelFromPoints(3), 2);
    assert.equal(sprayLevelFromPoints(4), 3);
    assert.equal(sprayLevelFromPoints(9), 3);
});

test('超过六位的信号视为非法并忽略', () => {
    const signal = parseBeltSignal([1007, 1234567]);
    assert.equal(signal.invalid, true);
    assert.equal(signal.hasSignal, false);
});

test('物理带速与运输容量', () => {
    assert.equal(beltPhysicalSpeed(1), 360);
    assert.equal(beltPhysicalSpeed(2), 720);
    assert.equal(beltPhysicalSpeed(3), 1800);
    assert.equal(beltTransportCapacity(3, 4), 7200);
    assert.equal(beltTransportCapacity(1, 0), 360);
});

test('分拣器额定运力：黄/绿/蓝跨度 1..3 与白抓 4×带级', () => {
    assert.deepEqual([1, 2, 3].map((distance) => inserterCapacity(2011, distance)), [90, 45, 30]);
    assert.deepEqual([1, 2, 3].map((distance) => inserterCapacity(2012, distance)), [180, 90, 60]);
    assert.deepEqual([1, 2, 3].map((distance) => inserterCapacity(2013, distance)), [360, 180, 120]);
    assert.equal(inserterCapacity(2014, 1, 3), 7200);
    assert.equal(inserterCapacity(2014, 3, 1), 1440);
});

test('配方满负荷速率：铁块 60/min，制造台 Mk.I 的齿轮按 0.75 倍', () => {
    const iron = {TimeSpend: 60, Items: [1001], ItemCounts: [1], Results: [1101], ResultCounts: [1]};
    assert.equal(recipeFullRates(iron, 1).craftsPerMinute, 60);
    assert.equal(recipeFullRates(iron, 0.75).craftsPerMinute, 45);

    const gear = {TimeSpend: 60, Items: [1101], ItemCounts: [1], Results: [1201], ResultCounts: [1]};
    assert.equal(recipeFullRates(gear, 0.75).craftsPerMinute, 45);
});

test('增产倍率：产品模式乘产出、加速模式乘速率；无等级返回 1', () => {
    assert.equal(proliferatorMultiplier(3, PRODUCTION_MODE.PRODUCT), 1.25);
    assert.equal(proliferatorMultiplier(3, PRODUCTION_MODE.SPEED), 2);
    assert.equal(proliferatorMultiplier(0, PRODUCTION_MODE.PRODUCT), 1);
    assert.equal(proliferatorMultiplier(2, 0), 1);
});

test('配方可否额外产出：Proliferator 位掩码 bit1；缺字段按可增产', () => {
    assert.equal(recipeAllowsExtraProduct({Proliferator: 3}), true, '3 = 可加速 + 可增产');
    assert.equal(recipeAllowsExtraProduct({Proliferator: 1}), false, '1 = 只能加速（X射线裂解等）');
    assert.equal(recipeAllowsExtraProduct({Proliferator: 0}), false, '0 = 不可增产');
    assert.equal(recipeAllowsExtraProduct({}), true, '数据集缺字段时不阻断');
});

test('机器增产模式：forceAccMode 关闭且配方可增产才是额外产出', () => {
    assert.equal(resolveProductionMode(false, {Proliferator: 3}), PRODUCTION_MODE.PRODUCT);
    assert.equal(resolveProductionMode(true, {Proliferator: 3}), PRODUCTION_MODE.SPEED);
    assert.equal(resolveProductionMode(false, {Proliferator: 1}), PRODUCTION_MODE.SPEED,
        '只能加速的配方即使开关停在额外产出也按加速');
});

test('rate 标记模式：parameters[1] 是生成速度而不是六位信号', () => {
    const rate = parseBeltSignal([1007, 120], {markerMode: 'rate'});
    assert.equal(rate.hasMarker, true);
    assert.equal(rate.hasSignal, false);
    assert.equal(rate.speed, 120);
    assert.equal(rate.sprayLevel, 0);
    assert.equal(rate.stackLayers, 1);
    assert.equal(rate.markerMode, 'rate');

    const big = parseBeltSignal([1007, 90004], {markerMode: 'rate'});
    assert.equal(big.speed, 90004, '超物理带速由消费方钳制');
    assert.equal(big.sprayLevel, 0);
});
