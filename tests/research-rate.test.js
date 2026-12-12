import test from 'node:test';
import assert from 'node:assert/strict';

import {
    RESEARCH_MATRICES, RESEARCH_UPLOAD_ITEMS, researchSyncRate,
    researchPerLabRate, researchConsumptionRate,
    researchDeviceCount, researchDeviceCountExact, researchPowerSummary, expandResearchNeeds,
} from '../src/research-rate.js';

test('六色矩阵与上传伪项一一对应', () => {
    assert.deepEqual(RESEARCH_MATRICES, ['电磁矩阵', '能量矩阵', '结构矩阵', '信息矩阵', '引力矩阵', '宇宙矩阵']);
    for (const matrix of RESEARCH_MATRICES) {
        assert.equal(RESEARCH_UPLOAD_ITEMS[`${matrix}上传`].matrixName, matrix);
        assert.equal(RESEARCH_UPLOAD_ITEMS[`${matrix}上传`].deviceName, '矩阵研究站');
    }
});

test('同步速率取最大单色（共享池）', () => {
    assert.equal(researchSyncRate({'宇宙矩阵': 600, '电磁矩阵': 60}), 600);
    assert.equal(researchSyncRate({}), 0);
    assert.equal(researchSyncRate({'宇宙矩阵': -60}), 0);
});

test('单台等效速率 = 基础60 × 实验室倍率 × (1+增幅)', () => {
    assert.equal(researchPerLabRate(0, 0), 60);
    assert.equal(researchPerLabRate(3, 0), 75);
    assert.equal(researchPerLabRate(0, 1), 180);
    assert.equal(researchPerLabRate(3, 1), 225);
});

test('实际消耗 = 目标 ÷ (1+增幅)：Mk.III 喷涂 600 目标只消耗 480', () => {
    assert.equal(researchConsumptionRate(600, 3), 480);
    assert.equal(researchConsumptionRate(600, 0), 600);
});

test('台数：进1，精确值同口径（等级与增幅都折算）', () => {
    assert.equal(researchDeviceCountExact(600, 0, 0), 10);
    assert.equal(researchDeviceCountExact(600, 3, 0), 8);
    assert.equal(researchDeviceCount(600, 0, 1), 4);
    assert.equal(researchDeviceCount(0), 0);
});

test('功率汇总：矩阵研究站无喷涂 600 → 10 台 × 0.48MW 满负荷', () => {
    const summary = researchPowerSummary({'宇宙矩阵': 600}, 0, 0);
    assert.equal(summary.syncRate, 600);
    assert.equal(summary.labs, 10);
    assert.equal(summary.consumptionRate, 600);
    assert.equal(summary.utilization, 1);
    assert.ok(Math.abs(summary.totalMW - 4.8) < 1e-9, `实际 ${summary.totalMW}`);
});

test('功率汇总：Mk.III 喷涂 → 8 台、消耗 480、功率 ×2.5 抬升', () => {
    const summary = researchPowerSummary({'宇宙矩阵': 600}, 3, 0);
    assert.equal(summary.labs, 8);
    assert.equal(summary.consumptionRate, 480);
    assert.equal(summary.bonus, 0.25);
    // 利用率 1：8 × 0.48 × 2.5
    assert.ok(Math.abs(summary.totalMW - 9.6) < 1e-9, `实际 ${summary.totalMW}`);
});

test('功率汇总：自演化实验室 600 无喷涂 → 4 台，利用率 5/6', () => {
    const summary = researchPowerSummary({'宇宙矩阵': 600, '电磁矩阵': 60}, 0, 1);
    assert.equal(summary.labs, 4);
    assert.ok(Math.abs(summary.utilization - 5 / 6) < 1e-9, `实际 ${summary.utilization}`);
    // 4 × (0.048×1/6 + 1.92×5/6) = 6.432
    assert.ok(Math.abs(summary.totalMW - 6.432) < 1e-9, `实际 ${summary.totalMW}`);
});

test('功率汇总：空需求返回全零', () => {
    const summary = researchPowerSummary({}, 0, 0);
    assert.deepEqual(summary, {totalMW: 0, labs: 0, syncRate: 0, bonus: 0, consumptionRate: 0, perLabRate: 0, utilization: 0});
});

test('展开：上传伪项并入糖需求，已有糖需求累加，伪项本身不残留', () => {
    const merged = expandResearchNeeds({'宇宙矩阵上传': 600, '宇宙矩阵': 60, '电磁矩阵上传': 60});
    assert.deepEqual(merged, {'宇宙矩阵': 660, '电磁矩阵': 60});
});

test('展开：喷涂等级折算实际消耗（Mk.III：600 目标展开为 480 糖需求）', () => {
    const merged = expandResearchNeeds({'宇宙矩阵上传': 600}, null, 3);
    assert.deepEqual(merged, {'宇宙矩阵': 480});
});

test('展开：已矿化上传伪项不展开（视为外部上传供给），仍从字典移除', () => {
    const merged = expandResearchNeeds({'宇宙矩阵上传': 600}, new Set(['宇宙矩阵上传']));
    assert.deepEqual(merged, {});
});
