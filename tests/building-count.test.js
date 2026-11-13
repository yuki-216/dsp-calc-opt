import test from 'node:test';
import assert from 'node:assert/strict';

import {count_buildings} from '../src/building-count.js';

test('count_buildings:每个配方的设备数先上取整再累加', () => {
    const details = {
        齿轮: {factoryName: '制造台 Mk.III', 设备数量: 2.2},
        铁块: {factoryName: '熔炉', 设备数量: 1.01},
        铜块: {factoryName: '化工厂', 设备数量: 0.2},
        电力: {factoryName: '火力发电厂', 设备数量: 1.2},
    };
    // 3 + 2 + 1 + 2
    assert.equal(count_buildings(details), 8);
});

test('count_buildings:研究站按层数堆叠,ceil(ceil(n)/层数)', () => {
    const details = {
        A: {factoryName: '研究站', 设备数量: 30},    // ceil(30/15) = 2
        B: {factoryName: '研究站', 设备数量: 30.1},  // ceil(31/15) = 3
        C: {factoryName: '研究站', 设备数量: 31},    // ceil(31/15) = 3
    };
    assert.equal(count_buildings(details, {stack_research_lab: 15}), 8);
    // 层数 3:10 + 11 + 11
    assert.equal(count_buildings(details, {stack_research_lab: 3}), 32);
    // 非法层数回退为 1(不堆叠)
    assert.equal(count_buildings(details, {stack_research_lab: 0}), 30 + 31 + 31);
});

test('count_buildings:挖矿机/原油萃取站/分馏塔/轨道采集器不计入', () => {
    const details = {
        铁矿: {factoryName: '挖矿机', 设备数量: 5},
        原油: {factoryName: '原油萃取站', 设备数量: 2},
        重氢: {factoryName: '分馏塔', 设备数量: 4},
        氢: {factoryName: '轨道采集器', 设备数量: 3},
        电力: {factoryName: '火力发电厂', 设备数量: 1.2},
    };
    assert.equal(count_buildings(details), 2);
});

test('count_buildings:零/负数/空输入安全', () => {
    assert.equal(count_buildings({}), 0);
    assert.equal(count_buildings(null), 0);
    assert.equal(count_buildings({
        A: {factoryName: '制造台', 设备数量: 0},
        B: {factoryName: '制造台', 设备数量: -1},
        C: {factoryName: null, 设备数量: 2},
    }), 0);
});
