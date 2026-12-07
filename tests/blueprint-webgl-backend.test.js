import test from 'node:test';
import assert from 'node:assert/strict';

import {
    describeSoftwareRendering, detectWebglBackend, isMobileBrowser,
} from '../src/engine/blueprint/preview/webgl-backend.js';

// ---------------------------------------------------------------------------
// 软件渲染判定
// ---------------------------------------------------------------------------

test('describeSoftwareRendering：硬件渲染器不告警', () => {
    const backend = {
        renderer: 'ANGLE (AMD, Radeon RX 570 Series (0x000067DF) Direct3D11 vs_5_0 ps_5_0, D3D11)',
        software: false,
        confident: true,
    };
    assert.equal(describeSoftwareRendering(backend, false), null);
});

test('describeSoftwareRendering：WARP 命中并给出桌面端开关路径', () => {
    const backend = {
        renderer: 'ANGLE (Microsoft, Microsoft Basic Render Driver (0x0000008C) Direct3D11 vs_5_0 ps_5_0, D3D11)',
        software: true,
        confident: true,
    };
    const tip = describeSoftwareRendering(backend, false);
    assert.ok(tip);
    assert.match(tip.title, /软件渲染/);
    assert.match(tip.detail, /使用图形加速/);
    assert.match(tip.detail, /chrome:\/\/gpu/);
    assert.equal(tip.renderer, backend.renderer);
});

test('describeSoftwareRendering：移动端文案不诱导用户找不存在的开关', () => {
    const backend = {renderer: 'Apple GPU', software: true, confident: true};
    const tip = describeSoftwareRendering(backend, true);
    assert.ok(tip);
    assert.match(tip.detail, /无法手动开启/);
    assert.match(tip.detail, /WebKit/);
    // 移动端不该出现 chrome://gpu 这种桌面专属路径
    assert.doesNotMatch(tip.detail, /chrome:\/\/gpu/);
});

test('describeSoftwareRendering：backend 缺失时返回 null', () => {
    assert.equal(describeSoftwareRendering(null, false), null);
    assert.equal(describeSoftwareRendering(undefined, true), null);
    assert.equal(describeSoftwareRendering({software: false}, false), null);
});

// ---------------------------------------------------------------------------
// 后端探测：无 DOM 环境下安全降级
// ---------------------------------------------------------------------------

test('detectWebglBackend：无 document 时返回 unknown 且不抛错', () => {
    const backend = detectWebglBackend();
    assert.equal(backend.renderer, '');
    assert.equal(backend.software, false);
    assert.equal(backend.confident, false);
});

test('isMobileBrowser：无 navigator 时返回 false', () => {
    assert.equal(isMobileBrowser(), false);
});

// ---------------------------------------------------------------------------
// 降级判定：命中软件渲染时才应触发「关闭流向」
// ---------------------------------------------------------------------------

test('降级判定：仅 software=true 时关闭流向，硬件渲染保持开启', () => {
    const shouldDegrade = (backend) => Boolean(backend?.software);

    assert.equal(shouldDegrade({software: true}), true);
    assert.equal(shouldDegrade({software: false}), false);
    assert.equal(shouldDegrade(null), false);
    assert.equal(shouldDegrade(undefined), false);
});
