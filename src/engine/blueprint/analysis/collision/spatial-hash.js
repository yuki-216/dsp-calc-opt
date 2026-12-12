/**
 * 三维空间哈希（8 m 网格）：静态 OBB 与带段/节点的宽相位。
 *
 * 8 m 无游戏原生依据，是源项目自写的加速结构；只影响性能，不改变窄相位结论。
 * 负坐标向负无穷取整，保证跨 0 边界不漏。
 */

const DEFAULT_CELL_SIZE = 8;

/**
 * @param {number} [cellSize]
 * @returns {Object}
 */
export function createSpatialHash(cellSize = DEFAULT_CELL_SIZE) {
    const cells = new Map();
    const keyOf = (x, y, z) => `${x},${y},${z}`;

    return {
        cellSize,
        /**
         * 按 AABB 登记一个条目。
         * @param {number} id
         * @param {{min: number[], max: number[]}} bounds
         */
        insert(id, bounds) {
            const low = bounds.min.map((value) => Math.floor(value / cellSize));
            const high = bounds.max.map((value) => Math.floor(value / cellSize));
            for (let x = low[0]; x <= high[0]; x += 1) {
                for (let y = low[1]; y <= high[1]; y += 1) {
                    for (let z = low[2]; z <= high[2]; z += 1) {
                        const key = keyOf(x, y, z);
                        if (!cells.has(key)) cells.set(key, []);
                        cells.get(key).push(id);
                    }
                }
            }
        },
        /**
         * 查询与 AABB 覆盖同一网格的条目（可能重复，调用方去重）。
         * @param {{min: number[], max: number[]}} bounds
         * @returns {number[]}
         */
        query(bounds) {
            const low = bounds.min.map((value) => Math.floor(value / cellSize));
            const high = bounds.max.map((value) => Math.floor(value / cellSize));
            const result = [];
            for (let x = low[0]; x <= high[0]; x += 1) {
                for (let y = low[1]; y <= high[1]; y += 1) {
                    for (let z = low[2]; z <= high[2]; z += 1) {
                        const bucket = cells.get(keyOf(x, y, z));
                        if (bucket) result.push(...bucket);
                    }
                }
            }
            return result;
        },
        size() {
            return cells.size;
        },
    };
}

/**
 * 点半径包围盒。
 * @param {number[]} point
 * @param {number} radius
 * @returns {{min: number[], max: number[]}}
 */
export function pointBounds(point, radius) {
    return {
        min: [point[0] - radius, point[1] - radius, point[2] - radius],
        max: [point[0] + radius, point[1] + radius, point[2] + radius],
    };
}

/**
 * 线段包围盒（加半径）。
 * @param {number[]} a
 * @param {number[]} b
 * @param {number} radius
 * @returns {{min: number[], max: number[]}}
 */
export function segmentBounds(a, b, radius) {
    return {
        min: [
            Math.min(a[0], b[0]) - radius,
            Math.min(a[1], b[1]) - radius,
            Math.min(a[2], b[2]) - radius,
        ],
        max: [
            Math.max(a[0], b[0]) + radius,
            Math.max(a[1], b[1]) + radius,
            Math.max(a[2], b[2]) + radius,
        ],
    };
}

export {DEFAULT_CELL_SIZE};
