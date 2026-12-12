/**
 * 蓝图编解码层入口。
 *
 * 《戴森球计划》蓝图串完整格式的严格实现（移植自 dyson-sphere-box Go 编解码器，MIT）：
 * "BLUEPRINT:字段,..." + base64(gzip(二进制)) + 32 位大写 MD5F 校验。
 * 所有函数为纯内存计算，可同时跑在主线程、Worker 与 node:test。
 *
 * 用法：
 *   const doc = decodeBlueprint(text);            // 严格解码（默认强制 MD5F）
 *   const r = encodeBlueprint(doc, 1);            // 编码 + 自检，r.verified 才可信
 *   const withIcons = withItemIcons(doc, [1101]); // 设置封面图标后需重新 encode
 */

export {
    BlueprintError,
    MAX_TEXT_BYTES,
    MAX_BUILDING_COUNT,
    MAX_PAYLOAD_BYTES,
    decodeBlueprint,
    decodeBinary,
    decodeText,
    ticksToIso,
    unzip,
    validateBuilding,
} from './decode.js';
export {encodeBlueprint, encodeBinary, envelopeFields, escapeText} from './encode.js';
export {withItemIcons} from './icons.js';
export {md5f} from './md5f.js';
