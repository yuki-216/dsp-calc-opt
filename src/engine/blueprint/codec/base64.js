/**
 * 严格 base64 编解码（RFC 4648 标准 Alphabet，要求规范补位）。
 *
 * 不依赖 Node Buffer / 浏览器专属 API，编解码器需同时跑在
 * node:test 与浏览器 Worker 里。校验规则对齐 Go base64.StdEncoding：
 * 只接受 A-Za-z0-9+/ 与规范数量的 '='，长度必须是 4 的倍数。
 */

/** 严格标准 base64 的完整匹配（4 的倍数长度 + 规范补位） */
const STRICT_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * 字节 → 标准 base64 字符串。
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function bytesToBase64(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(out);
}

/**
 * 标准 base64 字符串 → 字节；格式不合法时返回 null（调用方转为 BP_E_BASE64）。
 * @param {string} text - 仅允许 ASCII 字符
 * @returns {Uint8Array | null}
 */
export function base64ToBytes(text) {
    if (!STRICT_PATTERN.test(text)) return null;
    const latin = atob(text);
    const bytes = new Uint8Array(latin.length);
    for (let i = 0; i < latin.length; i++) {
        bytes[i] = latin.charCodeAt(i);
    }
    return bytes;
}
