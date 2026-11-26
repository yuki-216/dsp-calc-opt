import test from 'node:test';
import assert from 'node:assert/strict';

import {findOrthogonalPath} from '../src/engine/blueprint/layout/route/astar.js';

const bounds = {minX: -2, maxX: 8, minY: -3, maxY: 4};
const noBlock = () => false;
const pathKeys = (points) => points.map((p) => `${p.x},${p.y},${p.z}`);

test('A*：空网格走最短直线', () => {
    const result = findOrthogonalPath({
        start: {x: 0, y: 0, z: 0},
        goal: {x: 5, y: 0, z: 0},
        blocked: noBlock,
        bounds,
    });
    assert.ok(result);
    assert.equal(result.points.length, 6);
    assert.equal(result.cost, 5);
    assert.equal(result.elevatedCells, 0);
    assert.deepEqual(result.points[0], {x: 0, y: 0, z: 0});
    assert.deepEqual(result.points.at(-1), {x: 5, y: 0, z: 0});
    assert.ok(result.points.every((p) => p.z === 0));
});

test('A*：绕开单个障碍格', () => {
    const result = findOrthogonalPath({
        start: {x: 0, y: 0, z: 0},
        goal: {x: 4, y: 0, z: 0},
        blocked: (x, y) => x === 2 && y === 0,
        bounds,
    });
    assert.ok(result);
    assert.ok(result.points.some((p) => p.x === 2 && p.y !== 0), pathKeys(result.points).join(' '));
    assert.ok(result.cost > 5);
    assert.equal(result.elevatedCells, 0);
});

test('A*：用 z=0.5 桥跨过地面障碍', () => {
    const result = findOrthogonalPath({
        start: {x: 0, y: 0, z: 0},
        goal: {x: 4, y: 0, z: 0},
        blocked: (x, y, z) => x === 2 && y === 0 && z < 0.25,
        bounds,
    });
    assert.ok(result);
    assert.ok(result.points.some((p) => p.z > 0), pathKeys(result.points).join(' '));
    assert.equal(result.maxZ, 0.5);
    // 每步 z 变化不超过半格，且路径连续
    for (let i = 1; i < result.points.length; i += 1) {
        const a = result.points[i - 1];
        const b = result.points[i];
        assert.ok(Math.abs(b.x - a.x) + Math.abs(b.y - a.y) === 1, `非水平步 ${a.x},${a.y}→${b.x},${b.y}`);
        assert.ok(Math.abs(b.z - a.z) <= 0.5 + 1e-9, `坡度超限 ${a.z}→${b.z}`);
    }
});

test('A*：全高阻挡时无路返回 null', () => {
    const result = findOrthogonalPath({
        start: {x: 0, y: 0, z: 0},
        goal: {x: 4, y: 0, z: 0},
        blocked: (x) => x === 2,
        bounds,
    });
    assert.equal(result, null);
});

test('A*：maxZ=0 时不能抬高，整列地面阻挡不可通过', () => {
    const result = findOrthogonalPath({
        start: {x: 0, y: 0, z: 0},
        goal: {x: 4, y: 0, z: 0},
        blocked: (x) => x === 2,
        bounds,
        maxZ: 0,
    });
    assert.equal(result, null);
});

test('A*：起点/终点允许是已占用格', () => {
    const occupied = new Set(['0,0,0', '4,0,0']);
    const result = findOrthogonalPath({
        start: {x: 0, y: 0, z: 0},
        goal: {x: 4, y: 0, z: 0},
        blocked: (x, y, z) => occupied.has(`${x},${y},${z}`),
        bounds,
    });
    assert.ok(result);
    assert.equal(result.points.length, 5);
});
