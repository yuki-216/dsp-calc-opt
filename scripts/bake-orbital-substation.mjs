/**
 * 卫星配电站（orbital-substation）展开态烘焙工具（资产维护脚本，一次性）。
 *
 * 背景：dspbox 导出的 GLB 是按游戏 Prefab 默认变换烘焙的「收起态」
 * （上舱在塔顶 y≈6m），而游戏里通电后上舱沿动画剪辑升起 55m、
 * 四块太阳能板展开（AnimData.time 涨到 working_length=4 钳住，剪辑 t=2 末帧即通电稳态）。
 * 本脚本按剪辑末帧的节点变换重新烘焙八件机身，输出与现管线兼容的单 mesh GLB；
 * 纹理与材质从现行 GLB 原样搬走，UV/绕序不动。effect 三件（光帘面片含 Quad）
 * 现行管线本就按材质名跳过，一并剔除（顺带清掉旧文件的孤立残留顶点）。
 *
 * 动画依据（resources.assets 剪辑 10575「orbital-substation」，2.0s）：
 * - orbital-substation-c 位置：(0,0,0) → (0,55,0)（t=0.6 时 9.05，t=1.7 到位）
 * - orbital-substation-d-1..4 旋转：折叠角 (0.766,0,0,0.643) 等 → 恒等 (0,0,0,1)
 * - orbital-substation-e 旋转：(0,0,0,-1) → (0,0,0,1)
 * - orbital-substation-f 位置：(0,1,0) → (0,0.01,0)
 * 驱动依据：PowerSystem.cs 对 coverRadius ≥ 20 的充电节点走
 * AnimData.StepPoweredClamped2，通电时 time 涨到 working_length(4) 钳住；
 * 剪辑仅 2.0s，time>2 时 Unity 采样钳在末帧，故通电稳态 = 剪辑末帧。
 *
 * 用法：node scripts/bake-orbital-substation.mjs [dspbox原版GLB] [输出路径]
 * 缺省原版路径为本机参考仓库；脚本先以 t=0 自检（与现行 GLB 机身 AABB 对齐），
 * 对不上就报错退出、不写文件。
 */

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const rootDir = fileURLToPath(new URL('../', import.meta.url));
const SOURCE_GLB = process.argv[2]
    ?? 'D:/tmp/dspbox/repo/frontend/src/data/models/orbital-substation.glb';
const CURRENT_GLB = process.argv[3]
    ?? path.join(rootDir, 'src/assets/models/orbital-substation.glb');

// ---- 末帧覆盖（按节点名；未列出者用节点自身 TRS） ----
const EXPANDED_OVERRIDES = {
    'orbital-substation-c': {translation: [0, 55, 0]},
    'orbital-substation-d-1': {rotation: [0, 0, 0, 1]},
    'orbital-substation-d-2': {rotation: [0, 0, 0, 1]},
    'orbital-substation-d-3': {rotation: [0, 0, 0, 1]},
    'orbital-substation-d-4': {rotation: [0, 0, 0, 1]},
    'orbital-substation-e': {rotation: [0, 0, 0, 1]},
    'orbital-substation-f': {translation: [0, 0.01, 0]},
};

// ---- 极简 GLB 读取 ----
function loadGlb(file) {
    const buf = fs.readFileSync(file);
    const jsonLen = buf.readUInt32LE(12);
    const json = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'));
    const binOff = 20 + jsonLen + 8;
    const binLen = buf.readUInt32LE(20 + jsonLen);
    return {json, bin: buf.subarray(binOff, binOff + binLen)};
}

const COMP = {5120: Int8Array, 5121: Uint8Array, 5122: Int16Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array};
const NCOMP = {SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16};

function readAccessor(gltf, index) {
    const acc = gltf.json.accessors[index];
    const view = gltf.json.bufferViews[acc.bufferView];
    const Ctor = COMP[acc.componentType];
    const n = NCOMP[acc.type];
    const bytesPer = Ctor.BYTES_PER_ELEMENT * n;
    const stride = view.byteStride ?? bytesPer;
    const base = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
    const out = new Ctor(acc.count * n);
    if (stride === bytesPer) {
        out.set(new Ctor(gltf.bin.buffer, gltf.bin.byteOffset + base, acc.count * n));
    } else {
        const dv = new DataView(gltf.bin.buffer, gltf.bin.byteOffset + base, stride * acc.count);
        for (let i = 0; i < acc.count; i++) {
            for (let k = 0; k < n; k++) {
                out[i * n + k] = dv['get' + Ctor.name.replace('Array', '')](i * stride + k * Ctor.BYTES_PER_ELEMENT, true);
            }
        }
    }
    return {data: out, count: acc.count, components: n};
}

// ---- 最小矩阵库（列主序 4x4，与 glTF 一致） ----
function mat4Identity() { return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]; }

function mat4Multiply(a, b) { // 返回 a·b
    const o = new Array(16);
    for (let c = 0; c < 4; c++) {
        for (let r = 0; r < 4; r++) {
            o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
        }
    }
    return o;
}

function quatToMat4(q) {
    const [x, y, z, w] = q;
    const x2 = x + x, y2 = y + y, z2 = z + z;
    const xx = x * x2, xy = x * y2, xz = x * z2;
    const yy = y * y2, yz = y * z2, zz = z * z2;
    const wx = w * x2, wy = w * y2, wz = w * z2;
    return [
        1 - (yy + zz), xy + wz, xz - wy, 0,
        xy - wz, 1 - (xx + zz), yz + wx, 0,
        xz + wy, yz - wx, 1 - (xx + yy), 0,
        0, 0, 0, 1,
    ];
}

function trsToMat4(t, r, s) {
    const m = quatToMat4(r);
    m[0] *= s[0]; m[1] *= s[0]; m[2] *= s[0];
    m[4] *= s[1]; m[5] *= s[1]; m[6] *= s[1];
    m[8] *= s[2]; m[9] *= s[2]; m[10] *= s[2];
    m[12] = t[0]; m[13] = t[1]; m[14] = t[2];
    return m;
}

function applyPoint(m, x, y, z) {
    return [
        m[0] * x + m[4] * y + m[8] * z + m[12],
        m[1] * x + m[5] * y + m[9] * z + m[13],
        m[2] * x + m[6] * y + m[10] * z + m[14],
    ];
}

function applyNormal(m, x, y, z) { // 纯旋转件（scale=1），取旋转部分并归一化
    let nx = m[0] * x + m[4] * y + m[8] * z;
    let ny = m[1] * x + m[5] * y + m[9] * z;
    let nz = m[2] * x + m[6] * y + m[10] * z;
    const len = Math.hypot(nx, ny, nz) || 1;
    return [nx / len, ny / len, nz / len];
}

// ---- 收集机身件的世界矩阵（深度优先遍历节点树） ----
function collectBodyParts(gltf, overrides) {
    const parts = [];
    const visit = (nodeIndex, parentMat) => {
        const node = gltf.json.nodes[nodeIndex];
        const ov = overrides[node.name] ?? {};
        const local = trsToMat4(
            ov.translation ?? node.translation ?? [0, 0, 0],
            ov.rotation ?? node.rotation ?? [0, 0, 0, 1],
            node.scale ?? [1, 1, 1],
        );
        const world = mat4Multiply(parentMat, local);
        if (node.mesh !== undefined) {
            const prim = gltf.json.meshes[node.mesh].primitives[0];
            if (prim.material === 0) parts.push({name: node.name, prim, world});
        }
        for (const child of node.children ?? []) visit(child, world);
    };
    for (const root of gltf.json.scenes[0].nodes) visit(root, mat4Identity());
    return parts;
}

function bakeParts(gltf, parts) {
    const positions = [], normals = [], uvs = [], indices = [];
    let vertexBase = 0;
    for (const part of parts) {
        const pos = readAccessor(gltf, part.prim.attributes.POSITION).data;
        const nor = readAccessor(gltf, part.prim.attributes.NORMAL).data;
        const uvAttr = part.prim.attributes.TEXCOORD_0;
        const uv = uvAttr !== undefined ? readAccessor(gltf, uvAttr).data : null;
        const idx = readAccessor(gltf, part.prim.indices).data;
        for (let i = 0; i < pos.length; i += 3) {
            positions.push(...applyPoint(part.world, pos[i], pos[i + 1], pos[i + 2]));
            normals.push(...applyNormal(part.world, nor[i], nor[i + 1], nor[i + 2]));
            if (uv) uvs.push(uv[i / 3 * 2], uv[i / 3 * 2 + 1]);
        }
        for (let i = 0; i < idx.length; i++) indices.push(idx[i] + vertexBase);
        vertexBase += pos.length / 3;
    }
    return {
        positions: new Float32Array(positions),
        normals: new Float32Array(normals),
        uvs: uvAttrPresent(parts) ? new Float32Array(uvs) : null,
        indices: new Uint16Array(indices),
        vertexCount: vertexBase,
    };
}

function uvAttrPresent(parts) {
    return parts.every((p) => p.prim.attributes.TEXCOORD_0 !== undefined);
}

function boundsOf(positions) {
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < positions.length; i += 3) {
        for (let k = 0; k < 3; k++) {
            const v = positions[i + k];
            if (v < min[k]) min[k] = v;
            if (v > max[k]) max[k] = v;
        }
    }
    return {min, max};
}

// ---- 自检：t=0 与现行 GLB 机身对齐（剔除未引用顶点的残留物） ----
function currentBodyBounds() {
    const gltf = loadGlb(CURRENT_GLB);
    const prim = gltf.json.meshes[0].primitives[0];
    const pos = readAccessor(gltf, prim.attributes.POSITION).data;
    const idx = readAccessor(gltf, prim.indices).data;
    const used = new Set(idx);
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (const i of used) {
        for (let k = 0; k < 3; k++) {
            const v = pos[i * 3 + k];
            if (v < min[k]) min[k] = v;
            if (v > max[k]) max[k] = v;
        }
    }
    return {min, max, usedCount: used.size, indexCount: idx.length};
}

function assertClose(label, a, b, tol = 1e-3) {
    for (let k = 0; k < 3; k++) {
        if (Math.abs(a.min[k] - b.min[k]) > tol || Math.abs(a.max[k] - b.max[k]) > tol) {
            throw new Error(`自检失败 ${label}: 期望 min=${b.min} max=${b.max}，实际 min=${a.min} max=${a.max}`);
        }
    }
}

// ---- 写 GLB（几何新生成，纹理/材质沿用现行文件） ----
function buildGlb(baked, current) {
    const chunks = [];
    const bufferViews = [];
    const pushView = (arr) => {
        const buf = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
        const offset = chunks.reduce((s, c) => s + c.length, 0);
        chunks.push(buf);
        bufferViews.push({buffer: 0, byteOffset: offset, byteLength: buf.length});
        return bufferViews.length - 1;
    };
    const align4 = (buf) => (buf.length % 4 === 0 ? buf : Buffer.concat([buf, Buffer.alloc(4 - (buf.length % 4))]));
    const b = boundsOf(baked.positions);
    const posView = pushView(baked.positions);
    const norView = pushView(baked.normals);
    const uvView = baked.uvs ? pushView(baked.uvs) : null;
    const idxView = pushView(baked.indices);
    // 两张 JPEG 从现行文件原样搬（bufferView 3/4，见现行 GLB 结构）
    const imageViews = (current.json.images ?? []).map((img) => {
        const v = current.json.bufferViews[img.bufferView];
        const buf = align4(Buffer.from(current.bin.subarray(v.byteOffset ?? 0, (v.byteOffset ?? 0) + v.byteLength)));
        const viewIndex = pushView(buf);
        return viewIndex;
    });

    const attributes = {POSITION: 0, NORMAL: 1};
    const accessors = [
        {bufferView: posView, componentType: 5126, count: baked.vertexCount, type: 'VEC3', min: b.min, max: b.max},
        {bufferView: norView, componentType: 5126, count: baked.vertexCount, type: 'VEC3'},
    ];
    if (uvView !== null) {
        attributes.TEXCOORD_0 = 2;
        accessors.push({bufferView: uvView, componentType: 5126, count: baked.vertexCount, type: 'VEC2'});
    }
    accessors.push({bufferView: idxView, componentType: baked.indices instanceof Uint16Array ? 5123 : 5125, count: baked.indices.length, type: 'SCALAR'});

    const json = {
        asset: {version: '2.0', generator: 'bake-orbital-substation.mjs'},
        scene: 0,
        scenes: [{nodes: [0]}],
        nodes: [{name: 'orbital-substation', mesh: 0}],
        meshes: [{name: 'orbital-substation', primitives: [{attributes, indices: accessors.length - 1, material: 0}]}],
        materials: current.json.materials,
        textures: (current.json.textures ?? []).map((t, i) => ({...t, source: i})),
        images: (current.json.images ?? []).map((img, i) => ({
            mimeType: img.mimeType,
            bufferView: imageViews[i],
        })),
        samplers: current.json.samplers ?? [],
        accessors,
        bufferViews,
        buffers: [{byteLength: 0}], // 占位，下方按实际 BIN 长度回填
    };
    let bin = align4(Buffer.concat(chunks));
    json.buffers[0].byteLength = bin.length;

    const jsonBuf = Buffer.from(JSON.stringify(json), 'utf8');
    const jsonPadded = Buffer.concat([jsonBuf, Buffer.alloc((4 - (jsonBuf.length % 4)) % 4, 0x20)]);
    const total = 12 + 8 + jsonPadded.length + 8 + bin.length;
    const out = Buffer.alloc(total);
    out.writeUInt32LE(0x46546C67, 0); // glTF
    out.writeUInt32LE(2, 4);
    out.writeUInt32LE(total, 8);
    out.writeUInt32LE(jsonPadded.length, 12);
    out.write('JSON', 16, 'ascii');
    jsonPadded.copy(out, 20);
    const binHeader = 20 + jsonPadded.length;
    out.writeUInt32LE(bin.length, binHeader);
    out.write('BIN\0', binHeader + 4, 'ascii');
    bin.copy(out, binHeader + 8);
    return out;
}

// ---- 主流程 ----
const source = loadGlb(SOURCE_GLB);
const current = loadGlb(CURRENT_GLB);

// t=0 自检：烘焙结果应与现行 GLB 机身一致（证明层级/坐标/绕序口径无误）
const parts0 = collectBodyParts(source, {});
const baked0 = bakeParts(source, parts0);
const expected = currentBodyBounds();
assertClose('t=0 整体包围盒', boundsOf(baked0.positions), expected);
if (baked0.vertexCount !== 1614) throw new Error(`自检失败：机身顶点数 ${baked0.vertexCount} ≠ 1614`);
console.log(`[自检通过] t=0 与现行 GLB 机身对齐（${baked0.vertexCount} 顶点 / ${baked0.indices.length} 索引）`);

// t=2 展开态烘焙并写出
const parts2 = collectBodyParts(source, EXPANDED_OVERRIDES);
const baked2 = bakeParts(source, parts2);
const glb = buildGlb(baked2, current);
fs.writeFileSync(CURRENT_GLB, glb);
const b2 = boundsOf(baked2.positions);
console.log(`[完成] ${CURRENT_GLB}`);
console.log(`  顶点 ${baked2.vertexCount}，索引 ${baked2.indices.length}，文件 ${(glb.length / 1024).toFixed(1)}KB`);
console.log(`  展开态包围盒 min=${b2.min.map((v) => v.toFixed(2))} max=${b2.max.map((v) => v.toFixed(2))}`);
