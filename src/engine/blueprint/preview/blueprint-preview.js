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
import {GLTFLoader} from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
    computeAreaOrigins, buildingWorldTransform, flatAreaRowCol, flatPosition, FLAT_GRID_SPACING,
    nativeBands, LATITUDE_STEP,
} from './surface-mapping.js';
import {MODEL_APPEARANCE, FALLBACK_APPEARANCE} from './building-appearance.js';
import {resolveModelKey, isProceduralModel, buildingKind} from './catalog.js';
import {ModelLibrary} from './model-library.js';
import {
    IconLayer, ICON_WORLD_SIZE, iconPushDistance, PROLIFERATOR_LEVEL_COLORS, PRODUCTION_MODE_COLORS,
} from './icon-layer.js';
import {atlasUvRect} from './icon-atlas.js';
import {
    cargoPlateGeometry, cargoStackScale,
    CARGO_TOP_COLOR, CARGO_SIDE_COLOR, CARGO_INC_COLOR, CARGO_ICON_ZOOM, PLATE_HALF_HEIGHT,
} from './cargo-plate.js';
import {highlightMask} from './selection-model.js';
import {
    CARGO_SPACING_FULL, FALLBACK_UTILIZATION, cargoSpeed, createCargoTape, devicesForChain,
    chainPlatesFor, headRateForRun, singleLayerCapacity, slotCountOf, steadyPhase,
    tailDrainRateOf, utilizationCells,
} from './cargo-model.js';
import {createJamSim} from './cargo-jam.js';
import {detectWebglBackend, preferredWebglContextAttributes} from './webgl-backend.js';
import {CameraRig, MapControls, frameBounds} from './camera-rig.js';
import {buildRings, sweepBelt} from './belt-sweep.js';
import {
    computeBeltNetwork, BELT_THICKNESS, BELT_WIDTH, BELT_FLOW_FREQUENCY,
} from './belt-network.js';
import {UV_SPEED, SCROLL_REPEATS_PER_UVSPEED} from './belt-section.js';
import {ANIMATION_SLOWDOWN} from './animation-scale.js';
import {BuildingPicker} from './building-picker.js';
import {layeredPickBoxes} from './pick-shape.js';
import {capPlacements} from './belt-caps.js';
import {
    extractSorterParts, buildSorterShape, SorterLayer, PHASE_STEP,
} from './sorter-layer.js';
import {SORTER_TIER_OF_MODEL} from './sorter-pose.js';
import {CAP_GEOMETRIES} from './belt-cap-geometry.js';

// 打包内建筑模型的地址表（键 = 模型键；全部按需加载，未用到的文件不产生网络请求）
const MODEL_URLS = {};
for (const [path, url] of Object.entries(import.meta.glob('../../../assets/models/*.glb', {query: '?url', import: 'default', eager: true}))) {
    MODEL_URLS[path.split('/').pop().replace(/\.glb$/, '')] = url;
}

// 分拣器模型（8 部件：ACap/ARail/BCap/BRail/grabber/grabberLoaded/topBeam/arrow）
const SORTER_URLS = {};
for (const [path, url] of Object.entries(import.meta.glob('../../../assets/sorters/sorter-mk[1-4].glb', {query: '?url', import: 'default', eager: true}))) {
    SORTER_URLS[path.split('/').pop().replace(/^sorter-mk/, 'mk').replace(/\.glb$/, '')] = url;
}

// 传送带贴图（从游戏 GLB 抽出的 albedo / emissive / 端帽，键 = mk1-albedo 等）
const BELT_TEXTURE_URLS = {};
for (const [path, url] of Object.entries(import.meta.glob('../../../assets/belts/*.jpg', {query: '?url', import: 'default', eager: true}))) {
    BELT_TEXTURE_URLS[path.split('/').pop().replace(/\.jpg$/, '')] = url;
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
/**
 * 传送带着色器（对齐游戏 belt instancing shader）：
 * - 底色贴图：游戏导出的 albedo（灰带面 + 白色 chevron + 上下橙色边灯）
 * - 边缘灯：emissive 贴图 × 等级色（游戏里三档颜色不同）
 * - 中间轨道滚动：只对 |v - 0.5| < 0.34 的区域做 u 偏移（两侧边灯不动）
 * - UV 约定与游戏 GLB 一致：u 沿程（弧长/1.02）、v 横向
 */
const BELT_VERTEX = `
attribute float aSpeed;
attribute float aTier;   // 0/1/2 → Mk.I/II/III
varying vec2 vUv;
varying float vTier;
varying float vSpeed;
void main() {
  vUv = uv;
  vTier = aTier;
  vSpeed = aSpeed;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const BELT_FRAGMENT = `
uniform sampler2D uAlbedo;
uniform sampler2D uEmissive;
uniform vec3 uEmissiveColor;
uniform float uScroll;   // 中间轨道滚动的 u 偏移（0..1 循环）
varying vec2 vUv;
varying float vTier;
varying float vSpeed;
void main() {
  // 中间轨道滚动：只有 |v-0.5| < 0.34 的部分动，两侧边灯保持不动
  vec2 beltUv = vUv;
  if (abs(vUv.y - 0.5) < 0.34) beltUv.x -= uScroll;

  vec4 albedo = texture2D(uAlbedo, beltUv);
  // 边缘灯：emissive 贴图按等级色发光（贴图本身是灰度遮罩）
  vec4 emissive = texture2D(uEmissive, beltUv);
  vec3 color = albedo.rgb + emissive.rgb * uEmissiveColor * emissive.a;

  gl_FragColor = vec4(color, albedo.a);
  #include <colorspace_fragment>
}
`;

/**
 * 沿折线路径按**弧长**取点与切线（货物沿贝塞尔弧定位用）。
 *
 * ⚠️ 性能：弧长表必须**预计算**。早期版本每次采样都从 0 累加整条链的
 * `Math.hypot`，一条 493 m 的链有 8000+ 点、每条链几十块货物 → 单帧
 * 重算 3352 块货物就是把几千万次 hypot 跑一遍（实测单帧 385 ms）。
 * 现在把 `{points, lens, total}` 在 `_buildCargo` 里算一次，采样只做二分。
 *
 * @param {{points: Array<{x,y,z}>, lens: number[], total: number}} chain
 * @param {number} distance 从路径起点量起的弧长（米）
 * @returns {{pos: {x,y,z}, tangent: {x,y,z}} | null}
 */
function samplePathAt(chain, distance) {
    const {points, lens, total} = chain;
    const n = points.length;
    if (!n) return null;
    if (n === 1) return {pos: points[0], tangent: {x: 0, y: 1, z: 0}};
    if (!(total > 0)) {
        return {pos: points[0], tangent: subVec3(points[1], points[0])};
    }
    const d = Math.min(Math.max(distance, 0), total);
    // 二分定位区间
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (lens[mid] <= d) lo = mid;
        else hi = mid;
    }
    const a = points[lo];
    const b = points[hi];
    const span = lens[hi] - lens[lo];
    const k = span > 1e-9 ? (d - lens[lo]) / span : 0;
    return {
        pos: {
            x: a.x + (b.x - a.x) * k,
            y: a.y + (b.y - a.y) * k,
            z: a.z + (b.z - a.z) * k,
        },
        tangent: subVec3(b, a),
    };
}

/** 纯 {x,y,z} 减法 */
function subVec3(a, b) {
    return {x: a.x - b.x, y: a.y - b.y, z: a.z - b.z};
}

/** 回放动画速度倍率（0.25~8） */
function clampBuildAnimSpeed(value) {
    const speed = Number(value);
    if (!Number.isFinite(speed) || speed <= 0) return 1;
    return Math.min(8, Math.max(0.25, speed));
}



/**
 * 货物板沿法线的抬升（米）。板半高 0.15，再留 0.01 余量避免与带面 z-fighting。
 * 从带面（y=0）算起，板中心抬 0.16 后底面刚好贴合带面。
 */
const CARGO_LIFT = 0.16;

/** 增产剂物品（Mk.I/II/III）：其供料带上的货在用量计算里按自喷涂等级记，渲染侧面同样补喷涂标记 */
const PROLIFERATOR_ITEM_IDS = new Set([1141, 1142, 1143]);

/** 传送带物品标记的悬浮高度（米，带节点正上方） */
const BELT_MARKER_LIFT = 0.9;
/** 分拣器过滤物品标记的悬浮高度（米，相对臂中点） */
const SORTER_MARKER_LIFT = 1.2;

/**
 * 堵塞模式：每条带**前 N 米初始留空**。
 *
 * 不留空的话，满速供料的带一上来就是稳态满带，画面永远静止（用户会以为坏了）。
 * 留一段空带，就能看到「货流进来 → 逐段堆满 → 尾端顶死 → 回压上游」的完整启动过程。
 * 取 20 m 是个折中：Mk.I 跑完只要 5.6 秒，Mk.III 1.1 秒，都不至于让人等。
 */
const JAM_HEAD_EMPTY = 20;

/**
 * glTF 模型空间 → 本项目建筑局部空间（局部 x=右、y=前、z=天顶）。
 *
 * dsp2b 用矩阵 `(x,y,z) → (−x, z, y)`（GLTF_TO_LOCAL，行列式 +1）。
 * 我们早期写成 RX(+90°)，也就是 `(x, y, z) → (x, z, −y)`——
 * 与 dsp2b **差一个绕 Z 的 180° 旋转**。
 *
 * 对称模型（制造台、炉子）看不出来，但**前后非对称的模型会整体反掉**：
 * 喷涂机（模型 120）的二层进料臂只在一侧，正是这个 bug 的典型。
 *
 * 现在直接用矩阵定义，不再靠四元数连乘推导（顺序极易搞反）：
 * 行向量即基向量映射结果 —— 第 0 行 = glTF +X 的去向，依此类推。
 * 验证见 tests/blueprint-model-orientation.test.js。
 */
const MODEL_UP_FIX = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().set(
    -1, 0, 0, 0,
    0, 0, 1, 0,
    0, 1, 0, 0,
    0, 0, 0, 1,
));

// 选中/高亮的实例颜色（与材质基色相乘：白=原色，偏冷高亮=选中，压暗=过滤外淡化）
const WHITE_COLOR = new THREE.Color(1, 1, 1);
const SELECT_COLOR = new THREE.Color(1.45, 1.85, 2.3);
const PRIMARY_COLOR = new THREE.Color(1.7, 2.1, 2.6);
/** 悬浮：比选中弱一档，避免和点击选中混淆 */
const HOVER_COLOR = new THREE.Color(1.3, 1.55, 1.75);
const DIM_COLOR = new THREE.Color(0.22, 0.24, 0.27);
/** 选中描边与光环的全息青 */
const HOLO_COLOR = 0x7fd8ff;
/** 光环相对选中盒的抬升（贴在盒底表面外侧一点，避免 z-fighting） */
const RING_LIFT_MATRIX = new THREE.Matrix4().makeTranslation(0, -0.5, 0.02);

const pickPoint2 = new THREE.Vector3();
const sphereTmp = new THREE.Sphere();
/** 传送带段拾取盒的临时盒（每段算完即拷进 _pickBoxes） */
const beltPickBox = {
    min: new THREE.Vector3(),
    max: new THREE.Vector3(),
    makeBoundingBox(center, start, end, side, up) {
        const ex = Math.abs(side.x) * BELT_WIDTH / 2 + Math.abs(up.x) * BELT_THICKNESS / 2 + Math.abs(end.x - start.x) / 2;
        const ey = Math.abs(side.y) * BELT_WIDTH / 2 + Math.abs(up.y) * BELT_THICKNESS / 2 + Math.abs(end.y - start.y) / 2;
        const ez = Math.abs(side.z) * BELT_WIDTH / 2 + Math.abs(up.z) * BELT_THICKNESS / 2 + Math.abs(end.z - start.z) / 2;
        this.min.set(center.x - ex, center.y - ey, center.z - ez);
        this.max.set(center.x + ex, center.y + ey, center.z + ez);
    },
    /** 弧线的包围盒：取所有采样点，各方向外扩带宽/带厚的一半 */
    makeArcBoundingBox(shape, width, thickness) {
        const pad = Math.max(width, thickness) / 2;
        this.min.set(Infinity, Infinity, Infinity);
        this.max.set(-Infinity, -Infinity, -Infinity);
        for (const p of shape.points) {
            this.min.x = Math.min(this.min.x, p.x);
            this.min.y = Math.min(this.min.y, p.y);
            this.min.z = Math.min(this.min.z, p.z);
            this.max.x = Math.max(this.max.x, p.x);
            this.max.y = Math.max(this.max.y, p.y);
            this.max.z = Math.max(this.max.z, p.z);
        }
        this.min.x -= pad; this.min.y -= pad; this.min.z -= pad;
        this.max.x += pad; this.max.y += pad; this.max.z += pad;
    },
    clone() {
        return new THREE.Box3(this.min.clone(), this.max.clone());
    },
};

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
// 图标悬挂用的"朝上"临时量（避免热路径分配）
const bUp = new THREE.Vector3();


export class BlueprintPreview {
    /**
     * @param {HTMLElement} container - 预览挂载容器（内部追加 canvas）
     * @param {{onError?: (err: Error) => void, onAtlasError?: (url: string) => void,
     *          projection?: 'sphere' | 'flat'}} [options]
     *          projection：球面（默认，贴地跟随相机）/ 平面（等距 2.5D 正交，无曲面信息）；
     *          onAtlasError：图标图集加载失败回调（配方/货物图标共用图集，按 URL 去重后通知一次）
     */
    constructor(container, options = {}) {
        this.container = container;
        this.onError = options.onError || (() => {});
        this._onAtlasError = options.onAtlasError || null;
        /** 图集加载失败过的 URL：去重提示用，retryIconAtlas 成功后清空 */
        this._atlasFailures = new Set();
        this.projection = options.projection === 'flat' ? 'flat' : 'sphere';
        this.buildingGroup = null;
        this.meshes = [];
        this.disposed = false;
        /** 页面级激活门控：所属页面不可见时停转 rAF 循环（见 setRenderActive） */
        this._renderActive = true;
        this._loopRunning = false;

        this.scene = new THREE.Scene();
        this.scene.background = new THREE.Color(0x0b0e14);
        // 光照（对齐 dsp2b）：半球光给天空/地面基调，平行光从相机侧后方斜照产生明暗。
        // 位置每帧按相机位姿更新（见 _updateLights），保证任何视角下都从"上方偏侧"打光。
        this._hemiLight = new THREE.HemisphereLight(0xcfe3ff, 0x0d1828, 1.1);
        this.scene.add(this._hemiLight);
        this._sunLight = new THREE.DirectionalLight(0xfff1de, 2.2);
        this._sunTarget = new THREE.Object3D();
        this._sunLight.target = this._sunTarget;
        this.scene.add(this._sunLight, this._sunTarget);

        // 相机：球面=透视贴地跟随；平面=正交真等距（near/far 为负偏移覆盖大纵深，源同参）
        if (this.projection === 'flat') {
            this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, FLAT_DIST - FLAT_DEPTH, FLAT_DIST + FLAT_DEPTH);
            this._flatView = {azimuth: Math.PI / 4, zoom: 1, viewSize: 64, center: {x: 0, y: 0}};
        } else {
            this.camera = new THREE.PerspectiveCamera(50, 1, 0.5, 4000);
        }

        // preserveDrawingBuffer：按需渲染下渲染间隔长，保留 buffer 消除截图/合成的空帧伪影
        // （渲染频率低了，此选项的 flush 代价可忽略）
        // 先探测后端再建渲染器：探测证明硬件上下文可用时，正式上下文沿用拒绝软件后备的属性组
        // 留在硬件路径（某些显卡组合下默认属性会落回 WARP）；探测失败则允许软件后备走降级路径。
        // 探测结果同时供 UI 的软件渲染提示使用（命中软件渲染时提示用户开启硬件加速）。
        this._backend = detectWebglBackend();
        try {
            this.renderer = new THREE.WebGLRenderer({
                antialias: true,
                preserveDrawingBuffer: true,
                ...preferredWebglContextAttributes(this._backend),
            });
        } catch {
            // 硬件探测与正式创建之间若 GPU 状态变化（如上下文被重置），退回允许软件后备再试一次
            this.renderer = new THREE.WebGLRenderer({
                antialias: true,
                preserveDrawingBuffer: true,
                powerPreference: 'high-performance',
            });
        }
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
        container.appendChild(this.renderer.domElement);
        this.renderer.domElement.style.display = 'block';
        this.renderer.domElement.style.width = '100%';
        this.renderer.domElement.style.height = '100%';
        this.renderer.domElement.style.touchAction = 'none';

        // 左上角交互提示（DOM 覆盖层，pointer-events 关闭不影响拾取，随视角模式切换内容）
        this._hintEl = document.createElement('div');
        this._hintEl.style.cssText = [
            'position:absolute', 'bottom:10px', 'left:10px', 'padding:7px 10px',
            'background:rgba(11,14,20,0.72)', 'border:1px solid rgba(63,79,102,0.55)', 'border-radius:6px',
            'color:#cfd8e3', 'font:11px/1.9 system-ui,sans-serif', 'white-space:nowrap',
            'pointer-events:none', 'user-select:none',
        ].join(';');
        this._hintEl.innerHTML = this._hintContent();
        container.appendChild(this._hintEl);

        // 贴地跟随视角：相机始终悬停在目标点正上方、视线沿径向垂直球面（与球面相切），
        // 拖拽平移 = 在球面上移动中心点，滚轮/捏合 = 改变悬停高度（平面模式用 _flatView）
        /** 球面相机控制器（camera-rig.js）；平面模式为 null */
        this._rig = null;
        this._mapControls = null;
        this._lastFrameAt = 0;
        /** 传送带箭头流动（默认开；prefers-reduced-motion 时由面板关掉） */
        this._beltFlowOn = true;
        this._beltTime = 0;
        this._flowLastAt = 0;
        /** 货物流模式：'flow-through' 末端湮灭（默认） | 'jam' 堵塞 */
        this._cargoMode = 'flow-through';
        /** 堵塞模式的逐槽位仿真（带 index → createJamSim 实例） */
        this._cargoJam = new Map();
        /** 带↔带转送推力边（diagnostics.beltTransfers）与各自的节拍累加器 */
        this._cargoTransfers = null;
        this._transferState = null;
        /** 货物流（纸带模型）：带链缓存、货物板网格、相位（已流过链首的槽位数） */
        this._cargoUtil = null;
        this._cargoRuns = null;
        this._cargoChains = null;
        this._cargoPhases = null;
        this._cargoMeshes = [];
        this._cargoGroup = null;
        this._cargoMaterials = new Map();
        /** 图集纹理缓存（URL → THREE.Texture），货物板与标记图标共用 */
        this._atlasTextures = new Map();
        /** 默认图集 URL（load 时由 icons.resolve 的结果推导） */
        this._atlasUrl = null;
        this._iconLayers = [];
        this._iconsVisible = true;
        /** 配方图标生效指示：buildingIndex → {ring, fill}；由 setProliferatorEffects 注入 */
        this._proliferatorEffects = new Map();
        /** 分析上下文里的增产剂等级（0=无），用于图标填充色 */
        this._proliferatorLevel = 0;
        this._issueGroup = new THREE.Group();
        this._issueGroup.renderOrder = 20;
        this.scene.add(this._issueGroup);
        this._issueMarkers = [];
        this._issueTextures = new Map();
        this._issueMaterials = new Map();
        this._positionsById = null;
        this._beltNodes = [];
        this._beltNodeByIndex = new Map();
        /** 最近一次 computeBeltNetwork 的结果（带体高亮复用其采样点） */
        this._lastNetwork = null;
        /** 带体高亮叠加层 */
        this._beltHighlightGroup = null;
        this._beltMesh = null;
        this._beltItemMap = new Map();
        // 选中/高亮状态在构造期就要就绪（点击可能在 load 之前发生）
        this._pickBoxes = new Map();
        this._selected = new Set();
        this._selectionPrimary = null;
        this._selectionCallback = null;
        this._highlightFilter = null;
        this._selectionMarkers = null;
        this._selectionRing = null;
        this._selectionRingBase = null;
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
        this._loopRunning = true;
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
                ['点击', '选中建筑'],
                ['双击', '复位'],
            ]);
        }
        return line([
            ['左键拖', '平移'],
            ['右键拖', '转动朝向 / 俯仰'],
            ['滚轮', '朝光标缩放'],
            ['点击', '选中建筑'],
            ['双击 / F', '复位取景'],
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

        // 四档纬带界线：行 ±80 / ±130 / ±155 / ±180（整数行边，落在主纬线上；
        // 如 ±80 界线上下到相邻主线（±75/±85）各 5 格对称）。
        // （赤道 0° 线由 _buildSphereGrid 的纬线加亮绘制，这里不重复画，
        //  否则两条 0° 线半径/高度不一致，会在赤道附近看到两条平行线。）
        const latStep = (2 * Math.PI) / 1000;
        const rings = [
            {rows: 80, color: 0x3d516e, opacity: 0.55},
            {rows: 130, color: 0x3d516e, opacity: 0.45},
            {rows: 155, color: 0x3d516e, opacity: 0.4},
            {rows: 180, color: 0x3d516e, opacity: 0.35},
        ];
        for (const ring of rings) {
            for (const sign of [1, -1]) {
                const lat = ring.rows * sign * latStep;
                // 按径向偏移到球面外 0.3m：整圆在以行星中心为球心的球面上，
                // 不能只把 y 分量 +0.3（那会把圆平面平移出纬度圈）。
                // 分界线画成有宽度的软边色带（约 0.28m 宽）：WebGL 线宽恒 1px 无法加粗，
                // 色带在任何缩放下都有稳定可见的粗细；横跨 4 个顶点、外侧两列 alpha
                // 渐隐到 0，避免硬边色带压住网格线看起来像断开的深色条。
                // 色带挂进网格组以组内最低 renderOrder 先画，经纬线后画盖在上面。
                const rr = PLANET_RADIUS + 0.3;
                const halfAngle = 0.14 / rr;
                const bandColor = new THREE.Color(ring.color);
                const fractions = [-1, -0.4, 0.4, 1];
                const alphas = [0, 1, 1, 0];
                const positions = [];
                const colors = [];
                let prevRow = null;
                for (let i = 0; i <= 128; i++) {
                    const angle = (i / 128) * Math.PI * 2;
                    const ringPoint = (la) => new THREE.Vector3(
                        Math.sin(angle) * rr * Math.cos(la), rr * Math.sin(la), Math.cos(angle) * rr * Math.cos(la));
                    const row = fractions.map((frac) => ringPoint(lat + frac * halfAngle));
                    if (prevRow) {
                        for (let k = 0; k < 3; k += 1) {
                            const quad = [prevRow[k], prevRow[k + 1], row[k], prevRow[k + 1], row[k + 1], row[k]];
                            const quadAlpha = [alphas[k], alphas[k + 1], alphas[k], alphas[k + 1], alphas[k + 1], alphas[k]];
                            quad.forEach((p, j) => {
                                positions.push(p.x, p.y, p.z);
                                colors.push(bandColor.r, bandColor.g, bandColor.b, quadAlpha[j] * ring.opacity);
                            });
                        }
                    }
                    prevRow = row;
                }
                const geometry = new THREE.BufferGeometry();
                geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
                geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 4));
                const band = new THREE.Mesh(
                    geometry,
                    new THREE.MeshBasicMaterial({
                        vertexColors: true, transparent: true,
                        depthWrite: false, side: THREE.DoubleSide,
                    }),
                );
                // 分界色带不直接进场景：先收起来，_buildSphereGrid 建组后挂进网格组
                // 并以组内最低 renderOrder 先画——经纬线必然盖在色带上面（跨组
                // renderOrder 不一定按预期压住，实测色带会盖断经线）。
                band.renderOrder = -1;
                (this._bandRingMeshes ??= []).push(band);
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
        // 关键纬线画成软边色带加粗（WebGL 线宽恒 1px）：主纬线每 5 格一条宽约 0.18m，
        // 赤道再宽一档（约 0.36m）。横跨 4 列顶点、外侧 alpha 渐隐到 0，避免硬边色带
        // 压住经线看起来像断开的深色条；色带 renderOrder -1 先画，细线后画盖在上面。
        const majorRibbon = {positions: [], colors: []};
        const equatorRibbon = {positions: [], colors: []};
        const pushLatRibbon = (lat, halfWidthMeters, target, colorHex, opacity) => {
            const halfAngle = halfWidthMeters / radius;
            const color = new THREE.Color(colorHex);
            const fractions = [-1, -0.4, 0.4, 1];
            const alphas = [0, 1, 1, 0];
            let prevRow = null;
            for (let i = 0; i <= 96; i += 1) {
                const lon = (i / 96) * Math.PI * 2;
                const row = fractions.map((frac) => point(lat + frac * halfAngle, lon));
                if (prevRow) {
                    for (let k = 0; k < 3; k += 1) {
                        const quad = [prevRow[k], prevRow[k + 1], row[k], prevRow[k + 1], row[k + 1], row[k]];
                        const quadAlpha = [alphas[k], alphas[k + 1], alphas[k], alphas[k + 1], alphas[k + 1], alphas[k]];
                        quad.forEach((p, j) => {
                            target.positions.push(...p);
                            target.colors.push(color.r, color.g, color.b, quadAlpha[j] * opacity);
                        });
                    }
                }
                prevRow = row;
            }
        };
        // 纬线：每 1 格一条；每 5 格加粗为色带；赤道单独一条加宽色带（全图只此一条 0° 线）。
        for (let row = -250; row <= 250; row += 1) {
            const lat = row * LATITUDE_STEP;
            if (row === 0) {
                pushLatRibbon(lat, 0.18, equatorRibbon, 0x4f6b8f, 0.9);
            } else if (Math.abs(row) % 5 === 0) {
                pushLatRibbon(lat, 0.09, majorRibbon, 0x5b82aa, 0.32);
            } else {
                let previous = point(lat, 0);
                for (let i = 1; i <= 96; i += 1) {
                    const current = point(lat, (i / 96) * Math.PI * 2);
                    minor.push(...previous, ...current);
                    previous = current;
                }
            }
        }
        // 经线：每个原生纬带按该带经度分段数画，跨纬带不连成假经线。
        // 纬度范围取到带与带之间的整数行边：北带下边 = 下方邻带的高行、南带上边 =
        // 上方邻带的低行（如 200 段带止于 80、160 段带始于 80），相邻纬带在
        // 公共整数行边上首尾相接；分段数变化处只是经线横向错位（T 字交接），不留空缺。
        const bands = nativeBands();
        for (let bandIndex = 0; bandIndex < bands.length; bandIndex += 1) {
            const band = bands[bandIndex];
            const columns = band.seg * 5;
            const lowEdgeRow = band.low > 0 ? bands[bandIndex - 1].high : band.low;
            const highEdgeRow = band.high < 0 ? bands[bandIndex + 1].low : band.high;
            const lowLat = Math.max(-Math.PI / 2, lowEdgeRow * LATITUDE_STEP);
            const highLat = Math.min(Math.PI / 2, highEdgeRow * LATITUDE_STEP);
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
        // 纬带分界色带挂进同一组（组内 renderOrder -1）：保证排在细线之前绘制
        for (const band of this._bandRingMeshes ?? []) this._gridGroup.add(band);
        const addLines = (positions, color, opacity) => {
            if (!positions.length) return;
            const geometry = new THREE.BufferGeometry();
            geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
            const lines = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({
                color, transparent: true, opacity, depthWrite: false,
            }));
            lines.renderOrder = 1;
            this._gridGroup.add(lines);
        };
        addLines(minor, 0x314a66, 0.13);
        addLines(major, 0x5b82aa, 0.32);
        // 加粗纬线色带：颜色/透明度已烘进顶点色，renderOrder -1 先画（细线后画盖在上面）
        const addRibbons = (ribbon) => {
            if (!ribbon.positions.length) return;
            const geometry = new THREE.BufferGeometry();
            geometry.setAttribute('position', new THREE.Float32BufferAttribute(ribbon.positions, 3));
            geometry.setAttribute('color', new THREE.Float32BufferAttribute(ribbon.colors, 4));
            const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
                vertexColors: true, transparent: true, depthWrite: false, side: THREE.DoubleSide,
            }));
            mesh.renderOrder = 0;
            this._gridGroup.add(mesh);
        };
        addRibbons(majorRibbon);
        addRibbons(equatorRibbon);
        this._gridGroup.visible = this._gridVisible;
        this.scene.add(this._gridGroup);
    }

    setGridVisible(visible) {
        this._gridVisible = Boolean(visible);
        if (this._gridGroup) this._gridGroup.visible = this._gridVisible;
        this._needsRender = true;
    }

    /** 选中变化回调；外部 UI 用它切侧栏并显示建筑详情 */
    onSelectionChange(callback) {
        this._selectionCallback = typeof callback === 'function' ? callback : null;
        this._notifySelection();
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
        canvas.addEventListener('mousedown', (e) => {
            if (e.button === 1) e.preventDefault();
        });

        // 球面模式：拖拽/缩放/惯性全部交给 MapControls + CameraRig（移植自 dsp2b 的地图式相机）
        if (this.projection !== 'flat') {
            this._rig = new CameraRig(this.camera, PLANET_RADIUS);
            this._rig.minDistance = 8;
            this._rig.maxDistance = PLANET_RADIUS * 12;
            this._mapControls = new MapControls(this._rig, canvas, canvas);
            // Esc 取消选中（MapControls 不处理键盘选择）
            this._onKeyDown = (e) => {
                if (e.key === 'Escape') this.clearSelection();
            };
            window.addEventListener('keydown', this._onKeyDown);
            this._bindClickPick(canvas);
            canvas.addEventListener('dblclick', () => this.resetView({instant: false}));
            this._bindContextLoss(canvas);
            return;
        }

        // 平面模式：保留原有的角度增量式交互（正交等距视角没有球面语义）
        this._bindFlatEvents(canvas);
    }

    /**
     * 点击拾取（球面/平面共用）：位移小于 4px 且按下到抬起 <600ms 才算点击。
     * 独立于 MapControls，因为它只负责相机操作。
     */
    _bindClickPick(canvas) {
        let downAt = null;
        canvas.addEventListener('pointerdown', (e) => {
            const modified = e.shiftKey || e.ctrlKey || e.metaKey || e.altKey;
            downAt = e.button === 0 && !modified ? {x: e.clientX, y: e.clientY, time: performance.now()} : null;
        });
        canvas.addEventListener('pointercancel', () => { downAt = null; });
        canvas.addEventListener('pointerup', (e) => {
            const at = downAt;
            downAt = null;
            if (e.button !== 0 || at === null) return;
            if (Math.hypot(e.clientX - at.x, e.clientY - at.y) > 4) return;
            if (performance.now() - at.time > 600) return;
            this._handleClick(e);
        });
        // —— 悬浮高亮（对齐 dsp2b：hover 点亮该建筑并把光标改成 pointer）——
        let hoverPending = null;
        canvas.addEventListener('pointermove', (e) => {
            // 拖动中不做 hover（避免和相机的拖拽抢事件）
            if (e.buttons !== 0 || this._mapControls?.dragging) {
                hoverPending = null;
                return;
            }
            hoverPending = e;
        });
        canvas.addEventListener('pointerleave', () => {
            hoverPending = null;
            this._setHovered(null);
        });
        this._hoverTick = () => {
            const e = hoverPending;
            hoverPending = null;
            if (!e || this.disposed) return;
            const rect = this.renderer.domElement.getBoundingClientRect();
            const ndc = new THREE.Vector2(
                ((e.clientX - rect.left) / rect.width) * 2 - 1,
                -((e.clientY - rect.top) / rect.height) * 2 + 1,
            );
            if (!this._raycaster) this._raycaster = new THREE.Raycaster();
            this._raycaster.setFromCamera(ndc, this.camera);
            const picked = this._pickBuilding();
            this._setHovered(picked);
        };
    }

    /**
     * 设置悬浮建筑：更新实例颜色 + 光标。null = 清除。
     * @param {number|null} index
     */
    _setHovered(index) {
        if (this._hovered === index) return;
        this._hovered = index;
        this.renderer.domElement.style.cursor = index === null ? 'grab' : 'pointer';
        this._syncHighlight();
    }

    /** 平面模式的事件绑定（原实现保留） */
    _bindFlatEvents(canvas) {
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
                }
            } else if (this._pointers.size === 2) {
                const [a, b] = [...this._pointers.values()];
                const dist = Math.hypot(a.x - b.x, a.y - b.y);
                if (this._pinchDist) {
                    this._flatZoomBy(this._pinchDist / Math.max(dist, 1));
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
                this._handleClick(e);
            }
        });
        canvas.addEventListener('pointercancel', (e) => {
            this._clickCandidate = null;
            releasePointer(e);
        });
        canvas.addEventListener('wheel', (e) => {
            e.preventDefault();
            this._flatZoomAt(e, Math.exp(-e.deltaY * 0.0015));
        }, {passive: false});
        canvas.addEventListener('dblclick', () => this.resetView()); // 双击复位取景
        this._bindContextLoss(canvas);
    }

    /** WebGL 上下文丢失/恢复（球面与平面共用） */
    _bindContextLoss(canvas) {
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
     * 平面模式的拖拽手势语义：左键=旋转（松手吸附），Ctrl/中键=平移。
     * 球面模式已由 camera-rig.js 的 MapControls 接管，不再走这里。
     */
    _resolveDragGesture(e) {
        const middle = e.button === 1;
        if (this.projection === 'flat') {
            if (e.ctrlKey || middle) return 'flatPan';
            if (e.button === 0) return 'flatRotate';
        }
        return null;
    }

    /** 相机摆位（球面：交给 CameraRig；平面：正交等距） */
    _updateCamera() {
        if (this.projection === 'flat') return this._updateFlatCamera();
        if (this._rig) {
            this._rig.changed();
            this._updateLights();
            this._needsRender = true;
            return;
        }
        this._needsRender = true;
    }

    /**
     * 光源跟随相机（对齐 dsp2b）：半球光沿注视点法线，太阳在注视点上方偏东偏北。
     * 这样任何视角下模型都是"从上方侧后方"被打亮，和游戏观感一致。
     */
    _updateLights() {
        if (!this._hemiLight || !this._sunLight) return;
        if (this.projection === 'flat') {
            // 平面模式与球面同口径：太阳相对当前视角摆位（上方 + 右侧 + 后方），
            // 随方位角转动一起转。早先写死世界方向、且相机更新从不调用本函数，
            // 平面视角下光源等同固定在世界里（从水平方向打光、顶面发暗）。
            const center = this._flatView?.center ?? {x: 0, y: 0};
            const {right, screenUp} = this._flatScreenBasis();
            this._hemiLight.position.set(center.x, center.y, 1);
            this._sunTarget.position.set(center.x, center.y, 0);
            this._sunLight.position.set(
                center.x + right.x * 45 - screenUp.x * 60,
                center.y + right.y * 45 - screenUp.y * 60,
                100 - screenUp.z * 60,
            );
            return;
        }
        const pose = this._rig?.pose;
        if (!pose) return;
        this._hemiLight.position.copy(pose.normal);
        this._sunTarget.position.copy(pose.target);
        this._sunLight.position.copy(pose.target)
            .addScaledVector(pose.normal, 100)
            .addScaledVector(pose.east, 45)
            .addScaledVector(pose.north, -60);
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
        this._updateLights();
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
     * @returns {Promise<{buildingCount: number, areaCount: number, warnings: string[], backend: object|null}>}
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
        // 拾取/淡化/选中状态：每个建筑一个世界空间包围盒（重射线检测，见 _pickBuilding）
        this._pickBoxes = new Map();
        // 选中集合跨 load 保留（换蓝图由面板整实例重建，此处只需保留回调）
        this._selected = new Set();
        this._selectionPrimary = null;
        this._highlightFilter = null;
        this._selectionMarkers = null;
        this._selectionRing = null;
        this._selectionRingBase = null;
        this._beltNodeByIndex = new Map();
        /** 分拣器渲染层（按等级一个），随场景释放 */
        this._sorterLayers = [];
        if (!this._library) {
            this._library = new ModelLibrary(this.renderer, MODEL_URLS, MASK_URLS, {
                // 模型纹理各向异性封顶 8 只在硬件后端开启；软件光栅下多级采样吃 CPU
                maxAnisotropy: this._backend?.software ? 0 : 8,
            });
        }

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
                // 双端点：主端(localOffset/yaw) + 次端(localOffset2/yaw2)，都要完整变换
                const end = this._placementOf(b, b.localOffset2);
                const aTrans = this._endTransform(b, null, b.yaw);
                const bTrans = this._endTransform(b, b.localOffset2, b.yaw2);
                sorterItems.push({
                    index: i,
                    building: b,
                    p1: placement.position,
                    p2: end.position,
                    endpoints: [aTrans, bTrans],
                    modelIndex: b.modelIndex,
                });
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
        if (sorterItems.length) {
            try {
                await this._buildSorterMeshes(sorterItems);
            } catch (err) {
                console.error('[sorter] 构建失败', err);
                throw err;
            }
        }
        if (icons) {
            this._disposeIconLayers();
            this._atlasUrl = null;
            const byUrl = new Map();
            /** 按图集 URL 收集一个图标；effect 为增产/加速生效信息（可选） */
            const pushIcon = (pos, icon, effect = null, buildingIndex = undefined, push = 0, noDepth = false) => {
                if (!icon?.entry || !pos) return;
                const uv = atlasUvRect(icon.entry);
                if (!uv) return;
                // 配方图标与标记图标分成两组：配方图标参与深度遮挡，标记图标恒在上层
                const key = noDepth ? `${icon.url}|marker` : icon.url;
                if (!byUrl.has(key)) byUrl.set(key, {url: icon.url, noDepth, items: []});
                const item = {center: pos, uv, buildingIndex, push};
                if (effect) {
                    item.ring = effect.ring;
                    item.fill = effect.fill;
                }
                byUrl.get(key).items.push(item);
                if (!this._atlasUrl) this._atlasUrl = icon.url;
            };
            // 堆叠研究站：每一层都放配方图标，由深度遮挡随视角自然决定看到哪一层——
            // 从上往下看只看到顶层，从侧面看能看到侧面那几层的边缘。整栈共享同一配方，
            // 所以每层的图标是同一张。整栈各层之间相距 4 m，不会挤在一起。
            for (let i = 0; i < doc.buildings.length; i++) {
                const b = doc.buildings[i];
                const kind = buildingKind(b.itemId);
                if (kind === 'belt' || kind === 'sorter') continue;
                if (!(b.recipeId > 0)) continue;
                const icon = icons.resolve?.(b.recipeId);
                if (!icon?.entry) continue;
                const pos = positionsById.get(b.index);
                if (!pos) continue;
                // 图标中心 = 建筑基点 + "朝上" × 包围盒中心高度（机身几何中心，不悬浮）。
                // 平面模式朝上恒为 +Z。
                const up = this.projection === 'flat' ? bUp.set(0, 0, 1) : bUp.set(pos.x, pos.y, pos.z).normalize();
                const info = this._buildingTops.get(b.index) ?? {top: 2, bottom: 0, foot: 2};
                const centerHeight = (info.bottom + info.top) / 2;
                const effect = this._effectOf?.(b.index) ?? null;
                pushIcon({
                    x: pos.x + up.x * centerHeight,
                    y: pos.y + up.y * centerHeight,
                    z: pos.z + up.z * centerHeight,
                }, icon, effect, b.index, iconPushDistance(info));
            }
            // 传送带物品标记 / 分拣器过滤物品 / 物流塔槽位物品（d2b buildBadges 同源）。
            // 标记本身是悬浮提示，保持穿透（noDepth），不参与深度遮挡。
            for (const marker of this._markerIcons(doc)) {
                pushIcon(marker.center, icons.resolveItem?.(marker.itemId), null, undefined, 0, true);
            }
            for (const group of byUrl.values()) {
                const layer = new IconLayer(this.scene, {
                    url: group.url,
                    worldSize: ICON_WORLD_SIZE,
                    depthTest: group.noDepth ? false : true,
                    sphereRadius: this.projection === 'flat' ? 0 : PLANET_RADIUS,
                    onError: (_err, url) => this._reportAtlasFailure(url),
                });
                await layer.build(group.items);
                layer.setVisible(this._iconsVisible);
                this._iconLayers.push(layer);
                // 分析结果可能先于场景就绪注入：建好图标层后立即补一次环色
                if (this._proliferatorEffects.size > 0) {
                    layer.applyEffects((index) => this._effectOf(index));
                }
            }
        }
        if (this.projection === 'flat') this._rebuildFlatEnvironment();
        // 建筑/带/分拣器都建完，重建一次 BVH 拾取器
        this._rebuildPicker();
        this.setIssueMarkers(this._issueMarkers);
        this.resetView();
        return {
            buildingCount: doc.buildings.length,
            areaCount: doc.areas.length,
            warnings,
            backend: this._backend ?? null,
        };
    }

    /**
     * 两类物品标记的悬浮位置（dsp2b buildBadges 同源）：
     * 1. 传送带物品标记 —— `parameters[0]`（游戏的带筛选），标在该带上方；
     * 2. 分拣器过滤物品 —— `filterId`，标在臂中点上方。
     * （物流塔槽位不画：塔基已有槽位图标，空中的圈纯属重复。）
     * @returns {Array<{center: {x,y,z}, itemId: number, kind: string}>}
     */
    _markerIcons(doc) {
        const out = [];
        const positions = this._positionsById;
        if (!positions) return out;
        /** 建筑局部姿态（右/前/上），球面按经纬、平面恒朝 +Z */
        const basisOf = (b, pos) => {
            if (this.projection === 'flat') {
                const e = new THREE.Euler(0, 0, -(b.yaw * Math.PI) / 180, 'YXZ');
                const q = new THREE.Quaternion().setFromEuler(e);
                return {
                    right: new THREE.Vector3(1, 0, 0).applyQuaternion(q),
                    forward: new THREE.Vector3(0, 1, 0).applyQuaternion(q),
                    up: new THREE.Vector3(0, 0, 1),
                };
            }
            const lat = Math.asin(Math.max(-1, Math.min(1, pos.y / Math.hypot(pos.x, pos.y, pos.z))));
            const lon = Math.atan2(pos.x, pos.z);
            const e = new THREE.Euler(-lat, lon, -(b.yaw * Math.PI) / 180, 'YXZ');
            const q = new THREE.Quaternion().setFromEuler(e);
            return {
                right: new THREE.Vector3(1, 0, 0).applyQuaternion(q),
                forward: new THREE.Vector3(0, 1, 0).applyQuaternion(q),
                up: new THREE.Vector3(0, 0, 1).applyQuaternion(q),
            };
        };
        const add = (center, itemId, kind) => {
            if (!(itemId > 0)) return;
            out.push({center, itemId, kind});
        };
        for (const b of doc.buildings) {
            const pos = positions.get(b.index);
            if (!pos) continue;
            const kind = buildingKind(b.itemId);
            if (kind === 'belt') {
                // 带标记：parameters[0]（游戏 BeltParameters.iconId）
                const itemId = Number.isInteger(b.parameters?.[0]) ? b.parameters[0] : 0;
                if (!(itemId > 0)) continue;
                const {up} = basisOf(b, pos);
                add({
                    x: pos.x + up.x * BELT_MARKER_LIFT,
                    y: pos.y + up.y * BELT_MARKER_LIFT,
                    z: pos.z + up.z * BELT_MARKER_LIFT,
                }, itemId, 'belt');
            } else if (kind === 'sorter') {
                // 分拣器过滤：filterId
                if (!(b.filterId > 0)) continue;
                const mid = this._sorterMid(b, pos);
                add(mid, b.filterId, 'sorter');
            }
            // 物流塔槽位不再画悬浮标记：塔基槽位本身已有图标，空中一圈纯属重复遮挡。
        }
        return out;
    }

    /** 分拣器臂中点上方（没有臂数据时退化为端点上方） */
    _sorterMid(b, pos) {
        const end = this._placementOf(b, b.localOffset2);
        const up = this.projection === 'flat'
            ? new THREE.Vector3(0, 0, 1)
            : new THREE.Vector3(pos.x, pos.y, pos.z).normalize();
        const a = new THREE.Vector3(pos.x, pos.y, pos.z);
        const c = end ? new THREE.Vector3(end.position.x, end.position.y, end.position.z) : a.clone().add(up);
        c.addVectors(a, c).multiplyScalar(0.5);
        c.addScaledVector(up, SORTER_MARKER_LIFT);
        return {x: c.x, y: c.y, z: c.z};
    }

    /** 模型建筑：entry 的每个部件各建一个 InstancedMesh，实例共享姿态序列 */
    _buildModelMeshes(entry, bucket) {
        const quats = bucket.map((item) => {
            tmpEuler.set(-item.lat, item.lon, -(item.yaw * Math.PI) / 180, 'YXZ');
            return new THREE.Quaternion().setFromEuler(tmpEuler).multiply(MODEL_UP_FIX);
        });
        // 拾取盒：模型包围盒各部件并集（只算一次，所有部件共用）
        const modelBox = new THREE.Box3();
        for (const part of entry.parts) {
            part.geometry.computeBoundingBox();
            if (part.geometry.boundingBox) modelBox.union(part.geometry.boundingBox);
        }
        const hasBox = !modelBox.isEmpty();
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
        if (hasBox) {
            // 顶高/底高/底宽：模型建筑也要记录，图标（配方徽章、塔槽位标记）用它决定位置。
            // 模型包围盒是 glTF 轴向（局部 y 向上），所以高度取 size.y。
            const boxSize = modelBox.getSize(new THREE.Vector3());
            const top = boxSize.y;
            const bottom = Math.max(0, modelBox.min.y);
            const foot = Math.max(boxSize.x, boxSize.z);
            // 拾取盒：**按高度分层**，不是整个包围盒。
            // 物流塔这类「大伞 + 细柱」结构，用一个实心盒会把伞下的空气也占满，
            // 从斜上方看射线先打到大盒，塔下方的建筑就永远点不到。
            const pickBoxes = layeredPickBoxes(entry.parts.map((part) => part.geometry));
            for (let k = 0; k < bucket.length; k += 1) {
                const item = bucket[k];
                tmpPosition.set(item.position.x, item.position.y, item.position.z);
                tmpMatrix.compose(tmpPosition, quats[k], tmpScale.set(1, 1, 1));
                const worldBox = modelBox.clone().applyMatrix4(tmpMatrix);
                this._pickBoxes.set(item.index, {
                    matrix: tmpMatrix.clone(),
                    worldBox,
                    localBoxes: pickBoxes,
                    kind: 'building',
                });
                this._buildingTops.set(item.index, {top, bottom, foot});
            }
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
        const localBox = new THREE.Box3().setFromBufferAttribute(geometry.getAttribute('position'));
        for (let k = 0; k < bucket.length; k++) {
            const item = bucket[k];
            tmpPosition.set(item.position.x, item.position.y, item.position.z);
            // 姿态 = R_Y(lon)·R_X(-lat)·R_Z(-yaw)（'YXZ' 序），局部 +Z 即天顶
            tmpEuler.set(-item.lat, item.lon, -(item.yaw * Math.PI) / 180, 'YXZ');
            tmpQuat.setFromEuler(tmpEuler);
            tmpMatrix.compose(tmpPosition, tmpQuat, tmpScale);
            mesh.setMatrixAt(k, tmpMatrix);
            this._buildingsBox.expandByPoint(tmpPosition);
            this._buildingTops.set(item.index, {
                top: appearance.box[1],
                bottom: Math.max(0, localBox.min.y),
                foot: Math.max(appearance.box[0], appearance.box[2]),
            });
            this._pickBoxes.set(item.index, {
                matrix: tmpMatrix.clone(),
                worldBox: localBox.clone().applyMatrix4(tmpMatrix),
                localBoxes: [localBox.clone()],
                kind: 'building',
            });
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
     * 分拣器某端的完整姿态变换（位置 + 球面朝向 + 绕本地 z 的 −yaw）。
     *
     * ⚠️ 必须含 −yaw：`endFrame` 内部 `mSurface = transform × Rz(+yaw)`。
     * 若 transform 不含 yaw，`Rz(+yaw)` 就是绕**本地 Z（上方向）**自转——
     * 端件的「前向」由两端位置差决定，绕上轴自转不会改变前向，yaw 等于白给。
     * 预置 −yaw 后，`Rz(+yaw)` 把它抵消成单位旋转，再由 `Euler(pitch,yaw,tilt)`
     * 施加真正的朝向——这才是 dsp2b 的语义。
     */
    _endTransform(building, offsetOverride = null, yawDeg = null) {
        const placement = this._placementOf(building, offsetOverride);
        if (!placement) return null;
        const yaw = yawDeg === null ? building.yaw : yawDeg;
        if (this.projection === 'flat') {
            tmpEuler.set(0, 0, -(yaw * Math.PI) / 180, 'YXZ');
        } else {
            tmpEuler.set(-placement.lat, placement.lon, -(yaw * Math.PI) / 180, 'YXZ');
        }
        const q = new THREE.Quaternion().setFromEuler(tmpEuler);
        return new THREE.Matrix4().compose(
            new THREE.Vector3(placement.position.x, placement.position.y, placement.position.z),
            q,
            new THREE.Vector3(1, 1, 1),
        );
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
        // 供点击时按建筑 index 反查带节点（tooltip 用）；拾取表用分段盒，不用实例顺序
        this._beltNodeByIndex = new Map(nodes.map((node) => [node.index, node]));
        if (!nodes.length) return;
        const network = computeBeltNetwork(nodes, {flatUp: this.projection === 'flat'});
        this._lastNetwork = network;

        // 2) 按**整条链**连续扫掠（关键：不是每节带扫一次，所以没有断缝）
        const speedByIndex = {35: 1, 36: 2, 37: 5};
        this._beltTime = 0;

        // 三档各一份材质：游戏 albedo + emissive 贴图，等级色驱动边灯
        const materials = new Map();
        for (const tier of [1, 2, 3]) {
            const albedo = this._beltTexture('mk' + tier + '-albedo');
            const emissive = this._beltTexture('mk' + tier + '-emissive');
            const emissiveColor = new THREE.Color(MODEL_APPEARANCE[tier + 34].color);
            const uniforms = {
                uAlbedo: {value: albedo},
                uEmissive: {value: emissive},
                uEmissiveColor: {value: emissiveColor},
                uScroll: {value: 0},
            };
            const material = new THREE.ShaderMaterial({
                uniforms,
                vertexShader: BELT_VERTEX,
                fragmentShader: BELT_FRAGMENT,
                side: THREE.DoubleSide,
            });
            materials.set(tier, {material, uniforms});
        }
        this._beltMaterials = materials;

        const flatUp = this.projection === 'flat';
        const radialAt = flatUp
            ? () => ({x: 0, y: 0, z: 1})
            : (pp) => {
                const l = Math.hypot(pp.x, pp.y, pp.z) || 1;
                return {x: pp.x / l, y: pp.y / l, z: pp.z / l};
            };

        // 每个带节点的拾取盒（用该节点的采样点）
        for (const node of nodes) {
            const shape = network.shapes.get(node.index);
            if (shape) {
                beltPickBox.makeArcBoundingBox(shape, BELT_WIDTH, BELT_THICKNESS);
                const arcBox = beltPickBox.clone();
                this._pickBoxes.set(node.index, {
                    kind: 'belt',
                    matrix: new THREE.Matrix4().makeTranslation(node.position.x, node.position.y, node.position.z),
                    worldBox: arcBox,
                    // 带子局部盒：沿带宽/带厚、长度取该节点那段弧的直线跨度
                    localBoxes: [new THREE.Box3(
                        new THREE.Vector3(-BELT_WIDTH / 2, -BELT_THICKNESS / 2, -shape.length / 2),
                        new THREE.Vector3(BELT_WIDTH / 2, BELT_THICKNESS / 2, shape.length / 2),
                    )],
                });
            }
            tmpPosition.set(node.position.x, node.position.y, node.position.z);
            this._buildingsBox.expandByPoint(tmpPosition);
        }

        // 每条链一次扫掠（按等级分桶：不同等级用不同材质）
        const byTier = new Map();
        for (const path of network.paths) {
            if (!path.points || path.points.length < 2) continue;
            const tier = path.tier || 1;
            if (!byTier.has(tier)) byTier.set(tier, []);
            byTier.get(tier).push(path);
        }
        this._beltMeshes = [];
        this._beltCaps = [];
        for (const [tier, paths] of byTier) {
            const tierBuilder = {
                positions: [], normals: [], uvs: [], flows: [], spans: [], colors: [], speeds: [], indices: [],
            };
            for (const path of paths) {
                const firstIndex = path.buildingIndices[0];
                const modelIndex = this._beltNodeByIndex.get(firstIndex)?.modelIndex ?? 35;
                const speed = speedByIndex[modelIndex] ?? 1;
                const flow = network.flows.get(firstIndex) ?? {phase: 0, frequency: BELT_FLOW_FREQUENCY};
                const rings = buildRings(path.points, radialAt);
                sweepBelt(tierBuilder, rings, {
                    tier: tier - 1, speed,
                    phase: flow.phase,
                    frequency: flow.frequency,
                    capEnds: true,
                });
                this._buildBeltCaps(path, rings, tier);
            }
            const geometry = new THREE.BufferGeometry();
            geometry.setAttribute('position', new THREE.Float32BufferAttribute(tierBuilder.positions, 3));
            geometry.setAttribute('normal', new THREE.Float32BufferAttribute(tierBuilder.normals, 3));
            geometry.setAttribute('uv', new THREE.Float32BufferAttribute(tierBuilder.uvs, 2));
            geometry.setAttribute('aSpeed', new THREE.Float32BufferAttribute(tierBuilder.speeds, 1));
            geometry.setAttribute('aTier', new THREE.Float32BufferAttribute(tierBuilder.colors, 1));
            geometry.setIndex(tierBuilder.indices);
            geometry.computeBoundingSphere();
            const mesh = new THREE.Mesh(geometry, materials.get(tier).material);
            mesh.frustumCulled = false;
            mesh.userData.buildingKey = 'belt';
            mesh.userData.isBelt = true;
            mesh.userData.beltTier = tier;
            this.buildingGroup.add(mesh);
            this.meshes.push(mesh);
            this._beltMeshes.push(mesh);
        }
        this._beltMesh = this._beltMeshes[0] ?? null;

        // 货物流：按分析器的带利用率画货物（真实量），无数据时回退固定利用率
        this._buildCargo(network, nodes);
    }

    /**
     * 加载传送带贴图（构建时同步创建，异步填充）。
     * @param {string} name 'mk1-albedo' | 'mk2-emissive' | 'mk1-cap' ...
     */
    _beltTexture(name) {
        if (!this._beltTextureCache) this._beltTextureCache = new Map();
        const cached = this._beltTextureCache.get(name);
        if (cached !== undefined) return cached;
        const url = BELT_TEXTURE_URLS[name];
        const texture = url ? new THREE.TextureLoader().load(url, () => {
            this._needsRender = true;
        }) : null;
        if (texture) {
            texture.colorSpace = THREE.SRGBColorSpace;
            texture.wrapS = THREE.RepeatWrapping;
            texture.wrapT = THREE.ClampToEdgeWrapping;
            texture.minFilter = THREE.LinearFilter;
            texture.generateMipmaps = false;
        }
        this._beltTextureCache.set(name, texture);
        return texture;
    }

    /**
     * 端帽（对齐 dsp2b 的 capPlacements）：
     * 用游戏 GLB 里 head-short / head-long 的**真实网格**，按路径端点位姿实例化。
     * - 起点端帽额外绕 Z 转 180°（朝外）
     * - 终点端帽顺路径朝向
     * - 单节带用 head-short（44 三角形），多节带用 head-long（52 三角形）
     */
    _buildBeltCaps(path, rings, tier) {
        if (!rings || rings.length < 2) return;
        const placements = capPlacements(path, rings);
        if (!placements.length) return;
        const material = this._beltCapMaterial(tier);
        for (const placement of placements) {
            const geometry = this._beltCapGeometry(placement.kind);
            if (!geometry) continue;
            const mesh = new THREE.Mesh(geometry, material);
            mesh.matrixAutoUpdate = false;
            mesh.matrix.fromArray(placement.matrix);
            mesh.matrixWorldNeedsUpdate = true;
            mesh.frustumCulled = false;
            mesh.userData.isBelt = true;
            mesh.userData.buildingKey = 'belt-cap';
            mesh.userData.buildingIndex = placement.building;
            this.buildingGroup.add(mesh);
            this._beltCaps.push(mesh);
        }
    }

    /**
     * 端帽几何（按 kind 缓存）。顶点/索引直接来自游戏 GLB，坐标系转换在实例矩阵里做。
     */
    _beltCapGeometry(kind) {
        if (!this._beltCapGeometries) this._beltCapGeometries = new Map();
        if (this._beltCapGeometries.has(kind)) return this._beltCapGeometries.get(kind);
        const source = CAP_GEOMETRIES[kind];
        if (!source) return null;
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(source.positions, 3));
        geometry.setAttribute('normal', new THREE.BufferAttribute(source.normals, 3));
        geometry.setAttribute('uv', new THREE.BufferAttribute(source.uvs, 2));
        geometry.setIndex(new THREE.BufferAttribute(source.indices, 1));
        geometry.computeBoundingSphere();
        this._beltCapGeometries.set(kind, geometry);
        return geometry;
    }

    /**
     * 端帽材质：与带体同样**不做光照**（MeshBasicMaterial）。
     *
     * 为什么不能用 Lambert：带体是自定义 ShaderMaterial，全亮风格
     * （albedo + emissive，不经任何光），而端帽的贴图是**纯等级色**
     * （Mk.I 橙 #F0A556 / Mk.III 蓝 #64C3EF）。若端帽套 Lambert，
     * 光照会把这个纯色再乘一遍，接缝处就出现明显色差——
     * 同一段带子，带身和端帽一个不受光一个受光。
     *
     * dsp2b 两边都用 GLB 自带的同一套 PBR 材质，所以它没有这个色差；
     * 我们既然选了全亮风格，端帽就必须跟着全亮。
     */
    _beltCapMaterial(tier) {
        if (!this._beltCapMaterials) this._beltCapMaterials = new Map();
        let material = this._beltCapMaterials.get(tier);
        if (material) return material;
        material = new THREE.MeshBasicMaterial({
            map: this._beltTexture('mk' + tier + '-cap'),
        });
        this._beltCapMaterials.set(tier, material);
        return material;
    }

    /**
     * 传送带货物流（纸带模型）。
     *
     * 每条带链按**材料坐标**建一张空间梳齿表：链首注入 + 每台设备的取/补节拍，
     * 每帧只推一个相位（`cargoSpeed(tier)`），洞随货流以带速走。
     * 详见 cargo-model.js 文件头。
     */
    _buildCargo(network, nodes) {
        this._disposeCargo();
        // 货物按**整条链**铺（不是按每个节点）：
        // 按节点铺会在节点接缝处重复、且每条只有 0.6 m 长，间距/利用率都对不上。
        const belts = [];
        const nodeOf = new Map(nodes.map((n) => [n.index, n]));
        for (const path of network.paths ?? []) {
            const pts = path.points ?? [];
            if (pts.length < 2) continue;
            const firstNode = nodeOf.get(path.buildingIndices[0]);
            if (!firstNode) continue;
            const tier = path.tier
                || (firstNode.modelIndex === 35 ? 1 : firstNode.modelIndex === 36 ? 2 : 3);
            // 弧长与基向量：用链首节点的（球面曲率在一条链内可忽略）
            const headShape = network.shapes.get(path.buildingIndices[0]);
            if (!headShape) continue;
            // path.points 是 {pos, t}；转成裸坐标，并**预计算弧长表**（货物采样每帧要用）
            const points = pts.map((p) => (p.pos ?? p));
            const lens = new Float64Array(points.length);
            let total = 0;
            for (let i = 1; i < points.length; i += 1) {
                total += Math.hypot(
                    points[i].x - points[i - 1].x,
                    points[i].y - points[i - 1].y,
                    points[i].z - points[i - 1].z,
                );
                lens[i] = total;
            }
            const arcLength = total || headShape.arcLength;
            belts.push({
                index: path.buildingIndices[0],
                buildingIndices: path.buildingIndices,
                points,
                lens,
                total,
                arcLength,
                side: headShape.side,
                up: headShape.up,
                length: arcLength,
                tier,
                // 纸带：材料坐标梳齿表 + 相位（已流过链首的槽位数）
                tape: null,
                phase: 0,
            });
        }
        if (!belts.length) return;
        this._cargoChains = belts;
        this._buildCargoBeltGrid(belts);
        this._buildCargoMeshes();
    }

    /**
     * 按当前 `_beltItemMap` 建货物板网格（物品 → 图集 URL 分组，每组一次绘制）。
     * 物品表由分析器异步给出，变化时整层重建；每帧只改实例矩阵与 UV 属性。
     */
    _buildCargoMeshes() {
        this._disposeCargoMeshes();
        const chains = this._cargoChains ?? [];
        // 每条链取「链上第一个能解析出图标的带」的物品，整条链统一画同一种货物
        const lanes = [];
        for (const belt of chains) {
            let itemId = belt.itemId || 0;
            if (!(itemId > 0)) {
                for (const index of belt.buildingIndices) {
                    const id = this._beltItemMap?.get(index) || 0;
                    if (id > 0) { itemId = id; break; }
                }
            }
            if (!(itemId > 0)) continue;
            const icon = this._icons?.resolveItem?.(itemId);
            const uv = icon?.entry ? atlasUvRect(icon.entry) : null;
            if (!icon?.url || !uv) continue;
            lanes.push({belt, itemId, url: icon.url, uv});
        }
        if (!lanes.length) return;

        const byUrl = new Map();
        for (const lane of lanes) {
            if (!byUrl.has(lane.url)) byUrl.set(lane.url, []);
            byUrl.get(lane.url).push(lane);
        }
        const group = new THREE.Group();
        group.userData.buildingKey = 'cargo';
        this.buildingGroup.add(group);
        this._cargoGroup = group;
        this._cargoMeshes = [];
        this._cargoPhases = new Map();
        for (const [url, list] of byUrl) {
            const capacity = Math.max(1, list.reduce(
                (sum, lane) => sum + Math.ceil(lane.belt.length / CARGO_SPACING_FULL) + 2, 0,
            ));
            const geometry = cargoPlateGeometry();
            const rects = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
            geometry.setAttribute('cargoRect', rects);
            // 每块板代表几件货：由该带容量 ÷ 单层容量反推（塔出带 4 层 → 4）。
            // 视觉上用高度倍率体现，让俯视能读出这叠货的层数。
            const stacks = new THREE.InstancedBufferAttribute(new Float32Array(capacity), 1);
            geometry.setAttribute('cargoStack', stacks);
            // 层数整数（1..4）：片元着色器据此在侧壁上画分层线（与高度倍率分开，
            // 因为倍率是非线性的 1/1.6/2.2/2.8，不能反推层数）。
            const layerCounts = new THREE.InstancedBufferAttribute(new Float32Array(capacity), 1);
            geometry.setAttribute('cargoLayers', layerCounts);
            // 喷涂等级（0=未喷涂，1..3）：逐板按所在带格的 sprayLevel 写，侧面画 inc 箭头
            const sprays = new THREE.InstancedBufferAttribute(new Float32Array(capacity), 1);
            geometry.setAttribute('cargoSpray', sprays);
            const material = this._cargoMaterial(url);
            const mesh = new THREE.InstancedMesh(geometry, material, capacity);
            mesh.frustumCulled = false;
            mesh.count = 0;
            // 层级：货物在设备之上（不透明设备先画），但要低于图标(10)/选中(12)/徽章(20)
            mesh.renderOrder = 2;
            group.add(mesh);
            this._cargoMeshes.push({mesh, rects, stacks, layerCounts, sprays, lanes: list});
            // 相位 = 已流过链首的槽位数；从稳态相位起步，窗口里直接是稳态图案
            for (const lane of list) {
                this._cargoPhases.set(lane.belt.index, steadyPhase(slotCountOf(lane.belt.arcLength)));
            }
        }
        this._cargoRefresh();
    }

    /**
     * 货物板材质（移植 dsp2b cargo.ts）：顶面 uv 在 0..1 → 按实例 UV 矩形画图集图标；
     * 倒角/侧面 uv = −1 → 画深色侧壁。
     */
    _cargoMaterial(url) {
        if (!this._cargoMaterials) this._cargoMaterials = new Map();
        const cached = this._cargoMaterials.get(url);
        if (cached) return cached;
        const texture = this._atlasTexture(url);
        // 与带体同风格：不做光照（场景里设备是 Lambert，货物板必须全亮才读得出图标）
        const material = new THREE.MeshBasicMaterial({color: 0xffffff});
        const uniforms = {
            uIcons: {value: texture},
            uTop: {value: CARGO_TOP_COLOR.clone()},
            uSide: {value: CARGO_SIDE_COLOR.clone()},
            uIncColor: {value: CARGO_INC_COLOR.clone()},
        };
        // 留一份 uniform 引用：图集加载失败后 retryIconAtlas 要换上新纹理
        material.userData.atlasUniforms = uniforms;
        material.onBeforeCompile = (shader) => {
            Object.assign(shader.uniforms, uniforms);
            // cargoStack：本实例代表的堆叠层数对应的**高度倍率**（1..2.8）。
            // 顶点着色器按底面锚点（局部 z = -PLATE_HALF_HEIGHT）向上拉伸，
            // 这样 4 层的货是一叠更高的板，而不是一整块更大的方块——俯视能读出层数。
            // cargoLayers：层数整数（1..4），片元据此在侧壁画分层线——对应游戏本体
            // cargo-batch 着色器的 _StackNumber1..4 变体（按堆叠数分别处理侧面）。
            shader.vertexShader = 'attribute vec4 cargoRect;\nattribute float cargoStack;\nattribute float cargoLayers;\nattribute float cargoSpray;\nvarying vec2 vIconUv;\nvarying vec4 vRect;\nvarying float vLayers;\nvarying float vLocalZ;\nvarying float vSpray;\nvarying vec3 vLocalNormal;\n'
                + shader.vertexShader.replace('#include <begin_vertex>', `#include <begin_vertex>
    vIconUv = uv;
    vRect = cargoRect;
    vLayers = cargoLayers;
    vSpray = cargoSpray;
    vLocalNormal = normal;
    vLocalZ = position.z;
    // 底面锚定：z' = (z + halfH) * scale - halfH，只向上长
    transformed.z = (transformed.z + ${PLATE_HALF_HEIGHT.toFixed(3)}) * cargoStack - ${PLATE_HALF_HEIGHT.toFixed(3)};`);
            shader.fragmentShader = `uniform sampler2D uIcons;
uniform vec3 uTop;
uniform vec3 uSide;
uniform vec3 uIncColor;
varying vec2 vIconUv;
varying vec4 vRect;
varying float vLayers;
varying float vLocalZ;
varying float vSpray;
varying vec3 vLocalNormal;
` + shader.fragmentShader.replace('#include <map_fragment>', `
    // 平侧面 uv 编码 (u, -t)：uv.y 在 (-1.5, 0) 为平侧面（t=0 底边、1 顶边），
    // 倒角 uv.y = -2 走纯侧壁色，顶面 uv.y >= 0。每块板带自己的喷涂等级（vSpray）。
    float sideT = -vIconUv.y;
    bool isFlatSide = vIconUv.y < -0.001 && vIconUv.y > -1.5;
    if (vIconUv.x < 0.0 || isFlatSide) {
        vec3 sideColor = uSide;
        // 侧面分层线：原始局部高度归一化后按层数切段，内部段界（第 2..n 层底边）画深色线。
        // 1 层无内部边界 → 不画线。线宽用 fwidth 自适应缩放，避免远看锯齿闪烁。
        float t = clamp((vLocalZ + ${PLATE_HALF_HEIGHT.toFixed(3)}) / ${(2 * PLATE_HALF_HEIGHT).toFixed(3)}, 0.0, 1.0);
        float bandPos = t * vLayers;
        float cell = floor(bandPos);
        float f = fract(bandPos);
        float aa = fwidth(bandPos) * 1.5 + 0.02;
        float line = (1.0 - smoothstep(0.0, max(aa, 0.18), f)) * step(0.5, cell);
        sideColor *= (1.0 - line * 0.5);
        // 喷涂箭头只画左右两侧面（法线沿 ±x 的平侧面），不画前后端面；
        // 左侧面（法线 -x）几何 u 沿流向反向，翻转后箭头与带运行方向一致。
        bool isLateralSide = isFlatSide && abs(vLocalNormal.x) > 0.5;
        if (isLateralSide && vSpray > 0.5) {
            // 喷涂箭头：复刻官方 cargo-inst 的 _IncArrowNumber1/2/3（1/2/3 个右三角，
            // 贴图占位按原贴图实测：单三角宽 14/64、节距 18/64、高 24/64 居中），
            // 以 _IncArrowColor 染色叠加（alpha 0.812 与官方材质一致）。
            float pitch = 0.28125;
            float triW = 0.21875;
            float groupW = vSpray * pitch - (pitch - triW);
            float sideU = vLocalNormal.x < 0.0 ? 1.0 - vIconUv.x : vIconUv.x;
            float su = sideU - (0.515 - groupW * 0.5);
            float arrow = 0.0;
            if (su >= 0.0 && su < groupW) {
                float fu = fract(su / pitch) * pitch;
                float halfH = 0.1875 * clamp(1.0 - fu / triW, 0.0, 1.0);
                arrow = step(fu, triW) * step(abs(sideT - 0.5), halfH);
            }
            sideColor = mix(sideColor, uIncColor, arrow * 0.812);
        }
        diffuseColor.rgb = sideColor;
    } else {
        vec2 q = (vIconUv - 0.5) * ${CARGO_ICON_ZOOM.toFixed(2)} + 0.5;
        vec4 icon = (q.x > 0.0 && q.x < 1.0 && q.y > 0.0 && q.y < 1.0)
            ? texture2D(uIcons, mix(vRect.xy, vRect.zw, q)) : vec4(0.0);
        diffuseColor.rgb = mix(uTop, icon.rgb, icon.a);
    }`);
        };
        material.customProgramCacheKey = () => 'belt-cargo-atlas-spray-v3';
        this._cargoMaterials.set(url, material);
        return material;
    }

    /** 释放货物板网格（保留链路缓存，供物品表更新后重建） */
    _disposeCargoMeshes() {
        for (const entry of this._cargoMeshes ?? []) {
            entry.mesh.geometry.dispose();
            entry.mesh.dispose();
        }
        this._cargoMeshes = [];
        this._cargoGroup?.removeFromParent();
        this._cargoGroup = null;
        this._cargoPhases = null;
    }

    /** 释放货物层（含链路缓存） */
    _disposeCargo() {
        this._disposeCargoMeshes();
        this._cargoChains = null;
    }

    /** 图集纹理（同一 URL 只加载一次；onLoad 后置 needsRender） */
    _atlasTexture(url = this._atlasUrl) {
        if (!url) return null;
        if (!this._atlasTextures) this._atlasTextures = new Map();
        const cached = this._atlasTextures.get(url);
        if (cached) return cached;
        const texture = new THREE.TextureLoader().load(url, () => {
            texture.userData.loaded = true;
            this._needsRender = true;
            // 首帧前贴图还没解码完，货物板采样到空纹理；到货后重写一次实例属性并重绘
            this._cargoRefresh?.();
        }, undefined, () => {
            // 加载失败别把空白纹理缓存死：删掉缓存好让重试能重新发起加载，并提示用户
            this._atlasTextures.delete(url);
            texture.dispose();
            this._reportAtlasFailure(url);
        });
        texture.colorSpace = THREE.SRGBColorSpace;
        texture.minFilter = THREE.LinearFilter;
        texture.magFilter = THREE.LinearFilter;
        texture.generateMipmaps = false;
        texture.userData.loaded = false;
        this._atlasTextures.set(url, texture);
        return texture;
    }

    /** 图集加载失败：按 URL 去重后通知调用方显示提示条（配方与货物共用同一图集时只报一次） */
    _reportAtlasFailure(url) {
        if (!url || this._atlasFailures.has(url)) return;
        this._atlasFailures.add(url);
        this._onAtlasError?.(url);
    }

    /**
     * 重试失败的图集加载：图标层整层重建、货物材质换新纹理。
     * @returns {Promise<boolean>} true = 失败已清空（全部恢复）
     */
    async retryIconAtlas() {
        const failedUrls = [...this._atlasFailures];
        this._atlasFailures.clear();
        for (const layer of this._iconLayers) {
            if (!layer.failed) continue;
            await layer.build(layer._items);
            layer.setVisible(this._iconsVisible);
            if (this._proliferatorEffects.size > 0) {
                layer.applyEffects((index) => this._effectOf(index));
            }
        }
        for (const url of failedUrls) {
            const uniforms = this._cargoMaterials.get(url)?.userData.atlasUniforms;
            if (!uniforms) continue;
            uniforms.uIcons.value = this._atlasTexture(url);
            const material = this._cargoMaterials.get(url);
            material.needsUpdate = true;
        }
        this._needsRender = true;
        this._cargoRefresh?.();
        return this._atlasFailures.size === 0;
    }

    /**
     * 注入带利用率与 run 数据（来自 analysisReport.diagnostics）。
     *
     * - `beltUtilization`：逐格 `{index, flow, capacity, removed, inserted}`；
     * - `beltRuns`：`diagnostics.runs`，提供链首工况（`head.kind`/`hasProducer`）
     *   与 `headFlow`。
     *
     * 两者齐备时才能建纸带；缺 run 数据时按「计量供料 + 利用率」兜底。
     *
     * @param {Array|null} beltUtilization
     * @param {Array|null} beltRuns
     */
    setBeltUtilization(beltUtilization, beltRuns = null, beltTransfers = null) {
        this._cargoUtil = utilizationCells(beltUtilization);
        this._cargoRuns = Array.isArray(beltRuns) ? beltRuns : null;
        // 带↔带转送的推力边（分拣器运力驱动）。堵塞模式按它逐件搬运，
        // 分带的注入速率 = 分拣器运力，而不是「按需求分配到的流量」。
        this._cargoTransfers = Array.isArray(beltTransfers) ? beltTransfers : null;
        this._transferState?.clear?.();
        // 带 index → 链尾出口类型（一次建索引，避免每帧 linear find）
        this._cargoTailKinds = new Map();
        for (const run of this._cargoRuns ?? []) {
            for (const index of run.belts ?? []) this._cargoTailKinds.set(index, run.tailKind || 'none');
        }
        // 分析结果换了，旧的孔图/堵塞仿真都作废——必须重建，否则换了蓝图/改了优化结果还是旧密度
        for (const belt of this._cargoChains ?? []) belt.tape = null;
        // 堆叠层数缓存与孔图同批失效：塔出带层数参数变化时要按新容量重算
        for (const entry of this._cargoMeshes ?? []) {
            for (const lane of entry.lanes) {
                lane.stackScale = undefined;
                lane.layers = undefined;
                lane.plates = undefined;
            }
        }
        this._cargoJam?.clear();
        this._cargoJamByRun?.clear();
        // load() 之前调用时 _cargoChains 还没建立，只记下数据；load 里建好货物层后会自己 refresh
        this._cargoRefresh();
    }

    /**
     * 注入增产剂供料带（带 index → 自喷涂等级）：供料带上的增产剂货物在用量计算里
     * 按喷涂等级记使用次数，渲染时侧面同样画喷涂箭头。
     * @param {Array<{beltIndex: number, level: number}>} list
     */
    setSprayerFeedBelts(list) {
        this._sprayerFeedLevels = new Map();
        for (const entry of list || []) {
            const beltIndex = entry?.beltIndex;
            const level = Math.min(3, Math.max(0, Math.round(Number(entry?.level)) || 0));
            if (!Number.isInteger(beltIndex) || level <= 0) continue;
            this._sprayerFeedLevels.set(beltIndex, Math.max(level, this._sprayerFeedLevels.get(beltIndex) || 0));
        }
        this._cargoRefresh();
    }

    /**
     * 带 index → 链尾出口类型（`'none'` = 地面尽头，会堵）。
     * 分析结果没到位时按 `'none'` 兜底；有结果就精确取 run 的 `tailKind`。
     * @param {number} beltIndex
     * @returns {string}
     */
    _beltTailKind(beltIndex) {
        if (this._cargoTailKinds) return this._cargoTailKinds.get(beltIndex) || 'none';
        return 'none';
    }

    /**
     * 取（或建）某条链的堵塞仿真。
     *
     * 链尾边界按分析结果来：
     * - `tailKind === 'none'`（地面尽头）→ **硬墙**，货出不去，真堵塞；
     * - 有下游建筑（塔/仓/机器）→ 按链尾 `tailFlow` 排空，边排边补。
     *
     * 设备取/补速率用分析器的逐格 `removed`/`inserted`；没有分析数据时按兜底
     * （半载注入、无设备），表现为一条缓慢堆满的空带。
     *
     * @param {Object} belt _cargoChains 的链对象
     * @returns {ReturnType<typeof createJamSim>|null}
     */
    _jamSimFor(belt) {
        if (!this._cargoJam) this._cargoJam = new Map();
        const cached = this._cargoJam.get(belt.index);
        if (cached) return cached;
        const run = this._cargoRuns?.find((item) => item.belts?.includes(belt.index)) || null;
        const layerCapacity = singleLayerCapacity(belt.tier);
        // 每块板载货数按本链首格容量算（run 中途换带级时不能用 run 首格容量折算，见 chainPlatesFor）
        const plates = chainPlatesFor(this._cargoUtil?.get(belt.index)?.capacity, run?.cellCapacity, belt.tier);
        const head = headRateForRun(run, belt.tier, layerCapacity * FALLBACK_UTILIZATION, 'jam', plates);
        const devices = this._devicesForBelt(belt, layerCapacity);
        const tailKind = this._beltTailKind(belt.index);
        // 链尾排空速率：用出口的**收料能力**（塔/仓为 Infinity = 送到就收），
        // 不能用 tailFlow（宏观需求流量）——那会把「下游此刻不要货」误判成堵。
        // 折算细节见 tailDrainRateOf；Infinity 交给 createJamSim 按带宽钳位。
        const drainRate = tailDrainRateOf(run?.tailCapacity, plates);
        // 并带：支带是**推**货进主带（不是按需求排空）。主带满了就回压支带，
        // 这样支带会堵、主带会被支带灌满——正是真实并带行为。
        const mergeTargetRunId = Number.isInteger(run?.mergeTargetRunId) ? run.mergeTargetRunId : null;
        let merge = null;
        if (mergeTargetRunId !== null) {
            // 并带落点：支带末端在主带上的弧长位置（几何最近点）——货从汇合口进主带，
            // 不是主带链首（旧 receive() 一律插链首，远端支带货全挤链首回压假堵）。
            // 注意仿真按几何链分段建：几何路径不随汇合切分（支带与主带段同链时该链的
            // 分析 run 是支带 run），按 run id 过滤会把落点链滤掉、回退到 _jamByRunId
            // 首链仿真甚至找不到目标（28 塔并带实测支带全堵、主带空白即此故）——
            // 故在全部几何链段里按几何最近点找落点链，不按 run 过滤。
            let mergeAt = 0;
            let targetChain = null;
            const endSample = samplePathAt(belt, belt.arcLength);
            if (endSample) {
                let best = Infinity;
                for (const chain of this._cargoChains || []) {
                    if (chain === belt) continue;
                    for (let d = 0; d <= chain.arcLength; d += 0.3) {
                        const p = samplePathAt(chain, d);
                        if (!p) continue;
                        // samplePathAt 返回纯 {x,y,z}（无 Vector3.distanceTo），手动算平方距
                        const dx = p.pos.x - endSample.pos.x;
                        const dy = p.pos.y - endSample.pos.y;
                        const dz = p.pos.z - endSample.pos.z;
                        const dist = dx * dx + dy * dy + dz * dz;
                        if (dist < best) {
                            best = dist;
                            mergeAt = d;
                            targetChain = chain;
                        }
                    }
                }
            }
            merge = {
                // 支带推料能力 = 一个分拣器/一条带的运力，按支带自身单层容量
                rate: layerCapacity,
                accept: () => {
                    // 落点解析/插入异常不应击穿整帧步进（隔离到本支带回压等待）
                    try {
                        const target = targetChain ? this._jamSimFor(targetChain) : this._jamByRunId(mergeTargetRunId);
                        if (!target) return 0;
                        return target.receiveAt ? target.receiveAt(mergeAt) : target.receive();
                    } catch (e) {
                        if (!this._mergeAcceptWarned) {
                            this._mergeAcceptWarned = true;
                            console.warn('[jam-merge] accept failed', e);
                        }
                        return 0;
                    }
                },
            };
        }
        // 同 run 内几何链段串联：一条分析 run 被几何拆成多段链时，段间靠链尾推送交接
        // （旧行为：每段各自按 run 链首注入率自产、段尾按 run 级尾出口处理，
        // 并带主带下游段永远收不到货（28 塔并带主带大段空白即此故），上游段还重复注入）。
        // 首段照常注入，后续段链首不自产、只收上游段推货。
        let headRate = head.rate;
        if (mergeTargetRunId === null && run && Array.isArray(run.belts) && run.belts.length > 1) {
            const siblings = (this._cargoChains || [])
                .filter((chain) => (this._cargoRuns?.find((item) => item.belts?.includes(chain.index))?.id ?? null) === run.id)
                .sort((a, b) => run.belts.indexOf(a.index) - run.belts.indexOf(b.index));
            const segPos = siblings.indexOf(belt);
            if (segPos > 0) headRate = 0;
            const nextChain = segPos >= 0 && segPos + 1 < siblings.length ? siblings[segPos + 1] : null;
            if (nextChain) {
                merge = {
                    rate: layerCapacity,
                    accept: () => {
                        const target = this._jamSimFor(nextChain);
                        return target ? target.receiveAt(0) : 0;
                    },
                };
            }
        }
        // 并带/串联链段稳态预填：按链上最大诊断流量折算初始板间距，避免长链从空填充数十秒、
        // 看起来像断流（28 塔并带长链实测）；普通生产链保留“看货流进来”的启动过程
        let initialStep = 0;
        if (merge) {
            let maxFlow = 0;
            for (const bi of belt.buildingIndices || []) {
                maxFlow = Math.max(maxFlow, this._cargoUtil?.get(bi)?.flow || 0);
            }
            if (maxFlow > 0) {
                initialStep = Math.max(CARGO_SPACING_FULL,
                    CARGO_SPACING_FULL * plates * layerCapacity / maxFlow);
            }
        }
        const sim = createJamSim({
            length: belt.arcLength,
            tier: belt.tier,
            headRate,
            initialStep,
            devices,
            // 地面尽头 = 真硬墙；并带 = 推给主带（上面）；
            // 塔/仓无限收料（drainRate 已按 plates 折算到每块板）、机器按分拣器吞吐
            tailDrainRate: tailKind === 'none' || merge ? 0 : Math.max(0, drainRate),
            merge,
            // 前 20 m 初始留空：让每条带都能看到「货流进来 → 堆满 → 堵死」的启动过程。
            // 不留空的话，满速供料的带一上来就是稳态，画面永远静止（看起来像坏了）。
            headEmptyLength: JAM_HEAD_EMPTY,
            // 格区间匹配：设备项带 `cell` 下标时按「货落在哪一格」取/补货，
            // 不再依赖「格中心 ≈ 实际格位置」的弧长近似（弯道/混合带级时误差可达半格）。
            cellCount: belt.buildingIndices?.length ?? 0,
        });
        this._cargoJam.set(belt.index, sim);
        // 并带回压按 run 查仿真：一条 run 可能被等级变化拆成多段 path，
        // 取**第一个**建的（即链首那段）——并带汇入的是主带链首/前段，用它够了。
        if (!this._cargoJamByRun) this._cargoJamByRun = new Map();
        if (Number.isInteger(run?.id) && !this._cargoJamByRun.has(run.id)) {
            this._cargoJamByRun.set(run.id, sim);
        }
        return sim;
    }

    /**
     * 一条链的设备表，**剔除带↔带转送格**。
     *
     * 转送分拣器在分析器的逐格 `removed`/`inserted` 里已各记一份，但转送是
     * 「按分拣器运力逐件搬运」（`_stepTransfers`），不是「按需求速率取料」。
     * 两处都算会导致源格被挖两次、且速率错。所以这里把转送涉及的 (runId, cellIndex)
     * 从设备表里剔除，交给推力边搬。
     *
     * @param {Object} belt 链对象
     * @param {number} layerCapacity 单层容量
     * @returns {Array<{at: number, kind: 'sink'|'source', rate: number}>}
     */
    _devicesForBelt(belt, layerCapacity) {
        const devices = devicesForChain(
            belt.buildingIndices, this._cargoUtil, belt.arcLength, layerCapacity,
        );
        const links = this._cargoTransfers;
        if (!Array.isArray(links) || links.length === 0) return devices;
        const run = this._cargoRuns?.find((item) => item.belts?.includes(belt.index)) || null;
        if (!run) return devices;
        // 该 run 里被转送占用的格（源格与目标格）
        const taken = new Set();
        for (const link of links) {
            if (link.fromRunId === run.id && Number.isInteger(link.fromCellIndex)) {
                taken.add(link.fromCellIndex);
            }
            if (link.toRunId === run.id && Number.isInteger(link.toCellIndex)) {
                taken.add(link.toCellIndex);
            }
        }
        if (taken.size === 0) return devices;
        const n = belt.buildingIndices.length;
        return devices.filter((device) => {
            const index = Math.round((device.at / Math.max(1e-9, belt.arcLength)) * n);
            return !taken.has(index);
        });
    }

    /**
     * 按 run id 找堵塞仿真（并带回压用）。同一条 run 的第一条带就是它的链。
     * @param {number} runId
     * @returns {ReturnType<typeof createJamSim>|null}
     */
    _jamByRunId(runId) {
        return this._cargoJamByRun?.get(runId) || null;
    }

    /**
     * 推进堵塞仿真（只有 jam 模式才跑）。
     * @param {number} dt 秒
     * @returns {boolean} 是否有链状态变化（需要重绘）
     */
    _stepJam(dt) {
        if (this._cargoMode !== 'jam' || !this._cargoJam || dt <= 0) return false;
        // 并带回压要求**所有**链的仿真都已存在（主带可能比支带晚建）。
        // 惰性创建下会漏收，这里先补齐一遍（幂等，已有就跳过）。
        for (const belt of this._cargoChains ?? []) {
            if (!this._cargoJam.has(belt.index)) this._jamSimFor(belt);
        }
        // 支带要在主带**之后**推进：主带先收下上一帧推来的货并腾出空间，
        // 支带这一帧才推得进去。按 run 的 merge 依赖做一次拓扑排序，
        // 没有 merge 依赖的保持原序。
        const order = this._jamAdvanceOrder();
        let changed = false;
        for (const sim of order) {
            if (sim.advance(dt)) changed = true;
        }
        // 带↔带转送：分拣器按**运力**逐件搬运（源带抓一件、目标带收一件）。
        // 这是分带的注入速率——不能用「按需求分配到的流量」，那样分带永远不会堵。
        // 放在两条链都推进完之后，源带已按本帧位置腾/挪好。
        if (this._stepTransfers(dt)) changed = true;
        return changed;
    }

    /**
     * 带↔带转送搬运。每条边一个节拍累加器，攒够一件就尝试：
     * 源带对应位置抓一件 → 目标带对应位置放一件；任一端失败就整件回滚（回压）。
     *
     * @param {number} dt 秒
     * @returns {boolean} 是否有货被搬动
     */
    _stepTransfers(dt) {
        const links = this._cargoTransfers;
        if (!Array.isArray(links) || links.length === 0) return false;
        if (!this._transferState) this._transferState = links.map(() => ({credit: 0}));
        if (this._transferState.length !== links.length) {
            this._transferState = links.map(() => ({credit: 0}));
        }
        let changed = false;
        for (let i = 0; i < links.length; i += 1) {
            const link = links[i];
            const state = this._transferState[i];
            const from = this._jamByRunId(link.fromRunId);
            const to = this._jamByRunId(link.toRunId);
            if (!from || !to) continue;
            const capacityPerMin = Number.isFinite(link.capacity) && link.capacity > 0
                ? link.capacity : 0;
            if (!(capacityPerMin > 0)) continue;
            state.credit += (capacityPerMin / 60) * dt;
            if (state.credit < 1) continue;
            // 抓取点/放置点的弧长：按该 run 的格序 × 槽长估算（与孔图口径一致）
            // 转送两端都按**格**匹配（与分析层 `fromCellIndex`/`toCellIndex` 同源），
            // 不把格序号乘 0.6 当弧长——那在格长约 1 m 时会严重错位。
            const fromCell = Number.isInteger(link.fromCellIndex) ? link.fromCellIndex : 0;
            const toCell = Number.isInteger(link.toCellIndex) ? link.toCellIndex : 0;
            // 先看目标能不能收（省得抓了又放不回去）
            const before = to.positions.length;
            if (!to.dropInCell(toCell)) {
                state.credit = 1; // 目标满了：等（回压）
                continue;
            }
            if (from.pickInCell(fromCell)) {
                state.credit = Math.max(0, state.credit - 1);
                changed = true;
            } else {
                // 源带那个位置暂时没货（洞还没补到）：撤销刚放进去的，等下一件
                if (to.positions.length > before) to.positions.pop();
                state.credit = 1;
            }
        }
        return changed;
    }

    /**
     * 堵塞仿真的推进顺序：主带（被并带汇入的）先于支带。
     *
     * 否则支带在同一帧里向「还没腾空」的主带推货，会被无谓地回压，
     * 表现为主带看起来没被灌满、支带却在排队。
     * @returns {Array<ReturnType<typeof createJamSim>>}
     */
    _jamAdvanceOrder() {
        const sims = [...(this._cargoJam?.values() ?? [])];
        const deps = new Map();
        for (const run of this._cargoRuns ?? []) {
            if (!Number.isInteger(run.mergeTargetRunId)) continue;
            const from = this._cargoJamByRun?.get(run.id);
            const to = this._cargoJamByRun?.get(run.mergeTargetRunId);
            if (from && to && from !== to) {
                if (!deps.has(from)) deps.set(from, new Set());
                deps.get(from).add(to);
            }
        }
        if (deps.size === 0) return sims;
        const out = [];
        const seen = new Set();
        const visit = (sim, stack) => {
            if (seen.has(sim) || stack.has(sim)) return;
            stack.add(sim);
            for (const target of deps.get(sim) ?? []) visit(target, stack);
            stack.delete(sim);
            seen.add(sim);
            out.push(sim);
        };
        for (const sim of sims) visit(sim, new Set());
        return out;
    }

    /** 全部带链中心线采样点的空间哈希（格 1.2m，沿链每 0.6m 一采样），供货物板判断是否压在别条带上 */
    _buildCargoBeltGrid(belts) {
        const grid = new Map();
        const cell = 1.2;
        const keyOf = (x, y, z) => `${Math.round(x / cell)}|${Math.round(y / cell)}|${Math.round(z / cell)}`;
        for (const belt of belts) {
            for (let d = 0; d <= belt.arcLength; d += 0.6) {
                const sample = samplePathAt(belt, d);
                if (!sample) continue;
                const {x, y, z} = sample.pos;
                const key = keyOf(x, y, z);
                if (!grid.has(key)) grid.set(key, []);
                // endDist：到本链两端的较近距离——交接/并带汇入点处别链样本都在端点区，
                // 不算「压在别条带上」，见 _crossesOtherBelt。
                grid.get(key).push({beltIndex: belt.index, x, y, z, endDist: Math.min(d, belt.arcLength - d)});
            }
        }
        this._cargoBeltGrid = grid;
        this._cargoBeltGridCell = cell;
    }

    /**
     * 板中心是否落在其他带链的带面上（0.62m 内视为压线）：同链不算；
     * 别链端点区（距其链端 <0.9m 的样本）不算——那是等级交接缝/并带汇入点，
     * 货物在那里要正常显形交接，压沉会把分界处货物整段吞掉（实测回归）。
     * 真正跨越别条带时对方样本在其中段，不受此豁免影响。
     */
    _crossesOtherBelt(pos, ownIndex, ownEndDist = Infinity, ownHeadDist = Infinity) {
        // 本带两端（塔口/汇合口）附近不沉降：汇合口处别带样本多在其中段（endDist 大、
        // 不走上方豁免），只看对方会把正要并入主带的货物板整板吞掉、留假空隙
        // （28 塔并带截图实测：支带尾部缺口即此故，与仿真队列无关）
        if (Math.min(ownEndDist, ownHeadDist) < 0.9) return false;
        const grid = this._cargoBeltGrid;
        if (!grid) return false;
        const cell = this._cargoBeltGridCell || 1.2;
        const cx = Math.round(pos.x / cell);
        const cy = Math.round(pos.y / cell);
        const cz = Math.round(pos.z / cell);
        const maxDistSq = 0.62 * 0.62;
        for (let dx = -1; dx <= 1; dx += 1) {
            for (let dy = -1; dy <= 1; dy += 1) {
                for (let dz = -1; dz <= 1; dz += 1) {
                    const samples = grid.get(`${cx + dx}|${cy + dy}|${cz + dz}`);
                    if (!samples) continue;
                    for (const s of samples) {
                        if (s.beltIndex === ownIndex) continue;
                        if (s.endDist < 0.9) continue;
                        const ddx = s.x - pos.x;
                        const ddy = s.y - pos.y;
                        const ddz = s.z - pos.z;
                        if (ddx * ddx + ddy * ddy + ddz * ddz < maxDistSq) return true;
                    }
                }
            }
        }
        return false;
    }

    /**
     * 按当前纸带数据重建每条链的梳齿表，并重写一次实例矩阵。
     * 相位推进在渲染循环里做（只改矩阵，不重建几何）。
     */
    _cargoRefresh() {
        if (!this._cargoMeshes || !this._cargoChains) return;
        const phases = this._cargoPhases;
        if (!phases) return;
        const xAxis = new THREE.Vector3();
        const yAxis = new THREE.Vector3();
        const zAxis = new THREE.Vector3();
        for (const {mesh, rects, stacks, layerCounts, sprays, lanes} of this._cargoMeshes) {
            let slot = 0;
            for (const lane of lanes) {
                // 该带每块板代表几件货 → 视觉高度倍率 + 侧面分层数（按带算一次并缓存）
                // ⚠️ 必须用本链首格的容量：run 中途换带级时 run 首格容量是另一带级的
                // 绝对值，除以下游带单层容量会把层数算成 1（交接处堆叠丢失的根因）
                if (lane.stackScale === undefined) {
                    const run = this._cargoRuns?.find((item) => item.belts?.includes(lane.belt.index)) || null;
                    lane.plates = chainPlatesFor(
                        this._cargoUtil?.get(lane.belt.index)?.capacity, run?.cellCapacity, lane.belt.tier);
                    lane.stackScale = cargoStackScale(lane.plates);
                    lane.layers = Math.min(4, Math.max(1, Math.round(lane.plates) || 1));
                }
                const belt = lane.belt;
                // 增产剂供料链：整链的增产剂货按对应喷涂机的自喷涂等级补标记（逐板兜底用）
                lane.feedSprayLevel = 0;
                if (PROLIFERATOR_ITEM_IDS.has(lane.itemId) && this._sprayerFeedLevels?.size) {
                    for (const beltIndex of belt.buildingIndices ?? []) {
                        lane.feedSprayLevel = Math.max(lane.feedSprayLevel, this._sprayerFeedLevels.get(beltIndex) || 0);
                    }
                }
                // 纸带只在分析数据到位后建；没有数据时按「兜底计量供料」建一条半载纸带
                if (!belt.tape) {
                    const run = this._cargoRuns?.find((item) => item.belts?.includes(belt.index)) || null;
                    // 注：只在首次建 tape 时查一次 run；tailKind 由 _cargoTailKinds 每帧提供
                    // 没有分析数据时按「半载计量供料」兜底（与旧默认一致）
                    // 纸带只供湮灭（flow-through）渲染，堵塞模式走仿真不读 tape：
                    // 恒按 flow-through 建（旧口径按建带时刻模式建、jam 时并带链首速率为 0，
                    // 切回湮灭若 tape 未清会画空——现虽有清缓存兜底，恒定口径更稳）
                    const head = headRateForRun(run, belt.tier,
                        singleLayerCapacity(belt.tier) * FALLBACK_UTILIZATION,
                        'flow-through', lane.plates);
                    const layerCapacity = singleLayerCapacity(belt.tier);
                    const cells = this._cargoUtil;
                    const devices = devicesForChain(
                        belt.buildingIndices, cells, belt.arcLength, layerCapacity,
                    );
                    // 并带链段流量累加：几何链跨汇合点时（支带+主带同链），求解器逐格流量
                    // 在汇合格之后跳升、但该格 inserted=0（ merged flow 由求解器在链首注入）——
                    // 在流量跳升格补一个源设备（速率=跳升量/板数），让湮灭纸带密度沿链
                    // 逐段累加（分带流量在节点之后加到主带），而不是全链均匀或全链空。
                    {
                        const idxs = belt.buildingIndices || [];
                        const platesN = lane.plates || 1;
                        for (let ci = 1; ci < idxs.length; ci += 1) {
                            const prevFlow = cells?.get(idxs[ci - 1])?.flow;
                            const curFlow = cells?.get(idxs[ci])?.flow;
                            if (!Number.isFinite(prevFlow) || !Number.isFinite(curFlow) || !(curFlow > prevFlow + 1e-6)) continue;
                            if ((cells?.get(idxs[ci])?.inserted || 0) > 0) continue;
                            devices.push({
                                at: ((ci + 0.5) / idxs.length) * belt.arcLength,
                                cell: ci,
                                kind: 'source',
                                rate: (curFlow - prevFlow) / platesN,
                            });
                        }
                    }
                    belt.tape = createCargoTape({
                        length: belt.arcLength,
                        tier: belt.tier,
                        headRate: head.rate,
                        devices,
                    });
                    belt.supplyMode = head.mode;
                }
                const phase = phases.get(belt.index) ?? 0;
                let offsets;
                if (this._cargoMode === 'jam') {
                    // 堵塞模式：逐槽位仿真（货顶住不动，取一件、后面补一件）
                    const sim = this._jamSimFor(belt);
                    offsets = sim ? sim.offsets() : belt.tape.cargoOffsets(phase);
                } else {
                    offsets = belt.tape.cargoOffsets(phase);
                }
                for (const offset of offsets) {
                    if (offset > belt.arcLength + 1e-6) continue;
                    if (slot >= mesh.instanceMatrix.count) break;
                    const sample = samplePathAt(belt, offset);
                    if (!sample) continue;
                    // 货物板姿态：局部 x = 横向、y = 流向、z = 带面法向。
                    // 法向逐点取该点的径向（球面上长链用固定 up 会让板子歪出带面）。
                    yAxis.set(sample.tangent.x, sample.tangent.y, sample.tangent.z).normalize();
                    if (this.projection === 'flat') {
                        zAxis.set(0, 0, 1);
                    } else {
                        zAxis.set(sample.pos.x, sample.pos.y, sample.pos.z).normalize();
                    }
                    xAxis.crossVectors(yAxis, zAxis);
                    if (xAxis.lengthSq() < 1e-8) xAxis.set(1, 0, 0);
                    xAxis.normalize();
                    zAxis.crossVectors(xAxis, yAxis).normalize();
                    tmpMatrix.makeBasis(xAxis, yAxis, zAxis);
                    tmpPosition.set(sample.pos.x, sample.pos.y, sample.pos.z);
                    // 沿法线抬到板上表面以上：板半高 0.15 + 一点余量防 z-fighting
                    tmpPosition.addScaledVector(zAxis, CARGO_LIFT);
                    // 板中心压在别条带上时整板沉到那条带面之下：显示层级带高于货（本带除外，
                    // 本带在货下托着）；多层堆叠的板不沉的话会盖住交叉的别条带
                    if (this._crossesOtherBelt(tmpPosition, belt.index, belt.arcLength - offset, offset)) {
                        tmpPosition.addScaledVector(zAxis, -(CARGO_LIFT + PLATE_HALF_HEIGHT * lane.stackScale + 0.04));
                    }
                    tmpMatrix.setPosition(tmpPosition);
                    mesh.setMatrixAt(slot, tmpMatrix);
                    rects.setXYZW(slot, lane.uv[0], lane.uv[1], lane.uv[2], lane.uv[3]);
                    stacks.setX(slot, lane.stackScale);
                    layerCounts.setX(slot, lane.layers);
                    // 喷涂等级按板所在带格取（喷涂机在本格给下游货上标记）：格序号与
                    // devicesForChain 的等分口径一致（arcLength 等分为 n 格）
                    const cellCount = belt.buildingIndices?.length || 0;
                    const cellIndex = cellCount > 0 && belt.arcLength > 0
                        ? Math.min(cellCount - 1, Math.floor((offset / belt.arcLength) * cellCount)) : 0;
                    sprays.setX(slot, this._cargoUtil?.get(belt.buildingIndices?.[cellIndex])?.sprayLevel || lane.feedSprayLevel || 0);
                    slot += 1;
                }
            }
            mesh.count = slot;
            mesh.visible = slot > 0;
            mesh.instanceMatrix.needsUpdate = true;
            rects.needsUpdate = true;
            stacks.needsUpdate = true;
            layerCounts.needsUpdate = true;
            sprays.needsUpdate = true;
        }
        this._needsRender = true;
    }

    /** 每帧推进货物相位（只改相位值，矩阵在 _cargoRefresh 里重写） */
    _stepCargo(dt) {
        if (!this._cargoMeshes || !this._cargoChains || !this._cargoPhases || dt <= 0) return;
        // 堵塞模式：由逐槽位仿真推进（货顶住不动、取了才补），不走相位平移
        if (this._cargoMode === 'jam') {
            if (this._stepJam(dt)) this._cargoRefresh();
            return;
        }
        let moved = false;
        for (const belt of this._cargoChains) {
            if (!belt.tape) continue;
            const speed = cargoSpeed(belt.tier);
            // 相位单位是「槽位」，槽长恒为满带间距：v / 0.6 槽每秒
            const phase = (this._cargoPhases.get(belt.index) ?? 0)
                + (speed / CARGO_SPACING_FULL) * dt;
            // 只保留 64 位浮点精度内的有效位；相位语义是单调时间，不回绕
            this._cargoPhases.set(belt.index, phase % 1e9);
            moved = true;
        }
        if (moved) this._cargoRefresh();
    }

    /**
     * 分拣器（对齐 dsp2b 的 sorters.ts）：
     * 用 GLB 的 8 个部件 —— ACap/ARail（取货端）、BCap/BRail（放货端）、
     * grabber/grabberLoaded（抓手两种状态）、topBeam/arrow（按 _FRAME 逐顶点拉伸）。
     * 抓手沿折线 [A+up, ATop, BTop, B+up] 按相位往返，带货时显示 grabberLoaded。
     */
    async _buildSorterMeshes(items) {
        this._disposeSorters();
        if (!items.length) return;
        const byTier = new Map();
        for (const item of items) {
            const tier = SORTER_TIER_OF_MODEL[item.modelIndex] ?? 1;
            if (!byTier.has(tier)) byTier.set(tier, []);
            byTier.get(tier).push(item);
        }
        this._sorterLayers = [];
        const loader = new GLTFLoader();
        await Promise.all([...byTier].map(async ([tier, list]) => {
            const url = SORTER_URLS['mk' + tier];
            if (!url) return;
            let gltf;
            try {
                gltf = await loader.loadAsync(url);
            } catch (err) {
                console.warn('[sorter] 模型加载失败', tier, err);
                return;
            }
            if (this.disposed) return;
            const assets = extractSorterParts(gltf.scene);
            if (!assets.parts.size) return;
            const sorters = [];
            for (const item of list) {
                const b = item.building;
                const aIsBelt = Boolean(this._beltNodeByIndex.get(b.inputObjIdx));
                const bIsBelt = Boolean(this._beltNodeByIndex.get(b.outputObjIdx));
                const shape = buildSorterShape(b, item, {
                    aSlot: b.inputFromSlot,
                    bSlot: b.outputToSlot,
                    aIsBelt,
                    bIsBelt,
                });
                if (!shape) continue;
                sorters.push({
                    index: item.index,
                    building: b,
                    shape,
                    phaseOffset: (item.index * PHASE_STEP) % 1,
                });
                // 拾取盒按**分拣器实际体积**：
                // 沿 A→B 方向长 = 两端距离 + 端件伸出量；横向/竖向 = 端件与护轨的宽度（0.9）
                const dx = item.p2.x - item.p1.x;
                const dy = item.p2.y - item.p1.y;
                const dz = item.p2.z - item.p1.z;
                const span = Math.hypot(dx, dy, dz);
                const mid = new THREE.Vector3(
                    (item.p1.x + item.p2.x) / 2, (item.p1.y + item.p2.y) / 2, (item.p1.z + item.p2.z) / 2,
                );
                // 姿态基：前向沿 A→B，上向取中点径向，横向 = 前向 × 上向
                const fwd = new THREE.Vector3(dx, dy, dz).normalize();
                const up = mid.clone().normalize();
                let side = new THREE.Vector3().crossVectors(fwd, up);
                if (side.lengthSq() < 1e-6) side.set(1, 0, 0);
                side.normalize();
                const realUp = new THREE.Vector3().crossVectors(side, fwd).normalize();
                const sorterMatrix = new THREE.Matrix4().makeBasis(side, realUp, fwd).setPosition(mid);
                this._pickBoxes.set(b.index, {
                    kind: 'sorter',
                    matrix: sorterMatrix,
                    worldBox: new THREE.Box3().setFromCenterAndSize(mid, new THREE.Vector3(
                        Math.abs(dx) + 0.9, Math.abs(dy) + 0.9, Math.abs(dz) + 0.9,
                    )),
                    // 局部盒：x 横向 0.9、y 竖向 0.9（含护轨高度）、z 沿臂长（两端各留 0.45）
                    localBoxes: [new THREE.Box3(
                        new THREE.Vector3(-0.45, -0.45, -(span / 2 + 0.45)),
                        new THREE.Vector3(0.45, 0.45, span / 2 + 0.45),
                    )],
                });
            }
            if (!sorters.length) return;
            const layer = new SorterLayer(this.buildingGroup, tier, assets, sorters);
            this._sorterLayers.push(layer);
        }));
    }

    /** 释放分拣器层 */
    _disposeSorters() {
        for (const layer of this._sorterLayers ?? []) layer.dispose();
        this._sorterLayers = [];
    }


    /** 释放全部图标层 */
    _disposeIconLayers() {        for (const layer of this._iconLayers) layer.dispose();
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

    /** 由分析报告注入 belt index → itemId：供点击提示与货物板图标使用。 */
    setBeltItemMap(entries) {
        this._beltItemMap = entries instanceof Map ? new Map(entries) : new Map(entries || []);
        // 物品表决定货物板画哪个图标：链上物品变了就整层重建（同一帧内只重建一次）
        if (this._cargoChains) this._buildCargoMeshes();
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

    /** 点击拾取：先打建筑包围盒，命中则选中该建筑（描边 + 光环 + 通知外部），
     * 点空白处取消选中；命中传送带时额外显示传送带 tooltip（分析出的物品）。
     * 包围盒来自 _pickBoxes（加载时按建筑锚点 + 外观尺寸预计算），不依赖实例顺序，
     * 回放动画重排实例后仍然正确。
     */
    _handleClick(event) {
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

        const picked = this._pickBuilding();
        if (picked === null) {
            this._hideBeltTip();
            this.clearSelection();
            return;
        }
        const node = this._beltNodeByIndex.get(picked);
        if (node) {
            this._showBeltTip(event.clientX, event.clientY, node, this._beltItemMap.get(picked) || 0);
        } else {
            this._hideBeltTip();
        }
        this.setSelected([picked], picked);
    }

    /**
     * 射线命中的最近建筑 index；未命中返回 null。
     * 优先用世界空间包围盒（_pickBoxes）；球面模式还要判断星球遮挡。
     */
    /**
     * 射线命中的最近建筑 index；未命中返回 null。
     *
     * 用 BuildingPicker（单位立方体 × 世界矩阵 + BVH + 三角面求交），
     * 而不是世界 AABB —— 球面上的建筑经过旋转，AABB 会外扩到相邻建筑，
     * 表现为"想点的点不到、点到隔壁"。
     */
    _pickBuilding() {
        if (!this._picker) this._rebuildPicker();
        if (!this._picker) return null;
        const hits = this._picker.raycast(this._raycaster.ray);
        if (!hits.length) return null;
        // 类型优先级：建筑 > 分拣器 > 传送带。
        // 传送带铺满地面、拾取盒最多，若纯按距离取最近，几乎总点到带子——那不是用户的意图。
        // 同一优先级内才按距离取最近。
        const priority = {building: 0, sorter: 1, belt: 2};
        let best = null;
        for (const hit of hits) {
            const kind = this._picker.entries[hit.entryIndex]?.kind ?? 'building';
            const rank = priority[kind] ?? 0;
            if (best === null
                || rank < best.rank
                || (rank === best.rank && hit.distanceSquared < best.hit.distanceSquared)) {
                best = {hit, rank, kind};
            }
        }
        if (!best) return null;
        // 星球遮挡：命中点比球面交点更远 → 在背面
        if (this.projection !== 'flat') {
            sphereTmp.radius = PLANET_RADIUS;
            const surface = this._raycaster.ray.intersectSphere(sphereTmp, pickPoint2);
            if (surface && surface.distanceToSquared(this._raycaster.ray.origin) < best.hit.distanceSquared) {
                return null;
            }
        }
        return best.hit.index;
    }

    /** 按当前 _pickBoxes 重建 BVH 拾取器（建筑/带/分拣器建完后调用一次） */
    _rebuildPicker() {
        const entries = [];
        for (const [buildingIndex, entry] of this._pickBoxes) {
            if (!entry?.matrix) continue;
            entries.push({
                index: buildingIndex,
                matrix: entry.matrix,
                // 局部盒列表：模型建筑按高度分层（物流塔伞下才不会占满空气），
                // 带/分拣器/兜底盒体都是单元素数组
                localBoxes: entry.localBoxes ?? [],
                kind: entry.kind ?? 'building',
            });
        }
        this._picker = entries.length ? new BuildingPicker(entries) : null;
    }

    /** 选中一组建筑（描边；primary 额外画光环）。空数组 = 取消选中。 */
    setSelected(indexes, primary = null) {
        const next = new Set(indexes || []);
        this._selected = next;
        this._selectionPrimary = primary;
        this._syncHighlight();
        this._notifySelection();
        this._needsRender = true;
    }

    clearSelection() {
        if (this._selected.size === 0 && this._selectionPrimary === null) return;
        this._selected = new Set();
        this._selectionPrimary = null;
        this._syncHighlight();
        this._notifySelection();
        this._needsRender = true;
    }

    /** 高亮过滤（侧栏行点击联动）；传 null 清除 */
    setHighlightFilter(filter) {
        this._highlightFilter = filter || null;
        this._syncHighlight();
        this._refreshProliferatorEffects();
        this._needsRender = true;
    }

    /** 注册选中变化回调（外部 UI 用来切侧栏/显示详情） */
    _notifySelection() {
        if (!this._selectionCallback) return;
        const primary = this._selectionPrimary;
        this._selectionCallback({
            indexes: [...this._selected],
            primary,
            building: primary === null ? null : this._doc?.buildings?.[primary] ?? null,
        });
    }

    /**
     * 把当前选中/高亮状态写成每个实例的颜色：选中偏冷提亮、高亮过滤外压暗。
     * 只改实例颜色（InstanceColor），不动矩阵、不改材质、不新增 draw call，
     * 因此与回放动画（会重排实例矩阵）互不干扰。
     */
    _syncHighlight() {
        const mask = highlightMask(this._doc?.buildings || [], this._highlightFilter);
        const selected = this._selected;
        const primary = this._selectionPrimary;
        const hovered = this._hovered;
        let dirty = false;
        for (const mesh of this.meshes) {
            const indexes = mesh.userData.buildingIndexes;
            if (!Array.isArray(indexes) || mesh.userData.isBelt) continue;
            // 实例颜色通道在首次 setColorAt 前不存在；先铺一层白色
            if (!mesh.instanceColor) {
                for (let k = 0; k < indexes.length; k += 1) mesh.setColorAt(k, WHITE_COLOR);
            }
            for (let k = 0; k < indexes.length; k += 1) {
                const index = indexes[k];
                let color = WHITE_COLOR;
                if (index === primary) color = PRIMARY_COLOR;
                else if (selected.has(index)) color = SELECT_COLOR;
                else if (index === hovered) color = HOVER_COLOR;
                else if (mask !== null && !mask[index]) color = DIM_COLOR;
                mesh.setColorAt(k, color);
            }
            mesh.instanceColor.needsUpdate = true;
            dirty = true;
        }
        // 分拣器层单独分发（它在 SorterLayer 里管理自己的实例）
        for (const layer of this._sorterLayers ?? []) {
            layer.setHover(this._hovered);
            layer.setSelected(this._selected);
            layer.setHighlight(mask);
        }
        // 带体是合并 Mesh（无法逐带染色）：用叠加层画出被悬浮/选中的那几条带的高亮
        this._syncBeltHighlight();
        if (dirty) this._needsRender = true;
        this._syncSelectionMarkers();
    }

    /** 单条带的覆盖条几何：沿带宽展开的薄带，抬到带面略上方（高亮与压暗共用） */
    _beltStripGeometry(node) {
        const halfW = 0.48;
        const shape = this._lastNetwork?.shapes?.get(node.index);
        const pts = shape?.points;
        if (!pts || pts.length < 2) return null;
        const positions = [];
        const indices = [];
        const up = new THREE.Vector3();
        const tan = new THREE.Vector3();
        const side = new THREE.Vector3();
        for (let i = 0; i < pts.length; i += 1) {
            const p = pts[i];
            up.set(p.x, p.y, p.z).normalize();
            const prevP = pts[Math.max(0, i - 1)];
            const nextP = pts[Math.min(pts.length - 1, i + 1)];
            tan.set(nextP.x - prevP.x, nextP.y - prevP.y, nextP.z - prevP.z).normalize();
            side.crossVectors(tan, up).normalize();
            const lift = BELT_THICKNESS + 0.03;
            const cx = p.x + up.x * lift;
            const cy = p.y + up.y * lift;
            const cz = p.z + up.z * lift;
            positions.push(
                cx - side.x * halfW, cy - side.y * halfW, cz - side.z * halfW,
                cx + side.x * halfW, cy + side.y * halfW, cz + side.z * halfW,
            );
        }
        for (let i = 0; i < pts.length - 1; i += 1) {
            const a = i * 2;
            indices.push(a, a + 1, a + 3, a, a + 3, a + 2);
        }
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
        geo.setIndex(indices);
        return geo;
    }

    /**
     * 传送带高亮：带体是合并 Mesh，无法逐带改色。
     * 这里给被悬浮/选中的带单独画一条半透明高亮带（几何从 _beltNodes 的位置重建）。
     */
    _syncBeltHighlight() {
        if (!this._beltHighlightGroup) {
            this._beltHighlightGroup = new THREE.Group();
            this._beltHighlightGroup.renderOrder = 9;
            this.scene.add(this._beltHighlightGroup);
        }
        const group = this._beltHighlightGroup;
        while (group.children.length) {
            const child = group.children.pop();
            child.geometry?.dispose();
            child.material?.dispose();
        }
        const targets = new Set(this._selected);
        if (this._hovered !== null) targets.add(this._hovered);
        const beltTargets = [];
        for (const index of targets) {
            const node = this._beltNodeByIndex.get(index);
            if (node) beltTargets.push(node);
        }
        // 高亮过滤命中的传送带（降级设备一键定位）单独成组，覆盖条更亮以便在满屏带中认出具体哪几格
        const filterMask = highlightMask(this._doc?.buildings || [], this._highlightFilter);
        const filterBeltTargets = [];
        if (filterMask) {
            for (const node of this._beltNodeByIndex.values()) {
                if (filterMask[node.index] && !targets.has(node.index)) filterBeltTargets.push(node);
            }
        }
        if (!beltTargets.length && !filterBeltTargets.length) return;
        const material = new THREE.MeshBasicMaterial({
            color: HOLO_COLOR, transparent: true, opacity: 0.35,
            depthWrite: false, side: THREE.DoubleSide,
        });
        const filterMaterial = new THREE.MeshBasicMaterial({
            color: HOLO_COLOR, transparent: true, opacity: 0.55,
            depthWrite: false, side: THREE.DoubleSide,
        });
        const buildStrip = (node, mat) => {
            const geo = this._beltStripGeometry(node);
            if (!geo) return;
            const mesh = new THREE.Mesh(geo, mat);
            mesh.frustumCulled = false;
            group.add(mesh);
        };
        for (const node of beltTargets) buildStrip(node, material);
        for (const node of filterBeltTargets) buildStrip(node, filterMaterial);
        this._needsRender = true;
    }

    /** 选中标记：世界空间描边盒 + 主选建筑底部的脉动光环 */
    _syncSelectionMarkers() {
        if (!this._selectionMarkers) {
            const group = new THREE.Group();
            group.renderOrder = 12;
            this.scene.add(group);
            this._selectionMarkers = group;
        }
        const group = this._selectionMarkers;
        while (group.children.length) {
            const child = group.children.pop();
            child.geometry?.dispose();
            child.material?.dispose();
        }
        const markerTargets = new Set(this._selected);
        if (this._highlightFilter?.indexes) {
            for (const index of this._highlightFilter.indexes) markerTargets.add(index);
        }
        for (const index of markerTargets) {
            const entry = this._pickBoxes.get(index);
            if (!entry) continue;
            const geometry = new THREE.BoxGeometry(1, 1, 1);
            const edges = new THREE.LineSegments(
                new THREE.EdgesGeometry(geometry),
                new THREE.LineBasicMaterial({color: HOLO_COLOR, transparent: true, opacity: 0.9}),
            );
            geometry.dispose();
            edges.matrixAutoUpdate = false;
            edges.matrix.copy(entry.matrix);
            edges.matrixWorldNeedsUpdate = false;
            group.add(edges);
        }
        // 高亮过滤命中项额外加悬浮菱形 + 竖梁：描边盒太细、满屏压暗里认不出具体哪台，
        // 浮在设备上方的标记是强提醒（传送带命中项另有覆盖条，这里以建筑/分拣器为主）
        if (this._highlightFilter?.indexes?.length) {
            // 菱形/竖梁恒在最顶层：关深度测试 + 高 renderOrder，任何建筑/带体都挡不住
            const markerMat = new THREE.MeshBasicMaterial({color: HOLO_COLOR, depthTest: false, depthWrite: false});
            const markerGeo = new THREE.OctahedronGeometry(0.55);
            const beamMat = new THREE.MeshBasicMaterial({color: HOLO_COLOR, transparent: true, opacity: 0.55, depthTest: false, depthWrite: false});
            for (const index of this._highlightFilter.indexes) {
                const entry = this._pickBoxes.get(index);
                if (!entry) continue;
                const base = new THREE.Vector3().setFromMatrixPosition(entry.matrix);
                const up = base.clone().normalize();
                const isBelt = this._beltNodeByIndex.has(index);
                const markerPos = base.clone().addScaledVector(up, isBelt ? 1.7 : 3.4);
                const marker = new THREE.Mesh(markerGeo, markerMat);
                marker.position.copy(markerPos);
                marker.renderOrder = 30;
                group.add(marker);
                const beamFrom = base.clone().addScaledVector(up, isBelt ? 0.3 : 1.0);
                const beamTo = markerPos.clone().addScaledVector(up, -0.6);
                const beamLen = beamFrom.distanceTo(beamTo);
                if (beamLen > 0.05) {
                    const beam = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, beamLen, 6), beamMat);
                    beam.renderOrder = 30;
                    beam.position.copy(beamFrom).lerp(beamTo, 0.5);
                    beam.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), up);
                    group.add(beam);
                }
            }
        }
        const primaryEntry = this._selectionPrimary === null ? null : this._pickBoxes.get(this._selectionPrimary);
        if (primaryEntry) {
            const ring = new THREE.Mesh(
                new THREE.RingGeometry(0.5, 0.56, 48),
                new THREE.MeshBasicMaterial({
                    color: HOLO_COLOR, transparent: true, opacity: 0.85,
                    side: THREE.DoubleSide, depthWrite: false,
                }),
            );
            ring.matrixAutoUpdate = false;
            ring.matrix.copy(primaryEntry.matrix).multiply(RING_LIFT_MATRIX);
            ring.matrixWorldNeedsUpdate = false;
            group.add(ring);
            this._selectionRing = ring;
            this._selectionRingBase = ring.matrix.clone();
        } else {
            this._selectionRing = null;
        }
    }

    _hideBeltTip() {
        if (!this._beltTipEl) return;
        this._beltTipEl.style.display = 'none';
    }

    /**
     * 传送带箭头流动开关。
     * 关闭时箭头停在原位（静态图仍可读流向），也用于 prefers-reduced-motion。
     */
    /**
     * 货物流模式：
     * - `flow-through`（默认，末端湮灭）：货物走到链尾就离开，带子始终匀速；
     * - `jam`（堵塞模式）：链尾是硬墙，货物只能在链上压实堆积，上游被顶停。
     *
     * 切换时清掉旧孔图并重绘（相位保留，不重置动画）。
     * @param {'flow-through'|'jam'} mode
     */
    setCargoMode(mode) {
        const next = mode === 'jam' ? 'jam' : 'flow-through';
        if (this._cargoMode === next) return;
        this._cargoMode = next;
        for (const belt of this._cargoChains ?? []) belt.tape = null;
        this._cargoJam?.clear();
        this._cargoJamByRun?.clear();
        this._cargoRefresh();
    }

    /**
     * 「流向」动画总开关：统管带面箭头滚动、分拣器抓手、货物推进。
     *
     * 关闭时把 `uScroll` 归零——否则箭头会停在滚到一半的位置，看起来像「关不掉」；
     * 分拣器在下一帧收到 flow=false 后归位停靠相位；货物相位冻结、不再重写实例矩阵。
     * 重新打开时重置时间基准，避免用停机期间的时长一次性跳一大段。
     * @param {boolean} enabled
     */
    setBeltFlowEnabled(enabled) {
        const next = Boolean(enabled);
        if (this._beltFlowOn === next) return;
        this._beltFlowOn = next;
        this._flowLastAt = performance.now();
        if (!next) {
            // 停在 0：箭头回到贴图基准相位，视觉上「静止」而不是「卡住」
            for (const entry of this._beltMaterials?.values?.() ?? []) {
                entry.uniforms.uScroll.value = 0;
            }
            this._beltTime = 0;
        }
        this._needsRender = true;
    }

    /** 显示/隐藏建筑配方图标 */
    setIconsVisible(visible) {
        this._iconsVisible = visible;
        for (const layer of this._iconLayers) layer.setVisible(visible);
        this._needsRender = true;
    }

    /**
     * 注入增产/加速生效状态（来自分析报告 machineRates + spray.level）。
     *
     * 生效的机器配方图标加一圈环：环色 = 增产模式（增产/加速），环内底色 = 增产剂等级。
     * 只改逐实例颜色属性、不重建几何；在 load() 之前调用会先记下，建图标层时生效。
     *
     * @param {Array<{index: number, productionMode: number, sprayEffected: boolean}>|null} machineRates
     * @param {number} sprayLevel 0..3
     */
    setProliferatorEffects(machineRates, sprayLevel = 0) {
        this._proliferatorLevel = Number.isInteger(sprayLevel) ? sprayLevel : 0;
        this._proliferatorEffects = new Map();
        const fill = PROLIFERATOR_LEVEL_COLORS[this._proliferatorLevel] || null;
        for (const machine of machineRates || []) {
            if (!machine?.sprayEffected) continue;
            const ring = PRODUCTION_MODE_COLORS[machine.productionMode];
            if (!ring) continue;
            const effect = {ring, fill};
            // 堆叠研究站：分析器把整栈聚合到根层，报告里只有根层 index。
            // 预览只在顶层画图标，所以要把整栈每一层都映射到同一份生效信息。
            const indexes = Array.isArray(machine.stackIndexes) && machine.stackIndexes.length > 0
                ? machine.stackIndexes
                : [machine.index];
            for (const index of indexes) this._proliferatorEffects.set(index, effect);
        }
        this._refreshProliferatorEffects();
        this._needsRender = true;
    }

    /** 按当前生效表重写图标层的环色/填充色属性（无几何重建） */
    _refreshProliferatorEffects() {
        for (const layer of this._iconLayers) layer.applyEffects((index) => this._effectOf(index));
    }

    /** 单个建筑当前的环色/填充（load 里建图标时用） */
    _effectOf(buildingIndex) {
        const effect = this._proliferatorEffects.get(buildingIndex) || null;
        if (!effect) return null;
        // 高亮过滤时非命中建筑的配方填充变暗（圆环色不变），突出被高亮的设备
        if (this._highlightFilter?.indexes && !this._highlightFilter.indexes.includes(buildingIndex) && effect.fill) {
            return {ring: effect.ring, fill: effect.fill.map((c) => c * 0.3)};
        }
        return effect;
    }

    /**
     * 视角复位：球面用视锥拟合构图（frameBounds，注视点取包围点切平面中点、
     * 距离取让每个点都落在视锥内的最小值）；平面=取景内容包围盒。
     * @param {{tilt?: number, instant?: boolean}} [opts] tilt 弧度（默认 0 = 正俯视）
     */
    resetView(opts = {}) {
        if (this.projection === 'flat') return this._resetFlatView();
        // 距离用每个建筑真实包围盒的角点，保证大外廓建筑也完整入画；
        // 朝向取包围盒中点而非建筑锚点平均：密集分布会把平均值拉向一侧，
        // 另一侧就会空出一大片（俯视下尤其明显），中点法按外廓居中。
        const points = [];
        for (const entry of this._pickBoxes.values()) {
            const b = entry.worldBox;
            for (let i = 0; i < 8; i += 1) {
                points.push(new THREE.Vector3(
                    i & 1 ? b.max.x : b.min.x,
                    i & 2 ? b.max.y : b.min.y,
                    i & 4 ? b.max.z : b.min.z,
                ));
            }
        }
        if (!points.length) {
            this._rig?.flyTo({normal: new THREE.Vector3(0, 0, 1), distance: PLANET_RADIUS * 2.5, tilt: 0}, true);
            return;
        }
        const boundsBox = new THREE.Box3();
        for (const p of points) boundsBox.expandByPoint(p);
        const focusPoints = [boundsBox.getCenter(new THREE.Vector3())];
        const framing = frameBounds(points, {
            R: PLANET_RADIUS,
            fov: this.camera.fov,
            aspect: (this.container.clientWidth || 1) / (this.container.clientHeight || 1),
            tilt: opts.tilt ?? 0,
            // 0.98：蓝图尽量按实际大小铺满画面；points 用真实包围盒角点兜底不裁边
            margin: 0.98,
            focusPoints,
            minDistance: this._rig?.minDistance ?? 0,
            maxDistance: this._rig?.maxDistance ?? Infinity,
            flattenBeyond: opts.flattenBeyond,
        });
        this._rig?.flyTo(framing, opts.instant ?? true);
        this._needsRender = true;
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
            // 带体是合并的普通 Mesh（沿弧扫掠），没有实例可以逐条揭示，跳过
            if (!mesh.isInstancedMesh) continue;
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

    /**
     * 页面是否在前台显示：不可见时停转渲染循环（返回主页面后预览不再空转），
     * 恢复可见时从当前状态继续；时间戳归零使首帧步长为 0，不因离屏时长跳变。
     */
    setRenderActive(active) {
        const next = Boolean(active);
        if (this._renderActive === next || this.disposed) return;
        this._renderActive = next;
        if (!next) {
            cancelAnimationFrame(this._frameId);
            this._loopRunning = false;
            return;
        }
        this._lastFrameAt = 0;
        this._flowLastAt = 0;
        this._needsRender = true;
        if (!this._loopRunning) {
            this._frameId = requestAnimationFrame(this._renderLoop);
            this._loopRunning = true;
        }
    }

    _renderLoop() {
        this._loopRunning = false;
        if (this.disposed || !this._renderActive) return;
        this._frameId = requestAnimationFrame(this._renderLoop);
        this._loopRunning = true;
        if (this._contextLost) return;
        // 球面相机每帧推进：飞行动画、平滑缩放、按住的方向键、惯性甩动
        if (this._rig) {
            const dt = this._lastFrameAt === 0 ? 0 : Math.min((performance.now() - this._lastFrameAt) / 1000, 0.1);
            this._lastFrameAt = performance.now();
            this._mapControls?.update(dt);
            const {changed} = this._rig.update(dt);
            if (changed) {
                this._updateLights();
                this._needsRender = true;
            }
        }
        this._hoverTick?.();
        this._stepBuildAnim(performance.now());
        // 本帧时间步：动画与货物流共用一份，必须在分支之外只取一次
        const dt = this._flowLastAt === 0 ? 0 : Math.min((performance.now() - this._flowLastAt) / 1000, 0.1);
        this._flowLastAt = performance.now();
        // 「流向」开关统管三类动画：带面箭头滚动、分拣器抓手、货物推进。
        // 关掉时全部停在当前相位、不再重算矩阵（同时把每帧开销降到接近 0）。
        const flowOn = this._beltFlowOn;
        // 传送带中间轨道滚动：只推 uScroll uniform（几何完全不动，零上传）
        if (flowOn && this._beltMaterials) {
            this._beltTime += dt;
            // 游戏原速 uvSpeed × 3.529412 次/秒（1 档约 3.5 次/秒）在预览里偏快：
            // 缩到 1/3 观感更接近"看得出在动但不晃眼"。
            for (const [tier, entry] of this._beltMaterials) {
                const speed = UV_SPEED[tier] ?? 1;
                const repeats = speed * SCROLL_REPEATS_PER_UVSPEED * ANIMATION_SLOWDOWN;
                entry.uniforms.uScroll.value = (this._beltTime * repeats) % 1;
            }
        }
        // 分拣器抓手动画：不受带体材质是否存在影响（仅分拣器时也要动），
        // 且关闭时同样要喂一次 flow=false，抓手才会归位到停靠相位。
        for (const layer of this._sorterLayers ?? []) {
            if (layer.update(dt, flowOn)) this._needsRender = true;
        }
        // 货物流：跟随同一个开关。湮灭模式推相位；堵塞模式推逐槽位仿真
        // （取料/补位本身就是动态过程）。关掉时相位不动、也不重写实例矩阵。
        if (flowOn) this._stepCargo(dt);
        // 图标剔除按相机位姿每帧评估（相机静止时 cull 内部按指纹短路，零开销）；
        // 剔除结果写进 aShow 后必须重绘一帧，否则画面会停留在上一帧的显示状态
        if (this._iconsVisible && this._iconLayers.length) {
            for (const layer of this._iconLayers) {
                if (layer.cull(this.camera, this.renderer)) this._needsRender = true;
            }
        }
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
        // 带体材质随 meshes 一起 dispose（材质在 _beltMaterials 里，由 mesh.material 持有）
        this._disposeSorters();
        this._disposeCargo();
        this.scene.remove(this.buildingGroup);
        this.buildingGroup = null;
        this.meshes = [];
    }

    /** 释放全部 GPU 资源并移除画布（实例不可复用，需重新创建） */
    dispose() {
        this.disposed = true;
        cancelAnimationFrame(this._frameId);
        this.resizeObserver.disconnect();
        this._mapControls?.dispose();
        this._mapControls = null;
        if (this._onKeyDown) {
            window.removeEventListener('keydown', this._onKeyDown);
            this._onKeyDown = null;
        }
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
        if (this._selectionMarkers) {
            for (const child of [...this._selectionMarkers.children]) {
                child.geometry?.dispose();
                child.material?.dispose();
            }
            this._selectionMarkers.removeFromParent();
            this._selectionMarkers = null;
        }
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
