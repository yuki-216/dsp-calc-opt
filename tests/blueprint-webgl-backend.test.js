import test from 'node:test';
import assert from 'node:assert/strict';

import {
    describeSoftwareRendering, detectWebglBackend, isMobileBrowser, preferredWebglContextAttributes,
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

// ---------------------------------------------------------------------------
// 后端探测：硬件优先属性（拒绝软件后备）
// ---------------------------------------------------------------------------

function fakeGl(renderer, vendor = 'Google Inc. (AMD)') {
    const dbg = {UNMASKED_RENDERER_WEBGL: 'UNMASKED_RENDERER', UNMASKED_VENDOR_WEBGL: 'UNMASKED_VENDOR'};
    return {
        RENDERER: 'RENDERER',
        VENDOR: 'VENDOR',
        getExtension(name) {
            if (name === 'WEBGL_debug_renderer_info') return dbg;
            if (name === 'WEBGL_lose_context') return {loseContext() {}};
            return null;
        },
        getParameter(param) {
            if (param === 'UNMASKED_RENDERER') return renderer;
            if (param === 'UNMASKED_VENDOR') return vendor;
            return '';
        },
    };
}

function stubCanvasContexts(getContextImpl) {
    const calls = [];
    globalThis.document = {
        createElement() {
            return {
                getContext(type, attributes) {
                    calls.push({type, attributes});
                    return getContextImpl(type, attributes);
                },
            };
        },
    };
    return calls;
}

test('detectWebglBackend：硬件优先探测成功时标记 hardwarePreferred', () => {
    const amd = fakeGl('ANGLE (AMD, Radeon RX 560/570 Series (0x000067DF) Direct3D11 vs_5_0 ps_5_0, D3D11)');
    // 只有带拒绝软件后备属性的上下文能拿到（模拟默认后端回退 WARP、拒绝后备后走硬件路径）
    stubCanvasContexts((type, attributes) => (attributes?.failIfMajorPerformanceCaveat ? amd : null));
    try {
        const backend = detectWebglBackend();
        assert.equal(backend.software, false);
        assert.equal(backend.hardwarePreferred, true);
        assert.match(backend.renderer, /Radeon/);
        // 正式渲染器应沿用拒绝软件后备的属性组，否则默认属性上下文可能重新落回软件后端
        assert.deepEqual(preferredWebglContextAttributes(backend), {
            powerPreference: 'high-performance',
            failIfMajorPerformanceCaveat: true,
        });
    } finally {
        delete globalThis.document;
    }
});

test('detectWebglBackend：硬件探测拿不到上下文时回退默认探测识别软件后端', () => {
    const warp = fakeGl(
        'ANGLE (Microsoft, Microsoft Basic Render Driver (0x0000008C) Direct3D11 vs_5_0 ps_5_0, D3D11)',
        'Google Inc. (Microsoft)',
    );
    const calls = stubCanvasContexts(
        (type, attributes) => (attributes?.failIfMajorPerformanceCaveat ? null : warp),
    );
    try {
        const backend = detectWebglBackend();
        assert.equal(backend.software, true);
        assert.equal(backend.hardwarePreferred, false);
        // 只有软件后端时正式渲染器必须允许软件后备，否则上下文建不出来、预览全灭
        assert.equal(preferredWebglContextAttributes(backend).failIfMajorPerformanceCaveat, false);
    } finally {
        delete globalThis.document;
    }
    assert.ok(calls.some((call) => !call.attributes?.failIfMajorPerformanceCaveat));
});

test('preferredWebglContextAttributes：无可用硬件探测结果时允许软件后备', () => {
    assert.deepEqual(preferredWebglContextAttributes(null), {
        powerPreference: 'high-performance',
        failIfMajorPerformanceCaveat: false,
    });
    assert.equal(preferredWebglContextAttributes(undefined).failIfMajorPerformanceCaveat, false);
    assert.equal(
        preferredWebglContextAttributes({software: true, hardwarePreferred: true}).failIfMajorPerformanceCaveat,
        false,
    );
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
