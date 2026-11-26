/**
 * 蓝图生成编排（M2 ⑨）：请求 → 排除电力重算 → 机器行 → 流图 → 布局 → 单 Area 编码。
 *
 * 管线（docs/蓝图生成与布局.md §4）：
 *  1. 用当前 needs/方案/设置重算，但强制 selected_fuel='无'（蓝图强制不含发电/燃料，
 *     电力缺口在流图中转为电网外部源，靠电杆并网）；
 *  2. buildMachineRows：整数机器行（混排口径）+ 排除项告警；
 *  3. buildFlowGraph：守恒流 + SCC 拓扑；
 *  4. layoutRows：行装配/布线（升级带口径，不放 2201）；
 *  5. findBandPlacement：所选档纬带贴合校验 + 中心向外锚点；
 *  6. placeGeneratedPower：整档最保守口径的最小数量 2201 覆盖（可能扩张/平移，不重新贴合）；
 *  7. nativePreflight → Document 组装（v2 记录、单 Area、封面图标）→ encodeBlueprint（严格自检）。
 *
 * 编码失败（BP_E_*）直接抛出，不返回半成品。
 */

import CoreEngine from '../../index.js';
import {buildMachineRows} from './machine-rows.js';
import {buildFlowGraph} from './flow-graph.js';
import {layoutRows} from './row-layout.js';
import {planV2Candidates} from './v2/pack.js';
import {BELT_LEVELS_ALL, INSERTER_LEVELS_ALL, normalizeAllowedLevels} from './geometry.js';
import {DEFAULT_SAFETY, normalizeSafety, createSizingCache} from '../inserter-sizing.js';
import {placeGeneratedPower} from './power-layout.js';
import {
    findBandPlacement, latitudeDegreesOfRow, tierBands,
    eastWestMetersAtRow, tierEastWestSpacing, anchorEastWestAt,
} from './band-fit.js';
import {encodeBlueprint, withItemIcons} from '../codec/index.js';
import {ITEM_MODEL_INDEX} from '../preview/catalog.js';
import {nativePreflight} from './preflight.js';

/**
 * @param {Object} req
 * @param {Object} req.gameData get_game_data() 结果
 * @param {Object} req.schemeData 方案数据（自动重算时强制 selected_fuel='无'）
 * @param {Object} req.settings 全局设置
 * @param {Array} req.needs 需求列表 [{id, count}]
 * @param {Object|null} req.sprayCosts 喷涂成本表（透传引擎）
 * @param {Object} req.rawData data/<源>.json 原始数据（{items, recipes}）
 * @param {number} req.tier 纬带档位 1..4
 * @param {number[]} [req.beltLevels] 允许带级 1..3；缺省 [1,2,3]（按流量自动选最低够用）
 * @param {number[]} [req.inserterLevels] 允许分拣器等级 1..4；缺省按 inserterLv 上限展开
 * @param {number} [req.safety] 安全线 0~1（缺省 0.85）；满速需求 / safety 选抓
 * @param {number} [req.beltLv] 旧字段（兼容）；生成器已改为按 beltLevels 选级
 * @param {number} [req.inserterLv] 旧字段：分拣器上限 1..4（缺省 4）
 * @param {Object} [req.density] 密度选项；默认 {doubleRow:true}，可关闭或只保留 source 双排
 * @param {string} [req.name] 蓝图名（缺省自动命名）
 * @param {Function} [req.onProgress] (stage, current, total) => void
 * @returns {Promise<{ok:true, blueprint:string, verified:boolean, stats:Object,
 *            warnings:string[], excluded:Array, pasteHint:string, name:string}
 *          | {ok:false, code:string, message:string}>}
 */
export async function generateBlueprint(req) {
    const {gameData, schemeData, settings, needs, sprayCosts, rawData, tier, beltLv, inserterLv, name, onProgress,
        density = {}} = req;
    const progress = (stage, current, total) => onProgress?.(stage, current, total);

    // 允许等级：生成器按每条流/每个臂选“满足流量的最低允许等级”。
    // 旧字段 beltLv 过去未参与选级；inserterLv 表示上限，兼容展开为 [1..n]。
    if (req.beltLevels === undefined && beltLv !== undefined && ![1, 2, 3].includes(beltLv)) {
        return {ok: false, code: 'GEN_E_BELT_LV', message: `传送带等级 ${beltLv} 无效`};
    }
    const beltLevels = req.beltLevels !== undefined
        ? normalizeAllowedLevels(req.beltLevels, 1, 3)
        : BELT_LEVELS_ALL;
    if (beltLevels.length === 0) {
        return {ok: false, code: 'GEN_E_BELT_LV', message: '至少选择一种允许带级'};
    }
    const inserterLevels = req.inserterLevels !== undefined
        ? normalizeAllowedLevels(req.inserterLevels, 1, 4)
        : (inserterLv === undefined
            ? INSERTER_LEVELS_ALL
            : ([1, 2, 3, 4].includes(inserterLv) ? INSERTER_LEVELS_ALL.slice(0, inserterLv) : []));
    if (inserterLevels.length === 0) {
        return {ok: false, code: 'GEN_E_INSERTER_LV', message: `分拣器等级 ${inserterLv} 无效`};
    }
    const safety = normalizeSafety(req.safety, DEFAULT_SAFETY);
    // 单次生成内的选抓缓存：密铺重试/单排回退复用，不跨请求。
    const inserterCache = createSizingCache();

    try {
        // ---- 1. 排除电力重算 ----
        progress('recalc', 0, 5);
        const engine = new CoreEngine(gameData, {...schemeData, selected_fuel: '无'}, settings, sprayCosts ?? null);
        const result = await engine.calculate(needs, gameData.recipe_data);

        // ---- 2. 机器行（按所选档整圈 C 拆行）----
        progress('rows', 1, 5);
        const itemNameToId = new Map((rawData.items || []).map(it => [it.Name, it.ID]));
        const maxRowSpan = tierBands()[tier - 1].C;
        const {rows, warnings, excluded} = buildMachineRows(result, {
            gameData,
            schemeData: engine.schemeData,
            settings,
            rawRecipes: rawData.recipes || [],
            maxRowSpan,
        });
        if (rows.length === 0) {
            // 所有产线被跳过（警告里带原因）——带出警告而不是静默报"没有产线"
            return {
                ok: false,
                code: 'GEN_E_EMPTY',
                message: warnings.join('；') || '计算结果没有可布局的产线',
                warnings,
            };
        }

        // ---- 3. 守恒流 ----
        progress('flow', 2, 5);
        const mineralize = new Set(Object.keys(settings?.mineralize_list || {}));
        const flow = buildFlowGraph(rows, {sourceItems: mineralize});

        // ---- 4..7 组装（可按密铺模块选项重试）----
        // 密铺可选模块：fractionalPitch 机器行小数节距；anchorBasis 按推荐基准纬度
        // 计算电力覆盖与碰撞口径。任一模块开启后预检失败 → 整体回退标准布局重试一次。
        const pitchEnabled = density?.fractionalPitch === true;
        const anchorEnabled = density?.anchorBasis === true;
        const targetEntries = (needs || []).filter((entry) => Number(entry.count) > 0);
        const targetItems = targetEntries.map((entry) => entry.name || entry.id);
        const targetLabel = targetEntries
            .map((entry) => `${entry.name || entry.id}*${entry.count}`)
            .join('+');
        const attempt = (moduleOptions, v2Placements = null) => assembleLayout({
            rows, flow, itemNameToId, beltLevels, inserterLevels, density, safety, inserterCache,
            tier, rawData, gameData, name, mainItems: mainItemNames(result), excluded,
            targetItems, targetLabel,
            moduleOptions, progress, v2Placements,
        });
        // v2 列打包候选搜索：排列（拓扑序）× 组合（连续列分区），首要最小占地、宽高相近；
        // 每个候选完整走 layout/电力/预检，按占地+宽高差+带数评分取最优；全败回退 v1 堆叠。
        const v2Enabled = density?.v2 === true;
        let outcome;
        if (v2Enabled) {
            const band = tierBands()[tier - 1] ?? tierBands()[0];
            const candidates = planV2Candidates({rows, flow, band}).slice(0, 4);
            let best = null;
            let lastError = null;
            for (const candidate of candidates) {
                const attemptResult = await attempt(
                    {fractionalPitch: pitchEnabled, anchorBasis: anchorEnabled},
                    candidate.placements,
                );
                if (!attemptResult.ok) {
                    lastError = attemptResult;
                    continue;
                }
                const score = attemptResult.width * attemptResult.height
                    + Math.abs(attemptResult.width - attemptResult.height) * 3
                    + (attemptResult.stats?.belts || 0) * 0.5;
                if (!best || score < best.score) {
                    best = {...attemptResult, score, v2W: candidate.W, v2H: candidate.H};
                }
            }
            if (best) {
                outcome = best;
                outcome.stats.v2Search = {candidates: candidates.length, W: best.v2W, H: best.v2H};
            } else {
                warnings.push('v2 列打包候选全部未通过预检，已回退 v1 堆叠布局');
                outcome = lastError ?? await attempt({fractionalPitch: pitchEnabled, anchorBasis: anchorEnabled});
            }
        } else {
            outcome = await attempt({fractionalPitch: pitchEnabled, anchorBasis: anchorEnabled});
        }
        if (!outcome.ok && !v2Enabled && (pitchEnabled || anchorEnabled)
            && DENSITY_FALLBACK_CODES.has(outcome.code)) {
            warnings.push('密铺模块未通过预检，已回退标准布局重试');
            outcome = await attempt({fractionalPitch: false, anchorBasis: false});
        }
        if (!outcome.ok) {
            return {...outcome, warnings};
        }
        return {
            ...outcome,
            warnings: [...warnings, ...(outcome.warnings || [])],
        };
    } catch (err) {
        return {ok: false, code: err?.code || 'GEN_E_FAIL', message: err?.message || String(err)};
    }
}

const DENSITY_FALLBACK_CODES = new Set([
    'GEN_E_COLLISION', 'GEN_E_DENSITY_MERGE', 'GEN_E_BELT_SPAN',
    'GEN_E_INSERTER_GEOMETRY', 'GEN_E_POWER', 'GEN_E_POWER_LAYOUT',
]);

function mainItemNames(result) {
    return Object.keys(result.productionByItem || {});
}

/**
 * 布局 → 纬带 → 电力 → Document → 预检 → 编码。
 * @param {Object} args
 * @param {{fractionalPitch?: boolean, anchorBasis?: boolean}} args.moduleOptions 密铺模块开关
 */
async function assembleLayout({
    rows, flow, itemNameToId, beltLevels, inserterLevels, density, safety, inserterCache,
    tier, rawData, gameData, name, mainItems, targetItems, excluded, targetLabel, moduleOptions, progress,
    v2Placements = null,
}) {
    const warnings = [];
    progress('layout', 3, 5);
    // 行内中心距先按档内最窄东西格距抬格；勾选 anchorBasis 时块内实际格距只会更宽，
    // 因此这个下限是安全的（v2 可再用块内最小行做更紧的二次布局）。
    const tierBandDef = tierBands()[tier - 1];
    const tierSpacingForLayout = tierBandDef ? tierEastWestSpacing(tierBandDef) : null;
    const layoutWith = (densityOption) => layoutRows(rows, flow, {
        beltLevels, inserterLevels, itemIdByName: itemNameToId, density: densityOption,
        minEastWestMeters: tierSpacingForLayout?.narrow, safety, inserterCache,
        v2Placements,
    });
    const doubleEnabled = density?.doubleRow !== false;
    const densityOption = {
        doubleRow: doubleEnabled,
        doubleRowLink: doubleEnabled,
        fractionalPitch: moduleOptions.fractionalPitch === true,
    };
    let placed;
    if (!doubleEnabled) {
        placed = layoutWith({...densityOption, doubleRow: false, doubleRowLink: false});
    } else {
        try {
            placed = layoutWith(densityOption);
        } catch (err) {
            // link 输入双排的东侧 feeder 可能与既有走廊竖段交叉；先退回“只用外部原料双排”，
            // 保留熔炉等 source 行的双排收益。警告只报两条带（产出→消费 + 物品），不刷坐标。
            const detail = err?.message || String(err);
            const reason = detail.includes('内部布局碰撞') ? '双排 link 输入走廊交叉' : '双排布局失败';
            const brief = detail.replace(/^内部布局碰撞:\s*/, '');
            // 路径上下文用 [双排] 标出消费行；把“哪个物品的双排尝试失败”提到最前面。
            const doubleMatch = /([^\s（）]+)→([^\s（）]+)\s*\[双排\]/.exec(brief);
            const doubleRow = doubleMatch?.[2];
            const cleanBrief = brief.replace(/\s*\[双排\]/g, '');
            const detailText = reason === '双排 link 输入走廊交叉' ? `${cleanBrief} 两条 link 走廊交叉` : cleanBrief;
            const prefix = doubleRow ? `${doubleRow}行双排布局尝试失败` : '双排布局尝试失败';
            warnings.push(`${prefix}：${detailText}；已回退为“只有外部原料行双排、其余行单排”`);
            try {
                placed = layoutWith({...densityOption, doubleRowLink: false});
            } catch (err2) {
                const brief2 = (err2?.message || String(err2)).replace(/^内部布局碰撞:\s*/, '');
                warnings.push(`双排布线失败（${brief2}），已回退单排`);
                placed = layoutWith({...densityOption, doubleRow: false, doubleRowLink: false});
            }
        }
    }
    if (!placed.ok) return {ok: false, code: placed.code, message: placed.message, warnings};
    warnings.push(...(placed.warnings || []));
    if (placed.stats?.degraded > 0) {
        warnings.push(`布局中有 ${placed.stats.degraded} 条 link 被降级为带端接口（分析面板会提示断链）`);
    }

    // ---- 纬带贴合（双排放不下时回退单排）----
    progress('band', 4, 5);
    let fit = findBandPlacement(tier, placed.height, placed.width);
    if (!fit.ok && placed.stats.doubleRows > 0) {
        warnings.push(`双排布局无法放入第 ${tier} 档纬带，已回退单排`);
        placed = layoutWith({...densityOption, doubleRow: false, doubleRowLink: false});
        if (!placed.ok) return {ok: false, code: placed.code, message: placed.message, warnings};
        warnings.push(...(placed.warnings || []));
        fit = findBandPlacement(tier, placed.height, placed.width);
    }
    if (!fit.ok) return {ok: false, code: fit.code, message: fit.message, warnings};
    const {anchorRow, band} = fit;

    // ---- 最终电力最小覆盖 ----
    // 未勾选：碰撞按档内最窄东西格距、电力按档内最宽格距（可整档任意粘贴，含上下旋转）。
    // 勾选：按块锚点纬度逐行 cos(lat(anchorRow+y)) 的真实格距，电力/碰撞都用实际行。
    progress('power', 4, 5);
    const anchorBasis = moduleOptions.anchorBasis === true;
    const centerRow = anchorRow + Math.floor((placed.height - 1) / 2);
    const anchorCenterSpacing = eastWestMetersAtRow(band, centerRow);
    const spacingRange = tierEastWestSpacing(band);
    const perRowSpacing = anchorEastWestAt(band, anchorRow);
    const collisionSpacing = anchorBasis ? perRowSpacing : () => spacingRange.narrow;
    const powerSpacing = anchorBasis ? perRowSpacing : () => spacingRange.wide;
    const powerPlaced = placeGeneratedPower(placed, {band, eastWestMeters: powerSpacing});
    if (!powerPlaced.ok) {
        return {ok: false, code: powerPlaced.code, message: powerPlaced.message, warnings};
    }

    // ---- Document 组装 + 编码 ----
    progress('encode', 5, 5);
    const gameIdOfName = itemNameToId;
    const docBuildings = placed.buildings.map((b, index) => toCodecBuilding(b, index));
    // 封面只放最终需求物品；不再混入中间产物/机器行主产物。
    const iconItems = (targetItems?.length ? targetItems : mainItems)
        .map(n => gameIdOfName.get(n)).filter(id => Number(id) > 0);
    const uniqueIcons = [...new Set(iconItems)].slice(0, 5);

    const areaWidth = Math.ceil(placed.width);
    const areaHeight = Math.ceil(placed.height);
    const latLow = latitudeDegreesOfRow(anchorRow);
    const latHigh = latitudeDegreesOfRow(anchorRow + placed.height - 1);
    const latCenter = latitudeDegreesOfRow(centerRow);
    const pasteHint = anchorBasis
        ? `建议粘贴：第 ${tier} 档北半球，块中心约 ${fmtLat(latCenter)}°（块占 ${fmtLat(latLow)}°~${fmtLat(latHigh)}°）；`
            + `已按推荐纬度逐行实际格距（中心约 ${fmtLat(latCenter)}°、赤道侧约 ${anchorCenterSpacing.toFixed(3)} m/格）`
            + `计算电力与碰撞，请贴近该纬度粘贴（南半球同纬度亦合法）。`
        : `建议粘贴：第 ${tier} 档（${band.low}~${band.high} 行）内可任意粘贴（含上下旋转），南半球同纬度亦合法；`
            + `电力按档内最宽 ${spacingRange.wide.toFixed(3)} m/格、碰撞按档内最窄 ${spacingRange.narrow.toFixed(3)} m/格判定。`;

    const stubTexts = placed.stats.stubs.map(s =>
        `${s.kind === 'in' ? '入口' : '出口'}:${s.item}(${Math.ceil(s.rate)}/min)`);
    const excludeTexts = excluded.map(e => `${e.item}(${e.reason})`);
    const moduleText = [
        anchorBasis ? `按推荐基准纬度 ${fmtLat(latCenter)}° 生成（电力/碰撞按逐行实际格距）` : null,
        placed.stats.pitchCompressedRows > 0
            ? `小数节距压缩 ${placed.stats.pitchCompressedRows} 行（最紧 ${Number(placed.stats.pitchMinSpacing).toFixed(2)} 格/台）`
            : null,
    ].filter(Boolean).join('；');
    const description = [
        'DSP 量化计算器生成 v1（双排优先 compact）。',
        `布局：双排 ${placed.stats.doubleRows || 0} 行 / 单排 ${placed.stats.singleRows || 0} 行；`
            + `分拣器单臂，自动升级 ${placed.stats.inserterEscalations || 0} 处。`
            + (moduleText ? ` ${moduleText}。` : ''),
        placed.stats.labStacks > 0
            ? `研究站：${placed.stats.labStacks} 栈 / ${placed.stats.labLayers} 层（单栈最多 ${placed.stats.labMaxLayers} 层；`
                + `粘贴需研究站堆叠科技 ≥${placed.stats.labMaxLayers} 层）。`
            : null,
        `电力：${placed.stats.poles || 0} 座 2201 最小覆盖（${anchorBasis ? '推荐纬度逐行口径' : '档内最宽格距口径'}`
            + `${placed.stats.powerOptimal ? '，已证明最优' : '，近优'}）。`,
        pasteHint,
        `带端接口 ${placed.stats.stubs.length} 处：${stubTexts.join('、') || '无'}。`,
        '未包含：发电/燃料（需自备电网）、喷涂网络（v2）'
            + (excludeTexts.length ? `；不入图：${excludeTexts.join('、')}` : '') + '。',
    ].filter(Boolean).join('\n');

    const autoName = name || `opt-${targetLabel || mainItems.slice(0, 2).join('+') || '产线'}`;
    const doc = {
        envelopeVersion: 1,
        binaryVersion: 2,
        name: autoName,
        description,
        author: 'dsp-calc-opt',
        gameVersion: gameData.game_version || '',
        createdAt: localIsoNow(),
        checksum: '',
        checksumValid: false,
        cursorOffset: {x: 0, y: 0},
        cursorTargetArea: 0,
        dragBoxSize: {x: areaWidth, y: areaHeight},
        primaryAreaIndex: 0,
        areas: [{
            index: 0, parentIndex: -1, tropicAnchor: 0, areaSegments: band.seg,
            anchorLocalOffsetX: 0, anchorLocalOffsetY: 0,
            width: areaWidth, height: areaHeight,
        }],
        buildings: docBuildings,
        patch: 1,
        reform: null,
        trailingBytes: 0,
        rawTail: new Uint8Array(0),
        envelopeFields: [],
        originalGzip: new Uint8Array(0),
        summary: {buildingCount: docBuildings.length, areaCount: 1, itemCounts: {}},
    };

    // 生成后原生预检：重叠合并、碰撞、带距、分拣器槽位、供电
    const preflight = nativePreflight(doc, rawData, {
        collisionEastWestAt: collisionSpacing,
        powerEastWestAt: powerSpacing,
    });
    if (!preflight.ok) {
        return {
            ok: false,
            code: preflight.code,
            message: preflight.message,
            warnings,
            details: preflight.details,
        };
    }

    const withIcons = uniqueIcons.length ? withItemIcons(doc, uniqueIcons) : doc;
    const {blueprint, verified} = encodeBlueprint(withIcons, 1);

    return {
        ok: true,
        blueprint,
        verified,
        stats: {
            ...placed.stats,
            buildingCount: docBuildings.length,
            width: areaWidth,
            height: areaHeight,
            tier,
            anchorRow,
            latitudeCenter: latCenter,
            beltLv: beltLevels[beltLevels.length - 1],
            inserterLv: inserterLevels[inserterLevels.length - 1],
            beltLevels,
            inserterLevels,
            safety,
            densityModules: {
                fractionalPitch: placed.stats.pitchCompressedRows > 0,
                anchorBasis,
            },
        },
        warnings: [...warnings, ...preflight.warnings],
        excluded,
        pasteHint,
        preflight: preflight.stats,
        name: autoName,
    };
}


/** 布局建筑 → codec Building（v2 记录；Index = 数组序，与布局互连下标一致） */
function toCodecBuilding(b, index) {
    const modelIndex = ITEM_MODEL_INDEX[b.itemId] ?? 0;
    const base = {
        num: -102,
        recordLayout: 'v2',
        index,
        itemId: b.itemId,
        modelIndex,
        areaIndex: 0,
        localOffset: {x: b.x, y: b.y, z: b.z || 0},
        yaw: b.yaw || 0,
        tilt: 0,
        pitch: 0,
        localOffset2: {x: b.x, y: b.y, z: b.z || 0},
        yaw2: b.yaw || 0,
        tilt2: 0,
        pitch2: 0,
        outputObjIdx: b.outputObjIdx ?? -1,
        inputObjIdx: b.inputObjIdx ?? -1,
        outputToSlot: b.outputToSlot ?? 0,
        inputFromSlot: b.inputFromSlot ?? -1,
        outputFromSlot: b.outputFromSlot ?? 0,
        inputToSlot: b.inputToSlot ?? 1, // 参考项目 make 默认（真实蓝图 iTS=1）
        outputOffset: 0,
        inputOffset: 0,
        recipeId: 0,
        filterId: b.filterId || 0,
        parameters: b.parameters || [],
        content: '',
    };
    if (b.type === 'inserter') {
        base.localOffset2 = {x: b.x2, y: b.y2, z: b.z || 0};
        base.yaw2 = b.yaw2 ?? base.yaw;
    }
    if (b.type === 'machine') {
        base.recipeId = b.recipeId || 0;
    }
    // 带标记由 row-layout 写在每条路径起点（parameters=[物品ID, 信号]；
    // 外部输入带端写 999900 信号标识，其余为 0）。分析器只读取物品 ID，
    // 不解释信号槽位；这里不再按 stub 覆盖。
    return base;
}

function fmtLat(deg) {
    return Math.round(deg * 10) / 10;
}

/**
 * 当前本地墙钟时间 → RFC3339Nano。
 * 游戏信封的创建时间按本地时间写入/显示（见样本 639305446875663812）；
 * 这里用本地年月日时分秒再以 Z 交给编码器，避免固定 1970 或差 8 小时。
 */
function localIsoNow() {
    const d = new Date();
    const pad = (n, width = 2) => String(n).padStart(width, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
        + `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
        + `.${pad(d.getMilliseconds(), 3)}Z`;
}
