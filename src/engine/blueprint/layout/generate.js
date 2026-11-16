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
 *  6. placeGeneratedPower：整档最保守口径的最小数量 2201 覆盖；尺寸变化则重新贴合；
 *  7. nativePreflight → Document 组装（v2 记录、单 Area、封面图标）→ encodeBlueprint（严格自检）。
 *
 * 编码失败（BP_E_*）直接抛出，不返回半成品。
 */

import CoreEngine from '../../index.js';
import {buildMachineRows} from './machine-rows.js';
import {buildFlowGraph} from './flow-graph.js';
import {layoutRows} from './row-layout.js';
import {placeGeneratedPower} from './power-layout.js';
import {findBandPlacement, latitudeDegreesOfRow, tierBands} from './band-fit.js';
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
 * @param {number} req.beltLv 传送带等级 1..3
 * @param {number} req.inserterLv 分拣器首选上限 1..4（单臂不足自动升到 4 并提示）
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

        // ---- 4. 行装配/布线（双排优先）----
        progress('layout', 3, 5);
        const doubleEnabled = density?.doubleRow !== false;
        const layoutWith = (densityOption) => layoutRows(rows, flow, {
            beltLv, inserterLv, itemIdByName: itemNameToId, density: densityOption,
        });
        let placed;
        if (!doubleEnabled) {
            placed = layoutWith({doubleRow: false});
        } else {
            try {
                placed = layoutWith({doubleRow: true, doubleRowLink: true});
            } catch {
                // link 输入双排的东侧 feeder 可能与既有走廊竖段交叉；先退回“只用外部原料双排”，
                // 保留熔炉等 source 行的双排收益。
                warnings.push('双排 link 输入走廊交叉，已回退为外部原料双排');
                try {
                    placed = layoutWith({doubleRow: true, doubleRowLink: false});
                } catch {
                    warnings.push('双排布线失败，已回退单排');
                    placed = layoutWith({doubleRow: false});
                }
            }
        }
        if (!placed.ok) return {ok: false, code: placed.code, message: placed.message, warnings};
        warnings.push(...(placed.warnings || []));

        // ---- 5. 纬带贴合（双排放不下时回退单排）----
        progress('band', 4, 5);
        let fit = findBandPlacement(tier, placed.height, placed.width);
        if (!fit.ok && placed.stats.doubleRows > 0) {
            warnings.push(`双排布局无法放入第 ${tier} 档纬带，已回退单排`);
            placed = layoutRows(rows, flow, {
                beltLv, inserterLv, itemIdByName: itemNameToId,
                density: {doubleRow: false},
            });
            if (!placed.ok) return {ok: false, code: placed.code, message: placed.message, warnings};
            warnings.push(...(placed.warnings || []));
            fit = findBandPlacement(tier, placed.height, placed.width);
        }
        if (!fit.ok) return {ok: false, code: fit.code, message: fit.message, warnings};
        let {anchorRow, band} = fit;

        // ---- 6. 最终电力最小覆盖（整档最保守口径）----
        progress('power', 4, 5);
        const beforePowerWidth = placed.width;
        const beforePowerHeight = placed.height;
        const powerPlaced = placeGeneratedPower(placed, {band});
        if (!powerPlaced.ok) {
            return {ok: false, code: powerPlaced.code, message: powerPlaced.message, warnings};
        }
        if (placed.width !== beforePowerWidth || placed.height !== beforePowerHeight) {
            const powerFit = findBandPlacement(tier, placed.height, placed.width);
            if (!powerFit.ok) return {ok: false, code: powerFit.code, message: powerFit.message, warnings};
            anchorRow = powerFit.anchorRow;
            band = powerFit.band;
        }

        // ---- 7. Document 组装 + 编码 ----
        progress('encode', 5, 5);
        const gameIdOfName = itemNameToId;
        const docBuildings = placed.buildings.map((b, index) => toCodecBuilding(b, index));
        const mainItems = Object.keys(result.productionByItem || {});
        const iconItems = [...mainItems, ...rows.slice(0, 4).map(r => r.mainItem)]
            .map(n => gameIdOfName.get(n)).filter(id => Number(id) > 0);
        const uniqueIcons = [...new Set(iconItems)].slice(0, 5);

        const latLow = latitudeDegreesOfRow(anchorRow);
        const latHigh = latitudeDegreesOfRow(anchorRow + placed.height - 1);
        const latCenter = latitudeDegreesOfRow(anchorRow + Math.floor((placed.height - 1) / 2));
        const pasteHint = `建议粘贴：第 ${tier} 档（${band.low}~${band.high} 行，约 ${fmtLat(latitudeDegreesOfRow(band.low))}~${fmtLat(latitudeDegreesOfRow(band.high))}）北半球，`
            + `块中心约 ${fmtLat(latCenter)}°（块占 ${fmtLat(latLow)}°~${fmtLat(latHigh)}°）；贴南半球同纬度亦合法。`;

        const stubTexts = placed.stats.stubs.map(s =>
            `${s.kind === 'in' ? '入口' : '出口'}:${s.item}(${Math.ceil(s.rate)}/min)`);
        const excludeTexts = excluded.map(e => `${e.item}(${e.reason})`);
        const description = [
            'DSP 量化计算器生成 v1（双排优先 compact）。',
            `布局：双排 ${placed.stats.doubleRows || 0} 行 / 单排 ${placed.stats.singleRows || 0} 行；`
                + `分拣器单臂，自动升级 ${placed.stats.inserterEscalations || 0} 处。`,
            `电力：${placed.stats.poles || 0} 座 2201 最小覆盖（整档保守口径`
                + `${placed.stats.powerOptimal ? '，已证明最优' : '，近优'}）。`,
            pasteHint,
            `带端接口 ${placed.stats.stubs.length} 处：${stubTexts.join('、') || '无'}。`,
            '未包含：发电/燃料（需自备电网）、喷涂网络（v2）'
                + (excludeTexts.length ? `；不入图：${excludeTexts.join('、')}` : '') + '。',
        ].join('\n');

        const autoName = name || `DSP量化-${mainItems.slice(0, 2).join('+') || '产线'}`;
        const doc = {
            envelopeVersion: 1,
            binaryVersion: 2,
            name: autoName,
            description,
            author: 'DSP 量化计算器',
            gameVersion: gameData.game_version || '',
            createdAt: '',
            checksum: '',
            checksumValid: false,
            cursorOffset: {x: 0, y: 0},
            cursorTargetArea: 0,
            dragBoxSize: {x: placed.width, y: placed.height},
            primaryAreaIndex: 0,
            areas: [{
                index: 0, parentIndex: -1, tropicAnchor: 0, areaSegments: band.seg,
                anchorLocalOffsetX: 0, anchorLocalOffsetY: 0,
                width: placed.width, height: placed.height,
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
        const preflight = nativePreflight(doc, rawData);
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
                width: placed.width,
                height: placed.height,
                tier,
                anchorRow,
                latitudeCenter: latCenter,
                beltLv,
                inserterLv,
            },
            warnings: [...warnings, ...preflight.warnings],
            excluded,
            pasteHint,
            preflight: preflight.stats,
            name: autoName,
        };
    } catch (err) {
        return {ok: false, code: err?.code || 'GEN_E_FAIL', message: err?.message || String(err)};
    }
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
        outputFromSlot: 0,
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
    // 带标记由 row-layout 写在每条路径起点（parameters=[物品ID, 0]），
    // 分析器只读取物品 ID；这里不再按 stub 覆盖。
    return base;
}

function fmtLat(deg) {
    return Math.round(deg * 10) / 10;
}
