/**
 * WebGL 渲染后端检测（软件渲染告警用）。
 *
 * 浏览器在没有可用 GPU 时会退回软件光栅化（Chrome/Edge 的 WARP、Firefox 的
 * llvmpipe、Safari 的软件回退、各处 SwiftShader）。此时帧率与 CPU 占用会
 * 急剧恶化，且**网页无法替用户开启硬件加速**——只能检测并提示。
 *
 * 判定只看 unmasked renderer 字符串里的软件渲染标记，不做性能基准测试：
 * 基准测试本身在这个场景下就是最贵的事，且结果随蓝图规模波动，容易误报。
 */

/** 软件渲染后端特征（小写匹配）；覆盖 Windows/macOS/Linux 与各浏览器 */
const SOFTWARE_RENDERER_MARKERS = [
    'basic render driver',   // Windows WARP（D3D11 软件光栅器）
    'swiftshader',           // Chromium 自带软件 GL
    'llvmpipe',              // Mesa 软件光栅器（Linux/Firefox）
    'softpipe',              // Mesa 更慢的软件实现
    'software rasterizer',
    'microsoft basic render',
    'apple software renderer',
];

/** 移动端浏览器特征（仅用于把提示文案换成「该浏览器通常无法手动开启」） */
const MOBILE_UA_MARKERS = ['android', 'iphone', 'ipad', 'ipod', 'mobile', 'harmonyos'];

/**
 * 读取当前 WebGL 渲染后端。
 *
 * `WEBGL_debug_renderer_info` 在部分浏览器（如隐私模式、Safari）不可用，
 * 此时退回标准 `gl.RENDERER`（只会给 "WebKit WebGL" 这类通用名，判不出软件渲染，
 * 因此结果标记为 `confident: false`）。
 *
 * @returns {{renderer: string, vendor: string, software: boolean, confident: boolean}}
 */
export function detectWebglBackend() {
    const unknown = {renderer: '', vendor: '', software: false, confident: false};
    if (typeof document === 'undefined') return unknown;
    let gl = null;
    try {
        const canvas = document.createElement('canvas');
        gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    } catch {
        return unknown;
    }
    if (!gl) return unknown;
    let renderer = '';
    let vendor = '';
    let confident = false;
    try {
        const dbg = gl.getExtension('WEBGL_debug_renderer_info');
        if (dbg) {
            renderer = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '');
            vendor = String(gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) || '');
            confident = true;
        } else {
            renderer = String(gl.getParameter(gl.RENDERER) || '');
            vendor = String(gl.getParameter(gl.VENDOR) || '');
        }
    } catch {
        return unknown;
    } finally {
        // 探针上下文用完即弃，避免长期占一个 WebGL context（浏览器上限约 16 个）
        gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
    const haystack = `${renderer} ${vendor}`.toLowerCase();
    const software = SOFTWARE_RENDERER_MARKERS.some((mark) => haystack.includes(mark));
    return {renderer, vendor, software, confident};
}

/** 粗略判断移动端（含平板）；只影响提示文案，不影响是否告警 */
export function isMobileBrowser() {
    if (typeof navigator === 'undefined') return false;
    const ua = String(navigator.userAgent || '').toLowerCase();
    if (MOBILE_UA_MARKERS.some((mark) => ua.includes(mark))) return true;
    // iPadOS 13+ 伪装成 macOS：用触摸点数区分
    return navigator.maxTouchPoints > 1 && /macintosh|mac os x/.test(ua);
}

/**
 * 生成软件渲染提示文案（没有命中软件渲染时返回 null）。
 *
 * 桌面端给出可操作的开关路径；移动端与 iOS 明确说明网页无法代为开启，
 * 避免用户去找一个不存在的设置。
 *
 * @param {{renderer: string, software: boolean, confident: boolean}} backend
 * @param {boolean} [mobile]
 * @returns {{title: string, detail: string, renderer: string}|null}
 */
export function describeSoftwareRendering(backend, mobile = isMobileBrowser()) {
    if (!backend?.software) return null;
    const renderer = backend.renderer || '软件渲染';
    if (mobile) {
        return {
            title: '当前浏览器正在用 CPU 软件渲染，3D 预览会明显偏卡',
            detail: '移动端浏览器一般无法手动开启硬件加速：iOS/iPadOS 上所有浏览器都用系统的 WebKit 渲染，没有相关开关；'
                + 'Android 的 Chrome/Edge 可在「设置 → 关于」连点版本号开启开发者选项后，在 chrome://flags 里启用 GPU 相关实验项，但能否生效取决于机型和驱动。'
                + '如仍卡顿，建议减少预览内容（关闭配方图标、流向动画）或在电脑上查看。',
            renderer,
        };
    }
    return {
        title: '当前浏览器正在用 CPU 软件渲染，3D 预览会明显偏卡，CPU 占用也会很高',
        detail: '常见原因是浏览器关闭了「使用图形加速」或显卡驱动异常。'
            + 'Chrome/Edge：设置 → 系统 → 开启「使用图形加速功能（如果可用）」，重启浏览器后在地址栏打开 chrome://gpu 确认 WebGL 为 Hardware accelerated；'
            + 'Firefox：设置 → 常规 → 性能 → 勾选「使用推荐的性能设置」；'
            + 'Safari：Safari 设置 → 高级 中确认「使用硬件加速」相关选项（macOS 通常默认开启）。',
        renderer,
    };
}
