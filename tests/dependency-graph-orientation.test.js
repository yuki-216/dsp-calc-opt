import test from 'node:test';
import assert from 'node:assert/strict';

import {
    GRAPH_DIRECTIONS,
    default_layer_gap,
    is_horizontal_direction,
    normalize_graph_direction,
    transform_canvas_point,
    transform_path_d,
    inverse_canvas_point,
} from '../src/dependency-graph-orientation.js';

test('方向常量与归一化', () => {
    assert.deepEqual(GRAPH_DIRECTIONS, ['TB', 'BT', 'LR', 'RL']);
    assert.equal(normalize_graph_direction('LR'), 'LR');
    assert.equal(normalize_graph_direction('bad'), 'TB');
    assert.equal(normalize_graph_direction(undefined), 'TB');
    assert.equal(is_horizontal_direction('LR'), true);
    assert.equal(is_horizontal_direction('RL'), true);
    assert.equal(is_horizontal_direction('TB'), false);
    assert.equal(is_horizontal_direction('BT'), false);
});

test('规范坐标 → 四个方向的画布坐标', () => {
    const maxAlong = 100;
    assert.deepEqual(transform_canvas_point(10, 20, 'TB', maxAlong), {x: 10, y: 20});
    assert.deepEqual(transform_canvas_point(10, 20, 'BT', maxAlong), {x: 10, y: 80});
    assert.deepEqual(transform_canvas_point(10, 20, 'LR', maxAlong), {x: 20, y: 10});
    assert.deepEqual(transform_canvas_point(10, 20, 'RL', maxAlong), {x: 80, y: 10});
});

test('层间间距默认值随方向与设备尺寸变化', () => {
    assert.equal(default_layer_gap('TB', {container_height: 600}), 100);
    assert.equal(default_layer_gap('BT', {container_height: 300}), 80);   // 下限 80
    assert.equal(default_layer_gap('TB', {container_height: 2000}), 120); // 上限 120
    assert.equal(default_layer_gap('LR', {container_width: 1200}), 150);
    assert.equal(default_layer_gap('RL', {container_width: 400}), 120);   // 下限 120
    assert.equal(default_layer_gap('LR', {container_width: 4000}), 220);  // 上限 220
    // 同等尺寸下横向默认间距大于纵向
    assert.ok(default_layer_gap('LR', {container_width: 1000}) > default_layer_gap('TB', {container_height: 600}));
});

test('画布坐标逆变换与正变换互逆（拖动落点回规范坐标生成连线）', () => {
    const maxAlong = 100;
    for (const direction of GRAPH_DIRECTIONS) {
        const canvas = transform_canvas_point(10, 20, direction, maxAlong);
        assert.deepEqual(inverse_canvas_point(canvas.x, canvas.y, direction, maxAlong), {x: 10, y: 20}, direction);
        const canonical = inverse_canvas_point(30, 40, direction, maxAlong);
        assert.deepEqual(transform_canvas_point(canonical.x, canonical.y, direction, maxAlong), {x: 30, y: 40}, direction);
    }
});

test('SVG path 坐标对随方向变换', () => {
    const path = 'M 10 20 C 10 30, 20 40, 30 50';
    assert.equal(transform_path_d(path, 'TB', 100), path);
    assert.equal(transform_path_d(path, 'BT', 100), 'M 10 80 C 10 70, 20 60, 30 50');
    assert.equal(transform_path_d(path, 'LR', 100), 'M 20 10 C 30 10, 40 20, 50 30');
    assert.equal(transform_path_d(path, 'RL', 100), 'M 80 10 C 70 10, 60 20, 50 30');
});
