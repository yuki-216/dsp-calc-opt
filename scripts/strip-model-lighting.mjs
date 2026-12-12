/**
 * 模型光影剥离工具（资产维护脚本）：
 * 保留 GLB 的底色贴图（灰度细节，运行时与原生颜色相乘 = 游戏观感），
 * 剥掉全部光照类贴图（法线/金属粗糙/遮蔽/自发光）并压平 PBR 系数——
 * 渲染端因此可以用免光照的 MeshBasicMaterial（"全部亮"），省掉法线/ORM 采样与灯光。
 *
 * 背景：游戏导出的 GLB 贴图为 KTX2/Basis 压缩；底色贴图占体积大头（~55MB），
 * 光照贴图占其余部分。剥离后运行时仍需 Basis 转码器解码底色（public/basis/）。
 *
 * 用法：node scripts/strip-model-lighting.mjs（就地改写，源文件可随时从参考仓库重新拷贝）
 * 模型来源：gitee.com/Dark-Skl/dyson-sphere-box frontend/src/data/models（MIT, DarkSKL）
 */

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {NodeIO} from '@gltf-transform/core';
import {KHRTextureBasisu} from '@gltf-transform/extensions';
import {prune} from '@gltf-transform/functions';

const dir = fileURLToPath(new URL('../src/assets/models/', import.meta.url));
const io = new NodeIO().registerExtensions([KHRTextureBasisu]);

for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.glb'))) {
    const file_path = path.join(dir, file);
    const before = fs.statSync(file_path).size;
    const doc = await io.read(file_path);
    for (const mat of doc.getRoot().listMaterials()) {
        // 保留 baseColorTexture（观感来源）；个别材质带非 PBR 扩展，setter 缺失时跳过即可
        mat.setNormalTexture?.(null);
        mat.setMetallicRoughnessTexture?.(null);
        mat.setOcclusionTexture?.(null);
        mat.setEmissiveTexture?.(null);
        mat.setRoughness?.(1);
        mat.setMetalness?.(0);
    }
    await doc.transform(prune());
    await io.write(file_path, doc);
    const after = fs.statSync(file_path).size;
    console.log(`${file}: ${(before / 1024).toFixed(0)}KB → ${(after / 1024).toFixed(0)}KB`);
}
