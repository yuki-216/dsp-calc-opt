/**
 * 纬带拟合（M2 ⑧）：档位 → 纬带参数 → 块落位。
 *
 * 复用 preview/surface-mapping.js 的分段表与原生纬带（已与参考实现核对、有测试）。
 * 四档 = 北半球 seg∈{200,160,120,100} 的原生纬带（第 1 档为跨赤道带，D3 否决极区）。
 * 带内分段数恒定 → 局部网格是矩形：贴合校验 L ≤ C=5S 且 W ≤ h；锚点从带中心行
 * 向外 ±1、±2… 搜索（D5，优于参考项目全局赤道扫描），带内分段数恒定使首个
 * 候选恒可行——搜索的意义是把块放在用户所选档的中心附近。
 */

import {nativeBands, LATITUDE_STEP} from '../preview/surface-mapping.js';

export const TIER_SEGMENTS = [200, 160, 120, 100];

/**
 * 四档纬带参数（由分段表现算，不硬编码行界——docs/蓝图生成与布局.md §4.7）。
 * @returns {{tier:number, seg:number, height:number, C:number, low:number, high:number, centerRow:number}[]}
 */
export function tierBands() {
    const bands = nativeBands();
    return TIER_SEGMENTS.map((seg, i) => {
        let north = null;
        let crossing = null;
        for (const band of bands) {
            if (band.seg !== seg) continue;
            if (band.low > 0) north = north || band;
            else crossing = crossing || band;
        }
        const band = north || crossing;
        if (!band) throw new Error(`纬带表缺少 ${seg} 段带`);
        return {
            tier: i + 1,
            seg,
            height: band.height,
            C: seg * 5,
            low: band.low,
            high: band.high,
            centerRow: Math.floor((band.low + band.high) / 2),
        };
    });
}

/**
 * 块落位：块纬向占 widthRows 行（Y 向），块长 L 格（X 向）。
 * @param {number} tier 1..4
 * @param {number} widthRows 块纬向行数
 * @param {number} L 块经向格数
 * @returns {{ok:true, anchorRow:number, band:object} | {ok:false, code:'BAND_W_OVERFLOW'|'BAND_L_OVERFLOW'|'BAND_BAD_TIER', message:string}}
 */
export function findBandPlacement(tier, widthRows, L) {
    const band = tierBands()[tier - 1];
    if (!band) return {ok: false, code: 'BAND_BAD_TIER', message: `档位 ${tier} 无效（1..4）`};
    if (widthRows > band.height) {
        return {
            ok: false,
            code: 'BAND_W_OVERFLOW',
            message: `布局纬向 ${widthRows} 行超过第 ${tier} 档带高 ${band.height} 行，请减少产线行数或降档`,
        };
    }
    if (L > band.C) {
        return {
            ok: false,
            code: 'BAND_L_OVERFLOW',
            message: `布局经向 ${L} 格超过第 ${tier} 档整圈 ${band.C} 格，请拆分产线`,
        };
    }
    // 锚点候选：块行区间 [anchor, anchor+widthRows-1] ⊆ [low, high]；从带中心向外
    const minAnchor = band.low;
    const maxAnchor = band.high - widthRows + 1;
    const ideal = Math.round((minAnchor + maxAnchor) / 2);
    const maxDelta = Math.ceil((maxAnchor - minAnchor) / 2) + 1;
    for (let delta = 0; delta <= maxDelta; delta += 1) {
        for (const anchor of delta === 0 ? [ideal] : [ideal - delta, ideal + delta]) {
            if (anchor >= minAnchor && anchor <= maxAnchor) {
                return {ok: true, anchorRow: anchor, band};
            }
        }
    }
    return {ok: false, code: 'BAND_W_OVERFLOW', message: '纬带内无可放锚点'}; // widthRows≤h 时理论不可达
}

/** 纬度行号 → 纬度（度，北正） */
export function latitudeDegreesOfRow(latGrid) {
    return latGrid * (LATITUDE_STEP * 180) / Math.PI;
}

/**
 * 指定纬行的东西向物理格距（米）：`R·cos(lat)·2π/(seg·5)`。
 * 南北向始终是 2π/5；东西向随纬度收缩。
 * @param {{seg:number}} band
 * @param {number} row 纬行号（可正可负）
 * @returns {number}
 */
export function eastWestMetersAtRow(band, row) {
    return 200 * Math.cos(row * LATITUDE_STEP) * (2 * Math.PI / (band.seg * 5));
}

/**
 * 档位内东西向格距的两端极值：
 *  - wideRow：最靠赤道的纬行（跨赤道带取 0），东西格距最大；
 *  - narrowRow：最靠极的纬行，东西格距最小。
 *
 * 未勾选“按推荐纬度生成”时，蓝图可在整个档位任意放置（含上下旋转）：
 *  - 碰撞必须按最窄格距判定（否则高纬实际更近，会漏判）；
 *  - 电力覆盖必须按最宽格距判定（否则赤道侧实际更远，会少放塔）。
 * @param {{seg:number, low:number, high:number}} band
 * @returns {{wideRow:number, narrowRow:number, wide:number, narrow:number}}
 */
export function tierEastWestSpacing(band) {
    const wideRow = band.low <= 0 && band.high >= 0
        ? 0
        : (band.low > 0 ? band.low : band.high);
    const narrowRow = Math.abs(band.low) >= Math.abs(band.high) ? band.low : band.high;
    return {
        wideRow,
        narrowRow,
        wide: eastWestMetersAtRow(band, wideRow),
        narrow: eastWestMetersAtRow(band, narrowRow),
    };
}

/**
 * “按推荐纬度生成”的逐行格距函数：蓝图局部 y → 绝对纬行 anchorRow+y 的实际格距。
 * @param {{seg:number}} band
 * @param {number} anchorRow 块南缘绝对纬行
 * @returns {(localY:number) => number}
 */
export function anchorEastWestAt(band, anchorRow) {
    return (localY) => eastWestMetersAtRow(band, anchorRow + (Number(localY) || 0));
}
