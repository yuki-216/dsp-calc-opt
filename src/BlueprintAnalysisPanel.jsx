import {useContext, useEffect, useRef, useState} from 'react';
import {FaChartBar} from 'react-icons/fa';
import {GameInfoContext} from './contexts';
import {BlueprintAnalysisClient} from './blueprint_analysis';
import {ItemIcon} from './ui_components';
import BlueprintRunGraph from './BlueprintRunGraph';

/**
 * 蓝图分析/多目标优化面板（阶段 D）。
 *
 * 输入是当前已载入的蓝图串；分析/优化在 Worker 中执行，主线程只做状态与报告渲染。
 * 优化结果可一键回填到查看器预览（onApplied），不自动覆盖用户输入。
 */

const STAGE_LABELS = {
    decode: '解码',
    analyze: '静态带流/供电/碰撞',
    machineSwap: '设备等级调换',
    inserterSwap: '分拣器等级调换',
    belts: '传送带降级',
    inserterDown: '分拣器降级',
    powerRepair: '电力补塔',
    powerRegenerate: '电力重建',
    optimize: '优化求解',
    encode: '编码自检',
    done: '完成',
};

function itemLevelLabel(itemId) {
    if (itemId >= 2001 && itemId <= 2003) return ['Mk.I', 'Mk.II', 'Mk.III'][itemId - 2001] + ' 带';
    if (itemId === 2011) return '黄抓';
    if (itemId === 2012) return '绿抓';
    if (itemId === 2013) return '蓝抓';
    if (itemId === 2014) return '白抓';
    return `#${itemId}`;
}

function diffLabel(entry) {
    if (entry.change === 'added') return `新增 ${entry.to?.name || itemLevelLabel(entry.to?.itemId)}`;
    if (entry.change === 'removed') return `移除 ${entry.from?.name || itemLevelLabel(entry.from?.itemId)}`;
    const from = entry.from?.name || itemLevelLabel(entry.from?.itemId);
    const to = entry.to?.name || itemLevelLabel(entry.to?.itemId);
    return `${from} → ${to}`;
}

function diffSummary(diff) {
    const counts = new Map();
    for (const entry of diff) {
        const label = diffLabel(entry);
        counts.set(label, (counts.get(label) || 0) + 1);
    }
    return [...counts.entries()]
        .map(([label, count]) => ({label, count}))
        .sort((a, b) => b.count - a.count);
}

const BELT_LEVEL_ITEMS = [
    {level: 1, item: '传送带', label: 'Mk.I'},
    {level: 2, item: '高速传送带', label: 'Mk.II'},
    {level: 3, item: '极速传送带', label: 'Mk.III'},
];
const INSERTER_LEVEL_ITEMS = [
    {level: 1, item: '分拣器', label: '黄'},
    {level: 2, item: '高速分拣器', label: '绿'},
    {level: 3, item: '极速分拣器', label: '蓝'},
    {level: 4, item: '集装分拣器', label: '白'},
];

function LevelTiles({items, selected, onToggle}) {
    return (
        <div className="d-flex" style={{gap: '2px'}}>
            {items.map(({level, item, label}) => {
                const isSelected = selected.includes(level);
                return (
                    <div
                        key={level}
                        className={`py-1 px-1 d-flex align-items-center cursor-pointer small border rounded
                            ${isSelected ? 'bg-selected' : 'bg-unselected'}`}
                        onClick={() => onToggle(level)}
                        title={`${item} ${label}（${isSelected ? '允许' : '不允许'}）`}
                    >
                        <ItemIcon item={item} size={30} tooltip={false}/>
                    </div>
                );
            })}
        </div>
    );
}

export default function BlueprintAnalysisPanel({blueprint, onApplied, onReport}) {
    const game_info = useContext(GameInfoContext);
    const [open, set_open] = useState(false);
    const [busy, set_busy] = useState(false);
    const [stage, set_stage] = useState(null);
    const [error, set_error] = useState(null);
    const [report, set_report] = useState(null);
    const [optimized, set_optimized] = useState(null);
    const [copied, set_copied] = useState(false);
    const [beltLevels, set_beltLevels] = useState([1, 2, 3]);
    const [inserterLevels, set_inserterLevels] = useState([1, 2, 3, 4]);
    const [safety, set_safety] = useState('0.85');
    const [modules, set_modules] = useState({
        belts: true, inserterDown: true, machineSwap: true, inserterSwap: true,
    });
    const [powerRepair, set_powerRepair] = useState('warning');
    const [runView, set_runView] = useState('graph');
    const clientRef = useRef(null);
    const analyzeSeqRef = useRef(0);

    useEffect(() => {
        set_report(null);
        set_optimized(null);
        set_error(null);
        set_stage(null);
    }, [blueprint, game_info?.game_name]);

    useEffect(() => {
        onReport?.(report);
    }, [report, onReport]);

    useEffect(() => () => clientRef.current?.cancel(), []);

    const getClient = () => {
        if (!clientRef.current) clientRef.current = new BlueprintAnalysisClient();
        return clientRef.current;
    };

    const toggleLevel = (setter, value) => {
        setter((previous) => (previous.includes(value)
            ? previous.filter((level) => level !== value)
            : [...previous, value].sort((a, b) => a - b)));
    };

    const toggleModule = (key) => {
        set_modules((previous) => ({...previous, [key]: !previous[key]}));
    };

    const handle_analyze = async ({restart = false} = {}) => {
        if (!blueprint || (busy && !restart)) return;
        const seq = analyzeSeqRef.current + 1;
        analyzeSeqRef.current = seq;
        set_busy(true);
        set_error(null);
        set_report(null);
        set_optimized(null);
        set_stage(STAGE_LABELS.decode);
        try {
            const result = await getClient().analyze({
                blueprint,
                gameSource: game_info?.game_name || 'Vanilla',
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

    // 导入/载入蓝图后自动分析；不再提供手动“分析”按钮。
    useEffect(() => {
        if (blueprint) handle_analyze({restart: true});
        // 载入蓝图或切换数据源后自动重跑；handle_analyze 内部用请求序号防过期结果。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [blueprint, game_info?.game_name]);

    const handle_optimize = async () => {
        if (!blueprint || busy) return;
        const anyModule = modules.belts || modules.inserterDown || modules.machineSwap
            || modules.inserterSwap || powerRepair !== 'off';
        if (!anyModule) {
            set_error('至少启用一个优化模块');
            return;
        }
        if (modules.belts && !beltLevels.length) {
            set_error('启用传送带降级时至少选择一种允许带级');
            return;
        }
        if (modules.inserterDown && !inserterLevels.length) {
            set_error('启用分拣器降级时至少选择一种允许分拣器等级');
            return;
        }
        const safetyValue = Number(safety);
        if (!(safetyValue > 0 && safetyValue <= 1)) {
            set_error('安全线必须是 0~1 之间的小数（默认 0.85）');
            return;
        }
        set_busy(true);
        set_error(null);
        set_optimized(null);
        set_stage(STAGE_LABELS.decode);
        try {
            const result = await getClient().optimize({
                blueprint,
                gameSource: game_info?.game_name || 'Vanilla',
                options: {
                    beltLevels,
                    inserterLevels,
                    safety: safetyValue,
                    maxRounds: 2,
                    includeBelts: modules.belts,
                    includeInserters: modules.inserterDown,
                    includeMachineSwaps: modules.machineSwap,
                    includeInserterSwaps: modules.inserterSwap,
                    powerRepair,
                },
            }, (stageKey) => set_stage(STAGE_LABELS[stageKey] || stageKey));
            set_optimized(result);
        } catch (err) {
            if (err?.code !== 'AN_E_CANCELLED') set_error(err?.code ? `${err.code}: ${err.message}` : String(err));
        } finally {
            set_busy(false);
            set_stage(null);
        }
    };

    const handle_copy = async () => {
        if (!optimized?.blueprint) return;
        try {
            await navigator.clipboard.writeText(optimized.blueprint);
            set_copied(true);
            setTimeout(() => set_copied(false), 2000);
        } catch {
            document.getElementById('bp-analysis-output')?.select();
        }
    };

    if (import.meta.env.DEV) {
        window.__bpAnalyze = {
            analyze: handle_analyze,
            optimize: handle_optimize,
            setBeltLevels: set_beltLevels,
            setInserterLevels: set_inserterLevels,
            setSafety: set_safety,
            setModules: set_modules,
            setPowerRepair: set_powerRepair,
            getReport: () => report,
            getOptimized: () => optimized,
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
    const optimizedModules = optimized?.ok
        ? (optimized.modules || []).filter((entry) =>
            (entry.changes || 0) > 0 || (entry.added || 0) > 0 || (entry.removed || 0) > 0)
        : [];
    const powerText = (power) => power
        ? `${power.poles} 塔 / 确定未覆盖 ${power.uncoveredWarning} / 提示 ${power.uncoveredHint} / ${power.networks} 网`
        : '未检查';

    return (
        <div className="border rounded mb-2" style={{background: 'var(--bs-body-tertiary-bg)'}}>
            <button
                type="button"
                className="btn btn-sm w-100 d-flex align-items-center gap-2 text-start px-2 py-1"
                onClick={() => set_open((value) => !value)}
                aria-expanded={open}
            >
                <FaChartBar className="text-success"/>
                <span className="fw-bold">分析蓝图 / 多目标优化</span>
                <span className="text-muted ssmall ms-2">
                    {blueprint ? '当前蓝图' : '先载入蓝图'}
                </span>
            </button>
            {open && (
                <div className="px-2 pb-2">
                    <div className="rounded border p-2 my-1 ssmall" style={{background: 'var(--bs-body-bg)'}}>
                        <div className="d-flex flex-wrap align-items-center gap-2">
                            <span className="fw-bold">优化模块</span>
                            {[
                                ['belts', '带级降级'],
                                ['inserterDown', '分拣器降级'],
                                ['machineSwap', '设备等级调换'],
                                ['inserterSwap', '分拣器等级调换'],
                            ].map(([key, label]) => (
                                <label key={key} className="form-check form-check-inline mb-0">
                                    <input
                                        className="form-check-input"
                                        type="checkbox"
                                        checked={modules[key]}
                                        onChange={() => toggleModule(key)}
                                    />
                                    <span className="form-check-label">{label}</span>
                                </label>
                            ))}
                        </div>
                        <div className="d-flex flex-wrap align-items-center gap-2 mt-1">
                            <span className="text-muted">电力补塔</span>
                            <select
                                className="form-select form-select-sm"
                                style={{width: 230}}
                                value={powerRepair}
                                onChange={(event) => set_powerRepair(event.target.value)}
                            >
                                <option value="off">关闭</option>
                                <option value="warning">补漏（按警告，默认）</option>
                                <option value="hint">补漏（连提示）</option>
                                <option value="regenerate-warning">重新生成（按警告）</option>
                                <option value="regenerate-hint">重新生成（连提示）</option>
                            </select>
                            <label className="d-inline-flex align-items-center gap-1 ms-2">
                                安全线
                                <input
                                    type="number"
                                    className="form-control form-control-sm"
                                    style={{width: 72}}
                                    min="0.5"
                                    max="1"
                                    step="0.01"
                                    value={safety}
                                    onChange={(event) => set_safety(event.target.value)}
                                />
                            </label>
                            <button
                                type="button"
                                className="btn btn-sm btn-outline-success"
                                onClick={handle_optimize}
                                disabled={!blueprint || busy}
                            >
                                执行优化
                            </button>
                        </div>
                        {(modules.belts || modules.inserterDown) && (
                            <div className="d-flex flex-wrap align-items-center gap-2 mt-1">
                                {modules.belts && (
                                    <>
                                        <span className="text-muted">允许带级</span>
                                        <LevelTiles items={BELT_LEVEL_ITEMS} selected={beltLevels} onToggle={(level) => toggleLevel(set_beltLevels, level)}/>
                                    </>
                                )}
                                {modules.inserterDown && (
                                    <>
                                        <span className="text-muted ms-2">允许分拣器</span>
                                        <LevelTiles items={INSERTER_LEVEL_ITEMS} selected={inserterLevels} onToggle={(level) => toggleLevel(set_inserterLevels, level)}/>
                                    </>
                                )}
                            </div>
                        )}
                        <div className="text-muted mt-1">
                            调换模块只交换现有等级位置，不升级/降级；电力补漏只追加 2201，重新生成会删除全部现有 2201 后按最小覆盖重建。
                        </div>
                    </div>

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
                            <div className="d-flex flex-wrap gap-3 ssmall mb-1">
                                <span>{report.stats.buildings} 建筑 / {report.stats.belts} 带 / {report.stats.sorters} 分拣器 / {report.stats.machines} 机器</span>
                                <span>喷涂：{report.spray.level ? `Mk.${report.spray.level}` : '无'}</span>
                                <span className={report.power?.uncoveredWarning?.length > 0
                                    ? 'text-danger'
                                    : (report.power?.uncoveredHint?.length > 0 ? 'text-warning' : 'text-success')}>
                                    供电：{report.power
                                        ? `${report.power.poles} 塔 / ${report.power.networks} 网 / 确定未覆盖 ${report.power.uncoveredWarning?.length ?? 0}` +
                                          ` / 提示 ${report.power.uncoveredHint?.length ?? 0}`
                                        : '未检查'}
                                    {report.power?.consumption?.inserters && ` / 分拣器≈${report.power.consumption.inserters.totalKw.toFixed(1)}kW`}
                                </span>
                                <span className={report.collision?.ok ? 'text-success' : 'text-warning'}>
                                    碰撞：{report.collision ? (report.collision.ok ? '未发现冲突' : `${report.collision.conflicts.length} 冲突`) : '未检查'}
                                    {report.collision?.conservative?.length > 0 && `，保守告警 ${report.collision.conservative.length}`}
                                </span>
                            </div>
                            <div className="ssmall">
                                <span className="fw-bold">最终产物：</span>
                                {products.length === 0 && <span className="text-muted">无（见下方理论产量/中间产物）</span>}
                                {products.map((product) => (
                                    <span key={product.itemId} className="me-3">
                                        {product.itemName} {product.rate.toFixed(2)}/min
                                    </span>
                                ))}
                            </div>
                            <div className="ssmall text-muted mt-1">
                                理论产量 {allProducts.length} 项；带流 {runs.length} 条 run / {machineRates.length} 台设备 / {beltUsage.length} 个带格
                                {report.power?.assumption && `；供电口径：${report.power.assumption}`}
                            </div>
                            <details className="ssmall mt-1" open>
                                <summary className="text-muted">
                                    理论产量 {allProducts.length} 项（设备产出，未扣中间消耗）
                                </summary>
                                <div className="table-responsive" style={{maxHeight: 180, overflow: 'auto'}}>
                                    <table className="table table-sm table-borderless mb-0">
                                        <thead>
                                            <tr>
                                                <th>物品</th>
                                                <th>类型</th>
                                                <th className="text-end">产量/min</th>
                                                <th className="text-end">已消耗/min</th>
                                                <th className="text-end">地面/塔仓剩余</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {allProducts.map((product) => (
                                                <tr key={product.itemId}>
                                                    <td>{product.itemName}</td>
                                                    <td>{product.kind === 'final' ? '最终' : '中间'}</td>
                                                    <td className="text-end">{product.evidence?.produced?.toFixed(2)}</td>
                                                    <td className="text-end">{product.evidence?.consumed?.toFixed(2)}</td>
                                                    <td className="text-end">
                                                        {((product.evidence?.groundExit || 0) + (product.evidence?.surplus || 0)).toFixed(2)}
                                                    </td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            </details>
                            <details className="ssmall mt-1" open>
                                <summary className="text-muted">
                                    带流分析过程：{runs.length} 条带链 / {machineRates.length} 台设备 / {beltUsage.length} 个带格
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
                                                ? '卡片=带链（run），连线=机器加工/并带/带转送；悬停查看详情'
                                                : '带链末端余流不用于优化；优化只使用每个带格的流量/容量与分拣器利用率。'}
                                        </span>
                                    </div>
                                    {runView === 'graph' ? (
                                        report.diagnostics?.runGraph?.nodes?.length
                                            ? <BlueprintRunGraph runGraph={report.diagnostics.runGraph}/>
                                            : <div className="text-muted mt-1">没有可绘制的带链（蓝图没有传送带或物品未识别）。</div>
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
                                                        #{machine.index} 配方{machine.recipeId} {Math.round(machine.rate * 100)}%
                                                    </span>
                                                ))}
                                            </div>
                                            <div className="fw-bold mt-1">带利用率（最高 8 格）</div>
                                            <div className="text-muted">
                                                {beltUsage.slice().sort((a, b) => b.utilization - a.utilization).slice(0, 8).map((cell) => (
                                                    <span key={cell.index} className="me-3">
                                                        #{cell.index} {itemName(cell.itemId)} {Math.round(cell.utilization * 100)}%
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

                    {optimized && (
                        <div className={`alert py-1 px-2 ssmall mb-1 ${optimized.ok ? 'alert-success' : 'alert-warning'}`}>
                            {optimized.ok ? (
                                <>
                                    <div className="fw-bold">
                                        优化完成：改动 {optimized.diff.length} 处，迭代 {optimized.iterations} 次
                                        {optimized.savings.delta !== 0 && (
                                            <>；带/分拣器成本 {optimized.savings.before} → {optimized.savings.after}
                                                （-{optimized.savings.delta}）</>
                                        )}
                                    </div>
                                    <div>
                                        最终产物：
                                        {optimized.after.products.filter((product) => product.kind === 'final').map((product) => (
                                            <span key={product.itemId} className="me-3">
                                                {product.itemName} {product.rate.toFixed(2)}/min
                                            </span>
                                        ))}
                                    </div>
                                    {optimizedModules.length > 0 && (
                                        <div>
                                            模块：{optimizedModules.map((entry) =>
                                                entry.id.startsWith('power')
                                                    ? `${entry.label} 新增${entry.added || 0}/删除${entry.removed || 0}`
                                                        + (entry.optimal === false ? `（近优，下界 ${entry.lowerBound ?? '?'}）` : '')
                                                    : `${entry.label} ${entry.changes || entry.added || 0}`).join('；')}
                                        </div>
                                    )}
                                    {optimized.before.power && optimized.after.power && (
                                        <div>
                                            供电：{powerText(optimized.before.power)} → {powerText(optimized.after.power)}
                                        </div>
                                    )}
                                    {Number.isFinite(optimized.savings.inserterPowerKwBefore) &&
                                        Number.isFinite(optimized.savings.inserterPowerKwAfter) &&
                                        Math.abs(optimized.savings.inserterPowerKwDelta || 0) > 0.01 && (
                                        <div>
                                            分拣器功耗：{optimized.savings.inserterPowerKwBefore.toFixed(1)} → {optimized.savings.inserterPowerKwAfter.toFixed(1)} kW
                                            （{optimized.savings.inserterPowerKwDelta >= 0 ? '-' : '+'}{Math.abs(optimized.savings.inserterPowerKwDelta).toFixed(1)} kW）
                                        </div>
                                    )}
                                    {optimized.diff.length > 0 && (
                                        <div className="text-muted">
                                            明细：{diffSummary(optimized.diff).slice(0, 6)
                                                .map((entry) => `${entry.label}×${entry.count}`).join('；')}
                                        </div>
                                    )}
                                    {optimized.warnings.length > 0 && (
                                        <div className="text-warning">跳过：{optimized.warnings.join('；')}</div>
                                    )}
                                    <textarea
                                        id="bp-analysis-output"
                                        className="form-control form-control-sm font-monospace mt-1"
                                        style={{height: 48, fontSize: 10}}
                                        readOnly
                                        value={optimized.blueprint}
                                    />
                                    <div className="d-flex gap-2 mt-1">
                                        <button type="button" className="btn btn-sm btn-success"
                                            onClick={() => onApplied?.(optimized.blueprint)}>
                                            应用到预览
                                        </button>
                                        <button type="button" className="btn btn-sm btn-outline-secondary" onClick={handle_copy}>
                                            {copied ? '已复制' : '复制蓝图串'}
                                        </button>
                                    </div>
                                </>
                            ) : (
                                <span><span className="fw-bold">{optimized.code}</span>：{optimized.message}</span>
                            )}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}
