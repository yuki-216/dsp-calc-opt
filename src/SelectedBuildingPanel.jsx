import {useMemo} from 'react';
import {FaTimes} from 'react-icons/fa';
import {ItemIcon} from './ui_components.jsx';
import {parseStationInfo} from './engine/blueprint/analysis/graph.js';

/**
 * 选中建筑详情侧栏（3D 点击联动）。
 *
 * 只读展示：编号/位置、配方图标、实际产出与消耗（满速值 × 执行率，来自
 * 分析报告的 machineRates）、连接数；提供"关闭"。
 * 数据缺失（分析失败/无配方）时降级为仅显示基本信息，不阻塞交互。
 */

/** 等级色与预览图例同源 */
const TIER_COLORS = {1: '#e3a263', 2: '#51a896', 3: '#61a5d7'};

/** 物流/电力设施：没有配方概念，不需要满速数据 */
const LOGISTICS_ITEM_RANGES = [[2000, 2213], [2300, 2318], [3001, 3010]];
function isLogisticsItem(itemId) {
    return LOGISTICS_ITEM_RANGES.some(([lo, hi]) => itemId >= lo && itemId <= hi);
}

function tierOfItem(itemId) {
    // 传送带 2001-2003 / 分拣器 2011-2014 → Mk.I..IV
    if (itemId >= 2001 && itemId <= 2003) return itemId - 2000;
    if (itemId >= 2011 && itemId <= 2014) return itemId - 2010;
    return null;
}

/** 增产模式文案（分析器 PRODUCTION_MODE 语义值：1 加速 / 2 增产；不是蓝图参数值） */
const PRODUCTION_MODE_LABELS = {1: '加速', 2: '增产'};

/**
 * 选中机器的增产信息。游戏里制造设备只有一个「额外产出 ↔ 加速」开关，没有“未启用”：
 * 是否生效由分析器判定——所有原料都取自经过有效喷涂机的带格，才会乘增产倍率。
 * @param {Object} rate 分析报告 machineRates 里的一项
 * @param {number} sprayLevel 全图增产剂等级（0 = 无有效喷涂机）
 */
function describeSpray(rate, sprayLevel) {
    const label = PRODUCTION_MODE_LABELS[rate?.productionMode];
    if (!label) return null;
    if (rate.sprayEffected) {
        return {label, detail: '已生效', active: true};
    }
    const reason = sprayLevel > 0 ? '原料未全部经过喷涂机' : '蓝图内无有效喷涂机';
    return {label, detail: `未生效：${reason}`, active: false};
}

/** 物流塔槽位逻辑枚举（官方 ELogisticStorage） */
const LOGIC_LABELS = {1: '供应', 2: '需求'};
/** 槽位保持模式（官方 keepMode：0 未启用 / 1 保持满仓 / 2 保持半仓 / 3 保持清空） */
const KEEP_MODE_LABELS = {1: '保持满仓', 2: '保持半仓', 3: '保持清空'};

/** 航程/距离格式化：米制三档；官方默认的极大值（≥1e9 m）与未设值显示「无限」 */
function formatDistance(meters) {
    if (!(meters > 0) || meters >= 1e9) return '无限';
    if (meters >= 10000) return `${Math.round(meters / 100) / 10} km`;
    return `${Math.round(meters)} m`;
}

/**
 * 运输机最远路程（官方 UI 口径）：参数里存的是航程角的余弦，显示为角度（-1 = 180°）。
 */
function formatDroneRange(cosValue) {
    const clamped = Math.min(1, Math.max(-1, Number(cosValue) || 0));
    return `${Math.round(Math.acos(clamped) * 180 / Math.PI)}°`;
}

/** 运输船航程：官方按光年显示（trip/2400000，≥9999 ly 显示为 ∞） */
function formatShipRange(meters) {
    const ly = (Number(meters) || 0) / 2400000;
    return ly >= 9999 ? '∞' : `${Math.round(ly)} ly`;
}

/** 最大充电功率：参数为每 tick 工作耗电，显示功率 = ×60（与官方窗口换算一致） */
function formatChargePower(workEnergyPerTick) {
    const watts = (Number(workEnergyPerTick) || 0) * 60;
    if (!(watts > 0)) return null;
    return watts >= 1e6 ? `${(watts / 1e6).toFixed(2)} MW` : `${(watts / 1e3).toFixed(1)} kW`;
}

export default function SelectedBuildingPanel({
    selection, machineRates, lookup, recipeRates, sprayLevel = 0, stationStackLayers = 4, onClose,
}) {
    const building = selection?.building ?? null;
    const rate = useMemo(() => {
        if (!building) return null;
        // 优先用分析报告（含增产剂/堆叠修正）；分析失败时退回单机满速纯计算。
        // 堆叠研究站整栈只在报告里以根层 index 聚合一条，点中间层时按 stackIndexes 反查同一条。
        const fromReport = machineRates?.length
            ? machineRates.find((entry) => entry.index === building.index
                || entry.stackIndexes?.includes(building.index))
            : null;
        if (fromReport) return fromReport;
        if (building.recipeId > 0 && typeof recipeRates === 'function') {
            return recipeRates(building);
        }
        return null;
    }, [building, machineRates, recipeRates]);

    // 只在分析成功时才有 productionMode/sprayEffected（recipeRates 兜底数据不含增产信息）
    const spray = useMemo(() => describeSpray(rate, sprayLevel), [rate, sprayLevel]);

    // 物流塔（2103/2104）：蓝图参数里的槽位设置与塔级设置全量解析展示
    const stationInfo = useMemo(
        () => (building && (building.itemId === 2103 || building.itemId === 2104)
            ? parseStationInfo(building.parameters, building.itemId)
            : null),
        [building],
    );

    if (!building) return null;
    const itemName = lookup?.itemName?.(building.itemId) || `#${building.itemId}`;
    const recipeName = rate?.recipeId
        ? (lookup?.recipeName?.(rate.recipeId) || `配方 #${rate.recipeId}`)
        : null;
    const tier = tierOfItem(building.itemId);
    const inputs = rate ? [...(rate.inputs || new Map())] : [];
    const outputs = rate ? [...(rate.outputs || new Map())] : [];
    // machineRates 的 inputs/outputs 是满速参考值；界面显示实际量（满速 × 执行率），
    // 否则串联产线每台机器看起来都是满产（串联分馏塔阵曾据此误判全速）
    const rateFactor = rate?.rate ?? 1;

    return (
        <div
            className="panel-raised ssmall mb-2"
        >
            <div className="d-flex align-items-center gap-2 mb-1">
                {tier && (
                    <span
                        style={{
                            width: 10, height: 10, borderRadius: 2,
                            background: TIER_COLORS[tier] || '#8fa3bf', flex: '0 0 auto',
                        }}
                        title={`Mk.${'I'.repeat(Math.min(tier, 3))}`}
                    />
                )}
                <span className="fw-bold">{itemName}</span>
                <span className="text-muted">#{building.index}</span>
                {recipeName && <span className="text-muted">· {recipeName}</span>}
                <span className="ms-auto d-flex align-items-center gap-2">
                    <button
                        type="button"
                        className="btn btn-sm btn-outline-secondary py-0 px-1"
                        style={{fontSize: 11, lineHeight: '18px'}}
                        onClick={onClose}
                        title="取消选中（Esc）"
                        aria-label="取消选中"
                    >
                        <FaTimes size={10}/>
                    </button>
                </span>
            </div>
            <div className="d-flex flex-wrap gap-3 text-muted">
                <span>
                    位置 ({Math.round(building.localOffset?.x ?? 0)}, {Math.round(building.localOffset?.y ?? 0)})
                </span>
                {building.areaIndex >= 0 && <span>区域 {building.areaIndex}</span>}
                {selection.indexes.length > 1 && <span>已选 {selection.indexes.length} 个</span>}
            </div>
            {stationInfo && (
                <div className="mt-2">
                    <div className="text-muted fw-bold" style={{fontSize: 11}}>物流塔设置</div>
                    <div style={{display: 'flex', flexDirection: 'column'}}>
                        {[
                            ['输出堆叠', stationInfo.pilerCount > 0
                                ? `${stationInfo.pilerCount} 层`
                                : `跟随科技上限（参数 ${stationStackLayers} 层）`],
                            // 最大充电功率：蓝图参数 workEnergyPerTick(320) 换算（官方窗口同口径）
                            stationInfo.workEnergyPerTick > 0 && ['最大充电功率', formatChargePower(stationInfo.workEnergyPerTick)],
                            ['自动补充运输机', stationInfo.droneAutoReplenish ? '开' : '关'],
                            // 运输船/翘曲/轨道采集器只对星际站（2104）有意义；行星内站参数里虽有占位值，
                            // 游戏内不生效，不显示以免误导（船与翘曲字段对行星内站读到的只是默认值残留）
                            building.itemId === 2104 && ['自动补充运输船', stationInfo.shipAutoReplenish ? '开' : '关'],
                            stationInfo.deliveryDrones > 0 && ['运输机起送量', `${stationInfo.deliveryDrones}%`],
                            building.itemId === 2104 && stationInfo.deliveryShips > 0 && ['运输船起送量', `${stationInfo.deliveryShips}%`],
                            ['运输机最远路程', formatDroneRange(stationInfo.tripRangeDrones)],
                            building.itemId === 2104 && ['运输船航程', formatShipRange(stationInfo.tripRangeShips)],
                            building.itemId === 2104 && stationInfo.includeOrbitCollector !== null && ['含轨道采集器', stationInfo.includeOrbitCollector ? '是' : '否'],
                            building.itemId === 2104 && stationInfo.warpEnableDist > 0 && ['翘曲距离', formatDistance(stationInfo.warpEnableDist)],
                            building.itemId === 2104 && stationInfo.warperNecessary !== null && ['必须翘曲', stationInfo.warperNecessary ? '是' : '否'],
                        ].filter(Boolean).map(([label, value]) => (
                            <div key={label} className="d-flex justify-content-between gap-2" style={{fontSize: 11, padding: '1px 0'}}>
                                <span className="text-muted">{label}</span>
                                <span>{value}</span>
                            </div>
                        ))}
                    </div>
                    <div className="text-muted fw-bold mt-2" style={{fontSize: 11}}>
                        插槽设置（{stationInfo.slots.filter((slot) => slot.itemId > 0).length}/{stationInfo.slots.length} 栏有物品）
                    </div>
                    {stationInfo.slots.map((slot, slotIndex) => slot.itemId > 0 && (
                        <div key={slotIndex} className="d-flex align-items-center gap-1" style={{fontSize: 11, padding: '1px 0'}}>
                            <span className="text-muted" style={{minWidth: 14}}>{slotIndex + 1}</span>
                            <ItemIcon item={lookup?.itemName?.(slot.itemId) || `#${slot.itemId}`} size={18}/>
                            <span className="flex-grow-1"/>
                            <span className="text-muted">
                                本地{LOGIC_LABELS[slot.localLogic] || '无'}
                                {/* 远程逻辑只有星际站（2104）有；行星内站参数里虽有占位值，游戏内不生效不显示 */}
                                {building.itemId === 2104 && ` / 远程${LOGIC_LABELS[slot.remoteLogic] || '无'}`}
                            </span>
                            <span className="text-muted">上限 {slot.max}</span>
                            {slot.keepMode > 0 && (
                                <span className="text-muted">
                                    {KEEP_MODE_LABELS[slot.keepMode] || `保持模式 ${slot.keepMode}`}
                                    {slot.keepIncRatio > 0 && ` · 增产 ${Math.round(slot.keepIncRatio * 100)}%`}
                                </span>
                            )}
                        </div>
                    ))}
                    {stationInfo.slots.filter((slot) => slot.itemId <= 0).length > 0 && (
                        <div className="text-muted" style={{fontSize: 11}}>
                            其余 {stationInfo.slots.filter((slot) => slot.itemId <= 0).length} 栏为空
                        </div>
                    )}
                </div>
            )}
            {rate ? (
                <div className="d-flex flex-wrap column-gap-3 mt-1" style={{rowGap: 0}}>
                    {outputs.length > 0 && (
                        <span>
                            <span className="text-muted">产出</span>
                            {outputs.map(([itemId, perMinute]) => (
                                <span key={itemId} className="ms-2">
                                    {lookup?.itemName?.(itemId) || `#${itemId}`}{' '}
                                    <b>{(Number(perMinute) * rateFactor).toFixed(1)}</b>/min
                                </span>
                            ))}
                        </span>
                    )}
                    {inputs.length > 0 && (
                        <span>
                            <span className="text-muted">消耗</span>
                            {inputs.map(([itemId, perMinute]) => (
                                <span key={itemId} className="ms-2">
                                    {lookup?.itemName?.(itemId) || `#${itemId}`}{' '}
                                    <span>{(Number(perMinute) * rateFactor).toFixed(1)}</span>/min
                                </span>
                            ))}
                        </span>
                    )}
                    {rate.rate != null && rate.rate < 0.999 && (
                        <span className="text-muted">执行率 <b>{Math.round(rate.rate * 100)}%</b></span>
                    )}
                    {rate.fractionator?.cluster && (
                        <span className="text-muted">分馏塔组{rate.fractionator.groupId ?? ''} · 共{rate.fractionator.towers?.length ?? 0}台（黑盒铭牌）</span>
                    )}
                    {rate.stackSize > 1 && <span className="text-muted">堆叠 {rate.stackSize}</span>}
                    {spray && (
                        <span>
                            <span className="text-muted">增产模式</span> <b>{spray.label}</b>{' '}
                            <span className={spray.active ? 'text-success' : 'text-muted'}>{spray.detail}</span>
                        </span>
                    )}
                </div>
            ) : !isLogisticsItem(building.itemId) ? (
                <div className="text-muted mt-1">
                    {building.recipeId > 0 ? '暂无速率数据（配方数据缺失）' : '未设置配方'}
                </div>
            ) : null}
        </div>
    );
}
