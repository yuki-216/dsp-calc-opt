import test from 'node:test';
import assert from 'node:assert/strict';

import {
    minimumSetCover, selectPowerPoles, powerPoint,
} from '../src/engine/blueprint/analysis/power-cover.js';

function target(index, x = 0, y = 0, ew = 1.2566370614) {
    return {index, x, y, point: powerPoint({x, y}, ew)};
}

function candidate(key, covers, point = {x: 0, y: 0}) {
    return {key, x: 0, y: 0, point, covers: new Set(covers)};
}

test('minimumSetCover：贪心会选 3 个的样例，分支定界找到 2 个', () => {
    const targets = Array.from({length: 6}, (_, index) => target(index));
    const candidates = [
        candidate('X', [0, 1, 2, 3]),
        candidate('Y', [0, 1, 4]),
        candidate('Z', [2, 3, 5]),
    ];
    const result = minimumSetCover(candidates, targets, {coverRadius: 1000});
    assert.ok(result.selected);
    assert.equal(result.selected.length, 2);
    assert.equal(result.optimal, true);
    assert.deepEqual(result.selected.map((entry) => entry.key).sort(), ['Y', 'Z']);
});

test('minimumSetCover：覆盖集合相同时确定性选择', () => {
    const targets = [target(0)];
    const candidates = [candidate('b', [0]), candidate('a', [0])];
    const result = minimumSetCover(candidates, targets, {coverRadius: 1000});
    assert.equal(result.selected.length, 1);
    assert.equal(result.selected[0].key, 'a');
});

test('selectPowerPoles：两个目标可被一根塔同时覆盖', () => {
    const ew = 1.2566370614;
    const targets = [target(0, 0, 0, ew), target(1, 16, 0, ew)];
    const result = selectPowerPoles({
        targets,
        blocked: new Set(),
        bounds: {minX: -4, minY: -4, maxX: 24, maxY: 8},
        eastWestMeters: ew,
        coverRadius: 10.5,
        connectDistance: 22.5,
    });
    assert.ok(result.selected, JSON.stringify(result));
    assert.equal(result.selected.length, 1);
    assert.equal(result.optimal, true);
    assert.equal(result.connected, true);
});

test('selectPowerPoles：相距 20 格需要两根塔且保持单网', () => {
    const ew = 1.2566370614;
    const targets = [target(0, 0, 0, ew), target(1, 20, 0, ew)];
    const result = selectPowerPoles({
        targets,
        blocked: new Set(),
        bounds: {minX: -4, minY: -4, maxX: 28, maxY: 8},
        eastWestMeters: ew,
        coverRadius: 10.5,
        connectDistance: 22.5,
    });
    assert.ok(result.selected, JSON.stringify(result));
    assert.equal(result.selected.length, 2);
    assert.equal(result.connected, true);
});

test('selectPowerPoles：候选被占位时仍能覆盖，且不会返回未连通结果', () => {
    const ew = 1.2566370614;
    const targets = [target(0, 0, 0, ew), target(1, 16, 0, ew)];
    const blocked = new Set();
    for (let x = 5; x <= 11; x += 1) blocked.add(`${x},0`);
    const result = selectPowerPoles({
        targets,
        blocked,
        bounds: {minX: -4, minY: -4, maxX: 24, maxY: 8},
        eastWestMeters: ew,
        coverRadius: 10.5,
        connectDistance: 22.5,
    });
    assert.ok(result.selected, JSON.stringify(result));
    assert.equal(result.connected, true);
    for (const pole of result.selected) assert.equal(blocked.has(`${pole.x},${pole.y}`), false);
});
