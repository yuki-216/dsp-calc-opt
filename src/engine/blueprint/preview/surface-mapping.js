/**
 * 蓝图球面映射（纯数学，无渲染依赖）。
 *
 * 把解码后的 Document 区域/建筑局部坐标映射到半径 200 的原版行星球面：
 * 1. 复刻游戏 PlanetGrid.segmentTable 求每行经度分段数（与参考实现 surface.go 同源核对）；
 * 2. 由分段表推导原生纬带（分段数相同的连续行），并按"父链约束交集"选根区域落位行；
 * 3. 按 Go surface_routes.go 的父链公式推区域经纬原点，按 surface_paste.go 的粘贴格距推建筑世界坐标。
 *
 * 渲染姿态约定（与内置社区查看器一致，M1 预览口径）：
 * 世界系 Y 轴为行星北极；位置 = (cos(lat)sin(lon), sin(lat), cos(lat)cos(lon))·radius；
 * 旋转 = Euler(-lat, lon, -yaw·π/180, 'YXZ')，局部 +Z 指向天顶、+X 为 yaw=0 的前进方向。
 */

export const PLANET_SEGMENT = 200;
export const LATITUDE_STEP = (2 * Math.PI) / 1000;

// 游戏 segmentTable 的紧凑阈值表（只支持原版 200 分段行星）
const SEGMENT_THRESHOLDS = [0, 7, 15, 19, 27, 39, 53, 72, 90, 113, 139, 176, 220, 270, 350, 450, 499];
const SEGMENT_VALUES = [1, 4, 8, 16, 20, 32, 40, 60, 80, 100, 120, 160, 200, 240, 300, 400, 500];

/**
 * 纬度行号（细格行，-250..250，北正南负）→ 该行整圈经度分段数。
 * @param {number} latGrid
 * @returns {number}
 */
export function longitudeSegmentCount(latGrid) {
    let g = Math.abs(latGrid);
    if (g > 0) g -= 1;
    const latIndex = Math.floor(g / 5);
    const index = Math.ceil(Math.abs(Math.cos((latIndex / (PLANET_SEGMENT / 4)) * Math.PI / 2)) * PLANET_SEGMENT);
    if (index >= 500) {
        return Math.floor((index + 49) / 100) * 100;
    }
    for (let i = 0; i < SEGMENT_THRESHOLDS.length; i++) {
        if (index <= SEGMENT_THRESHOLDS[i]) return SEGMENT_VALUES[i];
    }
    return 500;
}

/**
 * 原生纬带：分段数相同的连续行区间（含端点），南北对称各一份。
 * @returns {{low: number, high: number, seg: number, height: number}[]}
 */
function buildNativeBands() {
    const bands = [];
    let start = -250;
    let current = longitudeSegmentCount(start);
    for (let row = -249; row <= 250; row++) {
        const seg = longitudeSegmentCount(row);
        if (seg !== current) {
            bands.push({low: start, high: row - 1, seg: current, height: row - start});
            start = row;
            current = seg;
        }
    }
    bands.push({low: start, high: 250, seg: current, height: 250 - start + 1});
    return bands;
}

const NATIVE_BANDS = buildNativeBands();

/** @returns {{low: number, high: number, seg: number, height: number}[]} 只读共享纬带表 */
export function nativeBands() {
    return NATIVE_BANDS;
}

/**
 * 按区域分段数找对应纬带。南北对称的两条带默认取**北带**（与预览"默认北半球"约定一致）；
 * 只跨越赤道的带（200 段）唯一。
 * @param {number} areaSegments
 * @returns {{low: number, high: number, seg: number, height: number} | null}
 */
function bandBySegments(areaSegments) {
    let north = null;
    let south = null;
    let crossing = null;
    for (const band of NATIVE_BANDS) {
        if (band.seg !== areaSegments) continue;
        if (band.low > 0) north = north || band;
        else if (band.high < 0) south = south || band;
        else crossing = crossing || band;
    }
    return north || crossing || south;
}

/**
 * 实际粘贴格距：以区域起点纬度行"半值远离零取整"查分段数（等价 Go surfacePasteLongitudeStep）。
 * @param {number} latitude - 弧度
 * @returns {number} 经度步长（弧度/格）
 */
export function pasteLongitudeStep(latitude) {
    let grid = latitude / LATITUDE_STEP;
    grid += grid > 0 ? 0.5 : -0.5;
    const segments = longitudeSegmentCount(Math.trunc(grid));
    return (2 * Math.PI) / (segments * 5);
}

/**
 * 求解整张蓝图的落位：根区域行号 R 的约束交集。
 *
 * 每个区域沿父链累加 anchorLocalOffsetY 得到相对根的行偏移；区域 i 的绝对行区间
 * [R + off_i, R + off_i + h_i - 1] 必须落在其分段数对应的纬带内。对所有区域取交集：
 * R ∈ [max(band.low - off_i), min(band.high - off_i - h_i + 1)]；交集非空时取离赤道最近的行，
 * 多区域链（如 200→160→120 梯次）通常被约束唯一确定。交集为空时取中点并给警告。
 *
 * @param {Area[]} areas
 * @param {number} [primaryAreaIndex=0]
 * @returns {{rootRows: number, chainOffset: number[], warnings: string[]}}
 */
export function resolveBlueprintPlacement(areas, primaryAreaIndex = 0) {
    const n = areas.length;
    if (!n || primaryAreaIndex < 0 || primaryAreaIndex >= n) {
        throw new Error('区域序列为空或主区域索引无效');
    }
    const chainOffset = new Array(n).fill(null);
    const resolve = (i) => {
        if (chainOffset[i] !== null) return chainOffset[i];
        const area = areas[i];
        if (i === primaryAreaIndex) {
            chainOffset[i] = 0;
            return 0;
        }
        const parent = area.parentIndex;
        // 父链必须朝主区域收敛（等价参考实现的防环检查）
        if (parent < 0 || parent >= n || parent === i || Math.abs(parent - primaryAreaIndex) >= Math.abs(i - primaryAreaIndex)) {
            throw new Error(`区域 ${i} 父链无效或不朝主区域收敛`);
        }
        chainOffset[i] = resolve(parent) + area.anchorLocalOffsetY;
        return chainOffset[i];
    };
    for (let i = 0; i < n; i++) resolve(i);

    let low = -Infinity;
    let high = Infinity;
    const warnings = [];
    for (let i = 0; i < n; i++) {
        const band = bandBySegments(areas[i].areaSegments);
        if (!band) {
            warnings.push(`区域 ${i} 分段数 ${areas[i].areaSegments} 未匹配任何纬带，按最近纬带近似`);
            continue;
        }
        low = Math.max(low, band.low - chainOffset[i]);
        high = Math.min(high, band.high - chainOffset[i] - areas[i].height + 1);
    }
    if (!Number.isFinite(low) || !Number.isFinite(high)) {
        // 无任何可匹配区域：退化到赤道
        return {rootRows: 0, chainOffset, warnings: [...warnings, '无有效纬带约束，根区域按赤道放置']};
    }
    let rootRows;
    if (low <= high) {
        rootRows = low > 0 ? low : (high < 0 ? high : 0);
    } else {
        warnings.push(`纬带约束交集为空 [${low}, ${high}]，取中点近似放置`);
        rootRows = Math.round((low + high) / 2);
    }
    return {rootRows, chainOffset, warnings};
}

/**
 * 计算全部区域的经纬原点（弧度）。
 * @param {Area[]} areas
 * @param {number} [primaryAreaIndex=0]
 * @returns {{origins: {latitude: number, longitude: number}[], rootRows: number, warnings: string[]}}
 */
export function computeAreaOrigins(areas, primaryAreaIndex = 0) {
    const {rootRows, chainOffset, warnings} = resolveBlueprintPlacement(areas, primaryAreaIndex);
    const origins = areas.map(() => ({latitude: 0, longitude: 0}));
    for (let i = 0; i < areas.length; i++) {
        const latitude = (chainOffset[i] + rootRows) * LATITUDE_STEP;
        let longitude = 0;
        if (i !== primaryAreaIndex) {
            const parent = areas[i].parentIndex;
            const childStep = pasteLongitudeStep(latitude);
            const parentStep = pasteLongitudeStep(origins[parent].latitude);
            longitude = origins[parent].longitude + areas[i].tropicAnchor * parentStep - areas[i].anchorLocalOffsetX * childStep;
        }
        origins[i] = {latitude, longitude};
    }
    return {origins, rootRows, warnings};
}

/**
 * 单个建筑的世界坐标（渲染姿态由调用方按 Euler(-lat, lon, -yaw·π/180, 'YXZ') 组装）。
 * @param {{latitude: number, longitude: number}} origin - 所属区域原点
 * @param {Building} building
 * @returns {{position: {x: number, y: number, z: number}, lat: number, lon: number, radius: number}}
 */
export function buildingWorldTransform(origin, building) {
    const longitudeStep = pasteLongitudeStep(origin.latitude);
    const lon = origin.longitude + building.localOffset.x * longitudeStep;
    const lat = origin.latitude + building.localOffset.y * LATITUDE_STEP;
    const radius = building.localOffset.z * 1.3333333 + 0.2 + 200;
    const cosLat = Math.cos(lat);
    return {
        position: {
            x: cosLat * Math.sin(lon) * radius,
            y: Math.sin(lat) * radius,
            z: cosLat * Math.cos(lon) * radius,
        },
        lat,
        lon,
        radius,
    };
}

/**
 * 双端点建筑（分拣器）两端的世界坐标。
 * @param {{latitude: number, longitude: number}} origin
 * @param {Building} building
 * @returns {{p1: {x: number, y: number, z: number}, p2: {x: number, y: number, z: number}}}
 */
export function buildingWorldEndpoints(origin, building) {
    return {
        p1: buildingWorldTransform(origin, building).position,
        p2: buildingWorldTransform(origin, {...building, localOffset: building.localOffset2}).position,
    };
}
