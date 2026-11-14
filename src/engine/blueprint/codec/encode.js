/**
 * 蓝图精确编码：二进制写出 → 信封组装 → gzip → MD5F → 严格自解码比对。
 *
 * 逐字段移植自 dyson-sphere-box helper/blueprint/encode.go（MIT, DarkSKL）。
 * 关键保证：无改动往返复用原 gzip 字节（不依赖压缩器实现）；
 * 只有严格自解码 + 二进制逐字节比对全部通过才返回结果（Verified）。
 */

import {gzipSync} from 'fflate';
import {md5f} from './md5f.js';
import {bytesToBase64} from './base64.js';
import {
    BlueprintError, MAX_TEXT_BYTES, MAX_BUILDING_COUNT, MAX_PAYLOAD_BYTES,
    decodeBlueprint, decodeText, ticksToIso, unzip, validateBuilding,
} from './decode.js';

const utf8Encoder = new TextEncoder();

/**
 * @param {string} code
 * @param {string} message
 * @returns {BlueprintError}
 */
function fail(code, message) {
    return new BlueprintError(code, message);
}

/**
 * 自动扩容的小端二进制写出器（等价 Go writer + binary.Write）。
 */
class BinaryWriter {
    constructor() {
        this.buf = new Uint8Array(1024);
        this.view = new DataView(this.buf.buffer);
        this.len = 0;
    }

    /**
     * @param {number} n - 需要容纳的追加字节数
     */
    ensure(n) {
        if (this.len + n <= this.buf.length) return;
        let size = this.buf.length * 2;
        while (size < this.len + n) size *= 2;
        const next = new Uint8Array(size);
        next.set(this.buf.subarray(0, this.len));
        this.buf = next;
        this.view = new DataView(next.buffer);
    }

    /** @param {number} v */
    i8(v) {
        this.ensure(1);
        this.view.setInt8(this.len, v);
        this.len += 1;
    }

    /** @param {number} v */
    u8(v) {
        this.ensure(1);
        this.view.setUint8(this.len, v);
        this.len += 1;
    }

    /** @param {number} v */
    i16(v) {
        this.ensure(2);
        this.view.setInt16(this.len, v, true);
        this.len += 2;
    }

    /** @param {number} v */
    i32(v) {
        this.ensure(4);
        this.view.setInt32(this.len, v, true);
        this.len += 4;
    }

    /** @param {number} v */
    u32(v) {
        this.ensure(4);
        this.view.setUint32(this.len, v, true);
        this.len += 4;
    }

    /** @param {number} v float64 → float32 就近取整（游戏即单精度存储） */
    f32(v) {
        this.ensure(4);
        this.view.setFloat32(this.len, v, true);
        this.len += 4;
    }

    /** @param {Point} p */
    point(p) {
        this.f32(p.x);
        this.f32(p.y);
        this.f32(p.z);
    }

    /** @param {Area} a */
    area(a) {
        this.i8(a.index);
        this.i8(a.parentIndex);
        this.i16(a.tropicAnchor);
        this.i16(a.areaSegments);
        this.i16(a.anchorLocalOffsetX);
        this.i16(a.anchorLocalOffsetY);
        this.i16(a.width);
        this.i16(a.height);
    }

    /** @param {Uint8Array} bytes */
    bytes(bytes) {
        this.ensure(bytes.length);
        this.buf.set(bytes, this.len);
        this.len += bytes.length;
    }

    /** @returns {Uint8Array} 已写内容的独立拷贝 */
    result() {
        return this.buf.slice(0, this.len);
    }
}

/**
 * 写双长度 UTF-8 content（int32 声明长度 + LEB128 变长实际长度）。
 * @param {BinaryWriter} w
 * @param {string} content - 长度按 UTF-8 字节而非字符计数
 */
function writeContent(w, content) {
    const bytes = utf8Encoder.encode(content);
    w.i32(bytes.length);
    if (bytes.length === 0) return;
    let n = bytes.length;
    while (n >= 128) {
        w.u8((n & 0x7f) | 0x80);
        n >>>= 7;
    }
    w.u8(n);
    w.bytes(bytes);
}

/**
 * 写一条保留原布局的建筑记录（新建筑默认 v2，不归一化任何角度）。
 * @param {BinaryWriter} w
 * @param {Building} b
 */
function writeBuilding(w, b) {
    validateBuilding(b);
    if (b.rawTail && b.rawTail.length > 0) {
        throw fail('BP_E_RECORD', '未知建筑扩展尾部不能写回');
    }
    const layout = b.recordLayout || 'v2';
    if (layout === 'v2' || layout === 'v1') {
        // v2 保留 ≤ -102 的原判别字；v1 恒为 -101
        const marker = layout === 'v2' ? Math.min(b.num, -102) : -101;
        w.i32(marker);
        w.i32(b.index);
        w.i16(b.itemId);
        w.i16(b.modelIndex);
        w.i8(b.areaIndex);
        w.point(b.localOffset);
        w.f32(b.yaw);
        // 注意 2010 与 2020 本身落在两个开区间之外，不写任何扩展字段
        if (b.itemId > 2000 && b.itemId < 2010) {
            w.f32(b.tilt);
        } else if (b.itemId > 2010 && b.itemId < 2020) {
            w.f32(b.tilt);
            w.f32(b.pitch);
            w.point(b.localOffset2);
            w.f32(b.yaw2);
            w.f32(b.tilt2);
            w.f32(b.pitch2);
        }
    } else if (layout === 'v1-old') {
        w.i32(-100);
        w.i32(b.index);
        w.i8(b.areaIndex);
        w.point(b.localOffset);
        w.point(b.localOffset2);
        w.f32(b.yaw);
        w.f32(b.yaw2);
        w.f32(b.tilt);
        w.i16(b.itemId);
        w.i16(b.modelIndex);
    } else if (layout === 'legacy') {
        if (b.index <= -100) {
            throw fail('BP_E_RECORD', '旧建筑索引与布局判别字冲突');
        }
        w.i32(b.index);
        w.i8(b.areaIndex);
        w.point(b.localOffset);
        w.point(b.localOffset2);
        w.f32(b.yaw);
        w.f32(b.yaw2);
        w.i16(b.itemId);
        w.i16(b.modelIndex);
    } else {
        throw fail('BP_E_RECORD', '未知 recordLayout: ' + layout);
    }
    w.i32(b.outputObjIdx);
    w.i32(b.inputObjIdx);
    w.i8(b.outputToSlot);
    w.i8(b.inputFromSlot);
    w.i8(b.outputFromSlot);
    w.i8(b.inputToSlot);
    w.i8(b.outputOffset);
    w.i8(b.inputOffset);
    w.i16(b.recipeId);
    w.i16(b.filterId);
    const parameters = b.parameters || [];
    w.i16(parameters.length);
    for (const p of parameters) {
        w.i32(p);
    }
    if (layout === 'v2') {
        writeContent(w, b.content || '');
    } else if (b.content) {
        throw fail('BP_E_RECORD', '旧布局无法承载 content');
    }
}

/**
 * 写出精确二进制负载（保留未知尾部，不预留零填充）。
 * @param {Document} d
 * @returns {Uint8Array}
 */
export function encodeBinary(d) {
    if (!d.areas.length || !d.buildings.length) {
        throw fail('BP_E_EMPTY', '蓝图必须包含区域与建筑');
    }
    if (d.areas.length > 255 || d.buildings.length > MAX_BUILDING_COUNT) {
        throw fail('BP_E_TOO_LARGE', '区域或建筑数量超限');
    }
    if (!Number.isInteger(d.binaryVersion) || d.binaryVersion < 0 || d.binaryVersion > 2) {
        throw fail('BP_E_PAYLOAD', '不支持的二进制版本');
    }
    const w = new BinaryWriter();
    w.i32(d.binaryVersion);
    w.i32(d.cursorOffset.x);
    w.i32(d.cursorOffset.y);
    w.i32(d.cursorTargetArea);
    w.i32(d.dragBoxSize.x);
    w.i32(d.dragBoxSize.y);
    w.i32(d.primaryAreaIndex);
    w.u8(d.areas.length);
    for (const a of d.areas) {
        w.area(a);
    }
    w.u32(d.buildings.length);
    for (let i = 0; i < d.buildings.length; i++) {
        try {
            writeBuilding(w, d.buildings[i]);
        } catch (err) {
            if (err instanceof BlueprintError) {
                throw new BlueprintError(err.code, `建筑 ${i}: ${err.message}`);
            }
            throw err;
        }
        if (w.len > MAX_PAYLOAD_BYTES) {
            throw fail('BP_E_TOO_LARGE', '建筑负载超过 64 MiB');
        }
    }
    if (d.binaryVersion >= 2) {
        w.i32(d.patch);
        if (!d.reform) {
            w.u8(0);
        } else {
            if (d.reform.rects.length > 2930400 || d.reform.customReformColors.length > 2930400) {
                throw fail('BP_E_TOO_LARGE', '地基数据超限');
            }
            w.u8(1);
            w.u8(d.reform.reserved);
            w.i32(d.reform.rects.length);
            for (const rect of d.reform.rects) {
                w.u8(rect.reserved);
                w.i16(rect.x);
                w.i16(rect.y);
                w.u8(rect.w);
                w.u8(rect.h);
                w.u8(rect.data);
                w.u8(rect.areaIndex);
            }
            w.u32(d.reform.customReformColorMask);
            w.i32(d.reform.customReformColors.length);
            for (const c of d.reform.customReformColors) {
                w.u32(c);
            }
        }
    } else if (d.reform) {
        throw fail('BP_E_RECORD', '旧版本不能携带地基');
    }
    w.bytes(d.rawTail || new Uint8Array(0));
    if (w.len > MAX_PAYLOAD_BYTES) {
        throw fail('BP_E_TOO_LARGE', '二进制负载超过 64 MiB');
    }
    return w.result();
}

/**
 * 实现 encodeURIComponent 字节规则：非保留字符原样，其余按 UTF-8 字节输出 %XX（大写）。
 * 手写而不直接用 encodeURIComponent，保证对未配对代理等输入与 Go 行为一致。
 * @param {string} s
 * @returns {string}
 */
export function escapeText(s) {
    const bytes = utf8Encoder.encode(s);
    const hex = '0123456789ABCDEF';
    let out = '';
    for (let i = 0; i < bytes.length; i++) {
        const c = bytes[i];
        const isUnreserved = (c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a) || (c >= 0x30 && c <= 0x39)
            || c === 0x2d || c === 0x5f || c === 0x2e || c === 0x21 || c === 0x7e || c === 0x2a || c === 0x27 || c === 0x28 || c === 0x29;
        if (isUnreserved) {
            out += String.fromCharCode(c);
        } else {
            out += '%' + hex[c >> 4] + hex[c & 15];
        }
    }
    return out;
}

/** RFC3339Nano 解析（供信封时间重写）；格式不符抛 BP_E_ENVELOPE */
const ISO_PATTERN = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?([Zz]|[+-]\d{2}:\d{2})$/;

/**
 * RFC3339Nano UTC 时间 → .NET ticks（字符串）。
 * @param {string} iso
 * @returns {string}
 */
export function isoToTicks(iso) {
    const m = ISO_PATTERN.exec(iso);
    if (!m) throw fail('BP_E_ENVELOPE', '创建时间格式无效');
    const [, y, mo, day, h, mi, s, frac, zone] = m;
    if (Number(y) < 1 || Number(y) > 9999) {
        throw fail('BP_E_ENVELOPE', '创建时间超限');
    }
    let epochMs = Date.UTC(Number(y), Number(mo) - 1, Number(day), Number(h), Number(mi), Number(s));
    if (zone !== 'Z' && zone !== 'z') {
        const sign = zone[0] === '-' ? -1 : 1;
        const offsetMin = Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6));
        epochMs -= sign * offsetMin * 60000;
    }
    const ns = frac ? Number(frac.slice(1).padEnd(9, '0')) : 0;
    // 用 BigInt 精确合成绝对时刻（负纪元时 Date.UTC 的整秒 + 纳秒需要借位归一）
    let inst = BigInt(epochMs) * 1000000n + BigInt(ns);
    let sec = inst / 1000000000n;
    let nsec = inst % 1000000000n;
    if (nsec < 0n) {
        nsec += 1000000000n;
        sec -= 1n;
    }
    return (sec * 10000000n + nsec / 100n + 621355968000000000n).toString();
}

/**
 * 构建保留未知字段的信封字段数组；时间缺省固定基准以保证同输入幂等。
 * @param {Document} d
 * @param {number} version - 信封版本 0 或 1
 * @returns {string[]}
 */
export function envelopeFields(d, version) {
    if (version < 0 || version > 1) {
        throw fail('BP_E_ENVELOPE', '信封版本必须是 0 或 1');
    }
    const required = version === 1 ? 15 : 12;
    let fields = new Array(required).fill('0');
    if (d.envelopeFields && d.envelopeFields.length >= required && d.envelopeVersion === version) {
        fields = [...d.envelopeFields];
    } else {
        fields[8] = '621355968000000000';
        fields[9] = d.gameVersion ?? '';
        fields[10] = '';
        fields[11] = '';
        if (version === 1) {
            fields[12] = '';
            fields[13] = '';
            fields[14] = '';
        }
    }
    fields[0] = String(version);
    if (fields[9] !== d.gameVersion) {
        fields[9] = d.gameVersion ?? '';
    }
    const tryDecode = (s) => {
        try {
            return decodeText(s);
        } catch {
            return null; // 原编码无效时视为不匹配，触发重写（等价 Go 忽略错误的空白比较）
        }
    };
    if (tryDecode(fields[10]) !== d.name) {
        fields[10] = escapeText(d.name ?? '');
    }
    if (d.createdAt && ticksToIso(fields[8]) !== d.createdAt) {
        const ticks = isoToTicks(d.createdAt);
        fields[8] = ticks;
    }
    let desc = 11;
    if (version === 1) {
        desc = 14;
        if (tryDecode(fields[11]) !== d.author) {
            fields[11] = escapeText(d.author ?? '');
        }
    }
    const currentDesc = tryDecode(fields.slice(desc).join(','));
    if (currentDesc !== d.description) {
        fields = fields.slice(0, desc).concat(escapeText(d.description ?? ''));
    }
    return fields;
}

/**
 * 字节相等比较
 * @param {Uint8Array} a
 * @param {Uint8Array} b
 * @returns {boolean}
 */
function bytesEqual(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

/**
 * 编码并严格自检；只有 verified 为真才可用，失败抛 BlueprintError 不返回半成品。
 * 逻辑流：1. 精确写二进制 → 2. 无改动复用原 gzip 否则重压 → 3. 组装信封与 MD5F → 4. 严格解码比对二进制。
 * @param {Document} d
 * @param {number} [envelope=1] - 输出信封版本
 * @returns {{blueprint: string, length: number, checksum: string, verified: boolean}}
 */
export function encodeBlueprint(d, envelope = 1) {
    const raw = encodeBinary(d);
    const fields = envelopeFields(d, envelope);
    // 无改动往返：原 gzip 解压后与新二进制完全一致才复用，保证字节稳定
    let packed = null;
    if (d.originalGzip && d.originalGzip.length > 0) {
        try {
            const original = unzip(d.originalGzip);
            if (bytesEqual(original, raw)) {
                packed = d.originalGzip;
            }
        } catch {
            // 原压缩数据损坏时退回重新压缩
        }
    }
    if (!packed) {
        packed = gzipSync(raw, {mtime: 0});
    }
    const head = 'BLUEPRINT:' + fields.join(',') + '"' + bytesToBase64(packed);
    let checksum = md5f(utf8Encoder.encode(head));
    if (d.checksum && checksum.toLowerCase() === d.checksum.toLowerCase()) {
        checksum = d.checksum; // 与原校验仅大小写不同时保留原大小写，维持文本稳定
    }
    const text = head + '"' + checksum;
    if (utf8Encoder.encode(text).length > MAX_TEXT_BYTES) {
        throw fail('BP_E_TOO_LARGE', '编码结果超过 8 MiB');
    }
    let decoded;
    try {
        decoded = decodeBlueprint(text, true);
    } catch (err) {
        throw new BlueprintError('BP_E_SELFCHECK', '编码后不能严格解析: ' + err.message);
    }
    let check;
    try {
        check = encodeBinary(decoded);
    } catch (err) {
        throw new BlueprintError('BP_E_SELFCHECK', '编码后字段或记录不一致: ' + err.message);
    }
    if (!bytesEqual(check, raw)) {
        throw fail('BP_E_SELFCHECK', '编码后字段或记录不一致');
    }
    return {blueprint: text, length: text.length, checksum, verified: true};
}
