import test from 'node:test';
import assert from 'node:assert/strict';

import {expandLaunchNeeds, launchDeviceCount, launchSprayMultiplier} from '../src/launch-rate.js';

test('喷涂加速乘区与反编译 accTableMilli 一致', () => {
    assert.equal(launchSprayMultiplier(0), 1);
    assert.equal(launchSprayMultiplier(1), 1.25);
    assert.equal(launchSprayMultiplier(2), 1.5);
    assert.equal(launchSprayMultiplier(3), 1.75);
    assert.equal(launchSprayMultiplier(99), 3.5);
});

test('发射台数按基础速率与喷涂乘区进1计算', () => {
    assert.equal(launchDeviceCount(30, '太阳帆发射', 0), 1);
    assert.equal(launchDeviceCount(31, '太阳帆发射', 0), 2);
    assert.equal(launchDeviceCount(60, '太阳帆发射', 3), 2);
    assert.equal(launchDeviceCount(7.5, '火箭发射', 0), 1);
    assert.equal(launchDeviceCount(15, '火箭发射', 1), 2);
    assert.equal(launchDeviceCount(0, '太阳帆发射', 3), 0);
    assert.equal(launchDeviceCount(30, '未知发射', 0), 0);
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
