/**
 * 3D 标记图标的落位（传送带物品标记 / 分拣器过滤物品 / 物流塔槽位物品）。
 *
 * 与 dsp2b 同源：
 * - 传送带标记：带节点正上方 0.9 m（`beltIconTrans` 同思路）；
 * - 分拣器过滤：分拣器臂中点上方（dsp2b 取取货端 0.3 m，这里抬高到臂顶之上更好读）；
 * - 物流塔槽位：12 个物流口在塔身中部环形排布（`desc.slotPoses` 来自预制体
 *   `insertPoses`，是本体的接口点，不是塔顶）。塔顶那圈悬浮图标已去掉，
 *   槽位标记改为贴在塔身接口高度。
 *
 * 纯函数，便于单测。
 */

/** 一个蓝图格的世界长度（与 surface-mapping 的 LATITUDE_STEP 同量级，dsp2b 用 1.256） */
const SLOT_RING_NEAR = 1.256;
const SLOT_RING_FAR = 2.7;

/**
 * 物流塔 12 个物流槽的局部坐标 [x 右, y 前]（米），顺序与游戏参数 slots[0..11] 一致。
 * 与 dsp2b `stationSlotTrans` 同表。
 */
export const STATION_SLOT_OFFSETS = (() => {
    const o1 = SLOT_RING_NEAR;
    const o2 = SLOT_RING_FAR;
    return [
        [o1, o2], [0, o2], [-o1, o2],
        [-o2, o1], [-o2, 0], [-o2, -o1],
        [-o1, -o2], [0, -o2], [o1, -o2],
        [o2, -o1], [o2, 0], [o2, o1],
    ];
})();

/** 传送带物品标记的悬浮高度（米） */
export const BELT_MARKER_LIFT = 0.9;
/** 分拣器过滤物品标记的悬浮高度（米，相对臂中点） */
export const SORTER_MARKER_LIFT = 1.2;
/**
 * 物流塔槽位标记的高度占塔高的比例。
 *
 * 游戏里 12 个物流口是塔身中部环形的 `insertPoses` 接口（行星塔高约 26 m、星际塔约 35 m），
 * 塔顶是伞状结构。按包围盒顶高的 62% 放，正好落在塔身接口那一圈，不挡塔顶。
 */
export const STATION_SLOT_HEIGHT_RATIO = 0.62;

/**
 * 物流塔某槽位的世界落点。
 * @param {{x:number,y:number,z:number}} base 塔基点
 * @param {{x:number,y:number,z:number}} right 塔局部 +X（右）
 * @param {{x:number,y:number,z:number}} forward 塔局部 +Y（前）
 * @param {{x:number,y:number,z:number}} up 塔局部 +Z（天顶）
 * @param {[number, number]} offset STATION_SLOT_OFFSETS 的一项
 * @param {number} height 接口高度（米，相对塔基）
 */
export function stationSlotCenter(base, right, forward, up, offset, height = 0) {
    const [ox, oy] = offset;
    return {
        x: base.x + right.x * ox + forward.x * oy + up.x * height,
        y: base.y + right.y * ox + forward.y * oy + up.y * height,
        z: base.z + right.z * ox + forward.z * oy + up.z * height,
    };
}
