/**
 * 图标图集升级工具（资产维护脚本）：
 * 把 icon/<数据源>.png 的 80px 图标格切片后，lanczos3 放大 3×（80→240）+ 轻锐化，
 * 带透明内边距重排为紧凑网格（mipmap 缩小采样不串色），输出调色板 PNG，
 * 并重写同名 json 坐标索引（UI 与蓝图预览共用）。
 *
 * 双写：根 icon/（vite 精灵插件的工作副本与坐标源）与 public/icon/（dev/build 实际服务的地址，
 * public 目录优先级高于根目录，只改根目录会被遮蔽）。
 *
 * 背景：配方图标以世界尺寸渲染，拉近后 80px 源放大模糊；且图集原布局无内边距，
 * 运行时 mipmap 会在格间串色（此前只能禁 mipmap 导致远观闪噪）。
 *
 * 用法：node scripts/upgrade-icon-atlas.mjs（就地改写；原始备份在脚本外自行保留）
 */

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import sharp from 'sharp';

const iconDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'icon');
const SETS = ['Vanilla', 'GenesisBook', 'OrbitalRing'];
const TARGET = 240;  // 单图标目标边长（80 × 3）
const PAD = 4;       // 格内四周透明内边距（mipmap 防串色）
const CELL = TARGET + PAD * 2;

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
    for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const entry = coords[key];
        // 切片 → 放大（大图如 1024 的"电力"同步降采样到 240）→ 轻锐化
        const buf = await sharp(pngPath)
            .extract({left: entry.x, top: entry.y, width: entry.width, height: entry.height})
            .resize(TARGET, TARGET, {kernel: 'lanczos3'})
            .sharpen({sigma: 0.8, m1: 0.8, m2: 1.6})
            .png()
            .toBuffer();
        const col = i % cols;
        const row = Math.floor(i / cols);
        const left = col * CELL + PAD;
        const top = row * CELL + PAD;
        composites.push({input: buf, left, top});
        newCoords[key] = {
            x: left,
            y: top,
            width: TARGET,
            height: TARGET,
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

    // 双写：根 icon/（精灵插件工作副本与坐标源）与 public/icon/（dev/build 实际服务地址）
    const publicPngPath = path.join(iconDir, '..', '..', 'public', 'icon');
    fs.mkdirSync(publicPngPath, {recursive: true});
    await base.clone().png({palette: true, quality: 90}).toFile(pngPath);
    await base.clone().png({palette: true, quality: 90}).toFile(path.join(publicPngPath, `${name}.png`));
    fs.writeFileSync(jsonPath, JSON.stringify(newCoords));
    fs.writeFileSync(path.join(publicPngPath, `${name}.json`), JSON.stringify(newCoords));

    const pngSize = (fs.statSync(pngPath).size / 1024).toFixed(0);
    console.log(`${name}: ${keys.length} 图标, 画布 ${totalWidth}×${totalHeight}, png ${pngSize}KB（双写根 icon/ 与 public/icon/）`);
}
