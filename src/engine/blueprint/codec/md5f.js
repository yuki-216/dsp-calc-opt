/**
 * 蓝图 MD5F：游戏《戴森球计划》蓝图信封校验算法。
 *
 * 不是标准 MD5：初始状态与 K 表被游戏改写（如 state[3]=0x10325746、
 * K[1]=0xe8d7b756、K[6]=0xa8304623、K[21]=0x02443453、K[24]=0x21f1cde6）。
 * 常量与 dsp-calc utils/md5.js 及 dyson-sphere-box helper/blueprint/md5f.go 同源核对。
 * 仅用于蓝图完整性校验，不是密码学摘要。
 */

/** K 表（注意与标准 MD5 的四处差异，逐字照搬，不要"修正"） */
const K = [
    0xd76aa478, 0xe8d7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304623, 0xfd469501,
    0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b9f1122, 0xfd987193, 0xa679438e, 0x39b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xc9b6c7aa, 0xd62f105d, 0x02443453, 0xd8a1e681, 0xe7d3fbc8,
    0x21f1cde6, 0xc33707d6, 0xf4d50d87, 0x475a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
    0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
    0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
];

/** 每轮 16 步的移位表 */
const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];

/** 初始状态（第 4 个字与标准 MD5 不同） */
const INITIAL_STATE = [0x67452301, 0xefdcab89, 0x98badcfe, 0x10325746];

const HEX = '0123456789abcdef';

/** 32 位循环左移 */
function rotl32(x, n) {
    return ((x << n) | (x >>> (32 - n))) >>> 0;
}

/**
 * 计算游戏变体摘要。
 * @param {Uint8Array} data - 从 "BLUEPRINT:" 起、至结束引号之前的全部字节（不含闭引号与校验值）
 * @returns {string} 16 字节小端输出的十六进制大写字符串
 */
export function md5f(data) {
    const paddedLength = Math.floor((data.length + 9 + 63) / 64) * 64;
    const padded = new Uint8Array(paddedLength);
    padded.set(data);
    padded[data.length] = 0x80;
    const view = new DataView(padded.buffer);
    view.setBigUint64(paddedLength - 8, BigInt(data.length) * 8n, true);

    let a0 = INITIAL_STATE[0];
    let b0 = INITIAL_STATE[1];
    let c0 = INITIAL_STATE[2];
    let d0 = INITIAL_STATE[3];

    for (let off = 0; off < paddedLength; off += 64) {
        let a = a0;
        let b = b0;
        let c = c0;
        let d = d0;
        for (let i = 0; i < 64; i++) {
            let f;
            let g = i;
            if (i < 16) {
                f = (b & c) | (~b & d);
            } else if (i < 32) {
                f = (d & b) | (~d & c);
                g = (5 * i + 1) % 16;
            } else if (i < 48) {
                f = b ^ c ^ d;
                g = (3 * i + 5) % 16;
            } else {
                f = c ^ (b | ~d);
                g = (7 * i) % 16;
            }
            // 四项各 < 2^32，和 < 2^34，float64 精确；|0 归一化到 int32
            const x = (a + f + K[i] + view.getUint32(off + g * 4, true)) | 0;
            const nextB = (b + rotl32(x, S[(i / 16 | 0) * 4 + (i % 4)])) | 0;
            a = d;
            d = c;
            c = b;
            b = nextB;
        }
        a0 = (a0 + a) | 0;
        b0 = (b0 + b) | 0;
        c0 = (c0 + c) | 0;
        d0 = (d0 + d) | 0;
    }

    const out = new DataView(new ArrayBuffer(16));
    out.setUint32(0, a0 >>> 0, true);
    out.setUint32(4, b0 >>> 0, true);
    out.setUint32(8, c0 >>> 0, true);
    out.setUint32(12, d0 >>> 0, true);
    const bytes = new Uint8Array(out.buffer);
    let hex = '';
    for (let i = 0; i < 16; i++) {
        hex += HEX[bytes[i] >> 4] + HEX[bytes[i] & 15];
    }
    return hex.toUpperCase();
}
