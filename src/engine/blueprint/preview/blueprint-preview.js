/**
 * 蓝图 3D 预览器（Three.js）：蓝图串/文档 → 行星球面场景。
 *
 * 职责：挂载容器、按 modelIndex 实例化渲染建筑（每类一个 draw call）、
 * 分拣器按双端点拉伸、点选拾取、视角复位、资源释放与 WebGL 上下文丢失恢复。
 * 边界：只吃解码后的 Document（编解码层解耦）；简化盒体外观，不做传送带带体与货物动画；
 * 预览落位是"建议纬带"语义，不代表游戏粘贴校验（见蓝图生成 v1 方案 §7）。
 */

import * as THREE from 'three';
import {computeAreaOrigins, buildingWorldEndpoints, buildingWorldTransform} from './surface-mapping.js';
import {MODEL_APPEARANCE, FALLBACK_APPEARANCE} from './building-appearance.js';
import {resolveModelKey, isProceduralModel, buildingKind} from './catalog.js';
import {ModelLibrary} from './model-library.js';
import {IconLayer} from './icon-layer.js';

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

/** 动态小方盒着色器：uTime 相位动画，盒子从 aStart 匀速移动到 aEnd（循环） */
const BELT_ITEM_VERTEX = `
uniform float uTime;
attribute vec3 aStart;
attribute vec3 aEnd;
attribute float aPhase;
attribute float aFreq;
void main() {
    float t = fract(uTime * aFreq + aPhase);
    vec3 center = mix(aStart, aEnd, t);
    vec4 mv = modelViewMatrix * vec4(center, 1.0);
    mv.xyz += position; // 视图空间小立方偏移，无需定向
    gl_Position = projectionMatrix * mv;
}
`;

const BELT_ITEM_FRAGMENT = `
uniform vec3 uColor;
void main() {
    gl_FragColor = vec4(uColor, 1.0);
    #include <colorspace_fragment>
}
`;

/** 模型坐标约定修正：GLB 为 Y-up，本渲染器局部 +Z 为天顶，绕 X 轴 +90° 对齐 */
const MODEL_UP_FIX = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);

const PLANET_RADIUS = 200;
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
const bFwd = new THREE.Vector3();
const bSide = new THREE.Vector3();
const bDir = new THREE.Vector3();

/**
 * 分拣器臂的实例矩阵：正交基直接构造（免偏航符号推导）——
 * 模型 +Y（上）对齐径向、模型 +Z（前向/臂轴）对齐 p1→p2 切向，自然尺寸不拉伸。
 * @param {{p1: {x:number,y:number,z:number}, p2: {x:number,y:number,z:number}}} item
 * @returns {THREE.Matrix4}
 */
function sorterArmMatrix(item) {
    const mid = new THREE.Vector3((item.p1.x + item.p2.x) / 2, (item.p1.y + item.p2.y) / 2, (item.p1.z + item.p2.z) / 2);
    const up = new THREE.Vector3().copy(mid).normalize();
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
     *          onError?: (err: Error) => void}} [options]
     */
    constructor(container, options = {}) {
        this.container = container;
        this.onSelect = options.onSelect || (() => {});
        this.onError = options.onError || (() => {});
        this.buildingGroup = null;
        this.meshes = [];
        this.instanceToBuilding = [];
        this.selectedBuildingIndex = -1;
        this.disposed = false;

        this.scene = new THREE.Scene();
        this.scene.background = new THREE.Color(0x0b0e14);

        this.camera = new THREE.PerspectiveCamera(50, 1, 0.5, 4000);

        this.renderer = new THREE.WebGLRenderer({antialias: true});
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
        container.appendChild(this.renderer.domElement);
        this.renderer.domElement.style.display = 'block';
        this.renderer.domElement.style.width = '100%';
        this.renderer.domElement.style.height = '100%';
        this.renderer.domElement.style.touchAction = 'none';

        // 贴地跟随视角：相机始终悬停在目标点正上方、视线沿径向垂直球面（与球面相切），
        // 拖拽平移 = 在球面上移动中心点，滚轮/捏合 = 改变悬停高度
        this._view = {lat: 0.3, lon: 0.6, dist: 600, pitch: 90, heading: 0};
        this._iconLayers = [];
        this._iconsVisible = true;
        this._beltItemMaterials = [];
        this._startTime = performance.now();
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

    /** 行星球体（全亮无光照）+ 四档纬带界线 */
    _buildEnvironment() {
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
                if (e.ctrlKey) {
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
                    this._zoomBy(this._pinchDist / Math.max(dist, 1));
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
            if (!dragStart) return;
            const moved = Math.hypot(e.clientX - dragStart.x, e.clientY - dragStart.y);
            if (moved > 5) return;
            this._pick(e);
        });
        canvas.addEventListener('pointercancel', releasePointer);
        canvas.addEventListener('wheel', (e) => {
            e.preventDefault();
            this._zoomBy(Math.exp(e.deltaY * 0.0012));
        }, {passive: false});
        // 上下文丢失：阻止默认（否则浏览器会移除画布），并暂停渲染等待恢复
        canvas.addEventListener('webglcontextlost', (e) => {
            e.preventDefault();
            this._contextLost = true;
        });
        canvas.addEventListener('webglcontextrestored', () => {
            this._contextLost = false;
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
        const origin = this._origins?.[building?.areaIndex];
        if (!building || !origin) return;
        this.selectedBuildingIndex = buildingIndex;
        const {position, lat, lon} = buildingWorldTransform(origin, building);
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

        // 四路分桶：传送带（连接流）/ GLB 模型 / 兜底盒体 / 分拣器（真模型双端臂）
        const modelBuckets = new Map();
        const beltBuckets = new Map();
        const boxBuckets = new Map();
        const sorterItems = [];
        const neededKeys = [];
        const positionsById = new Map();
        for (let i = 0; i < doc.buildings.length; i++) {
            const b = doc.buildings[i];
            const origin = origins[b.areaIndex];
            if (!origin) continue;
            const wt = buildingWorldTransform(origin, b);
            positionsById.set(b.index, wt.position);
            if (buildingKind(b.itemId) === 'sorter') {
                const {p1, p2} = buildingWorldEndpoints(origin, b);
                const modelKey = resolveModelKey(b.itemId, b.modelIndex);
                sorterItems.push({index: i, p1, p2, modelKey});
                if (modelKey) neededKeys.push(modelKey);
                continue;
            }
            if (buildingKind(b.itemId) === 'belt') {
                if (!beltBuckets.has(b.modelIndex)) beltBuckets.set(b.modelIndex, []);
                beltBuckets.get(b.modelIndex).push({index: i, b, position: wt.position});
                continue;
            }
            const modelKey = resolveModelKey(b.itemId, b.modelIndex);
            if (modelKey && !isProceduralModel(modelKey)) {
                if (!modelBuckets.has(modelKey)) modelBuckets.set(modelKey, []);
                modelBuckets.get(modelKey).push({index: i, position: wt.position, lat: wt.lat, lon: wt.lon, yaw: b.yaw, modelIndex: b.modelIndex});
                neededKeys.push(modelKey);
            } else {
                // 未知类型或无模型兜底：按外观表程序化盒体
                if (!boxBuckets.has(b.modelIndex)) boxBuckets.set(b.modelIndex, []);
                boxBuckets.get(b.modelIndex).push({index: i, position: wt.position, lat: wt.lat, lon: wt.lon, yaw: b.yaw});
            }
        }
        await this._library.loadMany(neededKeys, onProgress);

        this.meshes = [];
        this.instanceToBuilding = [];
        // 建筑顶高（图标悬挂用）与建筑包围球（自行累积，不依赖 three 的实例包围盒 API）
        this._buildingTops = new Map();
        this._disposeIconLayers();
        this._buildingsBox = new THREE.Box3();
        this._buildBeltNetwork(beltBuckets, positionsById);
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
                // 图标中心 = 建筑基点 + 径向 × (顶高 + 悬浮间距)
                const up = bUp.set(pos.x, pos.y, pos.z).normalize();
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

    /**
     * 传送带网络（参考项目同思路，GLB 为空节点 → 程序化生成）：
     * 节点小方块（每格一个）+ 细连接线（本格中心 → 输出目标中心）+ 动态小方盒
     * （GPU 相位动画：uTime × 等级带速 / 段长，零每帧 CPU 开销），全部实例化、按等级分色。
     */
    _buildBeltNetwork(beltBuckets, positionsById) {
        const VISUAL_SPEED = 2.5;                   // 视觉动画速度（世界单位/秒）：与真实带速无关，肉眼可辨即可
        const ITEM_SPACING = 0.45;                  // 小方盒间距（世界单位，每段 2~3 盒成列车）

        for (const [modelIndex, bucket] of beltBuckets) {
            const appearance = MODEL_APPEARANCE[modelIndex] || FALLBACK_APPEARANCE;
            const color = appearance.color ?? FALLBACK_APPEARANCE.color;
            const speed = VISUAL_SPEED;

            // 1) 节点小方块：每格一个，位置即格中心（立方体无需定向）
            const nodeGeo = new THREE.BoxGeometry(0.42, 0.42, 0.42);
            const nodeMesh = new THREE.InstancedMesh(
                nodeGeo,
                new THREE.MeshBasicMaterial({color}),
                bucket.length,
            );
            const nodeIndices = new Array(bucket.length);
            for (let k = 0; k < bucket.length; k++) {
                const item = bucket[k];
                tmpPosition.set(item.position.x, item.position.y, item.position.z);
                tmpMatrix.compose(tmpPosition, tmpQuat.identity(), tmpScale);
                nodeMesh.setMatrixAt(k, tmpMatrix);
                nodeIndices[k] = item.index;
                this._buildingsBox.expandByPoint(tmpPosition);
            }
            nodeMesh.instanceMatrix.needsUpdate = true;
            nodeMesh.userData.buildingIndices = nodeIndices;
            nodeMesh.userData.buildingKey = modelIndex;
            this.buildingGroup.add(nodeMesh);
            this.meshes.push(nodeMesh);

            // 2) 细连接线 + 3) 动态小方盒：逐段收集，按有无输出分流
            const rodItems = [];
            const itemDescs = [];
            for (let k = 0; k < bucket.length; k++) {
                const item = bucket[k];
                const b = item.b;
                const target = b.outputObjIdx >= 0 ? positionsById.get(b.outputObjIdx) : null;
                if (!target) continue;
                const start = item.position;
                bDir.set(target.x - start.x, target.y - start.y, target.z - start.z);
                const len = bDir.length();
                if (len < 0.2) continue;
                rodItems.push({start, target, len});
                const count = Math.max(1, Math.round(len / ITEM_SPACING));
                const freq = speed / len;
                for (let n = 0; n < count; n++) {
                    itemDescs.push({start, target, phase: n / count, freq});
                }
            }
            if (rodItems.length) {
                // 细线：截面 0.16 的细杆，中心到中心
                const rodGeo = new THREE.BoxGeometry(1, 1, 1);
                const rodMesh = new THREE.InstancedMesh(
                    rodGeo,
                    new THREE.MeshBasicMaterial({color}),
                    rodItems.length,
                );
                for (let k = 0; k < rodItems.length; k++) {
                    const seg = rodItems[k];
                    bUp.set(seg.start.x, seg.start.y, seg.start.z).normalize();
                    bFwd.set(seg.target.x - seg.start.x, seg.target.y - seg.start.y, seg.target.z - seg.start.z);
                    bSide.crossVectors(bUp, bFwd).normalize();
                    bax.copy(bFwd);
                    bay.copy(bSide).multiplyScalar(0.14);
                    baz.copy(bUp).multiplyScalar(0.14);
                    tmpMatrix.makeBasis(bax, bay, baz);
                    tmpPosition.set((seg.start.x + seg.target.x) / 2, (seg.start.y + seg.target.y) / 2, (seg.start.z + seg.target.z) / 2);
                    tmpMatrix.setPosition(tmpPosition);
                    rodMesh.setMatrixAt(k, tmpMatrix);
                }
                rodMesh.instanceMatrix.needsUpdate = true;
                rodMesh.frustumCulled = false;
                this.buildingGroup.add(rodMesh);
                // 细线不参与拾取（属于带的视觉表现，与节点共享拾取入口即可）
            }
            if (itemDescs.length) {
                // 动态小方盒：InstancedBufferGeometry + uTime 相位动画
                const cubeTemplate = new THREE.BoxGeometry(0.22, 0.22, 0.22);
                const geo = new THREE.InstancedBufferGeometry();
                geo.index = cubeTemplate.index;
                geo.setAttribute('position', cubeTemplate.getAttribute('position'));
                const starts = new Float32Array(itemDescs.length * 3);
                const ends = new Float32Array(itemDescs.length * 3);
                const phases = new Float32Array(itemDescs.length);
                const freqs = new Float32Array(itemDescs.length);
                itemDescs.forEach((d, i) => {
                    starts.set([d.start.x, d.start.y, d.start.z], i * 3);
                    ends.set([d.target.x, d.target.y, d.target.z], i * 3);
                    phases[i] = d.phase;
                    freqs[i] = d.freq;
                });
                geo.setAttribute('aStart', new THREE.InstancedBufferAttribute(starts, 3));
                geo.setAttribute('aEnd', new THREE.InstancedBufferAttribute(ends, 3));
                geo.setAttribute('aPhase', new THREE.InstancedBufferAttribute(phases, 1));
                geo.setAttribute('aFreq', new THREE.InstancedBufferAttribute(freqs, 1));
                geo.instanceCount = itemDescs.length;
                const material = new THREE.ShaderMaterial({
                    uniforms: {uTime: {value: 0}, uColor: {value: new THREE.Color(color)}},
                    vertexShader: BELT_ITEM_VERTEX,
                    fragmentShader: BELT_ITEM_FRAGMENT,
                });
                this._beltItemMaterials.push(material);
                const mesh = new THREE.Mesh(geo, material);
                mesh.frustumCulled = false;
                this.buildingGroup.add(mesh);
                cubeTemplate.dispose();
            }
        }
    }    /**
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
            const matrices = bucket.map((item) => sorterArmMatrix(item));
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
    }

    /** 视角复位：中心对准建筑群包围球中心，悬停高度按半径取可视距离 */
    resetView() {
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
        this.camera.aspect = width / height;
        this.camera.updateProjectionMatrix();
    }

    _renderLoop() {
        if (this.disposed) return;
        this._frameId = requestAnimationFrame(this._renderLoop);
        if (this._contextLost) return;
this.renderer.render(this.scene, this.camera);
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
        this._beltItemMaterials = [];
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
