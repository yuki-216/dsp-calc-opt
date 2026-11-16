import test from 'node:test';
import assert from 'node:assert/strict';

import {tierBands, findBandPlacement, latitudeDegreesOfRow} from '../src/engine/blueprint/layout/band-fit.js';

test('四档纬带参数:由分段表现算,S/h/C 与docs/蓝图生成与布局.md §4.7一致', () => {
    const bands = tierBands();
    assert.deepEqual(bands.map(b => b.seg), [200, 160, 120, 100]);
    assert.deepEqual(bands.map(b => b.height), [161, 50, 25, 25]);
    assert.deepEqual(bands.map(b => b.C), [1000, 800, 600, 500]);
    // 第 1 档跨赤道(low<0<high),2~4 档为北半球带
    assert.ok(bands[0].low < 0 && bands[0].high > 0);
    for (const band of bands.slice(1)) {
        assert.ok(band.low > 0, `第 ${band.tier} 档应为北半球带`);
        assert.ok(band.high <= 180 + 70, '不含极区(行 181..250 不属于 1~4 档)');
    }
});

test('贴合校验:放得下→anchor 在带中心附近;W 超带高/超整圈→明确报错', () => {
    // 第 2 档 h=50:34 行块放得下,锚点 = (81 + (130-34+1))/2 = 89 附近
    const fit = findBandPlacement(2, 34, 700);
    assert.equal(fit.ok, true);
    assert.ok(fit.anchorRow >= 81 && fit.anchorRow + 34 - 1 <= 130, '块必须完整落在带内');
    assert.ok(Math.abs(fit.anchorRow - 89) <= 1);

    const overflowW = findBandPlacement(2, 51, 700);
    assert.equal(overflowW.ok, false);
    assert.equal(overflowW.code, 'BAND_W_OVERFLOW');
    assert.ok(overflowW.message.includes('51'));

    const overflowL = findBandPlacement(3, 20, 601);
    assert.equal(overflowL.ok, false);
    assert.equal(overflowL.code, 'BAND_L_OVERFLOW');
});

test('锚点搜索:中心向外,块尽量贴近带中心;第 1 档跨赤道时块绕赤道对称', () => {
    // 第 1 档 low=-80..80:40 行块的理想中心 = (-80 + (80-40+1))/2 = -19.5 → -19 或 -20
    const fit = findBandPlacement(1, 40, 500);
    assert.equal(fit.ok, true);
    assert.ok(fit.anchorRow >= -20 && fit.anchorRow <= -19);
    // 奇数行数块(41)中心恰在赤道:-80..(80-41+1=40) → ideal=-20(含赤道)
    const fitOdd = findBandPlacement(1, 41, 500);
    assert.equal(fitOdd.ok, true);
    assert.ok(fitOdd.anchorRow <= 0 && fitOdd.anchorRow + 41 - 1 >= 0, '41 行块必含赤道');
});

test('纬度换算:行号 × 0.36°/行', () => {
    assert.ok(Math.abs(latitudeDegreesOfRow(0)) < 1e-12);
    assert.ok(Math.abs(latitudeDegreesOfRow(100) - 36) < 1e-9);
    assert.ok(Math.abs(latitudeDegreesOfRow(-80) + 28.8) < 1e-9);
});
