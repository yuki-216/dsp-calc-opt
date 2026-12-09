import {useContext, useEffect, useRef, useState} from 'react';
import {FaChartBar} from 'react-icons/fa';
import {GameInfoContext} from './contexts';
import {BlueprintAnalysisClient} from './blueprint_analysis';

/**
 * 蓝图分析面板（只分析，不优化）。
 *
 * 载入/生成蓝图后自动分析；优化在独立的「优化蓝图」面板里手动触发（生成流程会自动跑一次）。
 *
 * 带流「运行图」视图当前未达到发布质量，已暂时屏蔽：只渲染明细视图，且不再 import
 * BlueprintRunGraph —— 其依赖链（blueprint-run-graph-layout.js）会因此不进产物。
 * 组件、布局模块与 tests/blueprint-run-graph.test.js 均保留；恢复时接回下方
 * 「带流视图」切换与 <BlueprintRunGraph> 分支即可。
 * 注：worker 仍会计算 diagnostics.runGraph，恢复视图时数据已就绪。
 */

const STAGE_LABELS = {
    decode: '解码',
    analyze: '静态带流/供电/碰撞',
};

export default function BlueprintAnalysisPanel({blueprint, stationStackLayers, onReport}) {
    const game_info = useContext(GameInfoContext);
    const [open, set_open] = useState(false);
    const [busy, set_busy] = useState(false);
    const [stage, set_stage] = useState(null);
    const [error, set_error] = useState(null);
    const [report, set_report] = useState(null);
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
    const bottlenecks = report?.ok ? (report.bottlenecks || []).slice(0, 5) : [];
    const itemName = (itemId) => allProducts.find((product) => product.itemId === itemId)?.itemName || `#${itemId}`;
    const warningList = (report?.warnings || []).filter((warning) => warning.severity !== 'hint');
    const hintList = (report?.warnings || []).filter((warning) => warning.severity === 'hint');
    const machineRates = report?.ok ? (report.diagnostics?.machineRates || []) : [];
    const runs = report?.ok ? (report.diagnostics?.runs || []) : [];
    const beltUsage = report?.ok ? (report.diagnostics?.beltUtilization || []) : [];
    // 需求运力口径（D/C）：与 F/C 实际负载并存，用于判「该不该升级/降级」
    const beltDemand = report?.ok ? (report.diagnostics?.beltDemand || []) : [];
    // 增产剂总消耗：各有效喷涂机「被喷涂货物流量 ÷ 喷涂次数」之和
    const sprayFeed = report?.ok
        ? (report.spray.usage || []).reduce((sum, entry) => sum + (entry.feedPerMinute || 0), 0)
        : 0;

    return (
        <div className="border rounded mb-2" style={{background: 'var(--bs-tertiary-bg)'}}>
            <button
                type="button"
                className="btn btn-sm w-100 d-flex align-items-center gap-2 text-start px-2 py-1"
                onClick={() => set_open((value) => !value)}
                aria-expanded={open}
            >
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
                <span className="ms-auto text-muted ssmall">{open ? '收起 ▲' : '展开 ▼'}</span>
            </button>
            {open && (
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
                        <div className="border rounded p-2 mb-1" style={{background: 'var(--bs-body-bg)'}}>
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
                                        ? `${report.power.poles} 塔 / 未覆盖 ${report.power.uncoveredWarning?.length ?? 0}`
                                        : '未检查'}
                                    {report.power?.consumption?.inserters && ` / 分拣器 ${report.power.consumption.inserters.totalKw.toFixed(0)}kW`}
                                </span>
                                <span className={report.collision?.ok ? 'text-success' : 'text-warning'}>
                                    碰撞 {report.collision ? (report.collision.ok ? '正常' : `${report.collision.conflicts.length} 冲突`) : '未检查'}
                                    {report.collision?.conservative?.length > 0 && ` / 保守 ${report.collision.conservative.length}`}
                                </span>
                            </div>
                            <div className="ssmall">
                                <span className="fw-bold">最终产物：</span>
                                {products.length === 0 && <span className="text-muted">无</span>}
                                {products.map((product) => (
                                    <span key={product.itemId} className="me-3">
                                        {product.itemName} {product.rate.toFixed(2)}/min
                                    </span>
                                ))}
                            </div>
                            <details className="ssmall mt-1" open>
                                <summary className="text-muted">
                                    带流分析 · {runs.length} 条带链 / {machineRates.length} 台设备
                                </summary>
                                <div className="mt-1">
                                    <div className="fw-bold mt-1">设备执行率（最低 10 台）</div>
                                    <div className="text-muted">
                                        {machineRates.slice().sort((a, b) => a.rate - b.rate).slice(0, 10).map((machine) => (
                                            <span key={machine.index} className="me-3">
                                                #{machine.index} 配方{machine.recipeId} {Math.round(machine.rate * 100)}%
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
                                </div>
                            </details>
                            {bottlenecks.length > 0 && (
                                <div className="ssmall text-muted mt-1">
                                    <span className="fw-bold">瓶颈：</span>
                                    {bottlenecks.map((entry) => (
                                        <span key={`${entry.type}-${entry.index}`} className="me-3">
                                            {entry.type} #{entry.index} {Math.round(entry.utilization * 100)}%
                                            {entry.overflow > 0 && (
                                                <span className="text-warning">
                                                    （上游需求 {Math.round(entry.demandUtilization * 100)}%，
                                                    超 {Math.round(entry.overflow)}/min）
                                                </span>
                                            )}
                                        </span>
                                    ))}
                                </div>
                            )}
                            {(warningList.length > 0 || hintList.length > 0) && (
                                <details className="ssmall mt-1">
                                    <summary className="text-muted">
                                        警告 {warningList.length} 条 / 提示 {hintList.length} 条
                                    </summary>
                                    <ul className="mb-0 ps-3">
                                        {warningList.slice(0, 12).map((warning, index) => (
                                            <li key={`${warning.code}-${index}`} className="text-danger">
                                                {warning.code}: {warning.message}
                                            </li>
                                        ))}
                                        {hintList.slice(0, 12).map((warning, index) => (
                                            <li key={`${warning.code}-hint-${index}`} className="text-warning">
                                                {warning.code}: {warning.message}
                                            </li>
                                        ))}
                                    </ul>
                                </details>
                            )}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}
