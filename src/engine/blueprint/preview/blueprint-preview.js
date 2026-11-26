/**
 * 蓝图 3D 预览器（Three.js）：蓝图串/文档 → 行星球面场景。
 *
 * 职责：挂载容器、按 modelIndex 实例化渲染建筑（每类一个 draw call）、
 * 传送带按连接网络程序化带体（belt-network.js，单个 InstancedMesh）、
 * 分拣器按双端点拉伸、点选拾取、视角复位、资源释放与 WebGL 上下文丢失恢复。
 * 边界：只吃解码后的 Document（编解码层解耦）；简化外观，不做货物动画；
 * 预览落位是"建议纬带"语义，不代表游戏粘贴校验（见 docs/蓝图生成与布局.md §8）。
 */

import * as THREE from 'three';
import {
    computeAreaOrigins, buildingWorldTransform, flatAreaRowCol, flatPosition, FLAT_GRID_SPACING,
    nativeBands, LATITUDE_STEP,
} from './surface-mapping.js';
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
uniform vec3 uBelt;
uniform vec3 uSteel;
varying vec3 vLocal;
varying vec3 vTier;
varying float vFlow;
void main() {
  // 带面按局部朝向判定（单位盒 y∈[0,1]，顶面恰在 1）：垂直升降段的顶面朝向侧面，箭头跟着贴在这一面
  float top = step(0.99, vLocal.y);
  float across = abs(vLocal.z) * 2.0;
  // 静态箭头：尖端在带中线、两翼向后张开，位置由链相位（vFlow）锚定——流向可读，无时间项
  float c = fract(vFlow + across * 0.42);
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
/** 回放动画速度倍率（0.25~8） */
function clampBuildAnimSpeed(value) {
    const speed = Number(value);
    if (!Number.isFinite(speed) || speed <= 0) return 1;
    return Math.min(8, Math.max(0.25, speed));
}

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
     * @param {{onError?: (err: Error) => void,
     *          projection?: 'sphere' | 'flat'}} [options]
     *          projection：球面（默认，贴地跟随相机）/ 平面（等距 2.5D 正交，无曲面信息）
     */
    constructor(container, options = {}) {
        this.container = container;
        this.onError = options.onError || (() => {});
        this.projection = options.projection === 'flat' ? 'flat' : 'sphere';
        this.buildingGroup = null;
        this.meshes = [];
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

        // 左上角交互提示（DOM 覆盖层，pointer-events 关闭不影响拾取，随视角模式切换内容）
        this._hintEl = document.createElement('div');
        this._hintEl.style.cssText = [
            'position:absolute', 'top:10px', 'left:10px', 'padding:7px 10px',
            'background:rgba(11,14,20,0.72)', 'border:1px solid rgba(63,79,102,0.55)', 'border-radius:6px',
            'color:#cfd8e3', 'font:11px/1.9 system-ui,sans-serif', 'white-space:nowrap',
            'pointer-events:none', 'user-select:none',
        ].join(';');
        this._hintEl.innerHTML = this._hintContent();
        container.appendChild(this._hintEl);

        // 贴地跟随视角：相机始终悬停在目标点正上方、视线沿径向垂直球面（与球面相切），
        // 拖拽平移 = 在球面上移动中心点，滚轮/捏合 = 改变悬停高度（平面模式用 _flatView）
        this._view = {lat: 0.3, lon: 0.6, dist: 600, pitch: 90, heading: 0};
        this._iconLayers = [];
        this._iconsVisible = true;
        this._issueGroup = new THREE.Group();
        this._issueGroup.renderOrder = 20;
        this.scene.add(this._issueGroup);
        this._issueMarkers = [];
        this._issueTextures = new Map();
        this._issueMaterials = new Map();
        this._positionsById = null;
        this._beltNodes = [];
        this._beltMesh = null;
        this._beltItemMap = new Map();
        this._beltTipEl = document.createElement('div');
        this._beltTipEl.style.cssText = [
            'position:absolute', 'display:none', 'z-index:8', 'pointer-events:none',
            'padding:6px 9px', 'border-radius:6px', 'background:rgba(11,14,20,0.92)',
            'border:1px solid rgba(63,79,102,0.7)', 'color:#e7eef8',
            'font:12px/1.6 system-ui,sans-serif', 'white-space:nowrap',
        ].join(';');
        container.appendChild(this._beltTipEl);
        this._beltTipTimer = null;
        // 按需渲染：只在内容变化时真正 render（相机拖拽期间受 30fps 节流）；
        // 传送带为静态渲染（箭头图案按链相位锚定、无时间项），相机静止即零渲染
        this._needsRender = true;
        this._lastRender = 0;
        this._pointers = new Map();
        this._pinchDist = null;
        this._clickCandidate = null;

        this._gridVisible = true;
        this._gridGroup = null;
        this._buildEnvironment();
        this._bindEvents();
        this._updateCamera();

        this.resizeObserver = new ResizeObserver(() => this._applySize());
        this.resizeObserver.observe(container);
        this._applySize();

        this._renderLoop = this._renderLoop.bind(this);
        this._frameId = requestAnimationFrame(this._renderLoop);
    }

    /** 左上角交互提示内容（按视角模式；压成一行，避免遮住预览） */
    _hintContent() {
        const line = (parts) => `<div>${parts
            .map(([key, text]) => `<b style="color:#8fb8dd">${key}</b>&ensp;${text}`)
            .join('&emsp;·&emsp;')}</div>`;
        if (this.projection === 'flat') {
            return line([
                ['左键拖', '旋转'],
                ['Ctrl / 中键拖', '平移'],
                ['滚轮', '缩放'],
                ['双击', '复位'],
            ]);
        }
        return line([
            ['左键拖', '平移'],
            ['Alt 拖', '俯仰'],
            ['Ctrl / 中键拖', '旋转'],
            ['滚轮', '缩放'],
            ['双击', '复位'],
        ]);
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
        this._buildSphereGrid();
    }

    /** 球面真实格点：按原生 1000 纬行 + 各纬带经度分段画经纬网。 */
    _buildSphereGrid() {
        const radius = PLANET_RADIUS + 0.24;
        const minor = [];
        const major = [];
        const point = (lat, lon) => {
            const cos = Math.cos(lat);
            return [
                radius * cos * Math.sin(lon),
                radius * Math.sin(lat),
                radius * cos * Math.cos(lon),
            ];
        };
        const push = (a, b, isMajor) => {
            (isMajor ? major : minor).push(...a, ...b);
        };
        // 纬线：每 1 格一条；每 5 格加亮。
        for (let row = -250; row <= 250; row += 1) {
            const lat = row * LATITUDE_STEP;
            const isMajor = Math.abs(row) % 5 === 0;
            let previous = point(lat, 0);
            for (let i = 1; i <= 96; i += 1) {
                const current = point(lat, (i / 96) * Math.PI * 2);
                push(previous, current, isMajor);
                previous = current;
            }
        }
        // 经线：每个原生纬带按该带经度分段数画，跨纬带不连成假经线。
        for (const band of nativeBands()) {
            const columns = band.seg * 5;
            const lowLat = band.low * LATITUDE_STEP;
            const highLat = band.high * LATITUDE_STEP;
            const steps = Math.max(2, Math.ceil(band.height / 8));
            for (let col = 0; col < columns; col += 1) {
                const lon = (col / columns) * Math.PI * 2;
                const isMajor = col % 5 === 0;
                let previous = point(lowLat, lon);
                for (let i = 1; i <= steps; i += 1) {
                    const current = point(lowLat + (highLat - lowLat) * (i / steps), lon);
                    push(previous, current, isMajor);
                    previous = current;
                }
            }
        }
        this._gridGroup = new THREE.Group();
        this._gridGroup.renderOrder = 1;
        const addLines = (positions, color, opacity) => {
            if (!positions.length) return;
            const geometry = new THREE.BufferGeometry();
            geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
            this._gridGroup.add(new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({
                color, transparent: true, opacity, depthWrite: false,
            })));
        };
        addLines(minor, 0x314a66, 0.13);
        addLines(major, 0x5b82aa, 0.32);
        this._gridGroup.visible = this._gridVisible;
        this.scene.add(this._gridGroup);
    }

    setGridVisible(visible) {
        this._gridVisible = Boolean(visible);
        if (this._gridGroup) this._gridGroup.visible = this._gridVisible;
        this._needsRender = true;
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
        // 中键拖 = 视角操作（见 _resolveDragGesture），拦截浏览器中键自动滚动
        canvas.addEventListener('mousedown', (e) => {
            if (e.button === 1) e.preventDefault();
        });
        // 拖动语义见 _resolveDragGesture；拖动与单击区分：位移超过阈值不视为点选（参考实现同思路）
        canvas.addEventListener('pointerdown', (e) => {
            try { canvas.setPointerCapture(e.pointerId); } catch { /* 合成事件的 pointerId 未激活，忽略 */ }
            this._pointers.set(e.pointerId, {x: e.clientX, y: e.clientY});
            this._clickCandidate = e.button === 0 && this._pointers.size === 1
                ? {x: e.clientX, y: e.clientY, time: performance.now(), moved: false}
                : null;
            if (this._pointers.size === 1) {
                this._dragGesture = this._resolveDragGesture(e);
            } else {
                this._dragGesture = null; // 进入双指捏合
                this._pinchDist = null;
            }
        });
        canvas.addEventListener('pointermove', (e) => {
            const prev = this._pointers.get(e.pointerId);
            if (!prev) return;
            const dx = e.clientX - prev.x;
            const dy = e.clientY - prev.y;
            this._pointers.set(e.pointerId, {x: e.clientX, y: e.clientY});
            if (this._clickCandidate &&
                Math.hypot(e.clientX - this._clickCandidate.x, e.clientY - this._clickCandidate.y) > 4) {
                this._clickCandidate.moved = true;
            }
            if (this._pointers.size === 1 && this._dragGesture) {
                // 手势语义按下时已锁定（_dragGesture），中途按键变化不切换动作
                switch (this._dragGesture) {
                    case 'flatPan': this._flatPan(dx, dy); break;
                    case 'flatRotate': this._flatRotating = true; this._flatRotate(dx); break;
                    case 'pitch': this._adjustPitch(dy); break;
                    case 'heading': this._adjustHeading(dx); break;
                    case 'pan': this._pan(dx, dy); break;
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
            this._dragGesture = null;
        };
        canvas.addEventListener('pointerup', (e) => {
            const click = this._clickCandidate;
            this._clickCandidate = null;
            releasePointer(e);
            if (this._flatRotating) {
                this._flatRotating = false;
                this._snapFlatAzimuth();
            }
            if (click && !click.moved && performance.now() - click.time < 600) {
                this._handleBeltClick(e);
            }
        });
        canvas.addEventListener('pointercancel', (e) => {
            this._clickCandidate = null;
            releasePointer(e);
        });
        canvas.addEventListener('wheel', (e) => {
            e.preventDefault();
            if (this.projection === 'flat') this._flatZoomAt(e, Math.exp(-e.deltaY * 0.0015));
            else this._zoomBy(Math.exp(e.deltaY * 0.0012));
        }, {passive: false});
        canvas.addEventListener('dblclick', () => this.resetView()); // 双击复位取景（球面/平面通用）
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

    /**
     * 拖拽手势语义：在按下瞬间一次性确定，整段拖拽保持不变（中途改按键不切换动作，
     * 消除"同一拖拽忽而旋转忽而俯仰"）。中键等效 Ctrl。
     * 球面：左键=球面平移，Alt=俯仰，Ctrl/中键=绕目标旋转；平面：左键=旋转（松手吸附），Ctrl/中键=平移。
     */
    _resolveDragGesture(e) {
        const middle = e.button === 1;
        if (this.projection === 'flat') {
            if (e.ctrlKey || middle) return 'flatPan';
            if (e.button === 0) return 'flatRotate';
            return null;
        }
        if (e.altKey) return 'pitch';
        if (e.ctrlKey || middle) return 'heading';
        if (e.button === 0) return 'pan';
        return null;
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

    /** Alt+拖拽：俯仰角微调（90°=垂直俯视，3°≈贴地掠射）；上拖抬高（中键等效 Ctrl=旋转，不进此分支） */
    _adjustPitch(dy) {
        const v = this._view;
        v.pitch = Math.min(90, Math.max(3, v.pitch - dy * 0.15));
        this._updateCamera();
    }

    /** Ctrl/中键+拖拽：旋转角（绕目标点径向的屏幕朝向），任意俯仰角下生效 */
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

    /**
     * 加载解码后的文档并重建场景（异步：首次会拉取用到的 GLB 模型）。
     * @param {Document} doc - decodeBlueprint 的结果
     * @param {{onProgress?: (done: number, total: number) => void}} [options]
     * @returns {Promise<{buildingCount: number, areaCount: number, warnings: string[]}>}
     */
    async load(doc, {onProgress, icons} = {}) {
        this.stopBuildSequence();
        this._doc = doc;
        this._icons = icons;
        this._clearBuildingGroup();
        this._beltNodes = [];
        this._beltMesh = null;
        this._hideBeltTip();
        this.buildingGroup = new THREE.Group();
        this.scene.add(this.buildingGroup);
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
        this._positionsById = positionsById;
        for (let i = 0; i < doc.buildings.length; i++) {
            const b = doc.buildings[i];
            const placement = this._placementOf(b);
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
            }
            for (const [url, items] of byUrl) {
                const layer = new IconLayer(this.scene, {url});
                await layer.build(items);
                layer.setVisible(this._iconsVisible);
                this._iconLayers.push(layer);
            }
        }
        if (this.projection === 'flat') this._rebuildFlatEnvironment();
        this.setIssueMarkers(this._issueMarkers);
        this.resetView();
        return {buildingCount: doc.buildings.length, areaCount: doc.areas.length, warnings};
    }

    /** 模型建筑：entry 的每个部件各建一个 InstancedMesh，实例共享姿态序列 */
    _buildModelMeshes(entry, bucket) {
        const quats = bucket.map((item) => {
            tmpEuler.set(-item.lat, item.lon, -(item.yaw * Math.PI) / 180, 'YXZ');
            return new THREE.Quaternion().setFromEuler(tmpEuler).multiply(MODEL_UP_FIX);
        });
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
            mesh.userData.buildingKey = entry.key;
            mesh.userData.buildingIndexes = bucket.map((item) => item.index);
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
        for (let k = 0; k < bucket.length; k++) {
            const item = bucket[k];
            tmpPosition.set(item.position.x, item.position.y, item.position.z);
            // 姿态 = R_Y(lon)·R_X(-lat)·R_Z(-yaw)（'YXZ' 序），局部 +Z 即天顶
            tmpEuler.set(-item.lat, item.lon, -(item.yaw * Math.PI) / 180, 'YXZ');
            tmpQuat.setFromEuler(tmpEuler);
            tmpMatrix.compose(tmpPosition, tmpQuat, tmpScale);
            mesh.setMatrixAt(k, tmpMatrix);
            this._buildingsBox.expandByPoint(tmpPosition);
            this._buildingTops.set(item.index, {top: appearance.box[1], foot: Math.max(appearance.box[0], appearance.box[2])});
        }
        mesh.instanceMatrix.needsUpdate = true;
        mesh.userData.buildingKey = key;
        mesh.userData.buildingIndexes = bucket.map((item) => item.index);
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
     * 路径形态与箭头图案编码在实例矩阵/斜接端截面/链相位里，加载时写一次后 GPU 端完全静止。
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
                    modelIndex: item.b.modelIndex,
                });
            }
        }
        this._beltNodes = nodes;
        if (!nodes.length) return;
        const network = computeBeltNetwork(nodes, {flatUp: this.projection === 'flat'});

        // 2) 单实例网格：模板 = 三段式单位盒（入口接头/等宽直段/出口接头，接头不拉伸整条履带）
        const tierByIndex = {35: 0, 36: 1, 37: 2};
        const material = new THREE.ShaderMaterial({
            uniforms: {
                uBelt: {value: new THREE.Color('#1a2336')},
                uSteel: {value: new THREE.Color('#8b97ab')},
                uTiers: {value: [35, 36, 37].map((mi) => new THREE.Color(MODEL_APPEARANCE[mi].color))},
            },
            vertexShader: BELT_VERTEX,
            fragmentShader: BELT_FRAGMENT,
        });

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
        mesh.userData.buildingKey = 'belt';
        mesh.userData.buildingIndexes = nodes.map((node) => node.index);
        this.buildingGroup.add(mesh);
        this.meshes.push(mesh);
        this._beltMesh = mesh;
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
            const entry = key.startsWith('box:') ? null : this._library.peek(key);
            const matrices = bucket.map((item) => sorterArmMatrix(item, this.projection === 'flat'));
            if (key.startsWith('box:')) {
                const appearance = MODEL_APPEARANCE[Number(key.slice(4))] || FALLBACK_APPEARANCE;
                const geometry = new THREE.BoxGeometry(0.5, 0.7, 1);
                const material = new THREE.MeshBasicMaterial({color: appearance.color ?? FALLBACK_APPEARANCE.color});
                const mesh = new THREE.InstancedMesh(geometry, material, bucket.length);
                for (let k = 0; k < bucket.length; k++) {
                    mesh.setMatrixAt(k, matrices[k]);
                }
                mesh.instanceMatrix.needsUpdate = true;
                mesh.userData.buildingIndexes = bucket.map((item) => item.index);
                this.buildingGroup.add(mesh);
                this.meshes.push(mesh);
                continue;
            }
            for (const part of entry.parts) {
                const mesh = new THREE.InstancedMesh(part.geometry, part.material, bucket.length);
                for (let k = 0; k < bucket.length; k++) {
                    mesh.setMatrixAt(k, matrices[k]);
                }
                mesh.instanceMatrix.needsUpdate = true;
                mesh.userData.buildingIndexes = bucket.map((item) => item.index);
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

    /**
     * 分析结果覆盖标记：在对应建筑上方显示红/黄提示图标。
     * @param {{index: number, severity: 'warning'|'hint'}[]} markers
     */
    setIssueMarkers(markers) {
        this._issueMarkers = Array.isArray(markers) ? markers : [];
        this._clearIssueMarkers();
        if (!this._positionsById || this._issueMarkers.length === 0) {
            this._needsRender = true;
            return;
        }
        for (const marker of this._issueMarkers) {
            const raw = this._positionsById.get(marker.index);
            if (!raw) continue;
            const position = new THREE.Vector3(raw.x, raw.y, raw.z);
            const up = this.projection === 'flat'
                ? new THREE.Vector3(0, 0, 1)
                : position.clone().normalize();
            const center = position.clone().addScaledVector(up, 5);
            const severity = marker.severity === 'warning' ? 'warning' : 'hint';
            const sprite = new THREE.Sprite(this._issueMaterial(severity));
            sprite.position.copy(center);
            sprite.scale.set(3.2, 3.2, 1);
            sprite.renderOrder = 30;
            this._issueGroup.add(sprite);
        }
        this._needsRender = true;
    }

    _clearIssueMarkers() {
        if (!this._issueGroup) return;
        for (const child of [...this._issueGroup.children]) {
            this._issueGroup.remove(child);
        }
    }

    _issueMaterial(severity) {
        if (this._issueMaterials.has(severity)) return this._issueMaterials.get(severity);
        const texture = this._issueTexture(severity);
        const material = new THREE.SpriteMaterial({
            map: texture,
            transparent: true,
            depthTest: false,
            depthWrite: false,
        });
        this._issueMaterials.set(severity, material);
        return material;
    }

    _issueTexture(severity) {
        if (this._issueTextures.has(severity)) return this._issueTextures.get(severity);
        // 游戏原生 entity sign 图标：sign-state-2 = 红三角闪电（无电），
        // sign-state-3 = 黄闪电（低电/提示）。资源已从 DSPGAME_Data 提取到 public/ui。
        const file = severity === 'warning' ? 'power-warning.png' : 'power-hint.png';
        const url = `${import.meta.env.BASE_URL}ui/${file}`;
        const texture = new THREE.TextureLoader().load(url, () => {
            this._needsRender = true;
        });
        texture.colorSpace = THREE.SRGBColorSpace;
        texture.minFilter = THREE.LinearFilter;
        texture.magFilter = THREE.LinearFilter;
        texture.generateMipmaps = false;
        this._issueTextures.set(severity, texture);
        return texture;
    }

    /** 由分析报告注入 belt index → itemId，供点击提示使用。 */
    setBeltItemMap(entries) {
        this._beltItemMap = entries instanceof Map ? new Map(entries) : new Map(entries || []);
        this._needsRender = true;
    }

    _showBeltTip(clientX, clientY, node, itemId) {
        const rect = this.container.getBoundingClientRect();
        const name = itemId ? (this._icons?.itemName?.(itemId) || `#${itemId}`) : '未标记/未知';
        const level = node.modelIndex === 35 ? 'Mk.I' : node.modelIndex === 36 ? 'Mk.II'
            : node.modelIndex === 37 ? 'Mk.III' : '传送带';
        this._beltTipEl.textContent = `传送带 #${node.index} · ${level} · 物品：${name}`;
        this._beltTipEl.style.display = 'block';
        const x = Math.max(8, Math.min(rect.width - 220, clientX - rect.left + 12));
        const y = Math.max(8, Math.min(rect.height - 44, clientY - rect.top + 12));
        this._beltTipEl.style.left = `${x}px`;
        this._beltTipEl.style.top = `${y}px`;
        clearTimeout(this._beltTipTimer);
        this._beltTipTimer = setTimeout(() => this._hideBeltTip(), 4000);
    }

    _hideBeltTip() {
        if (!this._beltTipEl) return;
        this._beltTipEl.style.display = 'none';
    }

    _handleBeltClick(event) {
        if (!this._beltMesh) {
            this._hideBeltTip();
            return;
        }
        const rect = this.renderer.domElement.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right ||
            event.clientY < rect.top || event.clientY > rect.bottom) {
            this._hideBeltTip();
            return;
        }
        if (!this._raycaster) this._raycaster = new THREE.Raycaster();
        const ndc = new THREE.Vector2(
            ((event.clientX - rect.left) / rect.width) * 2 - 1,
            -((event.clientY - rect.top) / rect.height) * 2 + 1,
        );
        this._raycaster.setFromCamera(ndc, this.camera);
        const hits = this._raycaster.intersectObject(this._beltMesh, false);
        const hit = hits.find((entry) => Number.isInteger(entry.instanceId));
        if (!hit) {
            this._hideBeltTip();
            return;
        }
        const node = this._beltNodes[hit.instanceId];
        if (!node) {
            this._hideBeltTip();
            return;
        }
        this._showBeltTip(event.clientX, event.clientY, node, this._beltItemMap.get(node.index) || 0);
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

    // -----------------------------------------------------------------------
    // 生成过程回放动画（参考 dspbox algorithm-viz：逐建筑落位 + 带链生长观感）
    // -----------------------------------------------------------------------

    /**
     * 播放生成过程动画：按施工序列逐实例揭示 + 落下回弹。
     * @param {{steps: Array, chapters: Array}} sequence buildBuildSequence 结果
     * @param {{speed?: number, onChapter?: (title: string) => void, onDone?: () => void}} [options]
     * @returns {boolean} 是否开始播放
     */
    playBuildSequence(sequence, options = {}) {
        if (!sequence?.steps?.length || !this.meshes?.length) return false;
        this.stopBuildSequence();
        const rank = new Map();
        sequence.steps.forEach((step, stepIndex) => rank.set(step.index, stepIndex));
        const lastRank = sequence.steps.length;

        const animated = [];
        for (const mesh of this.meshes) {
            const indexes = mesh.userData.buildingIndexes;
            if (!Array.isArray(indexes) || !indexes.length) continue;
            const order = indexes.map((index, slot) => ({
                slot,
                rank: rank.has(index) ? rank.get(index) : lastRank,
            }));
            order.sort((a, b) => a.rank - b.rank || a.slot - b.slot);
            this._reorderInstances(mesh, order.map((entry) => entry.slot));
            if (mesh === this._beltMesh) {
                // 带拾取映射与实例顺序保持一致
                this._beltNodes = order.map((entry) => this._beltNodes[entry.slot]);
            }
            animated.push({
                mesh,
                ranks: order.map((entry) => entry.rank),
                pointer: 0,
                falling: [],
                dropHeight: mesh === this._beltMesh ? 0.55 : 1.1,
            });
            mesh.count = 0;
        }
        if (!animated.length) return false;

        const iconsWereVisible = this._iconsVisible;
        for (const layer of this._iconLayers) layer.setVisible(false);
        this._buildAnim = {
            animated,
            revealed: 0,
            total: sequence.steps.length,
            speed: clampBuildAnimSpeed(options.speed),
            paused: false,
            chapters: sequence.chapters || [],
            chapterEl: this._ensureChapterEl(),
            lastTs: performance.now(),
            onChapter: options.onChapter || null,
            onDone: options.onDone || null,
            iconsWereVisible,
        };
        if (this._buildAnim.chapterEl) this._buildAnim.chapterEl.style.opacity = '0';
        this._needsRender = true;
        return true;
    }

    /** 停止回放并恢复完整显示（不留残缺场景） */
    stopBuildSequence() {
        const anim = this._buildAnim;
        if (!anim) return;
        this._buildAnim = null;
        for (const entry of anim.animated) {
            for (const drop of entry.falling) {
                tmpMatrix.fromArray(drop.base);
                entry.mesh.setMatrixAt(drop.slot, tmpMatrix);
            }
            entry.falling.length = 0;
            entry.mesh.instanceMatrix.needsUpdate = true;
            entry.mesh.count = entry.ranks.length;
        }
        for (const layer of this._iconLayers) layer.setVisible(anim.iconsWereVisible);
        if (anim.chapterEl) anim.chapterEl.style.opacity = '0';
        this._needsRender = true;
    }

    setBuildAnimSpeed(speed) {
        if (this._buildAnim) this._buildAnim.speed = clampBuildAnimSpeed(speed);
    }

    setBuildAnimPaused(paused) {
        if (this._buildAnim) this._buildAnim.paused = Boolean(paused);
    }

    getBuildAnimState() {
        const anim = this._buildAnim;
        if (!anim) return {playing: false};
        return {playing: true, revealed: Math.floor(anim.revealed), total: anim.total, paused: anim.paused};
    }

    /** 按新实例顺序重排网格（instanceMatrix + 全部 InstancedBufferAttribute + 映射） */
    _reorderInstances(mesh, order) {
        const count = order.length;
        const matrixCopy = new Float32Array(mesh.instanceMatrix.array);
        for (let newSlot = 0; newSlot < count; newSlot += 1) {
            tmpMatrix.fromArray(matrixCopy, order[newSlot] * 16);
            mesh.setMatrixAt(newSlot, tmpMatrix);
        }
        mesh.instanceMatrix.needsUpdate = true;
        for (const attribute of Object.values(mesh.geometry.attributes || {})) {
            if (!attribute?.isInstancedBufferAttribute) continue;
            const stride = attribute.itemSize;
            const copy = attribute.array.slice();
            for (let newSlot = 0; newSlot < count; newSlot += 1) {
                const oldSlot = order[newSlot];
                for (let k = 0; k < stride; k += 1) {
                    attribute.array[newSlot * stride + k] = copy[oldSlot * stride + k];
                }
            }
            attribute.needsUpdate = true;
        }
        const indexes = mesh.userData.buildingIndexes;
        if (Array.isArray(indexes)) {
            mesh.userData.buildingIndexes = order.map((oldSlot) => indexes[oldSlot]);
        }
        mesh.count = count;
    }

    /** 每帧推进揭示进度、章节标题与落下动画 */
    _stepBuildAnim(now) {
        const anim = this._buildAnim;
        if (!anim) return;
        const dt = Math.min(0.12, Math.max(0, (now - anim.lastTs) / 1000));
        anim.lastTs = now;
        let active = false;
        if (!anim.paused && anim.revealed < anim.total) {
            // 目标约 8 秒播完；最低 24 项/秒，速度倍率叠加
            const rate = Math.max(24, anim.total / 8) * anim.speed;
            anim.revealed = Math.min(anim.total, anim.revealed + rate * dt);
            active = true;
        }
        const revealed = Math.floor(anim.revealed);

        if (anim.chapters.length && anim.chapterEl) {
            let chapter = anim.chapters[anim.chapters.length - 1];
            for (const entry of anim.chapters) {
                if (revealed >= entry.from && revealed < entry.to) {
                    chapter = entry;
                    break;
                }
            }
            if (chapter && anim.chapterEl.textContent !== chapter.title) {
                anim.chapterEl.textContent = chapter.title;
                anim.chapterEl.style.opacity = '1';
                anim.onChapter?.(chapter.title);
            }
        }

        for (const entry of anim.animated) {
            const {mesh, ranks} = entry;
            while (entry.pointer < ranks.length && ranks[entry.pointer] <= revealed) {
                this._startBuildDrop(entry, entry.pointer, now);
                entry.pointer += 1;
                active = true;
            }
            if (mesh.count !== entry.pointer) {
                mesh.count = entry.pointer;
                active = true;
            }
            if (entry.falling.length) {
                this._updateBuildDrops(entry, now);
                active = true;
            }
        }
        if (active) this._needsRender = true;

        const allRevealed = anim.revealed >= anim.total
            && anim.animated.every((entry) => entry.pointer >= entry.ranks.length);
        const anyFalling = anim.animated.some((entry) => entry.falling.length > 0);
        if (allRevealed && !anyFalling) this._finishBuildAnim();
    }

    /** 新揭示实例：记录目标矩阵并加入落下队列（每网格并发上限 48，超出直接落位） */
    _startBuildDrop(entry, slot, now) {
        const {mesh} = entry;
        if (entry.falling.length >= 48) return;
        const base = new Float32Array(16);
        mesh.getMatrixAt(slot, tmpMatrix);
        base.set(tmpMatrix.elements);
        const up = this.projection === 'flat'
            ? [0, 0, 1]
            : (() => {
                const length = Math.hypot(base[12], base[13], base[14]) || 1;
                return [base[12] / length, base[13] / length, base[14] / length];
            })();
        entry.falling.push({
            slot,
            base,
            up,
            start: now,
            duration: mesh === this._beltMesh ? 0.22 : 0.34,
            height: entry.dropHeight,
        });
    }

    _updateBuildDrops(entry, now) {
        const remaining = [];
        for (const drop of entry.falling) {
            const t = Math.min(1, (now - drop.start) / 1000 / drop.duration);
            const eased = 1 - (1 - t) ** 3; // easeOutCubic
            const offset = drop.height * (1 - eased);
            tmpMatrix.fromArray(drop.base);
            tmpMatrix.elements[12] += drop.up[0] * offset;
            tmpMatrix.elements[13] += drop.up[1] * offset;
            tmpMatrix.elements[14] += drop.up[2] * offset;
            entry.mesh.setMatrixAt(drop.slot, tmpMatrix);
            if (t < 1) remaining.push(drop);
            else {
                tmpMatrix.fromArray(drop.base);
                entry.mesh.setMatrixAt(drop.slot, tmpMatrix);
            }
        }
        entry.falling = remaining;
        entry.mesh.instanceMatrix.needsUpdate = true;
    }

    _finishBuildAnim() {
        const anim = this._buildAnim;
        if (!anim) return;
        this._buildAnim = null;
        for (const entry of anim.animated) {
            entry.pointer = entry.ranks.length;
            entry.mesh.count = entry.ranks.length;
            entry.mesh.instanceMatrix.needsUpdate = true;
        }
        for (const layer of this._iconLayers) layer.setVisible(anim.iconsWereVisible);
        if (anim.chapterEl) anim.chapterEl.style.opacity = '0';
        this._needsRender = true;
        anim.onDone?.();
    }

    /** 章节标题覆盖层（懒建） */
    _ensureChapterEl() {
        if (this._chapterEl) return this._chapterEl;
        const el = document.createElement('div');
        el.style.cssText = [
            'position:absolute', 'left:12px', 'bottom:14px', 'z-index:6',
            'padding:6px 12px', 'border-radius:8px', 'pointer-events:none',
            'background:rgba(10,14,22,0.72)', 'border:1px solid rgba(120,160,220,0.25)',
            'color:#bfd4f5', 'font-size:12px', 'letter-spacing:0.5px',
            'opacity:0', 'transition:opacity 0.25s ease',
        ].join(';');
        this.container.appendChild(el);
        this._chapterEl = el;
        return el;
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
        this._stepBuildAnim(performance.now());
        // 按需渲染：画面内容不变就不重绘（拖拽期间由 _needsRender 持续置位，此处 30fps 节流兜底）
        const now = performance.now();
        if (!this._needsRender || now - this._lastRender < 33) return;
        this._lastRender = now;
        this._needsRender = false;
        this.renderer.render(this.scene, this.camera);
    }

    _clearBuildingGroup() {
        if (!this.buildingGroup) return;
        for (const mesh of this.meshes) {
            mesh.geometry.dispose();
            mesh.material.dispose();
        }
        this.scene.remove(this.buildingGroup);
        this.buildingGroup = null;
        this.meshes = [];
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
        this._gridGroup?.removeFromParent();
        this._gridGroup?.traverse((child) => {
            child.geometry?.dispose();
            child.material?.dispose();
        });
        this._gridGroup = null;
        this._iconLayers = [];
        this._beltTipEl?.remove();
        clearTimeout(this._beltTipTimer);
        this._clearIssueMarkers();
        this._issueGroup?.removeFromParent();
        for (const texture of this._issueTextures.values()) texture.dispose();
        for (const material of this._issueMaterials.values()) material.dispose();
        this._issueTextures.clear();
        this._issueMaterials.clear();
        this._library?.dispose();
        this._library = null;
        this.renderer.dispose();
        // 库内重复 load 会保留已上传纹理，唯有强制丢弃上下文才彻底释放（参考实现同教训）
        const lose = this.renderer.domElement.getContext('webgl2') || this.renderer.domElement.getContext('webgl');
        lose?.getExtension('WEBGL_lose_context')?.loseContext();
        this.renderer.domElement.remove();
        this._hintEl?.remove();
        this._chapterEl?.remove();
    }
}
