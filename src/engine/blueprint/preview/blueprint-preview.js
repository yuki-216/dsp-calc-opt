/**
 * 蓝图 3D 预览器（Three.js）：蓝图串/文档 → 行星球面场景。
 *
 * 职责：挂载容器、按 modelIndex 实例化渲染建筑（每类一个 draw call）、
 * 传送带按连接网络程序化带体（belt-network.js，单个 InstancedMesh）、
 * 分拣器按双端点拉伸、点选拾取、视角复位、资源释放与 WebGL 上下文丢失恢复。
 * 边界：只吃解码后的 Document（编解码层解耦）；简化外观，不做货物动画；
 * 预览落位是"建议纬带"语义，不代表游戏粘贴校验（见蓝图生成 v1 方案 §7）。
 */

import * as THREE from 'three';
import {computeAreaOrigins, buildingWorldTransform, flatAreaRowCol, flatPosition, FLAT_GRID_SPACING} from './surface-mapping.js';
import {MODEL_APPEARANCE, FALLBACK_APPEARANCE} from './building-appearance.js';
import {resolveModelKey, isProceduralModel, buildingKind} from './catalog.js';
import {ModelLibrary} from './model-library.js';
import {IconLayer} from './icon-layer.js';
import {computeBeltNetwork, BELT_THICKNESS, BELT_WIDTH, BELT_FLOW_FREQUENCY} from './belt-network.js';

// 打包内建筑模型的地址表（键 = 模型键；全部按需加载，未用到的文件不产生网络请求）
const MODEL_URLS = {};
for (const [path, url] of Object.entries(import.meta.glob('../../../assets/models/*.glb', {query: '?url', import: 'default', eager: true}))) {
    MODEL_URLS[path.split('/').pop().replace(/\.glb$/, '')] = url;
}

// 涂装遮罩地址表（mask-<编号>.png；编号来自原生颜色表的 mask 字段）
const MASK_URLS = {};
for (const [path, url] of Object.entries(import.meta.glob('../../../assets/masks/*.png', {query: '?url', import: 'default', eager: true}))) {
    MASK_URLS[path.split('/').pop().replace(/^mask-/, '').replace(/\.png$/, '')] = url;
}

/**
 * 传送带带体着色器（参考项目 algorithm-viz BELT_VERTEX/BELT_FRAGMENT 忠实移植 + 减法简化）：
 * 单位三段盒逐实例变形——实例矩阵 X 列 = 流向×段长、Y 列 = up×带厚、Z 列 = side×带宽；
 * 端部 join 区顶点向相邻段的斜接截面变形（转弯/爬坡共用同一组截面，接缝闭合）。
 * 简化（见 belt-network.js / 交接文档）：带体为封闭盒故 FrontSide 剔除背面；
 * 全亮风格去光照（mvShade/flatNormal）；去 vSteep 底面双面箭头；chevron 为片元程序化，无贴图。
 */
const BELT_VERTEX = `
attribute float aColor;
attribute vec2 aFlow;    // x = 链弧长锚定相位，y = 本段周期数
attribute vec3 aStartSide;
attribute vec3 aStartUp;
attribute vec3 aEndSide;
attribute vec3 aEndUp;
uniform vec3 uTiers[3];
varying vec3 vLocal;
varying vec3 vTier;
varying float vFlow;
void main() {
  vec4 world = vec4(position, 1.0);
  float along = position.x + 0.5;
  #ifdef USE_INSTANCING
  // 只在半个带宽以内斜接；中间两排顶点保持本段的正交截面，避免整段扭曲
  float join = min(0.25, 0.33 / max(length(instanceMatrix[0].xyz), 1e-4));
  if (along < 0.333334) along *= 3.0 * join;
  else if (along > 0.666666) along = 1.0 - (1.0 - along) * 3.0 * join;
  else along = join + (along - 0.333333) * 3.0 * (1.0 - 2.0 * join);
  float startJoin = 1.0 - smoothstep(0.0, join, along);
  float endJoin = smoothstep(1.0 - join, 1.0, along);
  vec3 side = instanceMatrix[2].xyz;
  vec3 up = instanceMatrix[1].xyz;
  side += (aStartSide - side) * startJoin + (aEndSide - side) * endJoin;
  up += (aStartUp - up) * startJoin + (aEndUp - up) * endJoin;
  world = instanceMatrix * vec4(along - 0.5, 0.0, 0.0, 1.0);
  world.xyz += side * position.z + up * position.y;
  #endif
  vLocal = position;
  vTier = uTiers[int(clamp(aColor, 0.0, 2.0) + 0.5)];
  vFlow = aFlow.x + along * aFlow.y;
  gl_Position = projectionMatrix * viewMatrix * world;
}
`;

const BELT_FRAGMENT = `
uniform float uTime;
uniform float uFlow;    // 箭头流速（源项目 1.1）
uniform vec3 uBelt;
uniform vec3 uSteel;
varying vec3 vLocal;
varying vec3 vTier;
varying float vFlow;
void main() {
  // 带面按局部朝向判定（单位盒 y∈[0,1]，顶面恰在 1）：垂直升降段的顶面朝向侧面，箭头跟着贴在这一面
  float top = step(0.99, vLocal.y);
  float across = abs(vLocal.z) * 2.0;
  // 箭头尖端在带中线、两翼向后张开，整体沿运输方向（局部 +x）移动
  float c = fract(vFlow + across * 0.42 - uTime * uFlow);
  float chevron = smoothstep(0.0, 0.07, c) * (1.0 - smoothstep(0.26, 0.34, c));
  float inner = 1.0 - smoothstep(0.58, 0.66, across);
  vec3 col = uBelt;
  col = mix(col, uSteel * 0.75, top * smoothstep(0.78, 0.86, across) * 0.7);
  col += vTier * top * (chevron * inner * 0.85 + 0.05);
  gl_FragColor = vec4(col, 1.0);
  #include <colorspace_fragment>
}
`;

/** 模型坐标约定修正：GLB 为 Y-up，本渲染器局部 +Z 为天顶，绕 X 轴 +90° 对齐 */
const MODEL_UP_FIX = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);

const PLANET_RADIUS = 200;

// 平面模式（等距 2.5D，源 algorithm-viz camera.ts 同参数，Y-up 公式旋转到本项目 +Z 天顶）
const FLAT_ELEVATION = Math.atan(1 / Math.SQRT2); // 真等距俯角 ≈35.264°
const FLAT_DIST = 600;                            // 相机沿视线离观察点距离
const FLAT_DEPTH = 4000;                          // 前后保留的可见纵深
const FLAT_ZOOM_MIN = 0.3;
const FLAT_ZOOM_MAX = 8;
const FLAT_ROTATE_SPEED = 0.004;                  // 左键水平拖旋转灵敏度（弧度/像素，方向：右拖 = 场景左转）

/** 逐类实例化时的建筑分桶键 */
const tmpMatrix = new THREE.Matrix4();
const tmpQuat = new THREE.Quaternion();
const tmpEuler = new THREE.Euler();
const tmpPosition = new THREE.Vector3();
const tmpScale = new THREE.Vector3(1, 1, 1);
// 带段/分拣器基矢量临时量（makeBasis 用，避免热路径分配）
const bax = new THREE.Vector3();
const bay = new THREE.Vector3();
const baz = new THREE.Vector3();
const bUp = new THREE.Vector3();

/**
 * 分拣器臂的实例矩阵：正交基直接构造（免偏航符号推导）——
 * 模型 +Y（上）对齐"朝上"（球面=径向，平面=+Z）、模型 +Z（前向/臂轴）对齐 p1→p2 切向，自然尺寸不拉伸。
 * @param {{p1: {x:number,y:number,z:number}, p2: {x:number,y:number,z:number}}} item
 * @param {boolean} [flat=false] - 平面模式："朝上"恒为世界 +Z
 * @returns {THREE.Matrix4}
 */
function sorterArmMatrix(item, flat = false) {
    const mid = new THREE.Vector3((item.p1.x + item.p2.x) / 2, (item.p1.y + item.p2.y) / 2, (item.p1.z + item.p2.z) / 2);
    const up = flat ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3().copy(mid).normalize();
    const fwd = new THREE.Vector3(item.p2.x - item.p1.x, item.p2.y - item.p1.y, item.p2.z - item.p1.z);
    fwd.addScaledVector(up, -fwd.dot(up)).normalize();
    const side = new THREE.Vector3().crossVectors(up, fwd).normalize();
    bax.copy(side);
    bay.copy(up);
    baz.copy(fwd);
    const matrix = new THREE.Matrix4().makeBasis(bax, bay, baz);
    matrix.setPosition(mid);
    return matrix;
}

export class BlueprintPreview {
    /**
     * @param {HTMLElement} container - 预览挂载容器（内部追加 canvas）
     * @param {{onSelect?: (info: {index: number, building: object} | null) => void,
     *          onError?: (err: Error) => void,
     *          projection?: 'sphere' | 'flat'}} [options]
     *          projection：球面（默认，贴地跟随相机）/ 平面（等距 2.5D 正交，无曲面信息）
     */
    constructor(container, options = {}) {
        this.container = container;
        this.onSelect = options.onSelect || (() => {});
        this.onError = options.onError || (() => {});
        this.projection = options.projection === 'flat' ? 'flat' : 'sphere';
        this.buildingGroup = null;
        this.meshes = [];
        this.instanceToBuilding = [];
        this.selectedBuildingIndex = -1;
        this.disposed = false;

        this.scene = new THREE.Scene();
        this.scene.background = new THREE.Color(0x0b0e14);

        // 相机：球面=透视贴地跟随；平面=正交真等距（near/far 为负偏移覆盖大纵深，源同参）
        if (this.projection === 'flat') {
            this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, FLAT_DIST - FLAT_DEPTH, FLAT_DIST + FLAT_DEPTH);
            this._flatView = {azimuth: Math.PI / 4, zoom: 1, viewSize: 64, center: {x: 0, y: 0}};
        } else {
            this.camera = new THREE.PerspectiveCamera(50, 1, 0.5, 4000);
        }

        // preserveDrawingBuffer：按需渲染下渲染间隔长，保留 buffer 消除截图/合成的空帧伪影
        // （渲染频率低了，此选项的 flush 代价可忽略）
        this.renderer = new THREE.WebGLRenderer({antialias: true, preserveDrawingBuffer: true});
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
        container.appendChild(this.renderer.domElement);
        this.renderer.domElement.style.display = 'block';
        this.renderer.domElement.style.width = '100%';
        this.renderer.domElement.style.height = '100%';
        this.renderer.domElement.style.touchAction = 'none';

        // 贴地跟随视角：相机始终悬停在目标点正上方、视线沿径向垂直球面（与球面相切），
        // 拖拽平移 = 在球面上移动中心点，滚轮/捏合 = 改变悬停高度（平面模式用 _flatView）
        this._view = {lat: 0.3, lon: 0.6, dist: 600, pitch: 90, heading: 0};
        this._iconLayers = [];
        this._iconsVisible = true;
        this._beltFlowMaterials = [];
        // 按需渲染：只在内容变化时真正 render（动画开=每帧重绘 30fps 上限；
        // 动画关+相机静止=零渲染，rAF 循环只做标志位检查）。动画默认关（用户开关控制）。
        this._beltAnimation = false;
        this._beltTime = 0;      // 动画累计钟（暂停不跳相，与墙钟解耦）
        this._lastFrame = 0;
        this._needsRender = true;
        this._lastRender = 0;
        this._pointers = new Map();
        this._dragStart = null;
        this._pinchDist = null;

        this._buildEnvironment();
        this._bindEvents();
        this._updateCamera();

        this.resizeObserver = new ResizeObserver(() => this._applySize());
        this.resizeObserver.observe(container);
        this._applySize();

        this._renderLoop = this._renderLoop.bind(this);
        this._frameId = requestAnimationFrame(this._renderLoop);
    }

    /** 环境底座：球面=行星球体+纬带界线；平面=按内容包围盒重建（_rebuildFlatEnvironment） */
    _buildEnvironment() {
        if (this.projection === 'flat') {
            this._flatEnvGroup = new THREE.Group();
            this.scene.add(this._flatEnvGroup);
            return;
        }
        const planet = new THREE.Mesh(
            new THREE.SphereGeometry(PLANET_RADIUS, 96, 48),
            new THREE.MeshBasicMaterial({color: 0x2c3546}),
        );
        this.scene.add(planet);

        // 四档纬带界线（赤道加亮）：行 ±80.5 / ±130.5 / ±155.5 / ±180.5
        const latStep = (2 * Math.PI) / 1000;
        const rings = [
            {rows: 0, color: 0x4f6b8f, opacity: 0.9},
            {rows: 80.5, color: 0x3d516e, opacity: 0.55},
            {rows: 130.5, color: 0x3d516e, opacity: 0.45},
            {rows: 155.5, color: 0x3d516e, opacity: 0.4},
            {rows: 180.5, color: 0x3d516e, opacity: 0.35},
        ];
        for (const ring of rings) {
            for (const sign of ring.rows === 0 ? [0] : [1, -1]) {
                const lat = ring.rows * sign * latStep;
                const r = PLANET_RADIUS * Math.cos(lat) + 0.3;
                const y = PLANET_RADIUS * Math.sin(lat) + 0.3;
                const points = [];
                for (let i = 0; i <= 128; i++) {
                    const angle = (i / 128) * Math.PI * 2;
                    points.push(new THREE.Vector3(Math.sin(angle) * r, y, Math.cos(angle) * r));
                }
                const line = new THREE.Line(
                    new THREE.BufferGeometry().setFromPoints(points),
                    new THREE.LineBasicMaterial({color: ring.color, transparent: true, opacity: ring.opacity}),
                );
                this.scene.add(line);
            }
        }
    }

    /**
     * 平面底板：深色地平面（略亮于背景，整体下移避开 z=0 的建筑底面避免 z-fighting）
     * + 程序化网格线（1 格细线 / 5 格主线，范围 = 内容包围盒 ± 10 格），每次 load 重建。
     */
    _rebuildFlatEnvironment() {
        const group = this._flatEnvGroup;
        for (const child of [...group.children]) {
            child.geometry?.dispose();
            child.material?.dispose();
            group.remove(child);
        }
        const box = this._buildingsBox;
        if (box.isEmpty()) return;
        const margin = FLAT_GRID_SPACING * 10;
        const minX = box.min.x - margin;
        const maxX = box.max.x + margin;
        const minY = box.min.y - margin;
        const maxY = box.max.y + margin;
        // 底板与网格线略低于建筑底面（z=0），避免深度冲突
        const plane = new THREE.Mesh(
            new THREE.PlaneGeometry(maxX - minX, maxY - minY),
            new THREE.MeshBasicMaterial({color: 0x121a28}),
        );
        plane.position.set((minX + maxX) / 2, (minY + maxY) / 2, -0.2);
        group.add(plane);
        // 网格线：细线每 1 格、主线每 5 格；范围过大时只画主线
        const spanX = maxX - minX;
        const spanY = maxY - minY;
        const fineStep = FLAT_GRID_SPACING;
        const majorEvery = 5;
        const drawFine = spanX / fineStep <= 600 && spanY / fineStep <= 600;
        const segments = [];
        const pushGridLines = (step, z) => {
            const startCol = Math.ceil(minX / step);
            const endCol = Math.floor(maxX / step);
            const startRow = Math.ceil(minY / step);
            const endRow = Math.floor(maxY / step);
            for (let col = startCol; col <= endCol; col++) {
                if (!drawFine && col % majorEvery !== 0) continue;
                segments.push(col * step, minY, z, col * step, maxY, z);
            }
            for (let row = startRow; row <= endRow; row++) {
                if (!drawFine && row % majorEvery !== 0) continue;
                segments.push(minX, row * step, z, maxX, row * step, z);
            }
        };
        if (drawFine) pushGridLines(fineStep, -0.19);
        pushGridLines(fineStep * majorEvery, -0.18);
        const gridGeo = new THREE.BufferGeometry();
        gridGeo.setAttribute('position', new THREE.Float32BufferAttribute(segments, 3));
        const grid = new THREE.LineSegments(gridGeo, new THREE.LineBasicMaterial({
            color: 0x2f8fd6, transparent: true, opacity: drawFine ? 0.3 : 0.45, depthWrite: false,
        }));
        group.add(grid);
    }

    _bindEvents() {
        const canvas = this.renderer.domElement;
        // 拖动 = 在球面上平移中心点（抓取地表语义）；滚轮/双指 = 缩放悬停高度；
        // 拖动与单击区分：位移超过阈值不视为点选（参考实现同思路）
        canvas.addEventListener('pointerdown', (e) => {
            try { canvas.setPointerCapture(e.pointerId); } catch { /* 合成事件的 pointerId 未激活，忽略 */ }
            this._pointers.set(e.pointerId, {x: e.clientX, y: e.clientY});
            if (this._pointers.size === 1) {
                this._dragStart = {x: e.clientX, y: e.clientY, moved: false};
            } else {
                this._dragStart = null; // 进入双指捏合
                this._pinchDist = null;
            }
        });
        canvas.addEventListener('pointermove', (e) => {
            const prev = this._pointers.get(e.pointerId);
            if (!prev) return;
            const dx = e.clientX - prev.x;
            const dy = e.clientY - prev.y;
            this._pointers.set(e.pointerId, {x: e.clientX, y: e.clientY});
            if (this._pointers.size === 1 && this._dragStart) {
                if (Math.hypot(e.clientX - this._dragStart.x, e.clientY - this._dragStart.y) > 5) {
                    this._dragStart.moved = true;
                }
                if (this.projection === 'flat') {
                    // 平面：左键水平拖 = 无级旋转方位角（松手吸附 90° 档位）；Ctrl+拖 = 平移；
                    // 滚轮指锚缩放也承担视角移动（光标处为缩放中心）
                    if (e.ctrlKey) {
                        this._flatPan(dx, dy);
                    } else if (e.buttons & 1) {
                        this._flatRotating = true;
                        this._flatRotate(dx);
                    }
                } else if (e.ctrlKey) {
                    this._adjustPitch(dy);
                } else if (e.altKey) {
                    this._adjustHeading(dx);
                } else if (e.buttons & 1) {
                    this._pan(dx, dy);
                }
            } else if (this._pointers.size === 2) {
                const [a, b] = [...this._pointers.values()];
                const dist = Math.hypot(a.x - b.x, a.y - b.y);
                if (this._pinchDist) {
                    if (this.projection === 'flat') this._flatZoomBy(this._pinchDist / Math.max(dist, 1));
                    else this._zoomBy(this._pinchDist / Math.max(dist, 1));
                }
                this._pinchDist = dist;
            }
        });
        const releasePointer = (e) => {
            this._pointers.delete(e.pointerId);
            this._pinchDist = null;
        };
        canvas.addEventListener('pointerup', (e) => {
            const dragStart = this._dragStart;
            releasePointer(e);
            if (this._flatRotating) {
                this._flatRotating = false;
                this._snapFlatAzimuth();
            }
            if (!dragStart) return;
            const moved = Math.hypot(e.clientX - dragStart.x, e.clientY - dragStart.y);
            if (moved > 5) return;
            this._pick(e);
        });
        canvas.addEventListener('pointercancel', releasePointer);
        canvas.addEventListener('wheel', (e) => {
            e.preventDefault();
            if (this.projection === 'flat') this._flatZoomAt(e, Math.exp(-e.deltaY * 0.0015));
            else this._zoomBy(Math.exp(e.deltaY * 0.0012));
        }, {passive: false});
        canvas.addEventListener('dblclick', () => {
            if (this.projection === 'flat') this.resetView(); // 平面双击复位取景
        });
        // 上下文丢失：阻止默认（否则浏览器会移除画布），并暂停渲染等待恢复
        canvas.addEventListener('webglcontextlost', (e) => {
            e.preventDefault();
            this._contextLost = true;
        });
        canvas.addEventListener('webglcontextrestored', () => {
            this._contextLost = false;
            this._needsRender = true; // 恢复后立即重绘一帧
        });
    }

    /** 拖拽平移：按悬停高度换算每像素弧度，抓取地表语义（内容跟随光标，方向随旋转角） */
    _pan(dx, dy) {
        const v = this._view;
        const metersPerPixel = (2 * v.dist * Math.tan((this.camera.fov * Math.PI) / 360)) / (this.container.clientHeight || 1);
        const {radial, screenUp, screenRight} = this._screenBasis();
        // 抓取语义：向下拖 → 中心移向屏幕上方；向右拖 → 中心移向屏幕左方
        const shifted = tmpPosition.copy(radial)
            .addScaledVector(screenUp, (dy * metersPerPixel) / PLANET_RADIUS)
            .addScaledVector(screenRight, (-dx * metersPerPixel) / PLANET_RADIUS)
            .normalize();
        v.lat = Math.asin(Math.max(-1, Math.min(1, shifted.y)));
        v.lon = Math.atan2(shifted.x, shifted.z);
        this._updateCamera();
    }

    /** Ctrl+拖拽：俯仰角微调（90°=垂直俯视，3°≈贴地掠射）；上拖抬高 */
    _adjustPitch(dy) {
        const v = this._view;
        v.pitch = Math.min(90, Math.max(3, v.pitch - dy * 0.15));
        this._updateCamera();
    }

    /** Alt+拖拽：旋转角（绕目标点径向的屏幕朝向），任意俯仰角下生效 */
    _adjustHeading(dx) {
        const v = this._view;
        v.heading = ((v.heading + dx * 0.3) % 360 + 360) % 360;
        this._updateCamera();
    }

    /** 当前中心的屏幕切向基：radial（天顶）、screenUp（屏幕上方）、screenRight（屏幕右方） */
    _screenBasis() {
        const v = this._view;
        const cosLat = Math.cos(v.lat);
        const radial = new THREE.Vector3(cosLat * Math.sin(v.lon), Math.sin(v.lat), cosLat * Math.cos(v.lon));
        const east = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), radial).normalize();
        const north = new THREE.Vector3().crossVectors(radial, east);
        const h = (v.heading * Math.PI) / 180;
        const screenUp = new THREE.Vector3().addScaledVector(north, Math.cos(h)).addScaledVector(east, Math.sin(h));
        const screenRight = new THREE.Vector3().crossVectors(screenUp, radial).normalize();
        return {radial, screenUp, screenRight};
    }

    /** 缩放悬停高度（ratio > 1 拉远） */
    _zoomBy(ratio) {
        const v = this._view;
        v.dist = Math.min(Math.max(v.dist * ratio, 8), 2400);
        this._updateCamera();
    }

    /** 相机摆位：目标点 + (径向·sin(俯仰) − 屏幕上方向·cos(俯仰))·悬停高度，屏幕上方向随旋转角 */
    _updateCamera() {
        if (this.projection === 'flat') return this._updateFlatCamera();
        const v = this._view;
        v.lat = Math.max(-1.4835, Math.min(1.4835, v.lat)); // ±85°，避免北极上方向量退化
        v.pitch = Math.min(90, Math.max(3, v.pitch));
        const {radial, screenUp} = this._screenBasis();
        const target = tmpPosition.copy(radial).multiplyScalar(PLANET_RADIUS);
        const p = (v.pitch * Math.PI) / 180;
        // 相机 = 目标 + (radial·sin p − screenUp·cos p)·dist；切线恒在球面之外，低俯仰不穿模
        this.camera.position.copy(target)
            .addScaledVector(radial, Math.sin(p) * v.dist)
            .addScaledVector(screenUp, -Math.cos(p) * v.dist);
        this.camera.up.copy(screenUp);
        this.camera.lookAt(target);
        this._needsRender = true; // 相机变化 → 按需渲染
    }

    // —— 平面模式（等距正交）相机与控件 ——

    /**
     * 平面屏幕基。屏幕轴按 three lookAt 的构造顺序推导（与真实相机一致，锚点换算才不镜像）：
     * zAxis = 观察中心→相机（单位化）；屏幕右 = cross(世界天顶 +Z, zAxis)；屏幕上 = cross(zAxis, 屏幕右)。
     * 注意屏幕右是 (−cos az, sin az, 0)：若按直觉取 (cos az, −sin az, 0) 会与相机实际 X 轴镜像，
     * 导致光标→世界点换算左右颠倒（缩放锚点"光标在左、放大朝右"的根因）。
     */
    _flatScreenBasis() {
        const az = this._flatView.azimuth;
        const ce = Math.cos(FLAT_ELEVATION);
        const offset = new THREE.Vector3(ce * Math.sin(az), ce * Math.cos(az), Math.sin(FLAT_ELEVATION));
        const right = new THREE.Vector3(-Math.cos(az), Math.sin(az), 0);
        const screenUp = new THREE.Vector3().crossVectors(offset, right);
        return {offset, dir: offset.clone().negate(), right, screenUp};
    }

    /** 平面相机摆位：正交视口 = viewSize/zoom，方位角绕 +Z 旋转、俯角固定真等距 */
    _updateFlatCamera() {
        const v = this._flatView;
        const {offset, screenUp} = this._flatScreenBasis();
        const cam = this.camera;
        cam.position.set(
            v.center.x + offset.x * FLAT_DIST,
            v.center.y + offset.y * FLAT_DIST,
            offset.z * FLAT_DIST,
        );
        cam.up.copy(screenUp);
        cam.lookAt(v.center.x, v.center.y, 0);
        const aspect = (this.container.clientWidth || 1) / (this.container.clientHeight || 1);
        const halfH = v.viewSize / v.zoom / 2;
        const halfW = halfH * aspect;
        cam.left = -halfW;
        cam.right = halfW;
        cam.top = halfH;
        cam.bottom = -halfH;
        cam.updateProjectionMatrix();
        this._needsRender = true;
    }

    /** 平面方位角旋转（左键水平拖拽，无级调节，dy 忽略——俯仰固定真等距）。松手由 _snapFlatAzimuth 吸附 90° 档位 */
    _flatRotate(dx) {
        this._flatView.azimuth += dx * FLAT_ROTATE_SPEED;
        this._updateCamera();
    }

    /** 方位角吸附：吸附到 45° + 90°k 档位（源 camera.ts snap 同式） */
    _snapFlatAzimuth() {
        const v = this._flatView;
        v.azimuth = Math.round((v.azimuth - Math.PI / 4) / (Math.PI / 2)) * (Math.PI / 2) + Math.PI / 4;
        this._updateCamera();
    }

    /** 平面平移（Ctrl+拖拽，抓取语义：内容跟随光标——右拖内容右移、下拖内容下移） */
    _flatPan(dx, dy) {
        const v = this._flatView;
        const worldPerPixel = v.viewSize / (v.zoom * (this.container.clientHeight || 1));
        const {right, screenUp} = this._flatScreenBasis();
        v.center.x += (-right.x * dx + screenUp.x * dy) * worldPerPixel;
        v.center.y += (-right.y * dx + screenUp.y * dy) * worldPerPixel;
        this._updateCamera();
    }

    /**
     * 平面滚轮缩放（指锚：光标下的地面点保持不动，视角移动即靠此实现）；ratio > 1 放大。
     * 锚点 = 光标射线与 z=0 地面的交点（建筑都在地面上，直觉锚点）；若取倾斜视平面
 * 与光标的交点，缩放时视野会朝屏幕上方持续漂移（不跟手）。
     */
    _flatZoomAt(event, ratio) {
        const v = this._flatView;
        const rect = this.renderer.domElement.getBoundingClientRect();
        const ndx = ((event.clientX - rect.left) / rect.width) * 2 - 1;
        const ndy = -((event.clientY - rect.top) / rect.height) * 2 + 1;
        const aspect = (this.container.clientWidth || 1) / (this.container.clientHeight || 1);
        const halfH = v.viewSize / v.zoom / 2;
        const halfW = halfH * aspect;
        const {dir, right, screenUp} = this._flatScreenBasis();
        // 光标在视平面上的点 q（相对 center），再沿视线 dir 投影到地面 z=0 → 锚点 g（相对 center）
        const sx = right.x * ndx * halfW + screenUp.x * ndy * halfH;
        const sy = right.y * ndx * halfW + screenUp.y * ndy * halfH;
        const sz = screenUp.z * ndy * halfH;
        const t = -sz / dir.z; // 射线 q + dir·t 与 z=0 的交点（dir.z < 0 → t ≥ 0）
        const gx = sx + dir.x * t;
        const gy = sy + dir.y * t;
        const nextZoom = Math.min(Math.max(v.zoom * ratio, FLAT_ZOOM_MIN), FLAT_ZOOM_MAX);
        // 缩放后视口收缩 k 倍，锚点相对 center 的地面偏移同样缩小 k 倍：
        // p = center + g = center' + g/k → center' = center + g·(1 − 1/k)
        const k = nextZoom / v.zoom;
        v.center.x += gx * (1 - 1 / k);
        v.center.y += gy * (1 - 1 / k);
        v.zoom = nextZoom;
        this._updateCamera();
    }

    /** 平面双指捏合缩放（无锚点） */
    _flatZoomBy(ratio) {
        const v = this._flatView;
        v.zoom = Math.min(Math.max(v.zoom * ratio, FLAT_ZOOM_MIN), FLAT_ZOOM_MAX);
        this._updateCamera();
    }

    /** 平面视角复位：内容包围盒四角在当前方位角屏幕轴上取投影范围，留 12% 边距 */
    _resetFlatView() {
        const v = this._flatView;
        const box = this._buildingsBox;
        if (!box || box.isEmpty()) {
            v.center = {x: 0, y: 0};
            v.viewSize = 64;
            v.zoom = 1;
            this._updateCamera();
            return;
        }
        v.center = {x: (box.min.x + box.max.x) / 2, y: (box.min.y + box.max.y) / 2};
        const {right, screenUp} = this._flatScreenBasis();
        const corners = [[box.min.x, box.min.y], [box.max.x, box.min.y], [box.min.x, box.max.y], [box.max.x, box.max.y]];
        let minR = Infinity;
        let maxR = -Infinity;
        let minU = Infinity;
        let maxU = -Infinity;
        for (const [x, y] of corners) {
            const r = x * right.x + y * right.y;
            const u = x * screenUp.x + y * screenUp.y;
            minR = Math.min(minR, r);
            maxR = Math.max(maxR, r);
            minU = Math.min(minU, u);
            maxU = Math.max(maxU, u);
        }
        const aspect = (this.container.clientWidth || 1) / (this.container.clientHeight || 1);
        const fit = Math.max(maxU - minU, (maxR - minR) / aspect) * 1.3; // 等距画面留出立体投影高度
        v.viewSize = Math.max(16, fit);
        v.zoom = 1;
        this._updateCamera();
    }

    /** 射线拾取实例建筑 */
    _pick(event) {
        const rect = this.renderer.domElement.getBoundingClientRect();
        const pointer = new THREE.Vector2(
            ((event.clientX - rect.left) / rect.width) * 2 - 1,
            -((event.clientY - rect.top) / rect.height) * 2 + 1,
        );
        const raycaster = new THREE.Raycaster();
        raycaster.setFromCamera(pointer, this.camera);
        const hits = raycaster.intersectObjects(this.meshes, false);
        if (!hits.length || hits[0].instanceId === undefined) {
            this.setSelected(null);
            this.onSelect(null);
            return;
        }
        const mesh = hits[0].object;
        const buildingIndex = mesh.userData.buildingIndices[hits[0].instanceId];
        this.setSelected(buildingIndex);
        this.onSelect({index: buildingIndex, building: this._doc.buildings[buildingIndex]});
    }

    /**
     * 高亮选中建筑（覆盖一个略大的线框盒）；null 取消。
     * @param {number | null} buildingIndex - Document.buildings 下标
     */
    setSelected(buildingIndex) {
        this._needsRender = true; // 高亮变化 → 按需渲染（含取消选中路径）
        if (buildingIndex === null || buildingIndex === undefined || buildingIndex < 0) {
            this.selectedBuildingIndex = -1;
            if (this._highlight) this._highlight.visible = false;
            return;
        }
        if (!this._highlight) {
            const geo = new THREE.BoxGeometry(1, 1, 1);
            this._highlight = new THREE.LineSegments(
                new THREE.EdgesGeometry(geo),
                new THREE.LineBasicMaterial({color: 0xffd166}),
            );
            geo.dispose();
            this._highlight.visible = false;
            this.buildingGroup?.add(this._highlight);
        }
        const building = this._doc?.buildings[buildingIndex];
        const placement = building ? this._placements?.[buildingIndex] : null;
        if (!building || !placement) return;
        this.selectedBuildingIndex = buildingIndex;
        const {position, lat, lon} = placement;
        tmpEuler.set(-lat, lon, -(building.yaw * Math.PI) / 180, 'YXZ');
        tmpQuat.setFromEuler(tmpEuler);
        // 高亮框中心与尺寸：模型建筑用实测包围盒，盒体建筑用外观表
        const modelKey = resolveModelKey(building.itemId, building.modelIndex);
        const entry = modelKey && !isProceduralModel(modelKey) ? this._library?.peek(modelKey) : null;
        let centerOffset;
        let size;
        if (entry?.status === 'ready') {
            size = Math.max(entry.size.x, entry.size.y, entry.size.z) * 1.15 + 0.2;
            centerOffset = entry.center.clone().applyQuaternion(tmpQuat);
        } else {
            const appearance = MODEL_APPEARANCE[building.modelIndex] || FALLBACK_APPEARANCE;
            size = Math.max(appearance.box[0], appearance.box[1], appearance.box[2]) * 1.15 + 0.2;
            centerOffset = new THREE.Vector3(
                appearance.offset[0], appearance.offset[2], appearance.offset[1] + appearance.box[1] / 2,
            ).applyQuaternion(tmpQuat);
        }
        tmpPosition.set(
            position.x + centerOffset.x,
            position.y + centerOffset.y,
            position.z + centerOffset.z,
        );
        tmpMatrix.compose(tmpPosition, tmpQuat, tmpScale.set(size, size, size));
        this._highlight.matrix.copy(tmpMatrix);
        this._highlight.matrixAutoUpdate = false;
        this._highlight.matrixWorldNeedsUpdate = true;
        this._highlight.visible = true;
    }

    /**
     * 加载解码后的文档并重建场景（异步：首次会拉取用到的 GLB 模型）。
     * @param {Document} doc - decodeBlueprint 的结果
     * @param {{onProgress?: (done: number, total: number) => void}} [options]
     * @returns {Promise<{buildingCount: number, areaCount: number, warnings: string[]}>}
     */
    async load(doc, {onProgress, icons} = {}) {
        this._doc = doc;
        this.selectedBuildingIndex = -1;
        this._clearBuildingGroup();
        this.buildingGroup = new THREE.Group();
        this.scene.add(this.buildingGroup);
        this._highlight = null;
        if (!this._library) this._library = new ModelLibrary(this.renderer, MODEL_URLS, MASK_URLS);

        const {origins, warnings} = computeAreaOrigins(doc.areas, doc.primaryAreaIndex);
        this._origins = origins;
        this._flatRowCol = this.projection === 'flat'
            ? flatAreaRowCol(doc.areas, doc.primaryAreaIndex).rowCol
            : null;

        // 四路分桶：传送带（连接流）/ GLB 模型 / 兜底盒体 / 分拣器（真模型双端臂）
        const modelBuckets = new Map();
        const beltBuckets = new Map();
        const boxBuckets = new Map();
        const sorterItems = [];
        const neededKeys = [];
        const positionsById = new Map();
        const placements = new Array(doc.buildings.length);
        for (let i = 0; i < doc.buildings.length; i++) {
            const b = doc.buildings[i];
            const placement = this._placementOf(b);
            placements[i] = placement;
            if (!placement) continue;
            positionsById.set(b.index, placement.position);
            if (buildingKind(b.itemId) === 'sorter') {
                // 双端点：主端 + localOffset2 次端（同一落位规则）
                const end = this._placementOf(b, b.localOffset2);
                const modelKey = resolveModelKey(b.itemId, b.modelIndex);
                sorterItems.push({index: i, p1: placement.position, p2: end.position, modelKey});
                if (modelKey) neededKeys.push(modelKey);
                continue;
            }
            if (buildingKind(b.itemId) === 'belt') {
                if (!beltBuckets.has(b.modelIndex)) beltBuckets.set(b.modelIndex, []);
                beltBuckets.get(b.modelIndex).push({
                    index: i, b, position: placement.position, lat: placement.lat, lon: placement.lon,
                });
                continue;
            }
            const modelKey = resolveModelKey(b.itemId, b.modelIndex);
            if (modelKey && !isProceduralModel(modelKey)) {
                if (!modelBuckets.has(modelKey)) modelBuckets.set(modelKey, []);
                modelBuckets.get(modelKey).push({
                    index: i, position: placement.position, lat: placement.lat, lon: placement.lon, yaw: b.yaw, modelIndex: b.modelIndex,
                });
                neededKeys.push(modelKey);
            } else {
                // 未知类型或无模型兜底：按外观表程序化盒体
                if (!boxBuckets.has(b.modelIndex)) boxBuckets.set(b.modelIndex, []);
                boxBuckets.get(b.modelIndex).push({
                    index: i, position: placement.position, lat: placement.lat, lon: placement.lon, yaw: b.yaw,
                });
            }
        }
        this._placements = placements;
        await this._library.loadMany(neededKeys, onProgress);

        this.meshes = [];
        this.instanceToBuilding = [];
        // 建筑顶高（图标悬挂用）与建筑包围球（自行累积，不依赖 three 的实例包围盒 API）
        this._buildingTops = new Map();
        this._disposeIconLayers();
        this._buildingsBox = new THREE.Box3();
        this._buildBeltNetwork(beltBuckets);
        for (const [key, bucket] of modelBuckets) {
            const entry = this._library.peek(key);
            if (entry?.status === 'ready') this._buildModelMeshes(entry, bucket);
            // 模型缺失/未打包：兜底盒体按原 modelIndex 查外观表（外观表键是数字序号，不是模型键字符串）
            else this._buildBoxMeshes(bucket[0].modelIndex, bucket);
        }
        for (const [modelIndex, bucket] of boxBuckets) {
            this._buildBoxMeshes(modelIndex, bucket);
        }
        if (sorterItems.length) this._buildSorterMeshes(sorterItems);
        if (icons) {
            this._disposeIconLayers();
            const byUrl = new Map();
            let iconTotal = 0;
            for (let i = 0; i < doc.buildings.length; i++) {
                const b = doc.buildings[i];
                const kind = buildingKind(b.itemId);
                if (kind === 'belt' || kind === 'sorter' || !(b.recipeId > 0)) continue;
                const icon = icons.resolve?.(b.recipeId);
                if (!icon?.entry) continue;
                const pos = positionsById.get(b.index);
                if (!pos) continue;
                // 图标中心 = 建筑基点 + "朝上" × (顶高 + 悬浮间距)；平面模式朝上恒为 +Z
                const up = this.projection === 'flat' ? bUp.set(0, 0, 1) : bUp.set(pos.x, pos.y, pos.z).normalize();
                const info = this._buildingTops.get(i) ?? {top: 2, foot: 2};
                const iconSize = Math.max(info.foot * 1.15, 1.5);
                if (!byUrl.has(icon.url)) byUrl.set(icon.url, []);
                byUrl.get(icon.url).push({
                    index: i,
                    center: {
                        x: pos.x + up.x * (info.top + 1.2),
                        y: pos.y + up.y * (info.top + 1.2),
                        z: pos.z + up.z * (info.top + 1.2),
                    },
                    size: iconSize,
                    uv: [
                        icon.entry.x / icon.entry.total_width,
                        1 - (icon.entry.y + icon.entry.height) / icon.entry.total_height,
                        (icon.entry.x + icon.entry.width) / icon.entry.total_width,
                        1 - icon.entry.y / icon.entry.total_height,
                    ],
                });
                iconTotal += 1;
            }
            for (const [url, items] of byUrl) {
                const layer = new IconLayer(this.scene, {url});
                await layer.build(items);
                layer.setVisible(this._iconsVisible);
                this._iconLayers.push(layer);
            }
            if (iconTotal > 0) warnings.push('配方图标 ' + iconTotal + ' 个');
        }
        if (this.projection === 'flat') this._rebuildFlatEnvironment();
        this.resetView();
        return {buildingCount: doc.buildings.length, areaCount: doc.areas.length, warnings};
    }

    /** 模型建筑：entry 的每个部件各建一个 InstancedMesh，实例共享姿态序列 */
    _buildModelMeshes(entry, bucket) {
        const quats = bucket.map((item) => {
            tmpEuler.set(-item.lat, item.lon, -(item.yaw * Math.PI) / 180, 'YXZ');
            return new THREE.Quaternion().setFromEuler(tmpEuler).multiply(MODEL_UP_FIX);
        });
        const buildingIndices = bucket.map((item) => item.index);
        for (const part of entry.parts) {
            const mesh = new THREE.InstancedMesh(part.geometry, part.material, bucket.length);
            for (let k = 0; k < bucket.length; k++) {
                const item = bucket[k];
                tmpPosition.set(item.position.x, item.position.y, item.position.z);
                tmpMatrix.compose(tmpPosition, quats[k], tmpScale.set(1, 1, 1));
                mesh.setMatrixAt(k, tmpMatrix);
                this._buildingsBox.expandByPoint(tmpPosition);
            }
            mesh.instanceMatrix.needsUpdate = true;
            mesh.userData.buildingIndices = buildingIndices;
            mesh.userData.buildingKey = entry.key;
            this.buildingGroup.add(mesh);
            this.meshes.push(mesh);
        }
    }

    /** 程序化盒体：传送带（GLB 为空节点）与无模型兜底，外观表取色取尺寸 */
    _buildBoxMeshes(key, bucket) {
        const appearance = MODEL_APPEARANCE[key] || FALLBACK_APPEARANCE;
        // box=[宽(X), 径向高(Z), 深(Y)] → three BoxGeometry(width=X, height=Y, depth=Z)
        const geometry = new THREE.BoxGeometry(appearance.box[0], appearance.box[2], appearance.box[1]);
        geometry.translate(appearance.offset[0], appearance.offset[2], appearance.offset[1]);
        const color = appearance.color ?? FALLBACK_APPEARANCE.color;
        const material = new THREE.MeshBasicMaterial({color});
        const mesh = new THREE.InstancedMesh(geometry, material, bucket.length);
        const buildingIndices = new Array(bucket.length);
        for (let k = 0; k < bucket.length; k++) {
            const item = bucket[k];
            tmpPosition.set(item.position.x, item.position.y, item.position.z);
            // 姿态 = R_Y(lon)·R_X(-lat)·R_Z(-yaw)（'YXZ' 序），局部 +Z 即天顶
            tmpEuler.set(-item.lat, item.lon, -(item.yaw * Math.PI) / 180, 'YXZ');
            tmpQuat.setFromEuler(tmpEuler);
            tmpMatrix.compose(tmpPosition, tmpQuat, tmpScale);
            mesh.setMatrixAt(k, tmpMatrix);
            buildingIndices[k] = item.index;
            this._buildingsBox.expandByPoint(tmpPosition);
            this._buildingTops.set(item.index, {top: appearance.box[1], foot: Math.max(appearance.box[0], appearance.box[2])});
        }
        mesh.instanceMatrix.needsUpdate = true;
        mesh.userData.buildingIndices = buildingIndices;
        mesh.userData.buildingKey = key;
        this.buildingGroup.add(mesh);
        this.meshes.push(mesh);
    }

    /** 单建筑落位：球面=经纬世界变换；平面=网格展开。offsetOverride 供分拣器次端（localOffset2） */
    _placementOf(building, offsetOverride = null) {
        if (this.projection === 'flat') {
            const rc = this._flatRowCol?.[building.areaIndex];
            if (!rc) return null;
            return {position: flatPosition(rc, offsetOverride ?? building.localOffset), lat: 0, lon: 0};
        }
        const origin = this._origins?.[building.areaIndex];
        if (!origin) return null;
        const wt = buildingWorldTransform(origin, offsetOverride ? {...building, localOffset: offsetOverride} : building);
        return {position: wt.position, lat: wt.lat, lon: wt.lon};
    }

    /**
     * 传送带网络（参考项目 algorithm-viz 同构：GLB 为空节点 → 程序化带体）。
     * 全部带段共用单个 InstancedMesh（全蓝图 1 个 draw call、≈40 顶点/段）：
     * 路径形态编码在实例矩阵 + 斜接端截面里，加载时写一次后 GPU 端静止（动的是 uTime）。
     */
    _buildBeltNetwork(beltBuckets) {
        // 1) 展平全部带节点（index 为 Building.index，供连接图与拾取映射）
        const nodes = [];
        for (const bucket of beltBuckets.values()) {
            for (const item of bucket) {
                nodes.push({
                    index: item.b.index,
                    position: item.position,
                    lat: item.lat,
                    lon: item.lon,
                    yaw: item.b.yaw,
                    outputIndex: item.b.outputObjIdx,
                    docIndex: item.index,
                    modelIndex: item.b.modelIndex,
                });
            }
        }
        if (!nodes.length) return;
        const network = computeBeltNetwork(nodes, {flatUp: this.projection === 'flat'});

        // 2) 单实例网格：模板 = 三段式单位盒（入口接头/等宽直段/出口接头，接头不拉伸整条履带）
        const tierByIndex = {35: 0, 36: 1, 37: 2};
        const material = new THREE.ShaderMaterial({
            uniforms: {
                uTime: {value: 0},
                uFlow: {value: 1.1},
                uBelt: {value: new THREE.Color('#1a2336')},
                uSteel: {value: new THREE.Color('#8b97ab')},
                uTiers: {value: [35, 36, 37].map((mi) => new THREE.Color(MODEL_APPEARANCE[mi].color))},
            },
            vertexShader: BELT_VERTEX,
            fragmentShader: BELT_FRAGMENT,
        });
        this._beltFlowMaterials.push(material);

        const template = new THREE.BoxGeometry(1, 1, 1, 3, 1, 1);
        template.translate(0, 0.5, 0); // y∈[0,1]：片元按 vLocal.y 判顶面
        const mesh = new THREE.InstancedMesh(template, material, nodes.length);
        const count = nodes.length;
        const flows2 = new Float32Array(count * 2);
        const startSides = new Float32Array(count * 3);
        const startUps = new Float32Array(count * 3);
        const endSides = new Float32Array(count * 3);
        const endUps = new Float32Array(count * 3);
        const colors = new Float32Array(count);
        const buildingIndices = new Array(count);
        const xAxis = new THREE.Vector3();
        const yAxis = new THREE.Vector3();
        const zAxis = new THREE.Vector3();
        for (let k = 0; k < count; k++) {
            const node = nodes[k];
            const shape = network.shapes.get(node.index);
            const flow = network.flows.get(node.index) ?? {phase: 0, frequency: BELT_FLOW_FREQUENCY};
            // 实例矩阵：X 列 = end-start（流向×段长）、Y 列 = up×带厚、Z 列 = side×带宽，平移 = 中点
            xAxis.set(shape.end.x - shape.start.x, shape.end.y - shape.start.y, shape.end.z - shape.start.z);
            yAxis.set(shape.up.x, shape.up.y, shape.up.z).multiplyScalar(BELT_THICKNESS);
            zAxis.set(shape.side.x, shape.side.y, shape.side.z).multiplyScalar(BELT_WIDTH);
            tmpMatrix.makeBasis(xAxis, yAxis, zAxis);
            tmpPosition.set(
                (shape.start.x + shape.end.x) / 2,
                (shape.start.y + shape.end.y) / 2,
                (shape.start.z + shape.end.z) / 2,
            );
            tmpMatrix.setPosition(tmpPosition);
            mesh.setMatrixAt(k, tmpMatrix);
            flows2[k * 2] = flow.phase - shape.head * flow.frequency;
            flows2[k * 2 + 1] = (network.span(node.index) + shape.head) * flow.frequency;
            startSides.set([shape.startSide.x, shape.startSide.y, shape.startSide.z], k * 3);
            startUps.set([shape.startUp.x, shape.startUp.y, shape.startUp.z], k * 3);
            endSides.set([shape.endSide.x, shape.endSide.y, shape.endSide.z], k * 3);
            endUps.set([shape.endUp.x, shape.endUp.y, shape.endUp.z], k * 3);
            colors[k] = tierByIndex[node.modelIndex] ?? 0;
            buildingIndices[k] = node.docIndex;
            tmpPosition.set(node.position.x, node.position.y, node.position.z);
            this._buildingsBox.expandByPoint(tmpPosition);
        }
        mesh.geometry.setAttribute('aFlow', new THREE.InstancedBufferAttribute(flows2, 2));
        mesh.geometry.setAttribute('aStartSide', new THREE.InstancedBufferAttribute(startSides, 3));
        mesh.geometry.setAttribute('aStartUp', new THREE.InstancedBufferAttribute(startUps, 3));
        mesh.geometry.setAttribute('aEndSide', new THREE.InstancedBufferAttribute(endSides, 3));
        mesh.geometry.setAttribute('aEndUp', new THREE.InstancedBufferAttribute(endUps, 3));
        mesh.geometry.setAttribute('aColor', new THREE.InstancedBufferAttribute(colors, 1));
        mesh.instanceMatrix.needsUpdate = true;
        mesh.frustumCulled = false;
        mesh.userData.buildingIndices = buildingIndices;
        mesh.userData.buildingKey = 'belt';
        this.buildingGroup.add(mesh);
        this.meshes.push(mesh);
    }

    /**
     * 分拣器：正交基直接对准双端（模型前向沿臂向、上方向沿径向），自然尺寸不拉伸——
     * 蓝图常见跨度（1~2 格）与模型自然臂长（≈2.06）相当，拉伸只会造成形变。
     * 模型缺失退化为拉伸盒臂。
     */
    _buildSorterMeshes(items) {
        const byKey = new Map();
        for (const item of items) {
            const key = item.modelKey && this._library.peek(item.modelKey)?.status === 'ready'
                ? item.modelKey : `box:${item.modelIndex}`;
            if (!byKey.has(key)) byKey.set(key, []);
            byKey.get(key).push(item);
        }
        for (const [key, bucket] of byKey) {
            const buildingIndices = new Array(bucket.length);
            const entry = key.startsWith('box:') ? null : this._library.peek(key);
            const matrices = bucket.map((item) => sorterArmMatrix(item, this.projection === 'flat'));
            if (key.startsWith('box:')) {
                const appearance = MODEL_APPEARANCE[Number(key.slice(4))] || FALLBACK_APPEARANCE;
                const geometry = new THREE.BoxGeometry(0.5, 0.7, 1);
                const material = new THREE.MeshBasicMaterial({color: appearance.color ?? FALLBACK_APPEARANCE.color});
                const mesh = new THREE.InstancedMesh(geometry, material, bucket.length);
                for (let k = 0; k < bucket.length; k++) {
                    mesh.setMatrixAt(k, matrices[k]);
                    buildingIndices[k] = bucket[k].index;
                }
                mesh.instanceMatrix.needsUpdate = true;
                mesh.userData.buildingIndices = buildingIndices;
                this.buildingGroup.add(mesh);
                this.meshes.push(mesh);
                continue;
            }
            for (const part of entry.parts) {
                const mesh = new THREE.InstancedMesh(part.geometry, part.material, bucket.length);
                for (let k = 0; k < bucket.length; k++) {
                    mesh.setMatrixAt(k, matrices[k]);
                    buildingIndices[k] = bucket[k].index;
                }
                mesh.instanceMatrix.needsUpdate = true;
                mesh.userData.buildingIndices = buildingIndices;
                this.buildingGroup.add(mesh);
                this.meshes.push(mesh);
            }
        }
    }

    /** 释放全部图标层 */
    _disposeIconLayers() {
        for (const layer of this._iconLayers) layer.dispose();
        this._iconLayers = [];
    }

    /** 显示/隐藏建筑配方图标 */
    setIconsVisible(visible) {
        this._iconsVisible = visible;
        for (const layer of this._iconLayers) layer.setVisible(visible);
        this._needsRender = true;
    }

    /** 视角复位：球面=中心对准建筑群包围球中心；平面=取景内容包围盒 */
    resetView() {
        if (this.projection === 'flat') return this._resetFlatView();
        const box = this._buildingsBox || new THREE.Box3();
        let lat = 0.3;
        let lon = 0.6;
        let dist = 500;
        if (!box.isEmpty()) {
            const sphere = new THREE.Sphere();
            box.getBoundingSphere(sphere);
            const center = sphere.center;
            const len = center.length();
            if (len > 1) {
                lat = Math.asin(Math.max(-1, Math.min(1, center.y / len)));
                lon = Math.atan2(center.x, center.z);
            }
            // 直视俯仰视角下刚好容下包围球：dist ≈ radius / tan(fov/2)，留 15% 边距
            dist = Math.max((sphere.radius / Math.tan((this.camera.fov * Math.PI) / 360)) * 1.15, 15);
        }
        this._view = {lat, lon, dist: Math.min(dist, 2400), pitch: 90, heading: 0};
        this._updateCamera();
    }

    _applySize() {
        const width = this.container.clientWidth || 1;
        const height = this.container.clientHeight || 1;
        this.renderer.setSize(width, height, false);
        this._needsRender = true;
        if (this.projection === 'flat') {
            this._updateFlatCamera(); // 正交视口宽高比在 _updateFlatCamera 内处理
            return;
        }
        this.camera.aspect = width / height;
        this.camera.updateProjectionMatrix();
    }

    _renderLoop() {
        if (this.disposed) return;
        this._frameId = requestAnimationFrame(this._renderLoop);
        if (this._contextLost) return;
        const now = performance.now();
        const dt = Math.min((now - (this._lastFrame || now)) / 1000, 0.1); // 上限防切后台后大跳
        this._lastFrame = now;
        // 动态传送带：动画开时推进累计钟并请求重绘（GPU 相位动画，零每帧 CPU 几何计算）
        if (this._beltAnimation) {
            this._beltTime += dt;
            for (const m of this._beltFlowMaterials) m.uniforms.uTime.value = this._beltTime;
            this._needsRender = true;
        }
        if (!this._needsRender || now - this._lastRender < 33) return;
        this._lastRender = now;
        this._needsRender = false;
        this.renderer.render(this.scene, this.camera);
    }

    /**
     * 传送带动画开关（配合按需渲染）：关闭时 uTime 冻结在当前相位（箭头静止而非消失），
     * 相机静止时整个场景零渲染；开启后从冻结相位继续滚动（累计钟不跳相）。
     * @param {boolean} enabled
     */
    setBeltAnimation(enabled) {
        const next = !!enabled;
        if (this._beltAnimation === next) return;
        this._beltAnimation = next;
        this._needsRender = true; // 状态切换立即重绘一帧
    }

    _clearBuildingGroup() {
        if (this._highlight) {
            this._highlight.geometry.dispose();
            this._highlight.material.dispose();
            this._highlight = null;
        }
        if (!this.buildingGroup) return;
        for (const mesh of this.meshes) {
            mesh.geometry.dispose();
            mesh.material.dispose();
        }
        this.scene.remove(this.buildingGroup);
        this.buildingGroup = null;
        this.meshes = [];
        this.instanceToBuilding = [];
    }

    /** 释放全部 GPU 资源并移除画布（实例不可复用，需重新创建） */
    dispose() {
        this.disposed = true;
        cancelAnimationFrame(this._frameId);
        this.resizeObserver.disconnect();
        this._clearBuildingGroup();
        // 平面环境底座资源释放
        if (this._flatEnvGroup) {
            for (const child of [...this._flatEnvGroup.children]) {
                child.geometry?.dispose();
                child.material?.dispose();
            }
            this._flatEnvGroup.clear();
        }
        this._beltFlowMaterials = [];
        this._iconLayers = [];
        this._library?.dispose();
        this._library = null;
        this.renderer.dispose();
        // 库内重复 load 会保留已上传纹理，唯有强制丢弃上下文才彻底释放（参考实现同教训）
        const lose = this.renderer.domElement.getContext('webgl2') || this.renderer.domElement.getContext('webgl');
        lose?.getExtension('WEBGL_lose_context')?.loseContext();
        this.renderer.domElement.remove();
    }
}
