/**
 * 建筑配方图标层：所有图标共用一个实例几何与一次绘制（参考项目 IconLayer 同架构）。
 *
 * - 顶点着色器做实例公告板（始终朝向相机），屏幕像素边长恒定（缩放时游戏同款观感）
 * - 图标来源：单张精灵图集 + 每实例 UV 矩形（aUv）
 * - depthTest 关闭：图标恒在建筑之上；带透明通道，空白格 discard
 * - 图集/坐标由调用方注入（本项目用 icon/Vanilla.png + icon/Vanilla.json，与 UI 图标同源）
 */

import * as THREE from 'three';

const ICON_VERTEX = `
attribute vec3 aCenter;
attribute vec4 aUv;      // 图集矩形 (u0, v0, u1, v1)
attribute float aSize;   // 图标世界边长（与建筑尺寸固定比例，随相机远近自然缩放）
varying vec2 vUv;
varying vec2 vTexel;     // 一个图集纹素的 UV 尺寸（描边采样偏移用）
void main() {
    vec4 mvCenter = modelViewMatrix * vec4(aCenter, 1.0);
    mvCenter.xy += position.xy * aSize;
    gl_Position = projectionMatrix * mvCenter;
    vUv = mix(aUv.xy, aUv.zw, uv);
    vTexel = vec2(aUv.z - aUv.x, aUv.w - aUv.y) / 80.0; // 图集格 80px
}
`;

const ICON_FRAGMENT = `
uniform sampler2D uIconMap;
varying vec2 vUv;
varying vec2 vTexel;
void main() {
    vec4 color = texture2D(uIconMap, vUv);
    if (color.a < 0.15) {
        // 黑描边：8 向邻域任一不透明即描边（宽度 ≈ 2.5 纹素，随图标屏幕尺寸恒定）
        vec2 o = vTexel * 2.5;
        float na = max(
            max(texture2D(uIconMap, vUv + vec2(o.x, 0.0)).a, texture2D(uIconMap, vUv - vec2(o.x, 0.0)).a),
            max(texture2D(uIconMap, vUv + vec2(0.0, o.y)).a, texture2D(uIconMap, vUv - vec2(0.0, o.y)).a));
        na = max(na, max(
            max(texture2D(uIconMap, vUv + o).a, texture2D(uIconMap, vUv - o).a),
            max(texture2D(uIconMap, vUv + vec2(o.x, -o.y)).a, texture2D(uIconMap, vUv + vec2(-o.x, o.y)).a)));
        float outline = clamp((na - 0.15) * 5.0, 0.0, 1.0);
        if (outline < 0.02) discard;
        gl_FragColor = vec4(1.0, 1.0, 1.0, outline * 0.95);
        return;
    }
    gl_FragColor = color;
    #include <colorspace_fragment>
}
`;

export class IconLayer {
    /**
     * @param {THREE.Object3D} parent
     * @param {{url: string, px?: number}} options - 图集地址与图标屏幕像素边长
     */
    constructor(parent, options) {
        this.url = options.url;
        this.group = new THREE.Group();
        this.group.renderOrder = 10;
        parent.add(this.group);
        this.geometry = null;
        this.material = new THREE.ShaderMaterial({
            vertexShader: ICON_VERTEX,
            fragmentShader: ICON_FRAGMENT,
            uniforms: {
                uIconMap: {value: null},
            },
            transparent: true,
            depthTest: false,
            depthWrite: false,
        });
        this.mesh = null;
        this.texture = null;
        this.visible = true;
    }

    setVisible(visible) {
        this.visible = visible;
        this.group.visible = visible;
    }

    /**
     * 重建图标实例；图集懒加载（失败保持空层，不影响场景其余部分）
     * @param {{center: {x: number, y: number, z: number}, size: number, uv: [number, number, number, number]}[]} items
     * @returns {Promise<number>} 实际绘制的图标数
     */
    async build(items) {
        this.clear();
        if (!items.length) return 0;
        if (!this.texture) {
            try {
                this.texture = await new THREE.TextureLoader().loadAsync(this.url);
            } catch (err) {
                console.warn('[blueprint-preview] 配方图标图集加载失败，不显示图标', err);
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
        const sizes = new Float32Array(items.length);
        items.forEach((item, i) => {
            centers.set([item.center.x, item.center.y, item.center.z], i * 3);
            uvs.set(item.uv, i * 4);
            sizes[i] = item.size;
        });
        geometry.setAttribute('aCenter', new THREE.InstancedBufferAttribute(centers, 3));
        geometry.setAttribute('aUv', new THREE.InstancedBufferAttribute(uvs, 4));
        geometry.setAttribute('aSize', new THREE.InstancedBufferAttribute(sizes, 1));
        geometry.instanceCount = items.length;
        this.geometry = geometry;
        this.mesh = new THREE.Mesh(geometry, this.material);
        this.mesh.frustumCulled = false; // 实例铺满星球，包围球不可靠
        this.mesh.visible = this.visible;
        this.group.add(this.mesh);
        return items.length;
    }

    clear() {
        if (this.geometry) {
            this.geometry.dispose();
            this.geometry = null;
        }
        this.mesh = null;
    }

    dispose() {
        this.clear();
        if (this.texture) {
            this.texture.dispose();
            this.texture = null;
        }
        this.material.dispose();
        this.group.removeFromParent();
    }
}
