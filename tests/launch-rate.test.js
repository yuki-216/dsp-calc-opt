import test from 'node:test';
import assert from 'node:assert/strict';

import {expandLaunchNeeds, launchAveragePowerMW, launchDeviceCount, launchDeviceCountExact, launchPeakPowerMW, launchPowerSummary, launchSprayMultiplier} from '../src/launch-rate.js';

test('喷涂加速乘区与反编译 accTableMilli 一致（等级经 Ability 1/2/4 映射）', () => {
    assert.equal(launchSprayMultiplier(0), 1);
    assert.equal(launchSprayMultiplier(1), 1.25);
    assert.equal(launchSprayMultiplier(2), 1.5);
    assert.equal(launchSprayMultiplier(3), 2);
    assert.equal(launchSprayMultiplier(99), 2);
});

test('发射台数按基础速率与喷涂乘区进1计算', () => {
    assert.equal(launchDeviceCount(30, '太阳帆发射', 0), 1);
    assert.equal(launchDeviceCount(31, '太阳帆发射', 0), 2);
    assert.equal(launchDeviceCount(60, '太阳帆发射', 3), 1);
    assert.equal(launchDeviceCount(7.5, '火箭发射', 0), 1);
    assert.equal(launchDeviceCount(15, '火箭发射', 1), 2);
    assert.equal(launchDeviceCount(0, '太阳帆发射', 3), 0);
    assert.equal(launchDeviceCount(30, '未知发射', 0), 0);
});

test('发射台数精确分数与正常行工厂数同口径', () => {
    assert.ok(Math.abs(launchDeviceCountExact(60, '太阳帆发射', 3) - 1) < 1e-9);
    assert.equal(launchDeviceCountExact(30, '太阳帆发射', 0), 1);
    assert.equal(launchDeviceCountExact(0, '太阳帆发射', 0), 0);
});

test('发射功率：工作1.8MW/待机0.06MW，喷涂增幅走千分比功率表', () => {
    assert.ok(Math.abs(launchPeakPowerMW(0) - 1.8) < 1e-9);
    assert.ok(Math.abs(launchPeakPowerMW(3) - 4.5) < 1e-9);
    assert.ok(Math.abs(launchAveragePowerMW(30, '太阳帆发射', 0) - 1.8) < 1e-9);
    // 半载：待机与工作各半 → (0.06+1.8)/2 = 0.93MW
    assert.ok(Math.abs(launchAveragePowerMW(15, '太阳帆发射', 0) - 0.93) < 1e-9);
    assert.ok(Math.abs(launchAveragePowerMW(60, '太阳帆发射', 3) - 4.5) < 1e-9);
    const summary = launchPowerSummary({'太阳帆发射': 30, '火箭发射': 7.5}, {'太阳帆发射': 0, '火箭发射': 0});
    assert.deepEqual(summary.counts, {'电磁轨道弹射器': 1, '垂直发射井': 1});
    assert.ok(Math.abs(summary.totalMW - 3.6) < 1e-9);
});

test('expandLaunchNeeds 把伪项并入弹射物需求并移除伪项', () => {
    assert.deepEqual(
        expandLaunchNeeds({'太阳帆发射': 60, '太阳帆': 10, '铁块': 30}),
        {'太阳帆': 70, '铁块': 30},
    );
    assert.deepEqual(expandLaunchNeeds({'火箭发射': 7.5}), {'小型运载火箭': 7.5});
    assert.deepEqual(expandLaunchNeeds({'太阳帆发射': 0, '铁块': 30}), {'铁块': 30});
    // 已矿化发射项不展开（视为外部发射供给）
    assert.deepEqual(expandLaunchNeeds({'太阳帆发射': 60}, new Set(['太阳帆发射'])), {});
});
