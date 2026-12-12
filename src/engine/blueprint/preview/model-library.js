/**
 * 轻量模型库：按需加载 GLB（仅底色贴图，光影贴图已剥离），产出可直接实例化的部件列表。
 *
 * 净化规则移植自 dyson-sphere-box algorithm-viz render/models.ts（MIT, DarkSKL），
 * 按本项目渲染器 needs 裁剪：不做材质分组合并（保留子网格分别实例化）、
 * 只保留底色贴图（灰度细节 × 原生颜色 = 游戏观感，见 scripts/strip-model-lighting.mjs）、
 * 跳过全部特效面片、材质用免光照的 MeshBasicMaterial（"全部亮"渲染）。
 * 世界单位约定：模型米制免缩放（行星半径 200.2m，1 细格 ≈ 1.2577m，与球面映射层一致）。
 */

import * as THREE from 'three';
import {GLTFLoader} from 'three/examples/jsm/loaders/GLTFLoader.js';
import {KTX2Loader} from 'three/examples/jsm/loaders/KTX2Loader.js';
import {NATIVE_COLORS, HIDDEN_PARTS} from './native-colors.js';
import ORIGINAL_LIGHT from './original-lighting.js';

/** Basis 转码器地址（public/basis/，经 URL 改写映射固定文件名） */
const TRANSCODER_JS = '/basis/basis_transcoder.js';
const TRANSCODER_WASM = '/basis/basis_transcoder.wasm';

/**
 * 给命中涂装遮罩的部件注入着色器补丁（与游戏预览器同一套公式）：
 * _Color 只染遮罩 R 通道标出的区域，其余保持底色贴图自带的白灰细节。
 */
function applyPaintInjection(mat, maskTexture) {
    mat.onBeforeCompile = (shader) => {
        shader.uniforms.uMask = {value: maskTexture};
        shader.uniforms.uHasMask = {value: 1};
        shader.fragmentShader = 'uniform sampler2D uMask;\nuniform float uHasMask;\n' + shader.fragmentShader;
        shader.fragmentShader = shader.fragmentShader.replace(
            '#include <map_fragment>',
            [
                'vec4 sampledDiffuseColor = texture2D( map, vMapUv );',
                'float paint = clamp( ( texture2D( uMask, vMapUv ).r - 0.1 ) * 1.25, 0.0, 1.0 );',
                'vec3 tinted = sampledDiffuseColor.rgb * mix( vec3( 1.0 ), diffuseColor.rgb, paint );',
                'diffuseColor = vec4( tinted, sampledDiffuseColor.a * diffuseColor.a );',
            ].join('\n'),
        );
    };
    mat.customProgramCacheKey = () => 'bp-native-paint';
}

/** 同时加载的模型数上限，避免解析集中在同一帧造成卡顿 */
const MAX_CONCURRENT = 3;

/** 低精度层级和辅助网格不参与渲染；hadron-collider 是建筑本体名称 */
const SKIP_MESH = /(lod[1-9]|-cl$|shadow)/i;
const isCollisionMesh = (name) => /collider/i.test(name) && !/^hadron-collider(?:-\d+)*$/i.test(name);

/** 按材质名判断类别：玻璃罩之外（特效/遮罩/水面）一律跳过，其余都是机身 */
/** 玻璃罩：按材质名判定（dsp2b 的模型会出现 `xxx-glass-lod0` 这类带 LOD 后缀的写法） */
const isGlassPart = (name) => /glass/i.test(name);

/**
 * 材质名归一化：去掉 dsp2b 导出时加上的 LOD 后缀（`-lod0` / `-lod` / `-lod1` / `-lod2`）。
 * 我们的 NATIVE_COLORS / ORIGINAL_LIGHT 是按游戏原始材质名建的，
 * 导入的模型常带后缀：`oil-refinery-lod`、`turret-laser-lod0`、`assembler-mk-1-lod0`。
 */
const stripLodSuffix = (name) => name.replace(/-lod\d*$/i, '');

/** 查色表：先精确匹配，再回退到去 LOD 后缀的名字 */
const lookupTable = (table, name) => table[name] ?? table[stripLodSuffix(name)];

/**
 * 已就绪模型的一个可实例化部件
 * @typedef {{geometry: THREE.BufferGeometry, material: THREE.Material}} ModelPart
 */

/**
 * 已就绪模型条目
 * @typedef {{key: string, status: 'loading'|'ready'|'missing', parts: ModelPart[],
 *            size: THREE.Vector3, center: THREE.Vector3}} ModelEntry
 */
export class ModelLibrary {
    /**
     * @param {THREE.WebGLRenderer} renderer
     * @param {Record<string, string>} urls - 模型键 → GLB 地址
     * @param {Record<string, string>} [maskUrls] - 涂装遮罩编号 → 地址
     * @param {{maxAnisotropy?: number}} [options] - 模型纹理各向异性上限（调用方按后端决定，缺省/0 = 不开）
     */
    constructor(renderer, urls, maskUrls = {}, options = {}) {
        this.urls = urls;
        this.entries = new Map();
        this.waiting = [];
        this.active = 0;
        this.disposed = false;
        this.settleListeners = new Set();
        // 转码器文件经构建工具重命名后无法按目录拼接，用地址改写把固定文件名映射到实际地址
        const manager = new THREE.LoadingManager();
        manager.setURLModifier((url) => (url.endsWith('basis_transcoder.js')
            ? TRANSCODER_JS
            : url.endsWith('basis_transcoder.wasm') ? TRANSCODER_WASM : url));
        this.ktx2 = new KTX2Loader(manager).detectSupport(renderer);
        this.loader = new GLTFLoader().setKTX2Loader(this.ktx2);
        this.maskUrls = maskUrls;
        this.maskLoader = new THREE.TextureLoader();
        this.masks = new Map(); // 遮罩编号 → {promise, texture}；多模型/材质共享
        // 模型纹理各向异性：封顶在调用方给的上限与设备支持值之间；上限未给则保持 THREE 默认 1
        const supportedAnisotropy = renderer.capabilities?.getMaxAnisotropy?.() || 0;
        this.anisotropy = options.maxAnisotropy
            ? Math.min(options.maxAnisotropy, supportedAnisotropy || options.maxAnisotropy)
            : 1;
    }

    /**
     * 加载涂装遮罩（单通道数据图，flipY 与 glTF UV 对齐）；缺失/失败返回 null（整体染色兜底）
     * @param {string} id
     * @returns {Promise<THREE.Texture | null>}
     */
    loadMask(id) {
        let task = this.masks.get(id);
        if (task) return task.promise;
        const record = {texture: null};
        task = {promise: Promise.resolve(null), texture: null};
        const url = this.maskUrls[id];
        if (url) {
            task.promise = this.maskLoader.loadAsync(url)
                .then((texture) => {
                    texture.flipY = false;
                    texture.colorSpace = THREE.NoColorSpace;
                    texture.needsUpdate = true;
                    if (this.disposed) {
                        texture.dispose();
                        return null;
                    }
                    record.texture = texture;
                    return texture;
                })
                .catch(() => null);
        }
        this.masks.set(id, task);
        return task.promise;
    }

    /**
     * 读取模型条目；首次读取时排队加载
     * @param {string} key
     * @returns {ModelEntry}
     */
    get(key) {
        let entry = this.entries.get(key);
        if (entry) return entry;
        entry = {key, status: 'loading', parts: [], size: new THREE.Vector3(1, 1, 1), center: new THREE.Vector3()};
        this.entries.set(key, entry);
        if (this.urls[key]) {
            this.waiting.push(key);
            this.pump();
        } else {
            entry.status = 'missing';
        }
        return entry;
    }

    /**
     * 等待一组模型就绪（或确认缺失）；每次落定回调进度。
     * @param {string[]} keys
     * @param {(done: number, total: number) => void} [onProgress]
     * @returns {Promise<void>}
     */
    loadMany(keys, onProgress) {
        const unique = [...new Set(keys)];
        let done = 0;
        const total = unique.length;
        if (!total) return Promise.resolve();
        onProgress?.(0, total);
        return Promise.all(unique.map((key) => new Promise((resolve) => {
            const entry = this.get(key);
            if (entry.status !== 'loading') {
                done += 1;
                onProgress?.(done, total);
                resolve();
                return;
            }
            const listener = (settledKey) => {
                if (settledKey !== key) return;
                this.settleListeners.delete(listener);
                done += 1;
                onProgress?.(done, total);
                resolve();
            };
            this.settleListeners.add(listener);
        })));
    }

    /** @param {string} key @returns {ModelEntry | undefined} */
    peek(key) {
        return this.entries.get(key);
    }

    dispose() {
        this.disposed = true;
        this.settleListeners.clear();
        this.waiting.length = 0;
        for (const entry of this.entries.values()) {
            for (const part of entry.parts) {
                part.geometry.dispose();
                part.material.dispose();
            }
        }
        this.entries.clear();
        for (const task of this.masks.values()) task.texture?.dispose();
        this.masks.clear();
        this.ktx2.dispose();
    }

    pump() {
        while (!this.disposed && this.active < MAX_CONCURRENT && this.waiting.length) {
            const key = this.waiting.shift();
            const entry = this.entries.get(key);
            if (!entry) continue;
            this.active += 1;
            this.loader.loadAsync(this.urls[key])
                .then(async (gltf) => {
                    const collected = await collectParts(gltf.scene, (id) => this.loadMask(id), {anisotropy: this.anisotropy});
                    if (this.disposed || this.entries.get(key) !== entry) {
                        disposeParts(collected?.parts);
                        return;
                    }
                    this._settle(entry, collected);
                })
                .catch((err) => {
                    // 加载失败标记缺失，场景继续用占位盒体，不中断预览
                    console.warn(`[blueprint-preview] 模型 ${key} 加载失败，改用占位盒体`, err);
                    if (!this.disposed && this.entries.get(key) === entry) {
                        this._settle(entry, null);
                    }
                })
                .finally(() => {
                    this.active -= 1;
                    this.pump();
                });
        }
    }

    /**
     * 落定：合并结果写入条目或标记缺失，并通知等待者
     * @param {ModelEntry} entry
     * @param {{parts: ModelPart[], size: THREE.Vector3, center: THREE.Vector3} | null} collected
     */
    _settle(entry, collected) {
        if (collected) {
            entry.parts = collected.parts;
            entry.size.copy(collected.size);
            entry.center.copy(collected.center);
            entry.status = 'ready';
        } else {
            entry.status = 'missing';
        }
        for (const listener of [...this.settleListeners]) listener(entry.key);
    }
}

/**
 * 从 GLTF 场景收集可实例化部件：
 * - 跳过 LOD/碰撞体/阴影代理/隐藏特效面片（贴图灰度底 + 游戏中未通电即关闭）
 * - 机身套原生颜色表（GLB 底色全白，色相在材质 _Color 里）；玻璃半透明
 * - 命中涂装遮罩的部件注入着色器补丁：_Color 只染遮罩标出的区域，其余保持贴图白灰细节
 * - 世界变换烘焙进几何体（克隆），实例矩阵只含位置/姿态
 * @param {THREE.Object3D} root - gltf.scene（世界变换已更新）
 * @param {(id: string) => Promise<THREE.Texture | null>} loadMask - 遮罩贴图加载器（缺失返回 null）
 * @param {{anisotropy?: number}} [options] - 模型源纹理各向异性等级（缺省 1 = 不开）
 * @returns {Promise<{parts: ModelPart[], size: THREE.Vector3, center: THREE.Vector3} | null>}
 */
export async function collectParts(root, loadMask, options = {}) {
    const anisotropy = options.anisotropy ?? 1;
    root.updateMatrixWorld(true);
    const parts = [];
    const box = new THREE.Box3();
    const maskTasks = [];
    root.traverse((object) => {
        const mesh = /** @type {THREE.Mesh} */ (object);
        if (!mesh.isMesh || !mesh.geometry || SKIP_MESH.test(mesh.name) || isCollisionMesh(mesh.name)) return;
        const source = mesh.geometry;
        const position = source.getAttribute('position');
        if (!position || position.itemSize < 3) return;
        const material = /** @type {THREE.MeshStandardMaterial} */ (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material);
        const light = lookupTable(ORIGINAL_LIGHT, material.name);
        // 特效面片（光效/水面/遮罩代理）一律跳过：贴图黑底加法叠加需要专用着色，普通渲染会画成脏块
        const lightKind = light && light.kind !== 'emission' ? light.kind : null;
        if (lightKind === 'effect') return;
        if (HIDDEN_PARTS.has(material.name) && !light) return;
        if (!lightKind && /(effect|-eff|mask|-water$)/i.test(material.name)) return;

        const geometry = source.clone().applyMatrix4(mesh.matrixWorld);
        const native = lookupTable(NATIVE_COLORS, material.name);
        const dark = /black/i.test(material.name);
        const glass = isGlassPart(material.name);

        // 颜色策略（对齐 dsp2b）：导入的模型贴图里**已经烘进游戏的 _Color**（约 30% 的像素
        // 带色相，如 Mk.I 橙 / Mk.II 青 / Mk.III 蓝），所以这里**不再做整体染色**，
        // 直接用材质原始色（白）× 贴图，颜色由贴图和光照决定。
        // 只有两类例外需要显式给色：
        // - 纯黑部件（-black 后缀，贴图无意义）
        // - 玻璃罩（半透明冷色打底）
        // 遮罩涂装（native.mask）仍然保留：那是「分区」染色，与整体染色不是一回事。
        const color = new THREE.Color(1, 1, 1);
        if (dark) color.set(0x1c2028);
        // 玻璃罩：冷色半透明打底
        if (glass) color.setRGB(0.42, 0.6, 0.78).lerp(color, 0.35);

        // 受光材质（对齐 dsp2b 的 MeshStandardMaterial）：
        // - 底色贴图 + 材质色；启用地形图自带的自发光贴图（游戏里机器发光的部件靠它）
        // - 玻璃/特效仍走不受光的 Basic（它们本身是辉光/透明面片，吃光照会变脏）
        // - emissions 用 Lambert 而非 Standard：我们不需要 PBR 的金属/粗糙度，
        //   Lambert 更便宜，且与项目"轻量预览"的定位一致
        const useLighting = !glass;
        const base = {
            color,
            map: material.map ?? null,
            emissiveMap: material.emissiveMap ?? null,
            transparent: glass || Boolean(material.transparent),
            opacity: glass ? 0.45 : (material.opacity ?? 1),
            depthWrite: !glass,
            side: material.side ?? THREE.FrontSide,
        };
        // 各向异性过滤：斜视时纹理不发糊；只由调用方在硬件后端开启（软件光栅吃不起多级采样）
        if (anisotropy > 1) {
            for (const tex of [material.map, material.emissiveMap, material.normalMap,
                material.roughnessMap, material.metalnessMap, material.aoMap]) {
                if (tex) tex.anisotropy = anisotropy;
            }
        }
        const partMaterial = useLighting
            ? new THREE.MeshLambertMaterial({...base, emissive: new THREE.Color(0xffffff)})
            : new THREE.MeshBasicMaterial(base);
        if (useLighting && !base.emissiveMap) partMaterial.emissive.setRGB(0, 0, 0);
        partMaterial.name = material.name; // 保留源材质名，便于诊断配色
        const maskId = native && !glass ? native.mask : null;
        if (maskId) maskTasks.push({partMaterial, maskId, maskTask: loadMask(maskId)});
        parts.push({geometry, material: partMaterial});
        geometry.computeBoundingBox();
        box.union(geometry.boundingBox);
    });
    // 遮罩异步加载后注入着色器补丁；缺失/失败时保持默认"整体染色"路径
    await Promise.all(maskTasks.map(async (task) => {
        const maskTexture = await task.maskTask;
        if (maskTexture) applyPaintInjection(task.partMaterial, maskTexture);
    }));
    if (!parts.length) return null;
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    box.getSize(size);
    box.getCenter(center);
    return {parts, size, center};
}

function disposeParts(parts) {
    for (const part of parts || []) {
        part.geometry.dispose();
        part.material.dispose();
    }
}
