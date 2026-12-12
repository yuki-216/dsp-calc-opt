/**
 * 传送带货物板（移植 dsp2b 的 cargo.ts：倒角方块 + 顶面物品图标）。
 *
 * 游戏里带上的货物是一个 0.5 × 0.3 × 0.5 的小板，顶面画所运物品的图标。
 * 用实例属性 `cargoIcon` 携带**该实例要画的图集格下标**，着色器按格取色：
 * 顶面 uv 在 [0,1] 内 → 画图标；倒角 uv 为 UV_NONE → 画深色侧壁；
 * 平侧面 uv 为 (u, -t) → 画侧壁并按货物喷涂等级叠加 inc 箭头标记（官方 cargo-inst 的 _IncArrowNumber1..3）。
 *
 * 几何约定（与 dsp2b 一致）：局部 x 右、y 前（流向）、z 上，中心在原点。
 * 只建顶面 + 4 个倒角 + 4 个侧面，没有底面（带面挡住，看不见）。
 *
 * 纯函数模块（只依赖 three 的 BufferGeometry），便于单测。
 */

import * as THREE from 'three';

/** 货物板半边长（米）：游戏 cargoMesh 的 0.5 × 0.3 × 0.5 */
export const PLATE_HALF = 0.25;
/** 半高（米） */
export const PLATE_HALF_HEIGHT = 0.15;
/** 顶面倒角宽度（米） */
export const PLATE_BEVEL = 0.06;
/**
 * 非平侧面顶点的 uv 哨兵值：着色器看到 -2 就画侧壁色（倒角面）。
 * 平侧面用 (u, -t) 编码的 uv（t=0 底边、1 顶边）承载喷涂箭头，不与顶面/倒角冲突。
 */
export const UV_NONE = -2;

/**
 * 货物板几何：18 个三角形（顶面 2 + 倒角 4×2 + 侧面 4×2）。
 * 顶面 uv 覆盖 0..1（图标朝 +y 即流向），倒角与侧面 uv 全为 UV_NONE。
 * @returns {THREE.BufferGeometry}
 */
export function cargoPlateGeometry() {
    const h = PLATE_HALF;
    const i = PLATE_HALF - PLATE_BEVEL;
    const zTop = PLATE_HALF_HEIGHT;
    const zMid = PLATE_HALF_HEIGHT - PLATE_BEVEL;
    const zBot = -PLATE_HALF_HEIGHT;
    const positions = [];
    const uvs = [];
    /** 四边形 a→b→c→d（从外侧看逆时针）拆两个三角形 */
    const quad = (a, b, c, d, uv) => {
        for (const p of [a, b, c, a, c, d]) positions.push(p[0], p[1], p[2]);
        const u = uv ?? [UV_NONE, UV_NONE, UV_NONE, UV_NONE, UV_NONE, UV_NONE, UV_NONE, UV_NONE];
        for (const k of [0, 1, 2, 0, 2, 3]) uvs.push(u[k * 2], u[k * 2 + 1]);
    };
    quad(
        [-i, -i, zTop], [i, -i, zTop], [i, i, zTop], [-i, i, zTop],
        [0, 0, 1, 0, 1, 1, 0, 1],
    );
    // 四个角：先画倒角（顶面边 → 侧面顶边），再画侧面
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    for (let k = 0; k < 4; k += 1) {
        const [ax, ay] = corners[k];
        const [bx, by] = corners[(k + 1) % 4];
        quad(
            [ax * h, ay * h, zMid], [bx * h, by * h, zMid],
            [bx * i, by * i, zTop], [ax * i, ay * i, zTop],
        );
        // 平侧面：uv 编码 (u 沿面宽 0..1, -t 高度 0(底)..1(顶))，供侧面喷涂箭头标记
        quad(
            [ax * h, ay * h, zBot], [bx * h, by * h, zBot],
            [bx * h, by * h, zMid], [ax * h, ay * h, zMid],
            [0, 0, 1, 0, 1, -1, 0, -1],
        );
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geometry.computeVertexNormals();
    return geometry;
}

/** 货物板顶面 / 侧面颜色（线性空间，与 dsp2b 同值） */
export const CARGO_TOP_COLOR = new THREE.Color().setRGB(0.80, 0.85, 0.90, THREE.SRGBColorSpace);
export const CARGO_SIDE_COLOR = new THREE.Color().setRGB(0.32, 0.38, 0.46, THREE.SRGBColorSpace);
/** 喷涂箭头颜色：游戏 cargo-inst 材质的 _IncArrowColor（官方原值） */
export const CARGO_INC_COLOR = new THREE.Color().setRGB(0.99, 0.585, 0.366, THREE.SRGBColorSpace);
/** 图标在顶面占的比例（1.0 = 铺满，1.12 再放大一点让图标不留白边） */
export const CARGO_ICON_ZOOM = 1.12;

/**
 * 堆叠层数 → 货物板视觉高度倍率。
 *
 * 分析层的容量含集装层数（4 层塔出带 = 1440 件/min），渲染只画一排板，
 * 一块板代表「一叠货」。要让画面读得出这一叠有几件，就把板**长高**：
 * 1 层保持原高度，4 层约 2.8 倍高——不做满 4 倍是因为满 4 倍会顶到上层
 * 建筑的拾取盒；2.8 倍在俯视下已经能明确区分 1 / 2 / 4 层。
 *
 * 底边固定在带面上（顶点着色器按底面锚点缩放），所以变高只向上长。
 *
 * @param {number} layers 层数（1..4）
 * @returns {number} 高度倍率
 */
export function cargoStackScale(layers) {
    const n = Math.min(4, Math.max(1, Math.round(Number(layers)) || 1));
    if (n <= 1) return 1;
    // 1→1.0、2→1.6、3→2.2、4→2.8：线性递增，末档略快
    return 1 + (n - 1) * 0.6;
}
