/**
 * 图标矢量化工具（资产维护脚本）：
 * 把 icon/<数据源>.png 的 80px 位图图标格矢量化——按主导色分桶 → potrace 逐色描摹成
 * SVG 路径（锐利连续的矢量轮廓）→ 以 2× 密度栅格化回 160px → 带 mipmap 内边距重排图集
 * → 调色板 PNG（扁平矢量色压缩极小，显著减体积）+ 双写 json 坐标（根 icon/ 与 public/icon/）。
 *
 * 用法：node scripts/vectorize-icon-atlas.mjs（就地改写；原始备份自行保留）
 * 模型来源：gitee.com/Dark-Skl/dyson-sphere-box frontend/src/data/encyclopedia-icons（MIT, DarkSKL）
 */

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import sharp from 'sharp';
import {Potrace} from 'potrace';

const iconDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'icon');
const publicIconDir = path.join(iconDir, '..', 'public', 'icon');
const SETS = ['Vanilla', 'GenesisBook', 'OrbitalRing'];
const SRC_CELL = 80;   // 原始图标格边长
const OUT_CELL = 160;  // 输出图标格边长（矢量 2× 栅格化）
const PAD = 4;         // 格内四周透明内边距（mipmap 防串色）
const CELL = OUT_CELL + PAD * 2;
const PALETTE_MAX = 6; // 每图标保留的主色数
const ALPHA_FLOOR = 40; // 低于该 alpha 视为背景

/**
 * 80px 图标 RGBA 缓冲 → 主色分桶（量化到 32 步长取前 K 大桶）+ 全像素就近归属
 * @returns {{palette: {r,g,b,count}[], assign: (r,g,b,a) => number} | null}
 */
function buildPalette(data) {
    const buckets = new Map();
    let opaque = 0;
    for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] < ALPHA_FLOOR) continue;
        opaque += 1;
        const key = ((data[i] >> 5) << 10) | ((data[i + 1] >> 5) << 5) | (data[i + 2] >> 5);
        const b = buckets.get(key) || {r: 0, g: 0, b: 0, count: 0};
        b.r += data[i];
        b.g += data[i + 1];
        b.b += data[i + 2];
        b.count += 1;
        buckets.set(key, b);
    }
    if (!opaque) return null;
    const sorted = [...buckets.values()]
        .map((b) => ({r: b.r / b.count, g: b.g / b.count, b: b.b / b.count, count: b.count}))
        .sort((a, b) => b.count - a.count);
    const palette = sorted.slice(0, PALETTE_MAX);
    const dist2 = (r, g, b, p) => (r - p.r) ** 2 + (g - p.g) ** 2 + (b - p.b) ** 2;
    return {
        palette,
        assign: (r, g, b) => {
            let best = 0;
            let bestD = Infinity;
            for (let i = 0; i < palette.length; i++) {
                const d = dist2(r, g, b, palette[i]);
                if (d < bestD) {
                    bestD = d;
                    best = i;
                }
            }
            return best;
        },
        opaque,
    };
}

/**
 * 二值掩码 PNG（黑=形状）→ potrace 描摹 → 该颜色的 <path> 标签
 */
async function traceMask(maskPng, fillHex) {
    const potrace = new Potrace();
    potrace.setParameters({turdSize: 2, alphaMax: 1, optTolerance: 0.2});
    await new Promise((resolve, reject) => potrace.loadImage(maskPng, (err) => (err ? reject(err) : resolve())));
    const svg = potrace.getSVG({color: fillHex});
    const paths = [...svg.matchAll(/<path[^>]*\bd="([^"]+)"[^>]*\/?>/g)].map((m) => m[1]);
    if (!paths.length) return '';
    return paths.map((d) => `<path d="${d}" fill="${fillHex}"/>`).join('');
}

for (const name of SETS) {
    const jsonPath = path.join(iconDir, `${name}.json`);
    const pngPath = path.join(iconDir, `${name}.png`);
    const coords = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    const keys = Object.keys(coords);
    const cols = Math.ceil(Math.sqrt(keys.length));
    const rows = Math.ceil(keys.length / cols);
    const totalWidth = cols * CELL;
    const totalHeight = rows * CELL;

    const composites = [];
    const newCoords = {};
    let tracedTotal = 0;

    for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const entry = coords[key];
        const raw = await sharp(pngPath)
            .extract({left: entry.x, top: entry.y, width: entry.width, height: entry.height})
            .raw()
            .toBuffer();
        const paletteInfo = buildPalette(raw);
        if (!paletteInfo) continue;
        const {palette, assign, opaque} = paletteInfo;

        // 按主色桶生成二值掩码 → potrace 描摹 → 彩色 path
        const masks = palette.map((p) => ({
            color: p,
            mask: Buffer.alloc(entry.width * entry.height * 3, 255),
        }));
        for (let px = 0; px < entry.width * entry.height; px++) {
            const a = raw[px * 4 + 3];
            if (a < ALPHA_FLOOR) continue;
            const idx = assign(raw[px * 4], raw[px * 4 + 1], raw[px * 4 + 2]);
            const off = px * 3;
            masks[idx].mask[off] = 0;
            masks[idx].mask[off + 1] = 0;
            masks[idx].mask[off + 2] = 0;
        }
        const paths = [];
        for (const m of masks) {
            // 桶内像素太少（噪声桶）跳过：其像素已归入更大桶的覆盖范围之外，损失可忽略
            if (m.color.count < Math.max(4, opaque * 0.01)) continue;
            const maskPng = await sharp(m.mask, {
                raw: {width: entry.width, height: entry.height, channels: 3},
            }).png().toBuffer();
            const tag = await traceMask(maskPng, `#${hex(m.color)}`);
            if (tag) paths.push(tag);
        }
        if (!paths.length) continue;
        tracedTotal += 1;

        // 矢量 SVG → 2× 密度栅格化（矢量边缘天然锐利）
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SRC_CELL} ${SRC_CELL}">${paths.join('')}</svg>`;
        const iconPng = await sharp(Buffer.from(svg), {density: 144})
            .resize(OUT_CELL, OUT_CELL, {kernel: 'cubic'})
            .png()
            .toBuffer();

        const col = i % cols;
        const row = Math.floor(i / cols);
        const left = col * CELL + PAD;
        const top = row * CELL + PAD;
        composites.push({input: iconPng, left, top});
        newCoords[key] = {
            x: left,
            y: top,
            width: OUT_CELL,
            height: OUT_CELL,
            total_width: totalWidth,
            total_height: totalHeight,
        };
    }

    const base = sharp({
        create: {
            width: totalWidth,
            height: totalHeight,
            channels: 4,
            background: {r: 0, g: 0, b: 0, alpha: 0},
        },
    }).composite(composites);

    // 双写：根 icon/（vite 精灵插件工作副本与坐标源）与 public/icon/（dev/build 实际服务地址）
    fs.mkdirSync(publicIconDir, {recursive: true});
    await base.clone().png({palette: true, quality: 90}).toFile(pngPath);
    await base.clone().png({palette: true, quality: 90}).toFile(path.join(publicIconDir, `${name}.png`));
    fs.writeFileSync(jsonPath, JSON.stringify(newCoords));
    fs.writeFileSync(path.join(publicIconDir, `${name}.json`), JSON.stringify(newCoords));

    const pngSize = (fs.statSync(pngPath).size / 1024).toFixed(0);
    console.log(`${name}: ${keys.length} 图标（矢量化 ${tracedTotal}）, 画布 ${totalWidth}×${totalHeight}, png ${pngSize}KB`);
}

function hex(c) {
    const to = (v) => Math.round(v).toString(16).padStart(2, '0');
    return to(c.r) + to(c.g) + to(c.b);
}
