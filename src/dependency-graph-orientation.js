/**
 * 依赖图布局方向与坐标变换
 *
 * 布局算法统一在“规范坐标”里计算：
 *   x = 层内横向（cross），y = 层级方向（along，原料→产物向下增大）
 * 最后按方向映射到画布坐标：
 *   TB 上→下: x = cross, y = along
 *   BT 下→上: x = cross, y = maxAlong - along
 *   LR 左→右: x = along, y = cross
 *   RL 右→左: x = maxAlong - along, y = cross
 *
 * 由于连线也在规范坐标里生成后再变换，LR/RL 的连线端点会自动落在图标左右两侧。
 */

export const GRAPH_DIRECTIONS = ['TB', 'BT', 'LR', 'RL'];

export const GRAPH_DIRECTION_LABELS = {
    TB: '上 → 下',
    BT: '下 → 上',
    LR: '左 → 右',
    RL: '右 → 左',
};

export function normalize_graph_direction(value) {
    return GRAPH_DIRECTIONS.includes(value) ? value : 'TB';
}

export function is_horizontal_direction(direction) {
    return direction === 'LR' || direction === 'RL';
}

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, Math.round(value)));
}

/**
 * 层间间距默认值：按设备尺寸给出。
 * - 纵向布局层沿 y 排列，参考容器高度；
 * - 横向布局层沿 x 排列，横屏更宽，默认间距更大（参考容器宽度）。
 * @param {string} direction
 * @param {{container_width?: number, container_height?: number}} size
 * @returns {number} 基础层间距（px）
 */
export function default_layer_gap(direction, {container_width = 0, container_height = 0} = {}) {
    if (is_horizontal_direction(direction)) {
        return clamp((container_width || 0) / 8, 120, 220);
    }
    return clamp((container_height || 0) / 6, 80, 120);
}

/**
 * 规范坐标 → 画布坐标
 * @param {number} x - 规范 cross 坐标
 * @param {number} y - 规范 along 坐标
 * @param {string} direction
 * @param {number} maxAlong - 规范坐标的沿层最大尺寸（用于反向映射）
 * @returns {{x: number, y: number}}
 */
export function transform_canvas_point(x, y, direction, maxAlong) {
    switch (direction) {
        case 'BT':
            return {x, y: maxAlong - y};
        case 'LR':
            return {x: y, y: x};
        case 'RL':
            return {x: maxAlong - y, y: x};
        default:
            return {x, y};
    }
}

/**
 * 画布坐标 → 规范坐标（transform_canvas_point 的逆；maxAlong 同口径）。
 * 拖动后的节点位置以画布坐标存储，连线端点需回到规范坐标生成路径时用。
 * @param {number} x - 画布坐标 x
 * @param {number} y - 画布坐标 y
 * @param {string} direction
 * @param {number} maxAlong
 * @returns {{x: number, y: number}}
 */
export function inverse_canvas_point(x, y, direction, maxAlong) {
    switch (direction) {
        case 'BT':
            return {x, y: maxAlong - y};
        case 'LR':
            return {x: y, y: x};
        case 'RL':
            return {x: y, y: maxAlong - x};
        default:
            return {x, y};
    }
}

/** 变换 SVG path（只含 M/C 坐标对） */
export function transform_path_d(path_d, direction, maxAlong) {
    if (direction === 'TB') return path_d;
    return path_d.replace(/(-?\d+(?:\.\d+)?)[ ,]+(-?\d+(?:\.\d+)?)/g, (_match, xs, ys) => {
        const point = transform_canvas_point(Number(xs), Number(ys), direction, maxAlong);
        return `${point.x} ${point.y}`;
    });
}
