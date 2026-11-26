import test from 'node:test';
import assert from 'node:assert/strict';

import {
    tierBands, tierEastWestSpacing, anchorEastWestAt, eastWestMetersAtRow,
} from '../src/engine/blueprint/layout/band-fit.js';
import {BLUEPRINT_GRID_METERS, blueprintPointToMeters, eastWestMetersAt} from '../src/engine/blueprint/analysis/coordinates.js';
import {powerPoint, powerDistance} from '../src/engine/blueprint/analysis/power-cover.js';

const bands = tierBands();

test('档位极值：宽行靠赤道、窄行靠极，wide >= narrow', () => {
    for (const band of bands) {
        const range = tierEastWestSpacing(band);
        assert.ok(Math.abs(range.wideRow) <= Math.abs(range.narrowRow), `tier ${band.tier} wideRow`);
        assert.ok(Math.abs(range.narrowRow - band.low) <= 1e-9
            || Math.abs(range.narrowRow - band.high) <= 1e-9, `tier ${band.tier} narrowRow 应为端点`);
        assert.ok(range.wide > range.narrow, `tier ${band.tier} wide ${range.wide} > narrow ${range.narrow}`);
        assert.ok(Math.abs(range.wide - eastWestMetersAtRow(band, range.wideRow)) < 1e-12);
        assert.ok(Math.abs(range.narrow - eastWestMetersAtRow(band, range.narrowRow)) < 1e-12);
    }
});

test('档位极值：跨赤道档的宽行是 0，窄行取绝对纬度更大的一端', () => {
    const crossing = bands.find((band) => band.low <= 0 && band.high >= 0);
    assert.ok(crossing, '第 1 档应跨赤道');
    const range = tierEastWestSpacing(crossing);
    assert.equal(range.wideRow, 0);
    assert.equal(range.narrowRow, Math.abs(crossing.low) >= Math.abs(crossing.high) ? crossing.low : crossing.high);
    assert.ok(Math.abs(range.wide - BLUEPRINT_GRID_METERS) < 1e-9);
});

test('逐行锚点：局部 y 对应绝对纬行 anchorRow+y，越靠极东西格距越小', () => {
    const north = bands.find((band) => band.low > 0);
    assert.ok(north, '应有北半球档');
    const anchorRow = north.low + 10;
    const at = anchorEastWestAt(north, anchorRow);
    assert.ok(Math.abs(at(0) - eastWestMetersAtRow(north, anchorRow)) < 1e-12);
    assert.ok(Math.abs(at(5) - eastWestMetersAtRow(north, anchorRow + 5)) < 1e-12);
    assert.ok(at(5) < at(0), '北半球向上（local y 增大）东西格距应变小');
});

test('坐标换算：eastWestAt(y) 优先于标量，南北向始终固定', () => {
    const eastWestAt = (y) => (y === 0 ? 2 : 1);
    const p0 = blueprintPointToMeters({x: 10, y: 0, z: 0}, {eastWestAt});
    const p1 = blueprintPointToMeters({x: 10, y: 1, z: 0}, {eastWestAt});
    assert.equal(p0.x, 20);
    assert.equal(p1.x, 10);
    assert.ok(Math.abs(p0.y) < 1e-12);
    assert.ok(Math.abs(p1.y - BLUEPRINT_GRID_METERS) < 1e-12);
    // 标量仍兼容
    const scalar = blueprintPointToMeters({x: 10, y: 0, z: 0}, {eastWestMeters: 0.5});
    assert.equal(scalar.x, 5);
    // 缺省回到赤道格距
    assert.equal(eastWestMetersAt(3, {}), BLUEPRINT_GRID_METERS);
});

test('电力点：逐行函数按各自 y 取格距，距离随行变化', () => {
    const eastWestAt = (y) => (y === 0 ? 2 : 1);
    const a = powerPoint({x: 1, y: 0}, eastWestAt);
    const b = powerPoint({x: 1, y: 1}, eastWestAt);
    assert.equal(a.x, 2);
    assert.equal(b.x, 1);
    const scalarA = powerPoint({x: 1, y: 0}, 2);
    const scalarB = powerPoint({x: 1, y: 1}, 1);
    assert.ok(Math.abs(powerDistance(a, b) - powerDistance(scalarA, scalarB)) < 1e-12);
});
