import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {
    longitudeSegmentCount,
    nativeBands,
    pasteLongitudeStep,
    resolveBlueprintPlacement,
    computeAreaOrigins,
    buildingWorldTransform,
    buildingFlatPlacements,
    FLAT_GRID_SPACING,
    LATITUDE_STEP,
} from '../src/engine/blueprint/preview/surface-mapping.js';

const REFERENCE_UNITS = JSON.parse(readFileSync(new URL('./fixtures/blueprint/reference-units.json', import.meta.url), 'utf8'));

test('分段表：与参考实现 band 结构一致（M0 已验证的行界抽查）', () => {
    // 北半球行界：-80..80 为 200 段，81..130 为 160 段，131..155 为 120 段……
    assert.equal(longitudeSegmentCount(0), 200);
    assert.equal(longitudeSegmentCount(80), 200);
    assert.equal(longitudeSegmentCount(81), 160);
    assert.equal(longitudeSegmentCount(130), 160);
    assert.equal(longitudeSegmentCount(131), 120);
    assert.equal(longitudeSegmentCount(155), 120);
    assert.equal(longitudeSegmentCount(156), 100);
    assert.equal(longitudeSegmentCount(180), 100);
    assert.equal(longitudeSegmentCount(181), 80);
    assert.equal(longitudeSegmentCount(195), 80);
    assert.equal(longitudeSegmentCount(196), 60);
    assert.equal(longitudeSegmentCount(211), 40);
    assert.equal(longitudeSegmentCount(221), 32);
    assert.equal(longitudeSegmentCount(231), 20);
    assert.equal(longitudeSegmentCount(241), 8);
    assert.equal(longitudeSegmentCount(246), 4);
    assert.equal(longitudeSegmentCount(250), 4);
    // 南北对称
    assert.equal(longitudeSegmentCount(-81), 160);
    assert.equal(longitudeSegmentCount(-246), 4);
});

test('纬带表：七段式结构且总行数覆盖 -250..250', () => {
    const bands = nativeBands();
    assert.equal(bands[0].low, -250);
    assert.equal(bands[bands.length - 1].high, 250);
    for (let i = 1; i < bands.length; i++) {
        assert.equal(bands[i].low, bands[i - 1].high + 1, '纬带必须无缝相连');
    }
    const north = bands.filter((b) => b.seg === 160);
    assert.equal(north.length, 2, '160 段带南北各一条');
    const equator = bands.find((b) => b.low <= 0 && b.high >= 0);
    assert.equal(equator.seg, 200);
    assert.equal(equator.height, 161);
});

test('粘贴格距：赤道为 2π/1000，高纬变小', () => {
    assert.ok(Math.abs(pasteLongitudeStep(0) - LATITUDE_STEP) < 1e-12);
    const north = pasteLongitudeStep(100 * LATITUDE_STEP);
    const equator = pasteLongitudeStep(0);
    assert.ok(north > equator, '高纬分段少 → 单格经度弧度更大');
    // 100 行附近仍在 160 段带
    assert.ok(Math.abs(north - (2 * Math.PI) / (160 * 5)) < 1e-12);
});

test('落位求解：多区域梯次链被唯一约束到设计行', () => {
    // reference-units.json 的区域链：200(高78) → 160(高50, 偏移78) → 120(高25, 偏移50)
    const areas = REFERENCE_UNITS.areas;
    const {rootRows, chainOffset, warnings} = resolveBlueprintPlacement(areas, 0);
    assert.deepEqual(warnings, [], '真实蓝图区域链不应有警告');
    assert.equal(rootRows, 3, '根区域起点行 = 3（200 段带北缘 80 − 高 78 + 1）');
    assert.equal(chainOffset[1], 78);
    assert.equal(chainOffset[2], 128);
    // 子区域绝对行：81..130 与 131..155，恰好各自占满一条原生纬带
    assert.equal(chainOffset[1] + rootRows, 81);
    assert.equal(chainOffset[2] + rootRows, 131);
});

test('落位求解：单区域小图落在赤道', () => {
    const areas = [{
        index: 0, parentIndex: -1, tropicAnchor: 0, areaSegments: 200,
        anchorLocalOffsetX: 0, anchorLocalOffsetY: 0, width: 40, height: 10,
    }];
    const {rootRows, warnings} = resolveBlueprintPlacement(areas, 0);
    assert.deepEqual(warnings, []);
    assert.equal(rootRows, 0, '约束区间含 0 时取赤道');
});

test('落位求解：160 段单区域落在 160 带中心附近', () => {
    const areas = [{
        index: 0, parentIndex: -1, tropicAnchor: 0, areaSegments: 160,
        anchorLocalOffsetX: 0, anchorLocalOffsetY: 0, width: 100, height: 50,
    }];
    const {rootRows} = resolveBlueprintPlacement(areas, 0);
    assert.equal(rootRows, 81, '约束交集 [81, 81] 唯一');
});

test('区域原点：子区域经度按锚点偏移、纬度按行累加', () => {
    const areas = REFERENCE_UNITS.areas;
    const {origins} = computeAreaOrigins(areas, 0);
    // 根区域：行 3 → 纬度 3×0.36°；经度 0
    assert.ok(Math.abs(origins[0].latitude - 3 * LATITUDE_STEP) < 1e-12);
    assert.equal(origins[0].longitude, 0);
    // 子区域纬度 = 父纬度 + 78 行
    assert.ok(Math.abs(origins[1].latitude - (3 + 78) * LATITUDE_STEP) < 1e-12);
    // 子区域经度 = 父经度 − anchorLocalOffsetX × 子格距（tropicAnchor = 0）
    const childStep = pasteLongitudeStep(origins[1].latitude);
    assert.ok(Math.abs(origins[1].longitude - (0 - 0 * childStep)) < 1e-12);
});

test('建筑世界坐标：赤道原点局部 (0,0,0) 落在 (0, 0, 半径)', () => {
    const origin = {latitude: 0, longitude: 0};
    const building = {localOffset: {x: 0, y: 0, z: 0}, localOffset2: {x: 0, y: 0, z: 0}};
    const {position, radius} = buildingWorldTransform(origin, building);
    assert.ok(Math.abs(radius - 200.2) < 1e-9);
    assert.ok(Math.abs(position.x) < 1e-9);
    assert.ok(Math.abs(position.y) < 1e-9);
    assert.ok(Math.abs(position.z - radius) < 1e-9);
});

test('建筑世界坐标：向北移动增加 Y，抬高增加半径', () => {
    const origin = {latitude: 0, longitude: 0};
    const north = buildingWorldTransform(origin, {localOffset: {x: 0, y: 10, z: 0}});
    const raised = buildingWorldTransform(origin, {localOffset: {x: 0, y: 0, z: 3}});
    assert.ok(north.position.y > 0, 'localOffset.y 正值向北（+Y）');
    assert.ok(raised.radius > 200.2, 'localOffset.z 抬升半径');
    // x 方向移动应沿赤道向东（+X 起步）
    const east = buildingWorldTransform(origin, {localOffset: {x: 5, y: 0, z: 0}});
    assert.ok(east.position.x > 0);
});

test('平面落位：单区域原点为空时 position = localOffset × 格距，+Z 天顶', () => {
    const areas = [{
        index: 0, parentIndex: -1, tropicAnchor: 0, areaSegments: 200,
        anchorLocalOffsetX: 0, anchorLocalOffsetY: 0, width: 10, height: 10,
    }];
    const buildings = [
        {areaIndex: 0, localOffset: {x: 3, y: -2, z: 1}},
        {areaIndex: 0, localOffset: {x: 0, y: 0, z: 0}},
    ];
    const {placements, warnings} = buildingFlatPlacements(areas, buildings, 0);
    assert.equal(warnings.length, 0);
    assert.equal(placements.length, 2);
    const S = FLAT_GRID_SPACING;
    assert.ok(Math.abs(S - 1.2579) < 0.001, `格距应 ≈ 1.25791，实际 ${S}`);
    assert.ok(Math.abs(placements[0].position.x - 3 * S) < 1e-9);
    assert.ok(Math.abs(placements[0].position.y - (-2 * S)) < 1e-9, 'localOffset.y 负值向南（−Y）');
    assert.ok(Math.abs(placements[0].position.z - 1.3333333) < 1e-6, '高度层 × 4/3');
    assert.equal(placements[0].lat, 0, '平面姿态 lat/lon 为 0（yaw 由调用方组装）');
    assert.equal(placements[0].lon, 0);
    assert.ok(Math.abs(placements[1].position.x) < 1e-12);
    // 与球面尺度一致：1 格弧长 = 格距（球面纬度步长 × 地面半径）
    assert.ok(Math.abs(S - LATITUDE_STEP * 200.2) < 1e-9, '平面格距应等于球面地面每格弧长');
});

test('平面落位：子区域按父链锚点累加行列', () => {
    const areas = REFERENCE_UNITS.areas;
    // 参考单位：根区域行 3、子区域行 3+78（复用球面测试的区域表）
    const buildings = [
        {areaIndex: 0, localOffset: {x: 1, y: 0, z: 0}},
        {areaIndex: 1, localOffset: {x: 5, y: 2, z: 0}},
    ];
    const {placements} = buildingFlatPlacements(areas, buildings, 0);
    const S = FLAT_GRID_SPACING;
    // 根区域 col=0/row=3；子区域 tropicAnchor=0、anchorLocalOffsetX=0 → col=0、row=81
    assert.ok(Math.abs(placements[0].position.y - 3 * S) < 1e-9);
    assert.ok(Math.abs(placements[1].position.x - 5 * S) < 1e-9);
    assert.ok(Math.abs(placements[1].position.y - 83 * S) < 1e-9, '子区域行 81 + 局部 2');
});

test('平面落位：areaIndex 越界的建筑 position 为 null（渲染跳过）', () => {
    const areas = [{
        index: 0, parentIndex: -1, tropicAnchor: 0, areaSegments: 200,
        anchorLocalOffsetX: 0, anchorLocalOffsetY: 0, width: 10, height: 10,
    }];
    const buildings = [{areaIndex: 5, localOffset: {x: 0, y: 0, z: 0}}];
    const {placements} = buildingFlatPlacements(areas, buildings, 0);
    assert.equal(placements[0].position, null);
});
