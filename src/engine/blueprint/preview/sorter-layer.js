/**
 * 分拣器渲染层（移植 dsp2b 的 sorters.ts 思路）。
 *
 * 每个等级一份 GLB（8 个部件）：
 *   ACap / ARail（取货端端件+护轨）  BCap / BRail（放货端）
 *   grabber / grabberLoaded（抓手，两种状态）
 *   topBeam / arrow（顶梁与箭头，带 _FRAME 顶点属性，需按两端拉伸）
 *
 * 摆放：ACap/ARail 用 A 端坐标系，BCap/BRail 用 B 端坐标系，
 * topBeam/arrow 逐顶点按 _FRAME 拉伸，grabber 沿折线按相位移动。
 */

import * as THREE from 'three';
import {
    endFrame, sorterShape, grabberAt, stretchVertex, cycleSeconds, grabberPhase,
    SORTER_PARTS, DEFAULT_STT, PARKED_PHASE,
} from './sorter-pose.js';
import {ANIMATION_SLOWDOWN} from './animation-scale.js';


/** 抓手在折线上往返的相位错开量（黄金比例，避免所有抓手同步） */
const PHASE_STEP = 0.6180339887;
/** 悬浮/选中/淡化 的实例颜色（与建筑预览同一套语义） */
const WHITE = new THREE.Color(1, 1, 1);
const HOVER = new THREE.Color(1.3, 1.55, 1.75);
const SELECT = new THREE.Color(1.45, 1.85, 2.3);
const DIM = new THREE.Color(0.22, 0.24, 0.27);

/** 各等级箭头贴图滚动速度（游戏 PrefabDesc.arrowSpeed 缺省值，dsp2b 同表） */
const DEFAULT_ARROW_SPEED = {1: 2, 2: 4, 3: 6, 4: 6};

/**
 * 从一个已加载的分拣器 GLB 里抽出 8 个部件。
 * @param {THREE.Object3D} scene
 * @returns {{parts: Map<string, {geometry, material}>, arrowSpeed: number, atlasTexture: THREE.Texture|null}}
 */
export function extractSorterParts(scene) {
    scene.updateMatrixWorld(true);
    const parts = new Map();
    let arrowSpeed = 0;
    for (const name of SORTER_PARTS.concat(['topBeam', 'arrow'])) {
        const node = scene.getObjectByName(name);
        if (!node) continue;
        let mesh = null;
        node.traverse((o) => {
            if (!mesh && o.isMesh) mesh = o;
        });
        if (!mesh) continue;
        // 几何直接取 mesh.geometry（**不烘焙** matrixWorld）：
        // GLB 里 BCap/BRail 带 translation=[0,0,2]、grabber 带 [0,1,1]，
        // 那只是导出时为了在编辑器里不重叠的摆放；真正的摆位由 aFrame/bFrame 负责。
        // 烘焙 matrixWorld 会把这些偏移叠两次，端件就跑到臂末端之外。
        const geometry = mesh.geometry;
        const material = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
        parts.set(name, {geometry, material});
        if (name === 'arrow' && material?.userData?.arrowSpeed !== undefined) {
            arrowSpeed = material.userData.arrowSpeed;
        }
    }
    return {parts, arrowSpeed};
}

/**
 * 构造一个分拣器的形状（两端的 glTF 轴向世界矩阵）。
 * @param {object} item {index, p1, p2, endpoints}
 * @param {object} b 蓝图建筑记录
 * @param {{aSlot: number, bSlot: number, aIsBelt: boolean, bIsBelt: boolean}} conn
 */
export function buildSorterShape(b, item, conn) {
    const tr = item.endpoints;
    const t1 = conn.aSlot >= 0 && !conn.aIsBelt ? 1 : 0;
    const t2 = conn.bSlot >= 0 && !conn.bIsBelt ? 1 : 0;
    const a = endFrame(tr[0], b.yaw, b.tilt, b.pitch);
    const bEnd = endFrame(tr[1], b.yaw2, b.tilt2, b.pitch2);
    return sorterShape(a, bEnd, t1, t2);
}

/**
 * 分拣器渲染层：管理一个等级的部件网格 + 每帧更新抓手。
 */
export class SorterLayer {
    /**
     * @param {THREE.Group} parent
     * @param {number} tier 1..4
     * @param {{parts: Map, arrowSpeed: number}} assets
     * @param {Array<{index: number, shape: object, building: object}>} sorters
     */
    constructor(parent, tier, assets, sorters) {
        this.tier = tier;
        this.sorters = sorters;
        this.group = new THREE.Group();
        this.group.name = `sorter-mk${tier}`;
        parent.add(this.group);
        this.time = 0;
        this.flowing = true;
        this.dirty = true;
        /** 实例槽位 → 建筑 index（高亮/悬浮时反查） */
        this.slotIndex = new Map();
        sorters.forEach((s2, i) => this.slotIndex.set(i, s2.building.index));
        /** 悬浮/选中/高亮过滤 */
        this.hovered = null;
        this.selected = new Set();
        this.mask = null;

        const stt = DEFAULT_STT[tier] ?? DEFAULT_STT[1];
        // 抓手周期按统一比例降速（与传送带滚动同一个常数）
        this.cycle = cycleSeconds(stt) / ANIMATION_SLOWDOWN;
        // 箭头贴图滚动速度（游戏 PrefabDesc.arrowSpeed，缺省按等级），同样降速
        this.arrowSpeed = (assets.arrowSpeed || DEFAULT_ARROW_SPEED[tier] || 2) * ANIMATION_SLOWDOWN;
        this.arrowMap = assets.parts.get('arrow')?.material?.map ?? null;

        // 实例化的部件（端件/护轨/抓手），每个部件一对 main/ghost
        this.instances = new Map();
        for (const name of SORTER_PARTS) {
            const part = assets.parts.get(name);
            if (!part) continue;
            const capacity = sorters.length;
            const mesh = new THREE.InstancedMesh(part.geometry, part.material, capacity);
            mesh.frustumCulled = false;
            mesh.count = 0;
            mesh.userData.buildingKey = `sorter-${name}`;
            this.group.add(mesh);
            this.instances.set(name, mesh);
        }

        // 顶梁/箭头：逐顶点拉伸后合并成静态网格（它们不随相位变，随两端位姿变）
        this.merged = [];
        this._buildStretched(assets, 'topBeam', false);
        this._buildStretched(assets, 'arrow', true);

        // 箭头贴图滚动需要 repeat 包裹
        if (this.arrowMap) {
            this.arrowMap.wrapS = THREE.RepeatWrapping;
            this.arrowMap.wrapT = THREE.RepeatWrapping;
        }

        this.write();
    }

    /** 顶梁/箭头：每个分拣器一份，按 _FRAME 顶点属性拉伸 */
    _buildStretched(assets, name, isArrow) {
        const part = assets.parts.get(name);
        if (!part) return;
        const geo = part.geometry;
        const pos = geo.getAttribute('position');
        const nrm = geo.getAttribute('normal');
        const uv = geo.getAttribute('uv');
        const frameAttr = geo.getAttribute('_FRAME') ?? geo.getAttribute('_frame');
        const index = geo.getIndex();
        const positions = [];
        const normals = [];
        const uvs = [];
        const indices = [];
        const tmpV = new THREE.Vector3();
        const tmpN = new THREE.Vector3();
        for (const sorter of this.sorters) {
            const base = positions.length / 3;
            for (let i = 0; i < pos.count; i += 1) {
                const frame = frameAttr && frameAttr.getX(i) > 0.5 ? 1 : 0;
                tmpV.set(pos.getX(i), pos.getY(i), pos.getZ(i));
                stretchVertex(sorter.shape, frame, tmpV, tmpV);
                positions.push(tmpV.x, tmpV.y, tmpV.z);
                if (nrm) {
                    tmpN.set(nrm.getX(i), nrm.getY(i), nrm.getZ(i));
                    const rot = new THREE.Matrix4().extractRotation(sorter.shape.stretch[frame]);
                    tmpN.transformDirection(rot);
                    normals.push(tmpN.x, tmpN.y, tmpN.z);
                }
                if (uv) {
                    // 箭头沿 v 按两端距离平铺
                    uvs.push(uv.getX(i), isArrow && frame === 1 ? sorter.shape.arrowLength : uv.getY(i));
                }
            }
            const idx = index ? index.array : Array.from({length: pos.count}, (_, i) => i);
            for (let k = 0; k < idx.length; k += 3) indices.push(base + idx[k], base + idx[k + 1], base + idx[k + 2]);
        }
        if (!positions.length) return;
        const merged = new THREE.BufferGeometry();
        merged.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
        if (normals.length) merged.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
        if (uvs.length) merged.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
        merged.setIndex(indices);
        if (!normals.length) merged.computeVertexNormals();
        merged.computeBoundingSphere();
        const mesh = new THREE.Mesh(merged, part.material);
        mesh.frustumCulled = false;
        mesh.name = name;
        this.group.add(mesh);
        this.merged.push(mesh);
    }

    /** 按当前相位写一次实例矩阵 */
    write() {
        this.dirty = false;
        const m = new THREE.Matrix4();
        for (const [name, mesh] of this.instances) {
            let n = 0;
            for (const sorter of this.sorters) {
                const shape = sorter.shape;
                let matrix = null;
                if (name === 'ACap') matrix = shape.aFrame;
                else if (name === 'BCap') matrix = shape.bFrame;
                else if (name === 'ARail') matrix = shape.aRail ? shape.aFrame : null;
                else if (name === 'BRail') matrix = shape.bRail ? shape.bFrame : null;
                else if (name === 'grabber') {
                    grabberAt(shape, this.phaseOf(sorter), m);
                    matrix = m;
                } else if (name === 'grabberLoaded') {
                    const loaded = grabberAt(shape, this.phaseOf(sorter), m);
                    matrix = loaded ? m : null;
                }
                if (!matrix) continue;
                mesh.setMatrixAt(n, matrix);
                // 悬浮/选中/淡化：用实例颜色（前提是材质支持 instanceColor）
                this._applyInstanceColor(mesh, n, sorter.building.index);
                n += 1;
            }
            mesh.count = n;
            mesh.visible = n > 0;
            mesh.instanceMatrix.needsUpdate = true;
        }
    }

    /** 给第 n 个实例写入悬浮/选中/淡化色 */
    _applyInstanceColor(mesh, n, buildingIndex) {
        if (!mesh.instanceColor) {
            // 首次着色前必须先铺一层白色，否则着色器不带 instanceColor
            for (let i = 0; i < mesh.instanceMatrix.count; i += 1) mesh.setColorAt(i, WHITE);
        }
        let color = WHITE;
        if (buildingIndex === this.hovered) color = HOVER;
        else if (this.selected.has(buildingIndex)) color = SELECT;
        else if (this.mask !== null && !this.mask[buildingIndex]) color = DIM;
        mesh.setColorAt(n, color);
        mesh.instanceColor.needsUpdate = true;
    }

    /** 悬浮建筑 index（null 清除） */
    setHover(index) {
        if (this.hovered === index) return;
        this.hovered = index;
        this.write();
    }

    /** 选中的建筑 index 集合 */
    setSelected(indices) {
        this.selected = new Set(indices);
        this.write();
    }

    /** 高亮过滤掩码（mask[i] 为 1 正常、0 淡化）；null 取消 */
    setHighlight(mask) {
        this.mask = mask;
        this.write();
    }

    phaseOf(sorter) {
        return this.flowing
            ? grabberPhase(this.time, this.cycle, sorter.phaseOffset ?? 0)
            : PARKED_PHASE;
    }

    /**
     * 推进抓手动画并写一次实例矩阵。
     * @param {number} dt 本帧时间步（秒）
     * @param {boolean} flow 「流向」开关；false 时抓手归位到停靠相位
     * @returns {boolean} 本次是否改动了实例矩阵（调用方据此置「需要重绘」）
     */
    update(dt, flow) {
        let changed = false;
        if (flow !== this.flowing) {
            this.flowing = flow;
            this.dirty = true;
            changed = true;
        }
        if (flow && dt > 0) {
            this.time += dt;
            this.dirty = true;
            changed = true;
            // 箭头贴图沿 v 滚动（游戏 sorters.ts 同款：offset.y = -(time*speed)%1）
            if (this.arrowMap) this.arrowMap.offset.y = -((this.time * this.arrowSpeed) % 1);
        }
        if (this.dirty) this.write();
        return changed;
    }

    dispose() {
        for (const mesh of this.instances.values()) mesh.dispose();
        this.instances.clear();
        for (const mesh of this.merged) {
            mesh.geometry.dispose();
            this.group.remove(mesh);
        }
        this.merged.length = 0;
        this.group.removeFromParent();
    }
}

export {PHASE_STEP};
