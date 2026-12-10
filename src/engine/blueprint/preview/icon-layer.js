/**
 * 建筑配方图标层：所有图标共用一个实例几何与一次绘制（参考项目 IconLayer 同架构）。
 *
 * - 顶点着色器做实例公告板（始终朝向相机），**世界尺寸固定**：图标随场景缩放同比变化，
 *   和游戏里贴在机器上的配方标识一样，不因镜头远近改变与机身的比例。
 * - 图标来源：单张精灵图集 + 每实例 UV 矩形（aUv）
 * - depthTest 开启：图标和设备一起参与深度遮挡，被前景机器挡住时不再穿透；
 *   图标中心推到自身包围盒之前（`iconPushDistance`）才不会被自己所在的机器挡住。
 * - 直接采样图集、不加描边（白边压在深色带面/设备上观感差）
 * - 增产/加速生效时加圆环：环是**独立一层**（`ringMesh`），画得比图标大 `RING_SCALE` 倍，
 *   环内铺等级色底——按图标同样大小画的话填充色会被图标完全盖住看不清。
 *   `aRing` 存环色（RGB，A=是否有环），`aFill` 存环内填充色。
 *   环色表示增产模式（增产金 / 加速青），填充色表示增产剂等级（Mk.I 金 / Mk.II 绿 / Mk.III 蓝）。
 * - 每帧剔除：星球背面（球面）/ 屏幕外 / 互相重叠（按深度近的优先）的图标置 aShow=0。
 *   重叠阈值按「当前缩放下图标占多少像素」实时换算（世界尺寸固定，像素尺寸随缩放变）。
 * - 图集/坐标由调用方注入（本项目用 icon/Vanilla.png + icon/Vanilla.json，与 UI 图标同源）
 */

import * as THREE from 'three';

/**
 * 图标的世界边长（米）。世界尺寸固定 → 随场景缩放，和机器保持同一比例。
 * 0.9 m ≈ 研究站/熔炉顶面宽度的六成，接近截图里的观感（原来 1.2 偏大）。
 */
export const ICON_WORLD_SIZE = 0.9;

/**
 * 图标沿视线方向推到自身包围球之外的深度偏移（米）。
 *
 * 图标开深度测试后会和设备一起被遮挡，但图标中心就在机身包围盒内部，不推出去会被
 * 自己所在的机器挡住。沿「相机 → 图标中心」这条视线推，屏幕位置不变、深度变近，
 * 刚好落在自身包围盒之前；更近的其它设备仍会正常遮住它。
 *
 * @param {{top: number, bottom: number, foot: number}} info 建筑包围盒
 * @returns {number}
 */
export function iconPushDistance(info) {
    const top = Number.isFinite(info?.top) ? info.top : 2;
    const bottom = Number.isFinite(info?.bottom) ? info.bottom : 0;
    const foot = Number.isFinite(info?.foot) ? info.foot : 2;
    const halfHeight = Math.abs(top - bottom) / 2;
    // 包围球半径 + 一点余量（避免与被自身表面贴平时深度相等）
    return Math.hypot(halfHeight, foot / 2) + 0.08;
}

const ICON_VERTEX = `
attribute vec3 aCenter;
attribute vec4 aUv;      // 图集矩形 (u0, v0, u1, v1)
attribute float aShow;   // 0 = 隐藏（背面/屏幕外/被更近的图标遮挡）
attribute float aPush;   // 沿视线推向相机的距离（米），让图标落在自身包围盒之前
uniform float uWorldSize; // 图标世界边长（米）
varying vec2 vUv;
void main() {
    vec4 mv = modelViewMatrix * vec4(aCenter, 1.0);
    // 视图空间里相机在原点：把中心沿视线往相机方向推，屏幕位置不变、深度更近
    float dist = max(length(mv.xyz), 1e-4);
    mv.xyz *= max(0.02, dist - aPush) / dist;
    // 视图空间按世界尺寸偏移：公告板朝向相机，且与场景同比缩放
    mv.xy += position.xy * aShow * uWorldSize;
    gl_Position = projectionMatrix * mv;
    vUv = mix(aUv.xy, aUv.zw, uv);
}
`;

const ICON_FRAGMENT = `
uniform sampler2D uIconMap;
varying vec2 vUv;
void main() {
    vec4 color = texture2D(uIconMap, vUv);
    if (color.a < 0.15) discard;
    gl_FragColor = color;
    #include <colorspace_fragment>
}
`;

/**
 * 增产/加速指示环：独立一层，画得**比图标大**（`RING_SCALE` 倍），
 * 这样环内填充色在图标四周留出一圈可见的色带，而不是被图标盖住。
 * 只对 `aRing.a > 0.5` 的实例绘制；环外的环内区域按填充色（等级色）铺满。
 */
const RING_VERTEX = `
attribute vec3 aCenter;
attribute float aShow;
attribute vec4 aRing;    // 环色 RGB + A=是否有环
attribute vec4 aFill;    // 环内填充色 RGB + A=是否有填充
attribute float aPush;   // 与图标相同的沿线推距
uniform float uRingWorldSize; // 环的世界边长（米）
varying vec2 vQuad;      // 环面局部坐标 -0.5..0.5
varying vec4 vRing;
varying vec4 vFill;
void main() {
    vec4 mv = modelViewMatrix * vec4(aCenter, 1.0);
    float dist = max(length(mv.xyz), 1e-4);
    mv.xyz *= max(0.02, dist - aPush) / dist;
    // 环比图标更靠前一点，避免与图标 z-fighting（图标压在环中央）
    mv.xy += position.xy * aShow * uRingWorldSize;
    gl_Position = projectionMatrix * mv;
    vQuad = position.xy;
    vRing = aRing;
    vFill = aFill;
}
`;

const RING_FRAGMENT = `
varying vec2 vQuad;
varying vec4 vRing;
varying vec4 vFill;
void main() {
    if (vRing.a < 0.5) discard;
    float r = length(vQuad) * 2.0;   // 0..1（0.5 是环面边）
    // 细环：只占外缘 0.84..1.0，约 8% 半径宽；外缘淡出抗锯齿
    float ring = smoothstep(0.82, 0.87, r) * (1.0 - smoothstep(0.96, 1.0, r));
    // 环内填充（等级色）：作为图标背后的细底
    float disc = 1.0 - smoothstep(0.80, 0.86, r);
    vec3 color = ring > 0.01 ? vRing.rgb : vFill.rgb;
    float alpha = ring > 0.01 ? ring * vRing.a : disc * vFill.a;
    if (alpha <= 0.01) discard;
    gl_FragColor = vec4(color, alpha);
    #include <colorspace_fragment>
}
`;

/** 图标世界边长默认值见 ICON_WORLD_SIZE */

/**
 * 配方图标的增产/加速指示色。
 *
 * - 环色表示模式：增产 / 加速各一色（与计算器增产模式选项同源）；
 * - 环内填充色表示增产剂等级，取自游戏内图标主色（icon/Vanilla.png 采样）：
 *   Mk.I 金黄 #c17b15、Mk.II 翠绿 #06c28a、Mk.III 蓝 #037bbf。
 */
export const PROLIFERATOR_LEVEL_COLORS = [
    null,
    [0.757, 0.482, 0.082], // Mk.I  #c17b15
    [0.024, 0.761, 0.541], // Mk.II #06c28a
    [0.012, 0.482, 0.749], // Mk.III #037bbf
];
export const PRODUCTION_MODE_COLORS = {
    /** 增产（额外产出） */
    2: [0.98, 0.72, 0.20],
    /** 加速 */
    1: [0.20, 0.82, 0.95],
};

/** 两个图标中心距离小于直径的这个比例时算重叠 */
const OVERLAP = 0.9;
/** 屏幕外容忍范围（NDC） */
const NDC_MARGIN = 1.05;
/**
 * 指示环相对图标的放大倍数。环独立成层、比图标略大，环内左上等级色在图标四周留出
 * 一圈可见的细边；按图标同尺寸画时填充色会被图标完全盖住，放太大又会压住相邻机器。
 */
const RING_SCALE = 1.38;

/**
 * 屏幕空间的重叠剔除：按深度从近到远依次放置，与已放置图标中心距离小于 size 的隐藏。
 * candidate 为 0 的（屏幕外、在星球背面）直接隐藏。返回每个图标是否显示（1/0）。
 */
export function cullOverlaps(xs, ys, depth, candidate, size) {
    const n = xs.length;
    const visible = new Uint8Array(n);
    const order = [];
    for (let i = 0; i < n; i += 1) {
        if (candidate[i]) order.push(i);
    }
    order.sort((a, b) => depth[a] - depth[b]);

    // 以 size 为边长的网格，只需比较周围 3×3 格
    const grid = new Map();
    const size2 = size * size;
    for (const i of order) {
        const cx = Math.floor(xs[i] / size);
        const cy = Math.floor(ys[i] / size);
        let free = true;
        for (let dx = -1; dx <= 1 && free; dx += 1) {
            for (let dy = -1; dy <= 1 && free; dy += 1) {
                const cell = grid.get(`${cx + dx},${cy + dy}`);
                if (!cell) continue;
                for (const j of cell) {
                    const ex = xs[i] - xs[j];
                    const ey = ys[i] - ys[j];
                    if (ex * ex + ey * ey < size2) {
                        free = false;
                        break;
                    }
                }
            }
        }
        if (!free) continue;
        visible[i] = 1;
        const key = `${cx},${cy}`;
        const cell = grid.get(key);
        if (cell) cell.push(i);
        else grid.set(key, [i]);
    }
    return visible;
}

const projTmp = new THREE.Vector3();
const camTmp = new THREE.Vector3();

export class IconLayer {
    /**
     * @param {THREE.Object3D} parent
     * @param {{url: string, worldSize?: number, depthTest?: boolean, sphereRadius?: number,
     *          onError?: (err: Error, url: string) => void}} options
     *        worldSize：图标世界边长（米，随场景缩放）；
     *        depthTest：是否参与深度遮挡（配方图标 true，悬浮标记 false）；
     *        sphereRadius：球面模式用于背面剔除（平面模式传 0）；
     *        onError：图集加载失败回调（供调用方给用户可见提示，见 retry）
     */
    constructor(parent, options) {
        this.url = options.url;
        this.onError = options.onError || null;
        /** 图集加载失败标志：失败时整层不建网格，retry() 可再次尝试 */
        this.failed = false;
        this.worldSize = options.worldSize ?? ICON_WORLD_SIZE;
        this.depthTest = options.depthTest !== false;
        this.sphereRadius = options.sphereRadius ?? 0;
        this.group = new THREE.Group();
        this.group.renderOrder = 10;
        parent.add(this.group);
        this.geometry = null;
        this.material = new THREE.ShaderMaterial({
            vertexShader: ICON_VERTEX,
            fragmentShader: ICON_FRAGMENT,
            uniforms: {
                uIconMap: {value: null},
                uWorldSize: {value: this.worldSize},
            },
            transparent: true,
            // 与设备一起参与深度遮挡：被前景机器挡住时不再穿透显示（悬浮标记层关掉）。
            // 图标中心在机身包围盒内，靠 aPush 沿视线推出来，才不会被自己所在的机器挡住。
            depthTest: this.depthTest,
            depthWrite: false,
        });
        this.mesh = null;
        /** 指示环：与图标共用实例中心/显示位，画在图标下、尺寸更大 */
        this.ringMesh = null;
        this.ringGeometry = null;
        this.ringMaterial = new THREE.ShaderMaterial({
            vertexShader: RING_VERTEX,
            fragmentShader: RING_FRAGMENT,
            uniforms: {
                uRingWorldSize: {value: this.worldSize * RING_SCALE},
            },
            transparent: true,
            depthTest: this.depthTest,
            depthWrite: false,
        });
        this.texture = null;
        this.visible = true;
        this._centers = null;
        this._showAttr = null;
        this._items = [];
        /** 上一次剔除的相机/视口指纹，避免相机静止时重复计算 */
        this._cullKey = '';
    }

    setVisible(visible) {
        this.visible = visible;
        this.group.visible = visible;
    }

    /**
     * 重建图标实例；图集懒加载（失败保持空层，不影响场景其余部分）
     * @param {{center: {x: number, y: number, z: number}, uv: [number, number, number, number],
     *          buildingIndex?: number, push?: number, ring?: [number, number, number]|null,
     *          fill?: [number, number, number]|null}[]} items
     *        buildingIndex：用于按分析结果刷新环色；push：沿线推距（见 iconPushDistance）；
     *        ring：生效时圆环颜色；fill：圆环内等级底色
     * @returns {Promise<number>} 实际绘制的图标数
     */
    async build(items) {
        this.clear();
        if (!items.length) return 0;
        // 先存一份实例清单：加载失败时 retry() 才能用同一批图标再试一次
        this._items = items;
        this.failed = false;
        if (!this.texture) {
            try {
                this.texture = await new THREE.TextureLoader().loadAsync(this.url);
            } catch (err) {
                this.failed = true;
                console.warn('[blueprint-preview] 配方图标图集加载失败，不显示图标', err);
                this.onError?.(err, this.url);
                return 0;
            }
            this.texture.colorSpace = THREE.SRGBColorSpace;
            this.texture.minFilter = THREE.LinearFilter; // 原版图集格紧贴无内边距，禁 mipmap 防串色
            this.texture.generateMipmaps = false;
            this.material.uniforms.uIconMap.value = this.texture;
        }
        const plane = new THREE.PlaneGeometry(1, 1);
        const geometry = new THREE.InstancedBufferGeometry();
        geometry.index = plane.index;
        geometry.setAttribute('position', plane.getAttribute('position'));
        geometry.setAttribute('uv', plane.getAttribute('uv'));
        const centers = new Float32Array(items.length * 3);
        const uvs = new Float32Array(items.length * 4);
        const show = new Float32Array(items.length).fill(1);
        const push = new Float32Array(items.length);
        const rings = new Float32Array(items.length * 4);
        const fills = new Float32Array(items.length * 4);
        this._items = items;
        this._centers = centers;
        items.forEach((item, i) => {
            centers.set([item.center.x, item.center.y, item.center.z], i * 3);
            uvs.set(item.uv, i * 4);
            push[i] = Number.isFinite(item.push) ? item.push : 0;
            if (item.ring) rings.set([item.ring[0], item.ring[1], item.ring[2], 1], i * 4);
            if (item.fill) fills.set([item.fill[0], item.fill[1], item.fill[2], 0.9], i * 4);
        });
        geometry.setAttribute('aCenter', new THREE.InstancedBufferAttribute(centers, 3));
        geometry.setAttribute('aUv', new THREE.InstancedBufferAttribute(uvs, 4));
        geometry.setAttribute('aPush', new THREE.InstancedBufferAttribute(push, 1));
        geometry.setAttribute('aRing', new THREE.InstancedBufferAttribute(rings, 4));
        geometry.setAttribute('aFill', new THREE.InstancedBufferAttribute(fills, 4));
        const showAttr = new THREE.InstancedBufferAttribute(show, 1);
        geometry.setAttribute('aShow', showAttr);
        geometry.instanceCount = items.length;
        this._showAttr = showAttr;
        this._cullKey = '';
        this.geometry = geometry;
        this.mesh = new THREE.Mesh(geometry, this.material);
        this.mesh.frustumCulled = false; // 实例铺满星球，包围球不可靠
        this.mesh.visible = this.visible;
        this.group.add(this.mesh);

        // 指示环：独立几何（只要中心/显示/颜色），尺寸更大，画在图标下
        const ringPlane = new THREE.PlaneGeometry(1, 1);
        const ringGeometry = new THREE.InstancedBufferGeometry();
        ringGeometry.index = ringPlane.index;
        ringGeometry.setAttribute('position', ringPlane.getAttribute('position'));
        ringGeometry.setAttribute('aCenter', new THREE.InstancedBufferAttribute(centers.slice(), 3));
        ringGeometry.setAttribute('aShow', new THREE.InstancedBufferAttribute(show.slice(), 1));
        ringGeometry.setAttribute('aPush', new THREE.InstancedBufferAttribute(push.slice(), 1));
        ringGeometry.setAttribute('aRing', new THREE.InstancedBufferAttribute(rings.slice(), 4));
        ringGeometry.setAttribute('aFill', new THREE.InstancedBufferAttribute(fills.slice(), 4));
        ringGeometry.instanceCount = items.length;
        this.ringGeometry = ringGeometry;
        this.ringMesh = new THREE.Mesh(ringGeometry, this.ringMaterial);
        this.ringMesh.frustumCulled = false;
        this.ringMesh.renderOrder = -1; // 先画环，图标压在上面
        this.ringMesh.visible = this.visible;
        this.group.add(this.ringMesh);
        return items.length;
    }

    /** 图集加载失败后用同一批图标重试一次；未失败时直接返回已画图标数 */
    async retry() {
        if (!this.failed || !this._items.length) return this._items.length;
        return this.build(this._items);
    }

    /**
     * 按当前相机剔除：星球背面、屏幕外、互相重叠的图标 aShow=0。
     *
     * 图标是世界尺寸固定，所以「屏幕上有多少像素」随相机距离变：每个图标按它自己的
     * 视图深度换算成像素直径，再和已放置图标做邻居比较（`cullOverlaps` 用统一阈值，
     * 这里取本屏的最大像素直径，偏保守——避免远处本该隐藏的图标挤在一起）。
     *
     * 相机与画布尺寸都没变时直接返回 false（缩放/旋转期间每帧调用，静止时零开销）。
     * @param {THREE.Camera} camera
     * @param {THREE.WebGLRenderer} renderer
     * @returns {boolean} 显示集合是否发生变化（调用方据此决定是否重绘）
     */
    cull(camera, renderer) {
        if (!this.mesh || !this._centers) return false;
        const size = renderer.getDrawingBufferSize(new THREE.Vector2());
        const dpr = renderer.getPixelRatio();
        const key = `${camera.matrixWorld.elements.join(',')}|${size.x}x${size.y}|${dpr}`;
        if (key === this._cullKey) return false;

        camera.updateMatrixWorld();
        camera.updateProjectionMatrix();
        camTmp.setFromMatrixPosition(camera.matrixWorld);
        const n = this._items.length;
        const xs = new Float32Array(n);
        const ys = new Float32Array(n);
        const depth = new Float32Array(n);
        const candidate = new Uint8Array(n);
        const pxDiameters = new Float32Array(n);
        const r2 = this.sphereRadius * this.sphereRadius;
        // 视图深度 → 像素：透视半视场角的正切（正交相机用 zoom/视锥高度）
        const tanHalfFov = camera.isPerspectiveCamera
            ? Math.tan((camera.fov * Math.PI) / 360)
            : 0;
        let maxPx = 0;
        for (let i = 0; i < n; i += 1) {
            const cx = this._centers[i * 3];
            const cy = this._centers[i * 3 + 1];
            const cz = this._centers[i * 3 + 2];
            // 星球背面：图标所在点与相机不在同一半球（球面模式才有意义）
            if (r2 > 0 && cx * camTmp.x + cy * camTmp.y + cz * camTmp.z <= r2) continue;
            projTmp.set(cx, cy, cz);
            const dist = Math.sqrt(projTmp.distanceToSquared(camTmp));
            depth[i] = dist * dist;
            // 世界尺寸 → 像素直径
            let px;
            if (tanHalfFov > 0 && dist > 1e-6) {
                px = (this.worldSize / (2 * dist * tanHalfFov)) * size.y;
            } else if (camera.isOrthographicCamera) {
                px = (this.worldSize / (camera.top - camera.bottom)) * camera.zoom * size.y;
            } else {
                px = 0;
            }
            pxDiameters[i] = px;
            if (px > maxPx) maxPx = px;
            projTmp.project(camera);
            if (projTmp.z < -1 || projTmp.z > 1) continue;
            if (Math.abs(projTmp.x) > NDC_MARGIN || Math.abs(projTmp.y) > NDC_MARGIN) continue;
            xs[i] = ((projTmp.x + 1) / 2) * size.x;
            ys[i] = ((1 - projTmp.y) / 2) * size.y;
            candidate[i] = 1;
        }
        // 太小的图标（远景）不画：低于 6px 时图集细节已看不清，画了只是噪点
        const MIN_PX = 6;
        for (let i = 0; i < n; i += 1) {
            if (candidate[i] && pxDiameters[i] < MIN_PX) candidate[i] = 0;
        }
        const threshold = Math.max(MIN_PX, maxPx) * OVERLAP;
        const visible = cullOverlaps(xs, ys, depth, candidate, threshold);
        const arr = this._showAttr.array;
        let changed = false;
        for (let i = 0; i < arr.length; i += 1) {
            if (arr[i] !== visible[i]) {
                arr[i] = visible[i];
                changed = true;
            }
        }
        this._cullKey = key;
        if (changed) {
            this._showAttr.needsUpdate = true;
            // 环层用自己独立的 aShow 缓冲，同步一份
            const ringShow = this.ringGeometry?.getAttribute('aShow');
            if (ringShow) {
                ringShow.array.set(arr);
                ringShow.needsUpdate = true;
            }
        }
        return changed;
    }

    /**
     * 按当前生效表重写环色/填充色（只改逐实例属性，不重建几何）。
     * @param {(buildingIndex: number|undefined) => ({ring?: number[]|null, fill?: number[]|null}|null)} effectOf
     */
    applyEffects(effectOf) {
        if (!this.geometry || !this._items) return;
        const ringAttr = this.geometry.getAttribute('aRing');
        const fillAttr = this.geometry.getAttribute('aFill');
        if (!ringAttr || !fillAttr) return;
        const ringRing = this.ringGeometry?.getAttribute('aRing');
        const ringFill = this.ringGeometry?.getAttribute('aFill');
        const rings = ringAttr.array;
        const fills = fillAttr.array;
        for (let i = 0; i < this._items.length; i += 1) {
            const effect = effectOf(this._items[i].buildingIndex) || null;
            if (effect?.ring) rings.set([effect.ring[0], effect.ring[1], effect.ring[2], 1], i * 4);
            else rings.set([0, 0, 0, 0], i * 4);
            if (effect?.fill) fills.set([effect.fill[0], effect.fill[1], effect.fill[2], 0.9], i * 4);
            else fills.set([0, 0, 0, 0], i * 4);
        }
        ringAttr.needsUpdate = true;
        fillAttr.needsUpdate = true;
        if (ringRing && ringFill) {
            ringRing.array.set(rings);
            ringFill.array.set(fills);
            ringRing.needsUpdate = true;
            ringFill.needsUpdate = true;
        }
    }

    /** 当前显示的图标数（调试/测试用） */
    visibleCount() {
        if (!this._showAttr) return 0;
        let n = 0;
        for (let i = 0; i < this._showAttr.array.length; i += 1) n += this._showAttr.array[i];
        return n;
    }

    clear() {
        if (this.geometry) {
            this.geometry.dispose();
            this.geometry = null;
        }
        if (this.ringGeometry) {
            this.ringGeometry.dispose();
            this.ringGeometry = null;
        }
        this.mesh = null;
        this.ringMesh = null;
        this._centers = null;
        this._showAttr = null;
        this._items = [];
        this._cullKey = '';
    }

    dispose() {
        this.clear();
        if (this.texture) {
            this.texture.dispose();
            this.texture = null;
        }
        this.material.dispose();
        this.ringMaterial.dispose();
        this.group.removeFromParent();
    }
}
