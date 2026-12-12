import {useContext, useEffect, useRef, useState} from 'react';
import {FaChartBar} from 'react-icons/fa';
import {GameInfoContext} from './contexts';
import {BlueprintAnalysisClient} from './blueprint_analysis';
import BlueprintRunGraph from './BlueprintRunGraph';
import {ItemIcon} from './ui_components.jsx';

/**
 * 蓝图分析面板（只分析，不优化）。
 *
 * 载入/生成蓝图后自动分析；优化在独立的「优化蓝图」面板里手动触发（生成流程会自动跑一次）。
 *
 * 带流区可在「运行图」（按物品种类的产量图，BlueprintRunGraph）与「明细」之间切换，默认运行图；
 * worker 恒计算 diagnostics.runGraph，无可绘制带链时运行图分支回退提示文案。
 */

const STAGE_LABELS = {
    decode: '解码',
    analyze: '静态带流/供电/碰撞',
};

/** 警告指向的具体建筑编号：优先通用 indexes 字段，其次各警告自带的结构化字段 */
function warningIndexesOf(warning) {
    if (!warning || typeof warning !== 'object') return null;
    for (const field of ['indexes', 'belts', 'stations', 'buildings', 'machines']) {
        const value = warning[field];
        if (Array.isArray(value) && value.length > 0 && value.every((entry) => Number.isInteger(entry))) return value;
    }
    if (Array.isArray(warning.missing) && warning.missing.length > 0) {
        const indexes = warning.missing.map((entry) => entry?.index).filter((entry) => Number.isInteger(entry));
        if (indexes.length > 0) return indexes;
    }
    return null;
}

function sameIndexes(a, b) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length
        && a.every((value, index) => value === b[index]);
}

export default function BlueprintAnalysisPanel({blueprint, stationStackLayers, onReport, onOpenGraph, onToggleHighlight, highlightedIndexes = null}) {
    const game_info = useContext(GameInfoContext);
    const [busy, set_busy] = useState(false);
    const [stage, set_stage] = useState(null);
    const [error, set_error] = useState(null);
    const [report, set_report] = useState(null);
    const [runView, set_runView] = useState('graph');
    const clientRef = useRef(null);
    const analyzeSeqRef = useRef(0);

    useEffect(() => {
        set_report(null);
        set_error(null);
        set_stage(null);
    }, [blueprint, game_info?.game_name, stationStackLayers]);

    useEffect(() => {
        onReport?.(report);
    }, [report, onReport]);

    useEffect(() => () => clientRef.current?.cancel(), []);

    const getClient = () => {
        if (!clientRef.current) clientRef.current = new BlueprintAnalysisClient();
        return clientRef.current;
    };

    const handle_analyze = async ({restart = false} = {}) => {
        if (!blueprint || (busy && !restart)) return;
        const seq = analyzeSeqRef.current + 1;
        analyzeSeqRef.current = seq;
        set_busy(true);
        set_error(null);
        set_report(null);
        set_stage(STAGE_LABELS.decode);
        try {
            const result = await getClient().analyze({
                blueprint,
                gameSource: game_info?.game_name || 'Vanilla',
                options: {stationStackLayers},
            }, (stageKey) => {
                if (analyzeSeqRef.current === seq) set_stage(STAGE_LABELS[stageKey] || stageKey);
            });
            if (analyzeSeqRef.current !== seq) return;
            set_report(result);
        } catch (err) {
            if (analyzeSeqRef.current !== seq || err?.code === 'AN_E_CANCELLED') return;
            set_error(err?.code ? `${err.code}: ${err.message}` : String(err));
        } finally {
            if (analyzeSeqRef.current === seq) {
                set_busy(false);
                set_stage(null);
            }
        }
    };

    // 导入/载入/生成蓝图后自动分析；不提供手动“分析”按钮。
    // 塔出带堆叠层数改变带格容量，必须重跑分析（否则面板数字与预览口径不一致）。
    useEffect(() => {
        if (blueprint) handle_analyze({restart: true});
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [blueprint, game_info?.game_name, stationStackLayers]);

    if (import.meta.env.DEV) {
        window.__bpAnalyze = {
            analyze: handle_analyze,
            getReport: () => report,
        };
    }

    const allProducts = report?.ok ? (report.products || []) : [];
    const products = allProducts.filter((product) => product.kind === 'final');
    const itemName = (itemId) => allProducts.find((product) => product.itemId === itemId)?.itemName || `#${itemId}`;
    const warningList = (report?.warnings || []).filter((warning) => warning.severity !== 'hint');
    const hintList = (report?.warnings || []).filter((warning) => warning.severity === 'hint');
    const machineRates = report?.ok ? (report.diagnostics?.machineRates || []) : [];
    const itemGraphNodes = report?.ok ? (report.diagnostics?.runGraph?.nodes || []) : [];
    const beltUsage = report?.ok ? (report.diagnostics?.beltUtilization || []) : [];
    // 需求运力口径（D/C）：与 F/C 实际负载并存，用于判「该不该升级/降级」
    const beltDemand = report?.ok ? (report.diagnostics?.beltDemand || []) : [];
    // 增产剂总消耗：各有效喷涂机「被喷涂货物流量 ÷ 喷涂次数」之和
    const sprayFeed = report?.ok
        ? (report.spray.usage || []).reduce((sum, entry) => sum + (entry.feedPerMinute || 0), 0)
        : 0;

    // 有具体对象的警告给高亮按钮（与优化页「高亮变化设备」同模式）：点击在预览中高亮/取消
    const renderWarning = (warning, index, listKey, className) => {
        const indexes = onToggleHighlight ? warningIndexesOf(warning) : null;
        const active = indexes !== null && sameIndexes(highlightedIndexes, indexes);
        return (
            <li key={`${warning.code}-${listKey}-${index}`} className={className}>
                {warning.code}: {warning.message}
                {indexes && (
                    <button
                        type="button"
                        className={`btn btn-sm py-0 ms-1 ${active ? 'btn-primary' : 'btn-outline-secondary'}`}
                        onClick={() => onToggleHighlight(indexes)}
                        title="在蓝图预览中高亮相关建筑（再次点击取消）"
                    >
                        {active ? '取消高亮' : '高亮'}
                    </button>
                )}
            </li>
        );
    };

    return (
        <div className="mb-2">
            <div className="d-flex align-items-center gap-2 text-start px-2 py-1">
                <FaChartBar className="text-success"/>
                <span className="fw-bold">分析蓝图</span>
                <span className="text-muted ssmall ms-2">
                    {busy
                        ? (stage || '处理中')
                        : report?.ok
                            ? '已分析'
                            : report
                                ? '分析失败'
                                : blueprint ? '当前蓝图' : '先载入蓝图'}
                </span>
            </div>
                <div className="px-2 pb-2">
                    {busy && (
                        <div className="text-muted ssmall mb-1">
                            <span className="spinner-border spinner-border-sm me-1"/>
                            {stage || '处理中'}
                        </div>
                    )}
                    {error && <div className="alert alert-danger py-1 px-2 ssmall mb-1">{error}</div>}

                    {report && !report.ok && (
                        <div className="alert alert-warning py-1 px-2 ssmall mb-1">
                            <span className="fw-bold">{report.code}</span>：{report.message}
                            {report.diagnostics?.denseCandidates?.length > 0 &&
                                `（密铺候选 ${report.diagnostics.denseCandidates.length} 处）`}
                        </div>
                    )}

                    {report?.ok && (
                        <div className="mb-1">
                            <div className="d-flex flex-wrap gap-2 align-items-center ssmall mb-1">
                                <span>{report.stats.buildings} 建筑</span>
                                <span className="text-muted">{report.stats.belts} 带 / {report.stats.sorters} 分拣器 / {report.stats.machines} 机器</span>
                                <span>
                                    喷涂 {report.spray.level ? `Mk.${report.spray.level}` : '无'}
                                    {sprayFeed > 0 && ` · 增产剂 ${sprayFeed.toFixed(2)}/min`}
                                </span>
                                <span
                                    className={report.power?.uncoveredWarning?.length > 0
                                        ? 'text-danger'
                                        : (report.power?.uncoveredHint?.length > 0 ? 'text-warning' : 'text-success')}
                                    title={report.power?.assumption || '供电覆盖检查'}
                                >
                                    供电 {report.power
                                        ? `${report.power.poles} 节点${report.power.substations ? `（含卫星配电站 ${report.power.substations}）` : ''} / 未覆盖 ${report.power.uncoveredWarning?.length ?? 0}`
                                        : '未检查'}
                                    {report.power?.consumption?.inserters && ` / 分拣器 ${report.power.consumption.inserters.totalKw.toFixed(0)}kW`}
                                </span>
                                <span className={report.collision?.ok ? 'text-success' : 'text-warning'}>
                                    碰撞 {report.collision ? (report.collision.ok ? '正常' : `${report.collision.conflicts.length} 冲突`) : '未检查'}
                                    {report.collision?.conservative?.length > 0 && ` / 保守 ${report.collision.conservative.length}`}
                                </span>
                            </div>
                            <div className="ssmall mt-1">
                                <div className="fw-bold">最终产物：</div>
                                {products.length === 0 && <div className="text-muted">无</div>}
                                {products.map((product) => (
                                    <div key={product.itemId} className="d-flex align-items-center gap-2" style={{padding: '1px 0'}}>
                                        <ItemIcon item={product.itemName} size={20} tooltip={false}/>
                                        <span className="flex-grow-1 text-truncate">{product.itemName}</span>
                                        <span>{product.rate.toFixed(2)}<span className="text-muted"> /min</span></span>
                                    </div>
                                ))}
                            </div>
                            {!onOpenGraph && (
                            <details className="ssmall mt-1" open>
                                <summary className="text-muted">
                                    物品产量图 · {itemGraphNodes.length} 种物品 / {machineRates.length} 台设备
                                </summary>
                                <div className="mt-1">
                                    <div className="d-flex align-items-center gap-2">
                                        <div className="btn-group btn-group-sm" role="group" aria-label="带流视图">
                                            <button
                                                type="button"
                                                className={`btn btn-sm ${runView === 'graph' ? 'btn-success' : 'btn-outline-success'}`}
                                                onClick={() => set_runView('graph')}
                                            >
                                                运行图
                                            </button>
                                            <button
                                                type="button"
                                                className={`btn btn-sm ${runView === 'table' ? 'btn-success' : 'btn-outline-success'}`}
                                                onClick={() => set_runView('table')}
                                            >
                                                明细
                                            </button>
                                        </div>
                                        <span className="text-muted">
                                            {runView === 'graph'
                                                ? '每种物品一张卡（理论产量/最大铭牌/利用率），连线=配方上下游；悬停查看详情'
                                                : '带链末端余流不用于优化；优化只使用每个带格的流量/容量与分拣器利用率。'}
                                        </span>
                                    </div>
                                    {runView === 'graph' ? (
                                        report.diagnostics?.runGraph?.nodes?.length
                                            ? <BlueprintRunGraph runGraph={report.diagnostics.runGraph}/>
                                            : <div className="text-muted mt-1">没有可分析的物品（蓝图没有机器生产或消耗物品）。</div>
                                    ) : (
                                        <>
                                            <div className="text-muted mt-1">
                                                步骤：解码 → 建图/物品识别 → 喷涂/层叠 → 带链划分 → 端口事件/迭代 →
                                                机器执行率 → 产物汇总
                                            </div>
                                    <div className="fw-bold mt-1">设备执行率（最低 10 台）</div>
                                    <div className="text-muted">
                                        {machineRates.slice().sort((a, b) => a.rate - b.rate).slice(0, 10).map((machine) => (
                                            <span key={machine.index} className="me-3">
                                                #{machine.index} {machine.fractionator ? '重氢分馏' : `配方${machine.recipeId}`} {Math.round(machine.rate * 100)}%
                                            </span>
                                        ))}
                                    </div>
                                    <div className="fw-bold mt-1">带利用率（实际负载 F/C，最高 8 格）</div>
                                    <div className="text-muted">
                                        {beltUsage.slice().sort((a, b) => b.utilization - a.utilization).slice(0, 8).map((cell) => (
                                            <span key={cell.index} className="me-3">
                                                #{cell.index} {itemName(cell.itemId)} {Math.round(cell.utilization * 100)}%
                                            </span>
                                        ))}
                                    </div>
                                    {/* 需求运力口径与 F/C 并存：F/C 分不清「堵」与「空」（两者 F 可以相同），
                                        优化器判「该不该升级/降级」要看设计需求 D/C。 */}
                                    {beltDemand.length > 0 && (
                                        <>
                                            <div className="fw-bold mt-1">需求运力（D/C，最高 8 格）</div>
                                            <div className="text-muted">
                                                {beltDemand
                                                    .filter((cell) => Number.isFinite(cell.demand) && cell.capacity > 0)
                                                    .sort((a, b) => (b.demand / b.capacity) - (a.demand / a.capacity))
                                                    .slice(0, 8)
                                                    .map((cell) => (
                                                        <span key={cell.index} className="me-3">
                                                            #{cell.index} {itemName(cell.itemId)}{' '}
                                                            {Math.round(cell.demand / cell.capacity * 100)}%
                                                        </span>
                                                    ))}
                                            </div>
                                        </>
                                    )}
                                        </>
                                    )}
                                </div>
                            </details>
                            )}
                            {(warningList.length > 0 || hintList.length > 0) && (
                                <details className="ssmall mt-1" open>
                                    <summary className="text-muted">
                                        警告 {warningList.length} 条 / 提示 {hintList.length} 条
                                    </summary>
                                    <ul className="mb-0 ps-3">
                                        {warningList.slice(0, 12).map((warning, index) => renderWarning(warning, index, 'warning', 'text-danger'))}
                                        {hintList.slice(0, 12).map((warning, index) => renderWarning(warning, index, 'hint', 'text-warning'))}
                                    </ul>
                                </details>
                            )}
                        </div>
                    )}
            </div>
        </div>
    );
}
