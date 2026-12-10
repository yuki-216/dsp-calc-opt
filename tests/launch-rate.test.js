import test from 'node:test';
import assert from 'node:assert/strict';

import {launchDeviceCount, launchSprayMultiplier} from '../src/launch-rate.js';

test('喷涂加速乘区与反编译 accTableMilli 一致', () => {
    assert.equal(launchSprayMultiplier(0), 1);
    assert.equal(launchSprayMultiplier(1), 1.25);
    assert.equal(launchSprayMultiplier(2), 1.5);
    assert.equal(launchSprayMultiplier(3), 1.75);
    assert.equal(launchSprayMultiplier(99), 3.5);
});

test('发射台数按基础速率与喷涂乘区进1计算', () => {
    assert.equal(launchDeviceCount(30, '太阳帆', 0), 1);
    assert.equal(launchDeviceCount(31, '太阳帆', 0), 2);
    assert.equal(launchDeviceCount(60, '太阳帆', 3), 2);
    assert.equal(launchDeviceCount(7.5, '小型运载火箭', 0), 1);
    assert.equal(launchDeviceCount(15, '小型运载火箭', 1), 2);
    assert.equal(launchDeviceCount(0, '太阳帆', 3), 0);
    assert.equal(launchDeviceCount(30, '未知物品', 0), 0);
});
