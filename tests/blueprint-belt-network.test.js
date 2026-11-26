import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import {computeBeltNetwork, beltHeading, BELT_FLOW_FREQUENCY, BELT_WIDTH, BELT_THICKNESS} from '../src/engine/blueprint/preview/belt-network.js';

/** 球面坐标（与 surface-mapping.js 同一约定）：lat/lon 弧度 + 半径 → 世界坐标 */
const pos = (lat, lon, r = 200) => ({
    x: Math.cos(lat) * Math.sin(lon) * r,
    y: Math.sin(lat) * r,
    z: Math.cos(lat) * Math.cos(lon) * r,
});

const dist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
const wrap = (p) => ((p % 1) + 1) % 1;

/** 赤道附近 1 格间距的经度/纬度步长 */
const STEP = 1 / 200;

/** 跨段连续性不变量：vFlow 在共享节点处无缝（head 只影响链首渲染起点，不改相位） */
function assertFlowContinuous(nodes, network) {
    const hasInput = (node) => nodes.some((n) => n.outputIndex === node.index);
    for (const node of nodes) {
        const next = node.outputIndex >= 0 ? nodes.find((n) => n.index === node.outputIndex) : null;
        if (!next) continue;
        assert.equal(network.shapes.get(node.index).head, hasInput(node) ? 0 : 0.5, `head 补半格只看有无上游：${node.index}`);
        const prevFlow = network.flows.get(node.index);
        const nextFlow = network.flows.get(next.index);
        const carried = wrap(prevFlow.phase + network.span(node.index) * prevFlow.frequency);
        assert.ok(
            Math.abs(carried - nextFlow.phase) < 1e-6 || Math.abs(Math.abs(carried - nextFlow.phase) - 1) < 1e-6,
            `相位应跨段连续：${node.index}→${next.index} carried=${carried} next=${nextFlow.phase}`,
        );
    }
}

test('beltHeading：闭式解与 three Euler(-lat, lon, -yaw, YXZ) 的局部 +X 一致', () => {
    for (const [lat, lon, yaw] of [[0, 0, 0], [0, 0, 90], [0.3, 1.2, 45], [-0.8, -2.1, 270], [1.4, 0.05, 180]]) {
        const expected = new THREE.Vector3(1, 0, 0)
            .applyEuler(new THREE.Euler(-lat, lon, (-yaw * Math.PI) / 180, 'YXZ'));
        const actual = beltHeading(lat, lon, yaw);
        assert.ok(Math.abs(actual.x - expected.x) < 1e-9, `x lat=${lat} lon=${lon} yaw=${yaw}`);
        assert.ok(Math.abs(actual.y - expected.y) < 1e-9, `y lat=${lat} lon=${lon} yaw=${yaw}`);
        assert.ok(Math.abs(actual.z - expected.z) < 1e-9, `z lat=${lat} lon=${lon} yaw=${yaw}`);
    }
});

test('线性链：相位沿链传播，频率 = FREQUENCY，转弯两侧共享斜接截面', () => {
    // O → A（向北）→ B（向东）：90° 转弯
    const nodes = [
        {index: 1, position: pos(0, 0), lat: 0, lon: 0, yaw: 0, outputIndex: 2},
        {index: 2, position: pos(STEP, 0), lat: STEP, lon: 0, yaw: 0, outputIndex: 3},
        {index: 3, position: pos(STEP, STEP), lat: STEP, lon: STEP, yaw: 0, outputIndex: -1},
    ];
    const network = computeBeltNetwork(nodes);
    assertFlowContinuous(nodes, network);

    // 链尾为锚点相位 0；链头（无上游）补半格
    assert.ok(Math.abs(network.flows.get(3).phase) < 1e-9, '链尾相位应为 0');
    assert.equal(network.flows.get(3).frequency, BELT_FLOW_FREQUENCY);
    assert.ok(Math.abs(network.shapes.get(1).head - 0.5) < 1e-9, '链首应向后补半格');

    // 共享斜接截面：上游段的终点截面 = 下游段的起点截面（同一 Map 值）
    const oShape = network.shapes.get(1);
    const aShape = network.shapes.get(2);
    for (const key of ['endSide', 'endUp']) {
        assert.deepEqual(oShape[key], aShape[key === 'endSide' ? 'startSide' : 'startUp'], `转弯截面应共享：${key}`);
    }
    // 斜接伸长：90° 转弯 miter 长度 ≈ 宽度/cos45°（球面曲率下允许 ~1e-2 偏差）
    const sideLen = Math.hypot(aShape.startSide.x, aShape.startSide.y, aShape.startSide.z);
    assert.ok(Math.abs(sideLen - BELT_WIDTH / Math.cos(Math.PI / 4)) < 1e-2, `90° 斜接长度应 ≈ 宽/cos45°，实际 ${sideLen}`);
    // 纵向轴已乘带厚（球面曲率下相邻段 up 有 ~1e-3 级斜接伸长）
    const upLen = Math.hypot(aShape.startUp.x, aShape.startUp.y, aShape.startUp.z);
    assert.ok(Math.abs(upLen - BELT_THICKNESS) < 1e-4, `纵向轴长度应 ≈ 带厚，实际 ${upLen}`);
});

test('闭环：频率取整为整数个箭头周期，闭合缝相位对齐', () => {
    // 方形环 A→B→C→D→A，周长 ≈ 4 → round(4×0.85)=3 → frequency = 0.75
    const nodes = [
        {index: 1, position: pos(0, 0), lat: 0, lon: 0, yaw: 0, outputIndex: 2},
        {index: 2, position: pos(0, STEP), lat: 0, lon: STEP, yaw: 0, outputIndex: 3},
        {index: 3, position: pos(STEP, STEP), lat: STEP, lon: STEP, yaw: 0, outputIndex: 4},
        {index: 4, position: pos(STEP, 0), lat: STEP, lon: 0, yaw: 0, outputIndex: 1},
    ];
    const network = computeBeltNetwork(nodes);
    assertFlowContinuous(nodes, network); // 含 D→A 的闭合缝
    // 周长为弦长（略小于 4），频率 = round(周长×0.85)/周长 → 周长×频率恰为整数 3
    const freq = network.flows.get(1).frequency;
    let perimeter = 0;
    for (const node of nodes) {
        const next = nodes.find((n) => n.index === node.outputIndex);
        perimeter += dist(node.position, next.position);
    }
    assert.ok(Math.abs(perimeter * freq - 3) < 1e-9, `闭环应为整数个箭头周期：周长×freq=${perimeter * freq}`);
    assert.ok(Math.abs(freq - 3 / 4) < 1e-4, `闭环频率应 ≈ 0.75，实际 ${freq}`);
    // 闭环所有节点共享同一频率
    for (const node of nodes) {
        assert.ok(Math.abs(network.flows.get(node.index).frequency - freq) < 1e-12);
    }
    // 闭环无链首补半格
    for (const node of nodes) {
        assert.equal(network.shapes.get(node.index).head, 0, '闭环节点都有上游');
    }
});

test('纯竖直段：横向轴沿连接链继承最近水平段，避免升降交界扭转', () => {
    // O（水平）→ A（径向上方 1 格，纯竖直）→ B（回到水平）
    const nodes = [
        {index: 1, position: pos(0, 0), lat: 0, lon: 0, yaw: 0, outputIndex: 2},
        {index: 2, position: pos(0, 0, 201), lat: 0, lon: 0, yaw: 0, outputIndex: 3},
        {index: 3, position: pos(STEP, 0, 201), lat: STEP, lon: 0, yaw: 0, outputIndex: -1},
    ];
    const network = computeBeltNetwork(nodes);
    const oShape = network.shapes.get(1);
    const aShape = network.shapes.get(2);
    // 竖直段 O→A 的横向轴应与水平段 A→B 的横向轴一致（继承而非扭转 90°）
    const dotSide = (oShape.side.x * aShape.side.x + oShape.side.y * aShape.side.y + oShape.side.z * aShape.side.z);
    assert.ok(Math.abs(dotSide - 1) < 1e-6, `竖直段横向轴应继承水平段，dot=${dotSide}`);
    // 竖直段的 up ≈ 流向（径向）：1 格弦长与径向有曲率级（~5e-3）偏差，按点积判定
    const upDotRadial = aShape.up.x * 0 + aShape.up.y * 0 + aShape.up.z * 1;
    assert.ok(Math.abs(upDotRadial - 1) < 1e-4, `竖直段 up 应 ≈ 径向，dot=${upDotRadial}`);
});

test('断链与端帽：无下游的链尾向前延伸半格；无效输出不连接', () => {
    // 距离超 LINK_MAX 的输出视为断开
    const far = pos(0.5, 0.5); // 球面另一处，距离远大于 6
    const nodes = [
        {index: 1, position: pos(0, 0), lat: 0, lon: 0, yaw: 0, outputIndex: 2},
        {index: 2, position: far, lat: 0.5, lon: 0.5, yaw: 0, outputIndex: -1},
    ];
    const network = computeBeltNetwork(nodes);
    const shape = network.shapes.get(1);
    // 断开的输出不绘制连接：链尾端帽沿自身 heading 延伸 0.5，起点补半格 → 总长 1
    assert.ok(Math.abs(shape.head - 0.5) < 1e-9, '无上游应补半格');
    assert.ok(Math.abs(shape.length - 1) < 0.05, `孤立节点段长应 ≈ 1（head 0.5 + 端帽 0.5），实际 ${shape.length}`);
    assert.ok(network.flows.get(1).phase !== undefined, '断链节点仍有相位');
});

test('平面模式（flatUp）：常量 +Z 天顶，朝向/相位与球面同构', () => {
    // 平面坐标：+X 东、+Y 北、+Z 天顶；yaw=0 前进方向 = +X（beltHeading(0,0,0)）
    const S = 1.25791;
    const nodes = [
        {index: 1, position: {x: 0, y: 0, z: 0}, lat: 0, lon: 0, yaw: 0, outputIndex: 2},
        {index: 2, position: {x: S, y: 0, z: 0}, lat: 0, lon: 0, yaw: 0, outputIndex: 3},
        {index: 3, position: {x: 2 * S, y: 0, z: 0}, lat: 0, lon: 0, yaw: 0, outputIndex: -1},
    ];
    const network = computeBeltNetwork(nodes, {flatUp: true});
    assertFlowContinuous(nodes, network);
    // 平面水平段的 up 恒为 +Z（源 belts.ts 全局 UP 的 Z-up 等价物）
    for (const index of [1, 2]) {
        const up = network.shapes.get(index).up;
        assert.ok(Math.abs(up.x) < 1e-12 && Math.abs(up.y) < 1e-12 && Math.abs(up.z - 1) < 1e-9, `up 应为 +Z：${JSON.stringify(up)}`);
    }
    // 90° 转弯（沿 +Y 北向）：斜接截面共享不变量与球面一致
    const nodesTurn = [
        {index: 1, position: {x: 0, y: 0, z: 0}, lat: 0, lon: 0, yaw: 0, outputIndex: 2},
        {index: 2, position: {x: S, y: 0, z: 0}, lat: 0, lon: 0, yaw: 0, outputIndex: 3},
        {index: 3, position: {x: S, y: S, z: 0}, lat: 0, lon: 0, yaw: 0, outputIndex: -1},
    ];
    const netTurn = computeBeltNetwork(nodesTurn, {flatUp: true});
    const oShape = netTurn.shapes.get(1);
    const aShape = netTurn.shapes.get(2);
    assert.deepEqual(oShape.endSide, aShape.startSide, '转弯截面共享');
    assert.deepEqual(oShape.endUp, aShape.startUp, '转弯纵向截面共享');
    // 转弯末端：最后格 yaw 仍指向东，但端帽必须沿来向（北）延伸，不能伸出一截垂直尾巴
    const endShape = netTurn.shapes.get(3);
    assert.ok(Math.abs(endShape.direction.x) < 1e-9 && Math.abs(endShape.direction.y - 1) < 1e-9,
        `转弯末端端帽应沿来向：${JSON.stringify(endShape.direction)}`);
    assert.ok(Math.abs(endShape.end.x - S) < 1e-9 && Math.abs(endShape.end.y - (S + 0.5)) < 1e-9,
        `端帽终点应在来向半格处：${JSON.stringify(endShape.end)}`);
});
