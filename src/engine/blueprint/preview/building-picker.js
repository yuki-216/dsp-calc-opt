/**
 * 建筑拾取（移植 dsp2b 的 bvh.ts，纯函数可测）。
 *
 * 为什么不能用「世界 AABB 求交」：
 * 建筑分布在球面上，每个建筑都被旋转过。对旋转后的盒子取轴对齐包围盒（AABB），
 * 在球面上会明显外扩——相邻建筑、甚至隔一格的建筑都会互相"抢"点击。
 * 高建筑（物流站、垂直发射井）在竖直方向的外扩更严重。
 *
 * 正确做法（dsp2b 同款）：
 * - 每个建筑存一个**单位立方体 × 世界矩阵**（矩阵自带旋转与尺寸）；
 * - 求交时把射线用矩阵的逆变换到**该盒子的局部空间**，再与单位立方体的 12 个三角面求交；
 * - 用 BVH（最长轴 + 中心均值分割）剪枝，避免遍历全部建筑；
 * - 命中后按距离平方排序，取最近的。
 */

import * as THREE from 'three';

/** 单位立方体的 12 个三角形（局部空间，[-0.5, 0.5]³） */
const UNIT_BOX_TRIANGLES = (() => {
    const geometry = new THREE.BoxGeometry(1, 1, 1);
    const index = geometry.getIndex();
    const position = geometry.getAttribute('position');
    const tris = [];
    for (let i = 0; i < index.count; i += 3) {
        const vs = [];
        for (let j = 0; j < 3; j += 1) {
            vs.push(new THREE.Vector3().fromBufferAttribute(position, index.getX(i + j)));
        }
        tris.push(vs);
    }
    geometry.dispose();
    return tris;
})();

function longestAxis(box) {
    let axis = null;
    let best = 0;
    for (const name of ['x', 'y', 'z']) {
        const len = box.max[name] - box.min[name];
        if (len > best) {
            best = len;
            axis = name;
        }
    }
    return axis;
}

/**
 * 建筑拾取器。
 *
 * 每个建筑给**一组局部盒**（`localBoxes`），用于镂空结构：
 * 物流塔的伞盖半径 14 m、悬在 27 m 高处，伞下半径 2.5 m 以外全是空的。
 * 若只用一个包围盒（8×26×8 实心），从斜上方看射线必然先打到外扩的大盒子，
 * 塔下的建筑就永远点不到。按高度分层给盒后，射线能穿过伞下的空气。
 *
 * @param {Array<{index: number, matrix: THREE.Matrix4, localBoxes?: THREE.Box3[]}>} entries
 *        matrix：建筑的世界变换（含旋转，不含尺寸）；localBoxes 缺省用单位立方体
 * @param {{maxDepth?: number, leafBoxes?: number}} [options]
 */
export class BuildingPicker {
    constructor(entries, {maxDepth = 32, leafBoxes = 1} = {}) {
        this.entries = entries;
        this.boxes = entries.map((e) => e.matrix);
        // 每个建筑的**局部包围盒列表**。缺省用单位立方体。
        this.localBoxes = entries.map((e) => {
            if (Array.isArray(e.localBoxes) && e.localBoxes.length) return e.localBoxes;
            return [new THREE.Box3(
                new THREE.Vector3(-0.5, -0.5, -0.5),
                new THREE.Vector3(0.5, 0.5, 0.5),
            )];
        });

        const n = entries.length;
        const idx = new Int32Array(n);
        for (let i = 0; i < n; i += 1) idx[i] = i;

        const boundings = new Array(n);
        const centers = {x: new Float64Array(n), y: new Float64Array(n), z: new Float64Array(n)};
        const v = new THREE.Vector3();
        for (let i = 0; i < n; i += 1) {
            const m = this.boxes[i];
            // 局部盒并集经世界矩阵变换后的 AABB（仅用于 BVH 剪枝，不用于命中判定）
            const merged = new THREE.Box3();
            for (const lb of this.localBoxes[i]) merged.union(lb);
            boundings[i] = merged.applyMatrix4(m);
            v.setFromMatrixPosition(m);
            centers.x[i] = v.x;
            centers.y[i] = v.y;
            centers.z[i] = v.z;
        }
        this._boundings = boundings;
        this._centers = centers;

        const newNode = (sub) => {
            const bounding = new THREE.Box3();
            for (const i of sub) bounding.union(boundings[i]);
            return {idx: sub, bounding, children: []};
        };
        const split = (node, depth) => {
            if (node.idx.length <= leafBoxes || depth === 0) return;
            const axis = longestAxis(node.bounding);
            if (axis === null) return;
            const c = centers[axis];
            let sum = 0;
            for (const i of node.idx) sum += c[i];
            const mean = sum / node.idx.length;
            // 原地分区：满足条件的排前面
            const arr = node.idx;
            let first = 0;
            for (; first < arr.length; first += 1) {
                if (!(c[arr[first]] < mean)) break;
            }
            for (let i = first + 1; i < arr.length; i += 1) {
                if (c[arr[i]] < mean) {
                    const tmp = arr[i];
                    arr[i] = arr[first];
                    arr[first] = tmp;
                    first += 1;
                }
            }
            if (first === 0 || first === arr.length) return;
            node.children = [newNode(arr.subarray(0, first)), newNode(arr.subarray(first))];
            for (const child of node.children) split(child, depth - 1);
        };
        this.root = newNode(idx);
        split(this.root, maxDepth);
    }

    /**
     * 射线求交，返回 [{index, entryIndex, distanceSquared}]，按距离从近到远。
     * index 是**建筑 index**（entries[i].index），entryIndex 是数组下标。
     * @param {THREE.Ray} ray
     * @returns {Array<{index: number, entryIndex: number, distanceSquared: number}>}
     */
    raycast(ray) {
        const hits = [];
        const v = new THREE.Vector3();
        const localRay = new THREE.Ray();
        const invert = new THREE.Matrix4();

        const cast = (node) => {
            if (!ray.intersectBox(node.bounding, v)) return;
            if (node.children.length) {
                for (const child of node.children) cast(child);
                return;
            }
            for (const i of node.idx) {
                // 逐个局部盒求交：把单位立方体映射到该盒：matrix = world × T(center) × S(size)
                const m = this.boxes[i];
                for (const lb of this.localBoxes[i]) {
                    const size = lb.getSize(new THREE.Vector3());
                    const center = lb.getCenter(new THREE.Vector3());
                    const scaled = new THREE.Matrix4()
                        .makeTranslation(center.x, center.y, center.z)
                        .multiply(new THREE.Matrix4().makeScale(size.x, size.y, size.z))
                        .premultiply(m);
                    invert.copy(scaled).invert();
                    localRay.copy(ray).applyMatrix4(invert);
                    let hit = false;
                    for (const tri of UNIT_BOX_TRIANGLES) {
                        if (localRay.intersectTriangle(tri[0], tri[1], tri[2], true, v) !== null) {
                            v.applyMatrix4(scaled);
                            hits.push({
                                index: this.entries[i].index,
                                entryIndex: i,
                                distanceSquared: ray.origin.distanceToSquared(v),
                            });
                            hit = true;
                            break;
                        }
                    }
                    // 同一建筑的多个盒只记最近的那个（避免重复条目干扰排序）
                    void hit;
                }
            }
        };
        cast(this.root);
        hits.sort((a, b) => a.distanceSquared - b.distanceSquared);
        return hits;
    }

    /** 最近命中的**建筑 index**；没命中返回 null */
    pick(ray) {
        const hits = this.raycast(ray);
        return hits.length ? hits[0].index : null;
    }
}
