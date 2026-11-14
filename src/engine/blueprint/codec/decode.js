/**
 * 蓝图严格解码：文本信封 → gzip → 二进制（头部/区域/建筑/地基）。
 *
 * 逐字段移植自 dyson-sphere-box helper/blueprint/codec.go（MIT, DarkSKL）。
 * 边界：只处理内存字节；结构错误始终抛 BlueprintError，strict 仅控制 MD5F 强校验。
 * 展示用途另有宽松解析路径（本项目暂不需要）——不要在此处放松校验。
 */

import {gunzipSync} from 'fflate';
import {md5f} from './md5f.js';
import {base64ToBytes} from './base64.js';

/** 单次文本输入上限（压缩炸弹与超大串防护） */
export const MAX_TEXT_BYTES = 8 << 20;
/** 建筑/编解码统一安全上限 */
export const MAX_BUILDING_COUNT = 300000;
/** 解压负载上限 */
export const MAX_PAYLOAD_BYTES = 64 << 20;

/** .NET DateTime 纪元（0001-01-01）相对 Unix 纪元的 100ns 偏移 */
const DOTNET_EPOCH_TICKS = 621355968000000000n;

/** 携带稳定错误码的蓝图格式错误；code 形如 BP_E_*，供上层分支与文案映射 */
export class BlueprintError extends Error {
    /**
     * @param {string} code
     * @param {string} message
     */
    constructor(code, message) {
        super(`${code}: ${message}`);
        this.name = 'BlueprintError';
        this.code = code;
    }
}

/**
 * 构造格式错误（对应 Go fail）
 * @param {string} code
 * @param {string} message
 * @returns {BlueprintError}
 */
function fail(code, message) {
    return new BlueprintError(code, message);
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8');
const utf8StrictDecoder = new TextDecoder('utf-8', {fatal: true});

/**
 * 字节限定的顺序读取器；越界即抛 BP_E_TRUNCATED（等价 Go reader 的首错中断）。
 */
class BinaryReader {
    /**
     * @param {Uint8Array} data
     */
    constructor(data) {
        this.data = data;
        this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
        this.pos = 0;
    }

    /** 剩余字节数 */
    remaining() {
        return this.data.length - this.pos;
    }

    /**
     * 读取 n 字节切片
     * @param {number} n
     * @returns {Uint8Array}
     */
    take(n) {
        if (n < 0 || n > this.data.length - this.pos) {
            throw fail('BP_E_TRUNCATED', `负载在偏移 ${this.pos} 截断，需要 ${n} 字节`);
        }
        const slice = this.data.subarray(this.pos, this.pos + n);
        this.pos += n;
        return slice;
    }

    /** @returns {number} */
    u8() {
        return this.take(1)[0];
    }

    /** @returns {number} */
    i8() {
        const value = this.view.getInt8(this.pos);
        this.pos += 1;
        return value;
    }

    /** @returns {number} */
    i16() {
        const value = this.view.getInt16(this.pos, true);
        this.pos += 2;
        return value;
    }

    /** @returns {number} */
    i32() {
        const value = this.view.getInt32(this.pos, true);
        this.pos += 4;
        return value;
    }

    /** @returns {number} */
    u32() {
        const value = this.view.getUint32(this.pos, true);
        this.pos += 4;
        return value;
    }

    /** @returns {number} float32 精确升位为 float64 */
    f32() {
        const value = this.view.getFloat32(this.pos, true);
        this.pos += 4;
        return value;
    }

    /** @returns {{x: number, y: number, z: number}} */
    point() {
        return {x: this.f32(), y: this.f32(), z: this.f32()};
    }

    /** @returns {Area} 14 字节区域记录 */
    area() {
        return {
            index: this.i8(),
            parentIndex: this.i8(),
            tropicAnchor: this.i16(),
            areaSegments: this.i16(),
            anchorLocalOffsetX: this.i16(),
            anchorLocalOffsetY: this.i16(),
            width: this.i16(),
            height: this.i16(),
        };
    }

    /**
     * 读取双长度 UTF-8 content（int32 声明长度 + LEB128 变长实际长度，两者必须一致）。
     * @returns {string}
     */
    content() {
        const declared = this.i32();
        if (declared === 0) return '';
        if (declared < 0 || declared > MAX_PAYLOAD_BYTES) {
            throw fail('BP_E_RECORD', 'content 长度无效');
        }
        let n = 0;
        for (let shift = 0; shift < 35; shift += 7) {
            const b = this.u8();
            if (shift === 28 && b > 7) {
                throw fail('BP_E_RECORD', 'content 前缀溢出');
            }
            n += (b & 0x7f) * 2 ** shift;
            if ((b & 0x80) === 0) {
                if (n !== declared) {
                    throw fail('BP_E_RECORD', 'content 两个字节长度不一致');
                }
                const data = this.take(n);
                try {
                    return utf8StrictDecoder.decode(data);
                } catch {
                    throw fail('BP_E_RECORD', 'content 不是合法 UTF-8');
                }
            }
        }
        throw fail('BP_E_RECORD', 'content 前缀未结束');
    }

    /**
     * 按判别字分支解析一条建筑记录。
     * @returns {Building}
     */
    building() {
        const num = this.i32();
        const b = /** @type {Building} */ ({
            num,
            recordLayout: '',
            index: 0,
            itemId: 0,
            modelIndex: 0,
            areaIndex: 0,
            localOffset: {x: 0, y: 0, z: 0},
            yaw: 0,
            tilt: 0,
            pitch: 0,
            localOffset2: {x: 0, y: 0, z: 0},
            yaw2: 0,
            tilt2: 0,
            pitch2: 0,
            outputObjIdx: 0,
            inputObjIdx: 0,
            outputToSlot: 0,
            inputFromSlot: 0,
            outputFromSlot: 0,
            inputToSlot: 0,
            outputOffset: 0,
            inputOffset: 0,
            recipeId: 0,
            filterId: 0,
            parameters: [],
            content: '',
        });
        if (num <= -101) {
            b.recordLayout = num <= -102 ? 'v2' : 'v1';
            b.index = this.i32();
            b.itemId = this.i16();
            b.modelIndex = this.i16();
            b.areaIndex = this.i8();
            b.localOffset = this.point();
            b.yaw = this.f32();
            // v1/v2 未写出的次端字段回填为首端
            b.localOffset2 = {...b.localOffset};
            b.yaw2 = b.yaw;
            if (b.itemId > 2000 && b.itemId < 2010) {
                b.tilt = this.f32();
                b.tilt2 = b.tilt;
            } else if (b.itemId > 2010 && b.itemId < 2020) {
                b.tilt = this.f32();
                b.pitch = this.f32();
                b.localOffset2 = this.point();
                b.yaw2 = this.f32();
                b.tilt2 = this.f32();
                b.pitch2 = this.f32();
            }
        } else if (num <= -100) {
            b.recordLayout = 'v1-old';
            b.index = this.i32();
            b.areaIndex = this.i8();
            b.localOffset = this.point();
            b.localOffset2 = this.point();
            b.yaw = this.f32();
            b.yaw2 = this.f32();
            b.tilt = this.f32();
            b.itemId = this.i16();
            b.modelIndex = this.i16();
        } else {
            b.recordLayout = 'legacy';
            b.index = num;
            b.areaIndex = this.i8();
            b.localOffset = this.point();
            b.localOffset2 = this.point();
            b.yaw = this.f32();
            b.yaw2 = this.f32();
            b.itemId = this.i16();
            b.modelIndex = this.i16();
        }
        b.outputObjIdx = this.i32();
        b.inputObjIdx = this.i32();
        b.outputToSlot = this.i8();
        b.inputFromSlot = this.i8();
        b.outputFromSlot = this.i8();
        b.inputToSlot = this.i8();
        b.outputOffset = this.i8();
        b.inputOffset = this.i8();
        b.recipeId = this.i16();
        b.filterId = this.i16();
        const paramCount = this.i16();
        if (paramCount < 0) {
            throw fail('BP_E_RECORD', '参数数量为负');
        }
        if (paramCount > this.remaining() / 4) {
            throw fail('BP_E_TRUNCATED', '参数数量超过剩余负载');
        }
        for (let i = 0; i < paramCount; i++) {
            b.parameters.push(this.i32());
        }
        if (num <= -102) {
            b.content = this.content();
        }
        return b;
    }
}

/**
 * 拒绝不可写回的数值（编解码两侧共用）
 * @param {Building} b
 */
export function validateBuilding(b) {
    if (b.parameters.length > 32767 || b.content.length > MAX_PAYLOAD_BYTES) {
        throw fail('BP_E_RECORD', '建筑参数或内容超限');
    }
    const values = [
        b.localOffset.x, b.localOffset.y, b.localOffset.z,
        b.localOffset2.x, b.localOffset2.y, b.localOffset2.z,
        b.yaw, b.tilt, b.pitch, b.yaw2, b.tilt2, b.pitch2,
    ];
    for (const v of values) {
        if (Number.isNaN(v) || !Number.isFinite(v)) {
            throw fail('BP_E_RECORD', '建筑含非有限坐标');
        }
    }
}

/**
 * 解析完整二进制负载。
 * @param {Uint8Array} data
 * @returns {Document}
 */
export function decodeBinary(data) {
    const r = new BinaryReader(data);
    const d = /** @type {Document} */ ({
        envelopeVersion: 0,
        binaryVersion: r.i32(),
        name: '',
        description: '',
        author: '',
        gameVersion: '',
        createdAt: '',
        checksum: '',
        checksumValid: false,
        cursorOffset: {x: r.i32(), y: r.i32()},
        cursorTargetArea: r.i32(),
        dragBoxSize: {x: r.i32(), y: r.i32()},
        primaryAreaIndex: r.i32(),
        areas: [],
        buildings: [],
        patch: 0,
        reform: null,
        trailingBytes: 0,
        rawTail: new Uint8Array(0),
        envelopeFields: [],
        originalGzip: new Uint8Array(0),
        summary: {buildingCount: 0, areaCount: 0, itemCounts: {}},
    });
    if (d.binaryVersion < 0 || d.binaryVersion > 2) {
        throw fail('BP_E_PAYLOAD', '不支持的二进制版本');
    }
    const areaCount = r.u8();
    if (areaCount === 0) {
        throw fail('BP_E_HEADER', '没有区域');
    }
    for (let i = 0; i < areaCount; i++) {
        d.areas.push(r.area());
    }
    const buildingCount = r.u32();
    // 49 字节是建筑记录宽度的保守下限，数量 × 下限超过剩余负载直接拒绝
    if (buildingCount > MAX_BUILDING_COUNT || buildingCount * 49 > r.remaining()) {
        throw fail('BP_E_TRUNCATED', '建筑数量超出负载或安全上限');
    }
    const seenIndex = new Set();
    for (let i = 0; i < buildingCount; i++) {
        let b;
        try {
            b = r.building();
        } catch (err) {
            if (err instanceof BlueprintError) {
                throw new BlueprintError(err.code, `建筑 ${i}: ${err.message}`);
            }
            throw err;
        }
        if (seenIndex.has(b.index)) {
            throw fail('BP_E_RECORD', '建筑记录 index 重复');
        }
        seenIndex.add(b.index);
        validateBuilding(b);
        d.buildings.push(b);
    }
    if (d.binaryVersion >= 2) {
        d.patch = r.i32();
        const hasReform = r.u8();
        if (hasReform > 1) {
            throw fail('BP_E_RECORD', '地基存在标记必须为 0 或 1');
        }
        if (hasReform === 1) {
            // 段序：保留字节 → 矩形数 → 矩形×9B → 颜色掩码 → 颜色数 → 颜色×4B
            const reform = {reserved: r.u8(), rects: [], customReformColorMask: 0, customReformColors: []};
            const rectCount = r.i32();
            if (rectCount < 0 || rectCount * 9 > r.remaining()) {
                throw fail('BP_E_TRUNCATED', '地基矩形数量无效');
            }
            for (let i = 0; i < rectCount; i++) {
                reform.rects.push({
                    reserved: r.u8(),
                    x: r.i16(),
                    y: r.i16(),
                    w: r.u8(),
                    h: r.u8(),
                    data: r.u8(),
                    areaIndex: r.u8(),
                });
            }
            reform.customReformColorMask = r.u32();
            const colorCount = r.i32();
            if (colorCount < 0 || colorCount * 4 > r.remaining()) {
                throw fail('BP_E_TRUNCATED', '地基颜色数量无效');
            }
            for (let i = 0; i < colorCount; i++) {
                reform.customReformColors.push(r.u32());
            }
            d.reform = reform;
        }
    }
    d.rawTail = data.slice(r.pos);
    d.trailingBytes = d.rawTail.length;
    d.summary.buildingCount = d.buildings.length;
    d.summary.areaCount = d.areas.length;
    for (const b of d.buildings) {
        d.summary.itemCounts[b.itemId] = (d.summary.itemCounts[b.itemId] || 0) + 1;
    }
    return d;
}

/**
 * 限量 gzip 解压；对 gzip 格式数据预检 ISIZE（尾 4 字节）拦截压缩炸弹，
 * 非 gzip 数据直接走解压失败路径（等价 Go 的"头无效"）。
 * @param {Uint8Array} data
 * @returns {Uint8Array}
 */
export function unzip(data) {
    const looksGzip = data.length > 2 && data[0] === 0x1f && data[1] === 0x8b;
    if (looksGzip && data.length >= 4) {
        const isize = data[data.length - 4] | (data[data.length - 3] << 8) | (data[data.length - 2] << 16) | (data[data.length - 1] << 24);
        if (isize > MAX_PAYLOAD_BYTES) {
            throw fail('BP_E_TOO_LARGE', '解压负载超过 64 MiB');
        }
    }
    let raw;
    try {
        raw = gunzipSync(data);
    } catch {
        throw fail('BP_E_PAYLOAD', 'gzip 头或负载无效');
    }
    if (raw.length > MAX_PAYLOAD_BYTES) {
        throw fail('BP_E_TOO_LARGE', '解压负载超过 64 MiB');
    }
    return raw;
}

/**
 * 解码百分号编码字段（等价 Go url.PathUnescape：保留加号，不按查询串处理）
 * @param {string} s
 * @returns {string}
 */
export function decodeText(s) {
    try {
        return decodeURIComponent(s);
    } catch {
        throw fail('BP_E_ENVELOPE', '信封百分号编码无效');
    }
}

/**
 * .NET ticks（字符串）→ RFC3339Nano UTC；不可解析返回空串（等价 Go ticksTime）。
 * ticks 超出 Number 安全整数，必须走 BigInt。
 * @param {string} ticks
 * @returns {string}
 */
export function ticksToIso(ticks) {
    let n;
    try {
        n = BigInt(ticks) - DOTNET_EPOCH_TICKS;
    } catch {
        return '';
    }
    let sec = n / 10000000n;
    let frac100 = n % 10000000n; // 100ns 单位的小数部分
    if (frac100 < 0n) {
        frac100 += 10000000n;
        sec -= 1n;
    }
    const secNum = Number(sec);
    if (!Number.isSafeInteger(secNum) || Math.abs(secNum) > 8.64e12) return '';
    const date = new Date(secNum * 1000);
    const y = String(date.getUTCFullYear()).padStart(4, '0');
    const p2 = (v) => String(v).padStart(2, '0');
    let iso = `${y}-${p2(date.getUTCMonth() + 1)}-${p2(date.getUTCDate())}T${p2(date.getUTCHours())}:${p2(date.getUTCMinutes())}:${p2(date.getUTCSeconds())}`;
    // RFC3339Nano：9 位纳秒去掉尾部零；为 0 则整段省略
    if (frac100 > 0n) {
        const nanos = String(Number(frac100) * 100).padStart(9, '0').replace(/0+$/, '');
        iso += '.' + nanos;
    }
    return iso + 'Z';
}

/**
 * 严格解析蓝图串。
 * @param {string} text - 完整蓝图串，允许首尾空白
 * @param {boolean} [strict=true] - 是否强制 MD5F 校验；结构错误始终抛错
 * @returns {Document}
 */
export function decodeBlueprint(text, strict = true) {
    text = text.trim();
    const bytes = utf8Encoder.encode(text);
    if (bytes.length > MAX_TEXT_BYTES) {
        throw fail('BP_E_TOO_LARGE', '蓝图文本超过 8 MiB');
    }
    if (bytes.length < 10 || String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7], bytes[8], bytes[9]) !== 'BLUEPRINT:') {
        throw fail('BP_E_FORMAT', '缺少 BLUEPRINT: 前缀');
    }
    // 尾部固定为 闭引号 + 32 位十六进制校验值（33 字节）
    const p1 = bytes.indexOf(0x22);
    const p2 = bytes.length - 33;
    if (p1 < 10 || p2 <= p1 || bytes[p2] !== 0x22) {
        throw fail('BP_E_FORMAT', '负载引号或校验尾部不完整');
    }
    const fields = utf8Decoder.decode(bytes.subarray(10, p1)).split(',');
    if (fields.length < 12) {
        throw fail('BP_E_ENVELOPE', '信封至少需要 12 个字段');
    }
    if (!/^[+-]?\d+$/.test(fields[0])) {
        throw fail('BP_E_ENVELOPE', '信封版本或字段数无效');
    }
    const version = Number(fields[0]);
    if (!Number.isInteger(version) || version < 0 || version > 1 || (version === 1 && fields.length < 15)) {
        throw fail('BP_E_ENVELOPE', '信封版本或字段数无效');
    }
    const checksum = utf8Decoder.decode(bytes.subarray(p2 + 1));
    if (!/^[0-9a-fA-F]{32}$/.test(checksum)) {
        throw fail('BP_E_FORMAT', '校验值不是十六进制');
    }
    const valid = md5f(bytes.subarray(0, p2)).toUpperCase() === checksum.toUpperCase();
    if (strict && !valid) {
        throw fail('BP_E_HASH', 'MD5F 不匹配');
    }
    const packed = base64ToBytes(utf8Decoder.decode(bytes.subarray(p1 + 1, p2)));
    if (!packed) {
        throw fail('BP_E_BASE64', '负载 base64 无效');
    }
    const raw = unzip(packed);
    const d = decodeBinary(raw);
    d.envelopeVersion = version;
    d.envelopeFields = fields;
    d.originalGzip = packed;
    d.checksum = checksum;
    d.checksumValid = valid;
    d.gameVersion = fields[9];
    d.createdAt = ticksToIso(fields[8]);
    d.name = decodeText(fields[10]);
    let desc = 11;
    if (version === 1) {
        d.author = decodeText(fields[11]);
        desc = 14;
    }
    d.description = decodeText(fields.slice(desc).join(','));
    return d;
}

/**
 * @typedef {{x: number, y: number, z: number}} Point
 * @typedef {{index: number, parentIndex: number, tropicAnchor: number, areaSegments: number,
 *            anchorLocalOffsetX: number, anchorLocalOffsetY: number, width: number, height: number}} Area
 * @typedef {{reserved: number, x: number, y: number, w: number, h: number, data: number, areaIndex: number}} ReformRect
 * @typedef {{reserved: number, rects: ReformRect[], customReformColorMask: number, customReformColors: number[]}} ReformData
 * @typedef {{num: number, recordLayout: string, index: number, itemId: number, modelIndex: number,
 *            areaIndex: number, localOffset: Point, yaw: number, tilt: number, pitch: number,
 *            localOffset2: Point, yaw2: number, tilt2: number, pitch2: number,
 *            outputObjIdx: number, inputObjIdx: number,
 *            outputToSlot: number, inputFromSlot: number, outputFromSlot: number, inputToSlot: number,
 *            outputOffset: number, inputOffset: number,
 *            recipeId: number, filterId: number, parameters: number[], content: string, rawTail?: Uint8Array}} Building
 * @typedef {{buildingCount: number, areaCount: number, itemCounts: Record<string, number>}} Summary
 * @typedef {{envelopeVersion: number, binaryVersion: number, name: string, description: string,
 *            author: string, gameVersion: string, createdAt: string, checksum: string, checksumValid: boolean,
 *            cursorOffset: {x: number, y: number}, cursorTargetArea: number, dragBoxSize: {x: number, y: number},
 *            primaryAreaIndex: number, areas: Area[], buildings: Building[], patch: number,
 *            reform: ReformData | null, trailingBytes: number, rawTail: Uint8Array,
 *            envelopeFields: string[], originalGzip: Uint8Array, summary: Summary}} Document
 */
