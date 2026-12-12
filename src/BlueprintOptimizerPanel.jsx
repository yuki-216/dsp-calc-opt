import {useContext, useEffect, useRef, useState} from 'react';
import {FaMagic} from 'react-icons/fa';
import {GameInfoContext} from './contexts';
import {BlueprintAnalysisClient} from './blueprint_analysis';
import LevelTiles, {BELT_LEVEL_ITEMS, INSERTER_LEVEL_ITEMS} from './BlueprintLevelTiles';

/**
 * 蓝图优化面板：与「分析蓝图」分开。
 *
 * - 载入蓝图默认只分析，不自动优化；本面板保持折叠，用户可手动执行。
 * - 生成器产出后带 autoOptimizeToken，本面板自动跑一次（生成流程必经优化）。
 * - 优化结果只在本面板展示；点「应用到预览」才覆盖当前蓝图。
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

export default function BlueprintOptimizerPanel({
    blueprint, settings, onSettingsChange, autoOptimizeToken = 0, onApplied, onToggleDiffHighlight, diffHighlighted = false,
}) {
    const game_info = useContext(GameInfoContext);
    const [busy, set_busy] = useState(false);
    const [stage, set_stage] = useState(null);
    const [error, set_error] = useState(null);
    const [optimized, set_optimized] = useState(null);
    const [copied, set_copied] = useState(false);
    const [modules, set_modules] = useState({
        belts: true, inserterDown: true, machineSwap: true, inserterSwap: true,
    });
    const [powerRepair, set_powerRepair] = useState('warning');
    const clientRef = useRef(null);
    const autoOptimizeRef = useRef(0);
    const optimizeRef = useRef(null);

    useEffect(() => {
        set_optimized(null);
        set_error(null);
        set_stage(null);
    }, [blueprint, game_info?.game_name]);

    useEffect(() => () => clientRef.current?.cancel(), []);

    const getClient = () => {
        if (!clientRef.current) clientRef.current = new BlueprintAnalysisClient();
        return clientRef.current;
    };

    const toggleModule = (key) => {
        set_modules((previous) => ({...previous, [key]: !previous[key]}));
    };

    const toggleLevel = (key, level) => {
        const current = settings?.[key] || [];
        const next = current.includes(level)
            ? current.filter((entry) => entry !== level)
            : [...current, level].sort((a, b) => a - b);
        onSettingsChange?.({[key]: next});
    };

    const handle_optimize = async () => {
        if (!blueprint || busy) return;
        const beltLevels = settings?.beltLevels || [];
        const inserterLevels = settings?.inserterLevels || [];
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
        const safetyValue = Number(settings?.safety);
        if (!(safetyValue > 0 && safetyValue <= 1)) {
            set_error('安全线必须是 0~1 之间的小数（默认 0.95）');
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
    optimizeRef.current = handle_optimize;

    // 生成后必经自动优化：只响应生成 token；手动载入蓝图不触发。
    useEffect(() => {
        if (!autoOptimizeToken || autoOptimizeRef.current === autoOptimizeToken) return;
        if (!blueprint || busy) return;
        autoOptimizeRef.current = autoOptimizeToken;
        optimizeRef.current?.();
    }, [autoOptimizeToken, blueprint, busy]);

    const handle_copy = async () => {
        if (!optimized?.blueprint) return;
        try {
            await navigator.clipboard.writeText(optimized.blueprint);
            set_copied(true);
            setTimeout(() => set_copied(false), 2000);
        } catch {
            const textarea = document.createElement('textarea');
            textarea.value = optimized.blueprint;
            textarea.style.position = 'fixed';
            textarea.style.opacity = '0';
            document.body.appendChild(textarea);
            textarea.select();
            try {
                document.execCommand('copy');
                set_copied(true);
                setTimeout(() => set_copied(false), 2000);
            } finally {
                document.body.removeChild(textarea);
            }
        }
    };

    if (import.meta.env.DEV) {
        window.__bpOptimize = {
            optimize: handle_optimize,
            setBeltLevels: (levels) => onSettingsChange?.({beltLevels: levels}),
            setInserterLevels: (levels) => onSettingsChange?.({inserterLevels: levels}),
            setSafety: (value) => onSettingsChange?.({safety: String(value)}),
            setModules: set_modules,
            setPowerRepair: set_powerRepair,
            getOptimized: () => optimized,
        };
    }

    const optimizedModules = optimized?.ok
        ? (optimized.modules || []).filter((entry) =>
            (entry.changes || 0) > 0 || (entry.added || 0) > 0 || (entry.removed || 0) > 0)
        : [];
    const powerText = (power) => power
        ? `${power.poles} 塔 / 未覆盖 ${power.uncoveredWarning} / ${power.networks} 网`
        : '未检查';
    const downgradeIndexes = (optimized?.diff || [])
        .filter((entry) => entry.change === 'modified' && ['belt', 'inserter', 'machine'].includes(entry.kind))
        .map((entry) => entry.index);
    const powerChanged = Boolean(optimized?.ok && optimized.before.power && optimized.after.power
        && (optimized.before.power.poles !== optimized.after.power.poles
            || optimized.before.power.uncoveredWarning !== optimized.after.power.uncoveredWarning
            || optimized.before.power.networks !== optimized.after.power.networks));

    return (
        <div className="mb-2">
            <div className="d-flex align-items-center gap-2 text-start px-2 py-1">
                <FaMagic className="text-warning"/>
                <span className="fw-bold">优化蓝图</span>
                <span className="text-muted ssmall ms-2">
                    {busy
                        ? (stage || '处理中')
                        : optimized?.ok
                            ? `已优化（改动 ${optimized.diff?.length ?? 0}）`
                            : optimized
                                ? '优化未完成'
                                : blueprint ? '手动优化' : '先载入蓝图'}
                </span>
            </div>
                <div className="px-2 pb-2">
                    <div className="ssmall" style={{display: 'flex', flexDirection: 'column', gap: 12}}>
                        <div style={{display: 'flex', flexDirection: 'column', gap: 6}}>
                            <div className="d-flex align-items-center gap-2 flex-wrap">
                                <span className="text-muted">允许带级</span>
                                <LevelTiles
                                    items={BELT_LEVEL_ITEMS}
                                    selected={settings?.beltLevels || []}
                                    onToggle={(level) => toggleLevel('beltLevels', level)}
                                />
                            </div>
                            <div className="d-flex align-items-center gap-2 flex-wrap">
                                <span className="text-muted">允许分拣器</span>
                                <LevelTiles
                                    items={INSERTER_LEVEL_ITEMS}
                                    selected={settings?.inserterLevels || []}
                                    onToggle={(level) => toggleLevel('inserterLevels', level)}
                                />
                            </div>
                        </div>
                        <div>
                            <div
                                className="fw-bold mb-1"
                                title="调换模块只交换现有等级位置，不升级/降级；电力补漏只追加 2201，重新生成会删除全部现有 2201 后按最小覆盖重建。"
                            >
                                优化模块
                            </div>
                            <div style={{display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px 12px'}}>
                                {[
                                    ['belts', '带级降级'],
                                    ['inserterDown', '分拣器降级'],
                                    ['machineSwap', '设备等级调换'],
                                    ['inserterSwap', '分拣器等级调换'],
                                ].map(([key, label]) => (
                                    <label key={key} className="form-check mb-0">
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
                        </div>
                        <div>
                            <div className="text-muted mb-1">电力补塔</div>
                            <select
                                className="form-select form-select-sm w-100"
                                value={powerRepair}
                                onChange={(event) => set_powerRepair(event.target.value)}
                            >
                                <option value="off">关闭</option>
                                <option value="warning">补漏（按警告，默认）</option>
                                <option value="hint">补漏（连提示）</option>
                                <option value="regenerate-warning">重新生成（按警告）</option>
                                <option value="regenerate-hint">重新生成（连提示）</option>
                            </select>
                        </div>
                        <div className="d-flex align-items-center gap-2">
                            <label className="d-inline-flex align-items-center gap-1 mb-0" title="容量要求 = 需求 / 安全线">
                                <span className="text-muted">安全线</span>
                                <input
                                    type="number"
                                    className="form-control form-control-sm"
                                    style={{width: 72}}
                                    min="0.5"
                                    max="1"
                                    step="0.01"
                                    value={settings?.safety ?? '0.95'}
                                    disabled={busy}
                                    onChange={(event) => onSettingsChange?.({safety: event.target.value})}
                                />
                            </label>
                            <button
                                type="button"
                                className="btn btn-sm btn-outline-success flex-grow-1"
                                onClick={handle_optimize}
                                disabled={!blueprint || busy}
                            >
                                执行优化
                            </button>
                        </div>
                    </div>
                    {busy && (
                        <div className="text-muted ssmall mb-1">
                            <span className="spinner-border spinner-border-sm me-1"/>
                            {stage || '处理中'}
                        </div>
                    )}
                    {error && <div className="alert alert-danger py-1 px-2 ssmall mb-1">{error}</div>}

                    {optimized && (
                        <div className="ssmall mt-4" style={{display: 'flex', flexDirection: 'column', gap: 6}}>
                            {optimized.ok ? (
                                <>
                                    <div className="fw-bold">
                                        优化完成：改动 {optimized.diff.length} 处
                                    </div>
                                    {optimizedModules.length > 0 && (
                                        <div className="text-muted">
                                            模块：{optimizedModules.flatMap((entry) => {
                                                if (entry.id.startsWith('power')) {
                                                    return [`${entry.label} 新增${entry.added || 0}/删除${entry.removed || 0}`
                                                        + (entry.optimal === false ? `（近优，下界 ${entry.lowerBound ?? '?'}）` : '')];
                                                }
                                                if (entry.id === 'belts' || entry.id === 'inserterDown') {
                                                    const parts = [];
                                                    if (entry.downgrades > 0) parts.push(`${entry.label} ${entry.downgrades}`);
                                                    if (entry.upgrades > 0) parts.push(`${entry.label.replace('降级', '升级')} ${entry.upgrades}`);
                                                    return parts.length ? parts : [`${entry.label} 0`];
                                                }
                                                return [`${entry.label} ${entry.changes || entry.added || 0}`];
                                            }).join('；')}
                                        </div>
                                    )}
                                    {powerChanged && (
                                        <div className="text-muted">
                                            供电：{powerText(optimized.after.power)}
                                        </div>
                                    )}
                                    {Number.isFinite(optimized.savings.inserterPowerKwBefore) &&
                                        Number.isFinite(optimized.savings.inserterPowerKwAfter) &&
                                        Math.abs(optimized.savings.inserterPowerKwDelta || 0) > 0.01 && (() => {
                                            const kwDelta = optimized.savings.inserterPowerKwAfter - optimized.savings.inserterPowerKwBefore;
                                            return (
                                                <div className="text-muted">
                                                    预估分拣器功耗 {optimized.savings.inserterPowerKwAfter.toFixed(1)} kW{' '}
                                                    <span style={{color: kwDelta <= 0 ? 'var(--bs-success)' : 'var(--bs-danger)'}}>
                                                        总计：{kwDelta > 0 ? '+' : ''}{kwDelta.toFixed(1)} kW
                                                    </span>
                                                </div>
                                            );
                                        })()}
                                    {optimized.diff.length > 0 && (
                                        <div className="d-flex align-items-center gap-2 flex-wrap">
                                            <span className="text-muted">
                                                明细：{diffSummary(optimized.diff).slice(0, 6)
                                                    .map((entry) => `${entry.label}×${entry.count}`).join('；')}
                                            </span>
                                            {onToggleDiffHighlight && downgradeIndexes.length > 0 && (
                                                <button
                                                    type="button"
                                                    className={`btn btn-sm py-0 ${diffHighlighted ? 'btn-primary' : 'btn-outline-secondary'}`}
                                                    onClick={() => onToggleDiffHighlight(downgradeIndexes)}
                                                    title="在蓝图预览中高亮全部变化设备（再次点击取消）"
                                                >
                                                    {diffHighlighted ? '取消高亮' : '高亮变化设备'}
                                                </button>
                                            )}
                                        </div>
                                    )}
                                    {optimized.diff.length > 0 && (
                                        <>
                                    <textarea
                                        id="bp-optimize-output"
                                        className="form-control form-control-sm font-monospace mt-2"
                                        style={{height: 48, fontSize: 10}}
                                        readOnly
                                        value={optimized.blueprint}
                                    />
                                    <div className="d-flex gap-2 mt-2">
                                        <button type="button" className="btn btn-sm btn-success"
                                            onClick={() => onApplied?.(optimized.blueprint)}>
                                            应用到预览
                                        </button>
                                        <button type="button" className="btn btn-sm btn-outline-secondary" onClick={handle_copy}>
                                            {copied ? '已复制' : '复制蓝图串'}
                                        </button>
                                    </div>
                                        </>
                                    )}
                                </>
                            ) : (
                                <span><span className="fw-bold">{optimized.code}</span>：{optimized.message}</span>
                            )}
                        </div>
                    )}
            </div>
        </div>
    );
}
