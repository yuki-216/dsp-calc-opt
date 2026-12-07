/**
 * 球面相机核心（移植自 dsp2b/dsp_blueprint_editor 的 cameraRig/framing，改为本项目风格）。
 *
 * 模型：注视点恒在球面上（normal），相机在注视点"后方上空"（distance + tilt），
 * 画面朝上方向是切平面内的 forward。俯仰 tilt=0 为正俯视，tilt=90° 为贴地平视。
 *
 * 为什么这样设计：
 * - 所有操作（平移/缩放/旋转/构图）都围绕"地表注视点"，不会像"自由相机"那样俯仰到极限后失去参照；
 * - 每次操作立即写回相机，于是同一帧内后续的射线检测用的是新位姿——"光标下的地面跟手"靠这个成立。
 *
 * 本项目沿用 +Z 天顶、Y 轴指北的世界系（见 surface-mapping.js）；
 * 移植时把对方的 "tangentFrame(normal)" 换成按 +Z 极轴的 east/north 计算。
 */

import * as THREE from 'three';

const FLY_SPEED = 1.8;      // 飞行动画每秒完成的比例
const ZOOM_SMOOTH = 18;     // 平滑缩放的收敛速度（1/s）
const FLING_DECAY = 4;      // 惯性衰减速度（1/s）

// 世界系极轴是 +Y（见 surface-mapping.js：position.y = sin(lat)），不是 +Z。
// 注意：建筑局部的 +Z 才是"天顶"（朝向），两者不要混淆。
const worldUp = new THREE.Vector3(0, 1, 0);
const tmpQ = new THREE.Quaternion();
const tmpV = new THREE.Vector3();
const tmpV2 = new THREE.Vector3();
const ray = new THREE.Ray();
const sphere = new THREE.Sphere();
const look = new THREE.Matrix4();

/**
 * 球面上 n 处的东、北方向。本项目 +Z 是极轴（与 surface-mapping 的 Y 轴极轴不同，
 * 这里统一到渲染器的世界系：球心原点、+Z 天顶）。
 * east = +Z × n（归一化），极点时取 +X；north = n × east。
 */
export function tangentFrame(n, east = new THREE.Vector3(), north = new THREE.Vector3()) {
    east.crossVectors(worldUp, n);
    if (east.lengthSq() < 1e-10) east.set(1, 0, 0);
    east.normalize();
    north.crossVectors(n, east).normalize();
    return { east, north };
}

/** forward 相对地理北的朝向角：0 为朝北，正值为从外面看逆时针 */
export function headingOf(normal, forward) {
    const { east, north } = tangentFrame(normal.clone().normalize(), new THREE.Vector3(), new THREE.Vector3());
    return Math.atan2(-forward.dot(east), forward.dot(north));
}

/** headingOf 的逆：朝向角 → 切平面 forward 向量 */
export function forwardFromHeading(normal, heading, out = new THREE.Vector3()) {
    const east = new THREE.Vector3();
    const north = new THREE.Vector3();
    tangentFrame(normal.clone().normalize(), east, north);
    return out.copy(north).multiplyScalar(Math.cos(heading)).addScaledVector(east, -Math.sin(heading));
}

/** 一组包围点的中心法线（球面取平均后归一化；退化时用 +Z） */
export function centerNormal(points, out = new THREE.Vector3()) {
    out.set(0, 0, 0);
    for (const p of points) out.add(p);
    if (out.lengthSq() < 1e-10) out.set(0, 0, 1);
    return out.normalize();
}

/**
 * 视锥拟合：求能框住所有包围点的相机参数。
 *
 * 球面模式下"包围盒角点"并不适合直接取平均定朝向——角点分布在曲面两侧，
 * 平均后会偏向球心，导致相机被拉远。所以这里分两步：
 * 1) 朝向：用 focusPoints（通常是建筑锚点，都在球面上）的平均值定注视方向；
 * 2) 距离：按所有 points 相对注视方向的角展宽反算，保证都落在视锥内。
 *
 * @param {THREE.Vector3[]} points 世界空间包围点（用于距离）
 * @param {{R: number, fov: number, aspect: number, tilt?: number, margin?: number,
 *          minDistance?: number, maxDistance?: number, flattenBeyond?: number,
 *          focusPoints?: THREE.Vector3[]}} opts
 *        focusPoints：定朝向用的点（缺省时退回 points 的平均）
 * @returns {{normal: THREE.Vector3, distance: number, tilt: number, base: THREE.Vector3}}
 */
export function frameBounds(points, opts) {
    const { R } = opts;
    const margin = opts.margin ?? 0.8;
    const minDistance = opts.minDistance ?? 0;
    const maxDistance = opts.maxDistance ?? Infinity;

    const normal = centerNormal(opts.focusPoints?.length ? opts.focusPoints : points);

    const tanV = Math.tan(((opts.fov / 2) * Math.PI) / 180) * margin;
    const tanH = tanV * opts.aspect;

    const solve = (tilt) => {
        const probe = poseFromView(normal, forwardFromHeading(normal, 0), R, 1, tilt);
        const dir = probe.position.clone().sub(probe.target).normalize();
        const right = new THREE.Vector3().crossVectors(probe.up, dir).normalize();
        const q = new THREE.Vector3();
        let d = 0;
        for (const p of points) {
            q.subVectors(p, probe.target);
            const z = q.dot(dir);
            // 偏移量除以 tan 得到"要多远才能把它收进视锥"；加 1 让相机不贴到点上
            d = Math.max(
                d,
                z + Math.abs(q.dot(right)) / tanH,
                z + Math.abs(q.dot(probe.up)) / tanV,
                z + 1,
            );
        }
        return Math.min(Math.max(d, minDistance), maxDistance);
    };

    const tilt = opts.tilt ?? 0;
    let distance = solve(tilt);
    if (tilt !== 0 && opts.flattenBeyond !== undefined && distance > opts.flattenBeyond) {
        distance = solve(0);
        return { normal, distance, tilt: 0, base: normal.clone().multiplyScalar(R + distance) };
    }
    return { normal, distance, tilt, base: normal.clone().multiplyScalar(R + distance) };
}

/**
 * 由注视点法线、画面朝向、距离与俯仰角求相机姿态。
 * tilt=0 时相机在注视点正上方；tilt 增大则向"画面前方"的反方向后退并抬头。
 */
export function poseFromView(normal, forward, R, distance, tilt) {
    const n = normal.clone().normalize();
    const north = forward.clone().addScaledVector(n, -forward.dot(n));
    if (north.lengthSq() < 1e-10) {
        tangentFrame(n, undefined, north);
    }
    north.normalize();
    const east = new THREE.Vector3().crossVectors(north, n);
    const target = n.clone().multiplyScalar(R);
    const d = Math.max(distance, 0);
    const c = Math.cos(tilt);
    const s = Math.sin(tilt);
    // 相机在注视点的"后方上空"：沿法线抬起 cos(tilt)，沿前方反方向后退 sin(tilt)
    const dir = n.clone().multiplyScalar(c).addScaledVector(north, -s);
    const up = n.clone().multiplyScalar(s).addScaledVector(north, c);
    const position = target.clone().addScaledVector(dir, d);
    return { target, normal: n, north, east, position, up, distance: d, tilt };
}

/**
 * 球面相机控制器（对齐对方 CameraRig 的行为：立即写回 + 飞行动画 + 平滑缩放 + 惯性）。
 */
export class CameraRig {
    constructor(camera, R) {
        this.camera = camera;
        this.R = R;
        this.normal = new THREE.Vector3(0, 0, 1);
        this.forward = new THREE.Vector3(0, 1, 0);
        this.distance = R;
        this.tilt = 0;

        this.minDistance = 0;
        this.maxDistance = Infinity;
        this.minTilt = 0;
        this.maxTilt = Math.PI / 2;

        this._anim = null;
        this._fling = null;
        this._zoomPending = { log: 0, x: 0, y: 0, anchored: false };
        this._version = 0;
        this._reported = -1;
        this.pose = null;
        this.sync();
    }

    get animating() {
        return this._anim !== null;
    }

    get heading() {
        return headingOf(this.normal, this.forward);
    }

    // ───────── 基本操作 ─────────

    /** 把整个相机绕球心旋转 q（拖动地面） */
    rotateRig(q) {
        this.normal.applyQuaternion(q).normalize();
        this.forward.applyQuaternion(q);
        this._orthonormalize();
        this.changed();
    }

    /** 注视点朝画面方向移动：right/up 为画面右方/上方的弧度 */
    panAngles(right, up) {
        const pose = this.pose;
        tmpV.copy(pose.east).multiplyScalar(right).addScaledVector(pose.north, up);
        const angle = tmpV.length();
        if (angle < 1e-12) return;
        tmpV.crossVectors(this.normal, tmpV).normalize();
        this.rotateRig(tmpQ.setFromAxisAngle(tmpV, angle));
    }

    /** 按屏幕像素平移（光标不在地面上时的后备方案）；内容随光标移动 */
    panPixels(dx, dy, viewportHeight) {
        const perPixel = this.groundPerPixel(viewportHeight) / this.R;
        this.panAngles(-dx * perPixel, dy * perPixel);
    }

    /** 注视点附近每个屏幕像素对应的地面长度 */
    groundPerPixel(viewportHeight) {
        return (this.distance * Math.tan((this.camera.fov / 2) * Math.PI / 180) * 2) / Math.max(viewportHeight, 1);
    }

    /** 转动朝向并改变俯仰角（正值 = 从外面看逆时针） */
    turn(dHeading, dTilt = 0) {
        if (dHeading !== 0) {
            this.forward.applyQuaternion(tmpQ.setFromAxisAngle(this.normal, dHeading));
            this._orthonormalize();
        }
        this.tilt = Math.min(this.maxTilt, Math.max(this.minTilt, this.tilt + dTilt));
        this.changed();
    }

    setHeading(heading) {
        forwardFromHeading(this.normal, heading, this.forward);
        this.changed();
    }

    /** 屏幕坐标（NDC，-1..1，y 向上）处的射线与星球的交点 */
    hit(x, y, out = new THREE.Vector3()) {
        ray.origin.setFromMatrixPosition(this.camera.matrixWorld);
        ray.direction.set(x, y, 0.5).unproject(this.camera).sub(ray.origin).normalize();
        sphere.radius = this.R;
        return ray.intersectSphere(sphere, out);
    }

    /**
     * 绕球心转动相机，让地面上的 anchor 点出现在屏幕 (x, y) 处。
     * 返回实际旋转；该处看不到地面时返回 null。
     */
    grab(anchor, x, y) {
        const h = this.hit(x, y, tmpV2);
        if (h === null) return null;
        const q = new THREE.Quaternion().setFromUnitVectors(h.normalize(), anchor.clone().normalize());
        this.rotateRig(q);
        return q;
    }

    /** 距离乘以 factor；给了屏幕坐标时保持该处的地面不动 */
    zoom(factor, x, y) {
        const anchor = x !== undefined && y !== undefined ? this.hit(x, y) : null;
        const d = Math.min(this.maxDistance, Math.max(this.minDistance, this.distance * factor));
        if (d === this.distance) return;
        this.distance = d;
        this.changed();
        if (anchor !== null) this.grab(anchor, x, y);
    }

    /** 平滑缩放：log 为 ln(倍数)，在随后几帧内完成；instant 时立即完成 */
    zoomSmooth(log, x, y, instant) {
        this._anim = null;
        this._fling = null;
        if (instant) {
            this.zoom(Math.exp(log), x, y);
            return;
        }
        const z = this._zoomPending;
        z.log += log;
        z.anchored = x !== undefined && y !== undefined;
        z.x = x ?? 0;
        z.y = y ?? 0;
    }

    /** 松手后的惯性：axis 为旋转轴，speed 为弧度/秒 */
    startFling(axis, speed) {
        this._fling = speed > 0 ? { axis: axis.clone().normalize(), speed } : null;
    }

    /** 飞到指定姿态（朝向默认转回正北）；instant 时直接跳过去 */
    flyTo(shot, instant) {
        this._fling = null;
        this._zoomPending.log = 0;
        const to = {
            normal: shot.normal.clone().normalize(),
            distance: shot.distance,
            tilt: shot.tilt,
            heading: shot.heading ?? 0,
        };
        if (instant) {
            this._anim = null;
            this._apply(to);
            return;
        }
        const from = {
            normal: this.normal.clone(),
            distance: this.distance,
            tilt: this.tilt,
            heading: this.heading,
        };
        // 走较短的方向转回去
        const dh = to.heading - from.heading;
        to.heading = from.heading + Math.atan2(Math.sin(dh), Math.cos(dh));
        this._anim = { from, to, k: 0 };
    }

    /** 用户开始操作时停止飞行、惯性与平滑缩放 */
    stop() {
        this._anim = null;
        this._fling = null;
        this._zoomPending.log = 0;
    }

    // ───────── 每帧 ─────────

    /** 每帧调用；返回相机这一帧是否变化与当前姿态 */
    update(dt) {
        if (this._anim) {
            const a = this._anim;
            a.k = Math.min(1, a.k + dt * FLY_SPEED);
            const e = 1 - Math.pow(1 - a.k, 3);
            const n = new THREE.Vector3().lerpVectors(a.from.normal, a.to.normal, e);
            if (n.lengthSq() < 1e-8) n.copy(a.to.normal); // 正好飞到对面
            this._apply({
                normal: n,
                distance: a.from.distance * (1 - e) + a.to.distance * e,
                tilt: a.from.tilt * (1 - e) + a.to.tilt * e,
                heading: a.from.heading * (1 - e) + a.to.heading * e,
            });
            if (a.k >= 1) this._anim = null;
        }

        const z = this._zoomPending;
        if (z.log !== 0) {
            let step = z.log * (1 - Math.exp(-dt * ZOOM_SMOOTH));
            if (Math.abs(z.log - step) < 1e-4) step = z.log;
            z.log -= step;
            const before = this.distance;
            if (z.anchored) this.zoom(Math.exp(step), z.x, z.y);
            else this.zoom(Math.exp(step));
            if (this.distance === before) z.log = 0; // 到了距离上下限
        }

        if (this._fling) {
            const f = this._fling;
            this.rotateRig(tmpQ.setFromAxisAngle(f.axis, f.speed * dt));
            f.speed *= Math.exp(-dt * FLING_DECAY);
            // 注视点附近的地面速度小于每秒 2% 画面高度时停下
            if (f.speed * this.R < this.distance * 0.02) this._fling = null;
        }

        const changed = this._reported !== this._version;
        this._reported = this._version;
        return { changed, pose: this.pose };
    }

    // ───────── 内部 ─────────

    _apply(s) {
        this.normal.copy(s.normal).normalize();
        this.distance = Math.min(this.maxDistance, Math.max(this.minDistance, s.distance));
        this.tilt = Math.min(this.maxTilt, Math.max(this.minTilt, s.tilt));
        forwardFromHeading(this.normal, s.heading, this.forward);
        this.changed();
    }

    _orthonormalize() {
        this.forward.addScaledVector(this.normal, -this.forward.dot(this.normal));
        if (this.forward.lengthSq() < 1e-10) tangentFrame(this.normal, undefined, this.forward);
        this.forward.normalize();
    }

    changed() {
        this._version += 1;
        this.sync();
    }

    /** 把当前状态写回相机 */
    sync() {
        const pose = poseFromView(this.normal, this.forward, this.R, this.distance, this.tilt);
        const camera = this.camera;
        camera.position.copy(pose.position);
        camera.up.copy(pose.up);
        look.lookAt(pose.position, pose.target, pose.up);
        camera.quaternion.setFromRotationMatrix(look);
        camera.updateMatrixWorld();
        this.pose = pose;
        return pose;
    }
}

/**
 * 拖拽手势控制器（对齐对方 MapControls；替换本项目原来的角度增量式交互）。
 *
 * - 左键拖动平移（光标下的地面跟手），右键/中键或 Shift/Ctrl+左键拖动：左右转动朝向、上下改变俯仰
 * - 滚轮/触控板捏合朝光标缩放，双击放大（Shift+双击缩小）
 * - 单指平移；双指捏合缩放、旋转、平移，双指同向上下滑动改变俯仰
 * - WASD/方向键平移，Q/E 转动，+/- 缩放
 */
const TURN_PER_PX = 0.006;
const TILT_PER_PX = 0.005;
const KEY_PAN = 0.9;
const KEY_TURN = 1.6;
const KEY_ZOOM = 1.8;
const TOUCH_DECIDE = 8;
const TOUCH_TILT_PER_PX = 0.006;
const FLING_IDLE = 60;
const FLING_MAX = 3;

const PAN_KEYS = {
    KeyW: [0, 1], ArrowUp: [0, 1],
    KeyS: [0, -1], ArrowDown: [0, -1],
    KeyA: [-1, 0], ArrowLeft: [-1, 0],
    KeyD: [1, 0], ArrowRight: [1, 0],
};
const TURN_KEYS = { KeyQ: 1, KeyE: -1 };
const ZOOM_KEYS = { Equal: -1, NumpadAdd: -1, Minus: 1, NumpadSubtract: 1 };

function isTyping(target) {
    const el = target;
    return !!el?.closest?.('input, textarea, select, [contenteditable="true"]');
}

export class MapControls {
    constructor(rig, el, keyTarget) {
        this.rig = rig;
        this.el = el;
        this.enabled = true;
        this.reducedMotion = false;
        this._pointers = new Map();
        this._drag = null;
        this._downKeys = new Set();
        this._velocity = { axis: new THREE.Vector3(), speed: 0, t: 0 };
        this._cleanups = [];

        el.style.touchAction = 'none';
        this._on(el, 'pointerdown', this._onPointerDown);
        this._on(el, 'pointermove', this._onPointerMove);
        this._on(el, 'pointerup', this._onPointerUp);
        this._on(el, 'pointercancel', this._onPointerUp);
        this._on(el, 'lostpointercapture', this._onPointerUp);
        this._on(el, 'wheel', this._onWheel, { passive: false });
        this._on(el, 'dblclick', this._onDblClick);
        this._on(el, 'contextmenu', (e) => e.preventDefault());
        this._on(keyTarget, 'keydown', this._onKeyDown);
        this._on(keyTarget, 'keyup', this._onKeyUp);
        this._on(keyTarget, 'focusout', this._clearKeys);
        this._on(window, 'blur', this._clearKeys);
    }

    /** 正在拖动（用来切换"抓取中"光标） */
    get dragging() {
        return this._drag !== null;
    }

    dispose() {
        for (const off of this._cleanups) off();
        this._cleanups = [];
    }

    /** 每帧调用，处理按住的按键 */
    update(dt) {
        if (!this.enabled || this._downKeys.size === 0 || dt === 0) return;
        let px = 0, py = 0, turn = 0, zoom = 0;
        for (const code of this._downKeys) {
            const p = PAN_KEYS[code];
            if (p) {
                px += p[0];
                py += p[1];
            }
            turn += TURN_KEYS[code] ?? 0;
            zoom += ZOOM_KEYS[code] ?? 0;
        }
        const rig = this.rig;
        if (px !== 0 || py !== 0) {
            const len = Math.hypot(px, py);
            const step = (rig.groundPerPixel(this.el.clientHeight) * this.el.clientHeight * KEY_PAN * dt) / rig.R / len;
            rig.panAngles(px * step, py * step);
        }
        if (turn !== 0) rig.turn(turn * KEY_TURN * dt);
        if (zoom !== 0) rig.zoom(Math.exp(zoom * KEY_ZOOM * dt));
    }

    // ───────── 指针 ─────────

    _ndc(x, y) {
        const rect = this.el.getBoundingClientRect();
        return [((x - rect.left) / rect.width) * 2 - 1, -((y - rect.top) / rect.height) * 2 + 1];
    }

    _hitAt(x, y) {
        const [nx, ny] = this._ndc(x, y);
        return this.rig.hit(nx, ny);
    }

    _onPointerDown = (e) => {
        if (!this.enabled) return;
        this.rig.stop();
        this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
        try {
            this.el.setPointerCapture(e.pointerId);
        } catch {
            // 合成事件没有真实指针
        }

        if (e.pointerType === 'touch') {
            this._beginTouch();
            return;
        }
        if (this._pointers.size > 1) return;
        const turn = e.button === 1 || e.button === 2
            || (e.button === 0 && (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey));
        if (turn) {
            this._drag = { kind: 'turn', x: e.clientX, y: e.clientY };
            e.preventDefault(); // 中键不要进入浏览器自动滚动
        } else if (e.button === 0) {
            this._beginPan(e.clientX, e.clientY);
        }
    };

    _beginPan(x, y) {
        this._drag = { kind: 'pan', anchor: this._hitAt(x, y), x, y };
        this._velocity.speed = 0;
    }

    _beginTouch() {
        const touches = [...this._pointers.values()].filter((p) => p.type === 'touch');
        if (touches.length === 1) {
            this._beginPan(touches[0].x, touches[0].y);
        } else if (touches.length >= 2) {
            const g = this._touchGeometry();
            this._drag = {
                kind: 'touch2',
                anchor: this._hitAt(g.mid.x, g.mid.y),
                mode: 'undecided',
                start: new Map([...this._pointers].filter(([, p]) => p.type === 'touch').slice(0, 2)
                    .map(([id, p]) => [id, { x: p.x, y: p.y }])),
                ...g,
            };
        }
    }

    /** 前两个触点的中点、距离与角度 */
    _touchGeometry() {
        const [a, b] = [...this._pointers.values()].filter((p) => p.type === 'touch');
        return {
            mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
            dist: Math.hypot(b.x - a.x, b.y - a.y),
            angle: Math.atan2(b.y - a.y, b.x - a.x),
        };
    }

    _onPointerMove = (e) => {
        const p = this._pointers.get(e.pointerId);
        if (!p) return;
        p.x = e.clientX;
        p.y = e.clientY;
        const drag = this._drag;
        if (!this.enabled || !drag) return;
        const rig = this.rig;

        if (drag.kind === 'pan') {
            this._panTo(drag, e.clientX, e.clientY, e.timeStamp);
        } else if (drag.kind === 'turn') {
            const dx = e.clientX - drag.x;
            const dy = e.clientY - drag.y;
            drag.x = e.clientX;
            drag.y = e.clientY;
            // 向右拖：场景跟着鼠标向右转；向上拖：抬起视角看向地平线
            rig.turn(-dx * TURN_PER_PX, -dy * TILT_PER_PX);
        } else {
            this._touchMove(drag);
        }
    };

    /** 平移到 (x, y)：优先让抓住的地面跟手，抓不到地面时按像素平移 */
    _panTo(drag, x, y, time) {
        const rig = this.rig;
        const [nx, ny] = this._ndc(x, y);
        let q = null;
        if (drag.anchor !== null) q = rig.grab(drag.anchor, nx, ny);
        if (q === null) {
            // 光标移到了地平线以外：按像素平移，回到地面上时重新抓取
            const before = rig.normal.clone();
            rig.panPixels(x - drag.x, y - drag.y, this.el.clientHeight);
            q = new THREE.Quaternion().setFromUnitVectors(before, rig.normal);
            drag.anchor = rig.hit(nx, ny);
        }
        drag.x = x;
        drag.y = y;
        this._trackVelocity(q, time);
    }

    _trackVelocity(q, time) {
        const v = this._velocity;
        const dt = Math.max((time - v.t) / 1000, 0.004);
        const angle = 2 * Math.acos(Math.min(1, Math.abs(q.w)));
        const speed = Math.min(angle / dt, FLING_MAX);
        if (angle > 1e-9) {
            const axis = new THREE.Vector3(q.x, q.y, q.z).multiplyScalar(Math.sign(q.w) || 1).normalize();
            // 平滑一下，避免最后一个事件的抖动决定惯性
            if (v.speed > 0 && time - v.t < FLING_IDLE) {
                v.axis.multiplyScalar(v.speed).lerp(axis.multiplyScalar(speed), 0.6);
                v.speed = v.axis.length();
                v.axis.normalize();
            } else {
                v.axis.copy(axis);
                v.speed = speed;
            }
        }
        v.t = time;
    }

    _touchMove(drag) {
        if (this._pointers.size < 2) return;
        const rig = this.rig;
        const g = this._touchGeometry();
        if (drag.mode === 'undecided') {
            const moves = [...drag.start].map(([id, s]) => {
                const p = this._pointers.get(id);
                return p ? { dx: p.x - s.x, dy: p.y - s.y } : { dx: 0, dy: 0 };
            });
            // 两根手指的移动是分开上报的：等两指都动了再判定（只动一指且动得很多时直接判定）
            const lens = moves.map((m) => Math.hypot(m.dx, m.dy));
            const enough = Math.max(...lens) >= TOUCH_DECIDE && Math.min(...lens) >= TOUCH_DECIDE / 2;
            if (!enough && Math.max(...lens) < TOUCH_DECIDE * 3) return;
            const [a, b] = moves;
            const vertical = (m) => Math.abs(m.dy) > Math.abs(m.dx) * 1.5 && Math.abs(m.dy) >= TOUCH_DECIDE / 2;
            // 两指同向上下滑动、间距基本不变：调俯仰
            drag.mode = vertical(a) && vertical(b) && Math.sign(a.dy) === Math.sign(b.dy)
                && Math.abs(g.dist - drag.dist) < TOUCH_DECIDE * 2
                ? 'tilt' : 'map';
        }
        if (drag.mode === 'tilt') {
            rig.turn(0, -(g.mid.y - drag.mid.y) * TOUCH_TILT_PER_PX);
        } else {
            if (g.dist > 1 && drag.dist > 1) rig.zoom(drag.dist / g.dist);
            // 手指顺时针转（屏幕 y 向下时角度增大），场景跟着顺时针转
            let da = g.angle - drag.angle;
            da = Math.atan2(Math.sin(da), Math.cos(da));
            rig.turn(da);
            // 缩放与旋转之后，把双指中点下的地面放回中点
            if (drag.anchor !== null) {
                const [nx, ny] = this._ndc(g.mid.x, g.mid.y);
                if (rig.grab(drag.anchor, nx, ny) === null) drag.anchor = null;
            } else {
                rig.panPixels(g.mid.x - drag.mid.x, g.mid.y - drag.mid.y, this.el.clientHeight);
                drag.anchor = this._hitAt(g.mid.x, g.mid.y);
            }
        }
        drag.mid = g.mid;
        drag.dist = g.dist;
        drag.angle = g.angle;
    }

    _onPointerUp = (e) => {
        if (!this._pointers.has(e.pointerId)) return;
        this._pointers.delete(e.pointerId);
        try {
            if (this.el.hasPointerCapture?.(e.pointerId)) this.el.releasePointerCapture(e.pointerId);
        } catch {
            // 忽略
        }
        const drag = this._drag;
        if (drag?.kind === 'touch2') {
            // 抬起一根手指：剩下的手指继续平移
            this._drag = null;
            this._beginTouch();
            this._velocity.speed = 0;
            return;
        }
        if (this._pointers.size > 0) return;
        this._drag = null;
        const v = this._velocity;
        if (drag?.kind === 'pan' && !this.reducedMotion && v.speed > 0 && e.timeStamp - v.t < FLING_IDLE) {
            this.rig.startFling(v.axis, v.speed);
        }
        v.speed = 0;
    };

    _onWheel = (e) => {
        if (!this.enabled) return;
        e.preventDefault();
        // deltaMode：0 像素，1 行，2 页
        let delta = e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 800 : 1);
        // 触控板捏合（浏览器以 ctrl+滚轮上报）的增量很小
        if (e.ctrlKey) delta *= 6;
        delta = Math.max(-400, Math.min(400, delta));
        const [nx, ny] = this._ndc(e.clientX, e.clientY);
        this.rig.zoomSmooth(delta * 0.0015, nx, ny, this.reducedMotion);
    };

    _onDblClick = (e) => {
        if (!this.enabled) return;
        const [nx, ny] = this._ndc(e.clientX, e.clientY);
        this.rig.zoomSmooth(Math.log(e.shiftKey ? 2 : 0.5), nx, ny, this.reducedMotion);
    };

    // ───────── 键盘 ─────────

    _onKeyDown = (e) => {
        if (!this.enabled || e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return;
        if (e.code in PAN_KEYS || e.code in TURN_KEYS || e.code in ZOOM_KEYS) {
            if (!this._downKeys.has(e.code)) this.rig.stop();
            this._downKeys.add(e.code);
            e.preventDefault();
        }
    };

    _onKeyUp = (e) => {
        this._downKeys.delete(e.code);
    };

    _clearKeys = () => {
        this._downKeys.clear();
    };

    _on(target, type, fn, opts) {
        target.addEventListener(type, fn, opts);
        this._cleanups.push(() => target.removeEventListener(type, fn, opts));
    }
}
