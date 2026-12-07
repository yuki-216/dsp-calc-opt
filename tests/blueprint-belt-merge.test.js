import test from 'node:test';
import assert from 'node:assert/strict';

import {computeBeltNetwork, ARC_STEP} from '../src/engine/blueprint/preview/belt-network.js';

const R = 200;

function toXyz(latDeg, lonDeg) {
    const lat = (latDeg * Math.PI) / 180;
    const lon = (lonDeg * Math.PI) / 180;
    return {
        x: R * Math.cos(lat) * Math.cos(lon),
        y: R * Math.cos(lat) * Math.sin(lon),
        z: R * Math.sin(lat),
    };
}

function node(index, latDeg, lonDeg, output, yaw = 0) {
    return {
        index,
        position: toXyz(latDeg, lonDeg),
        lat: (latDeg * Math.PI) / 180,
        lon: (lonDeg * Math.PI) / 180,
        yaw,
        outputIndex: output,
        modelIndex: 35,
    };
}

const dist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);

/** 主线 1→2→3 向东；支线 4 从北侧一格并入 2（2 的主输入是 1，所以 4 是支带） */
function teeNetwork() {
    return computeBeltNetwork([
        node(1, 0, -0.72, 2),
        node(2, 0, 0, 3),
        node(3, 0, 0.72, -1),
        node(4, 0.36, 0, 2, 180),
    ]);
}

test('并带支链：支带带体伸到接收带中点（游戏 GetBezierArc 的 hasExt 分支）', () => {
    const net = teeNetwork();
    const branch = net.paths.find((p) => p.buildingIndices[0] === 4);
    const main = net.paths.find((p) => p.buildingIndices[0] === 1);
    assert.ok(branch && main, '应分出支链与主链');

    const branchPts = branch.points.map((p) => p.pos ?? p);
    const mainPts = main.points.map((p) => p.pos ?? p);
    const tip = branchPts[branchPts.length - 1];
    // 主带在节点 2 处最近的路径点 ≈ 接收带中点（pivot）
    const target = node(2, 0, 0, 3).position;
    let pivot = mainPts[0];
    for (const p of mainPts) if (dist(p, target) < dist(pivot, target)) pivot = p;

    // 游戏末 5 点是重复锚点（只定朝向），有效几何停在倒数第 5 点：
    // 一格 1.2566 m、0.06 m 采样 → 约 21 点，有效段 ≈ 0.31 m
    const reach = dist(tip, pivot);
    assert.ok(reach > 0.25 && reach < 0.45, `支带尾端应伸到接收带中点附近，实际 ${reach.toFixed(3)} m`);
    // 带半宽 0.452 → 已进入主带体内，并带口不再有断口
    assert.ok(reach < 0.452, `尾端应落在主带体内（半宽 0.452 m），实际 ${reach.toFixed(3)} m`);
});

test('并带支链不画尾帽，真正带尾才画', () => {
    const net = teeNetwork();
    const branch = net.paths.find((p) => p.buildingIndices[0] === 4);
    const main = net.paths.find((p) => p.buildingIndices[0] === 1);
    assert.equal(branch.endCap, false, '并带口有下游，不应补端帽（游戏 outputPath != null）');
    assert.equal(main.endCap, true, '主链尾端是真正的带尾，要补端帽');
});

test('并带支链尾段按 0.06 m 采样，不留零长度退化环', () => {
    const net = teeNetwork();
    const branch = net.paths.find((p) => p.buildingIndices[0] === 4);
    const pts = branch.points.map((p) => p.pos ?? p);
    for (let i = 1; i < pts.length; i += 1) {
        const step = dist(pts[i - 1], pts[i]);
        assert.ok(step > 1e-6, `第 ${i} 段长度应 > 0，实际 ${step}`);
        assert.ok(step < ARC_STEP * 2, `第 ${i} 段异常长：${step.toFixed(3)} m`);
    }
});

test('并带尾不改变主链几何（主带不拓宽、不加分支）', () => {
    const withBranch = teeNetwork();
    const withoutBranch = computeBeltNetwork([
        node(1, 0, -0.72, 2),
        node(2, 0, 0, 3),
        node(3, 0, 0.72, -1),
    ]);
    const a = withBranch.paths.find((p) => p.buildingIndices[0] === 1);
    const b = withoutBranch.paths.find((p) => p.buildingIndices[0] === 1);
    assert.deepEqual(a.buildingIndices, b.buildingIndices, '主链节点不变');
    assert.equal(a.points.length, b.points.length, '主链采样点数不变（并带不改主带形状）');
    for (let i = 0; i < a.points.length; i += 1) {
        assert.ok(dist(a.points[i].pos, b.points[i].pos) < 1e-9, `主链第 ${i} 点不应移动`);
    }
});
