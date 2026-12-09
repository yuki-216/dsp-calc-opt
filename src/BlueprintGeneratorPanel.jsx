import {useContext, useEffect, useMemo, useRef, useState} from 'react';
import {FaMagic} from 'react-icons/fa';
import {GlobalStateContext, GameInfoContext} from './contexts';
import {BlueprintGeneratorClient, blueprintPlanFingerprint} from './blueprint_generator';

/**
 * 蓝图生成面板（M2）：计算结果 → 双排优先 compact 蓝图串。
 *
 * 参数为 M2 最小集：纬带档位（1~4，半球固定北）+ 密铺模块；
 * 允许带级/允许分拣器/安全线由 settings 入参传入（控件在优化面板，生成页恢复时另行组合）。
 * 生成时所有设备按满速需求 / 安全线选最低允许等级；末台残余由生成后的优化器处理。
 * 生成在 Worker 中进行（重算+布局+编码），主线程只做状态与预览。
 */

const TIER_LABELS = {
    1: '第 1 档 · 跨赤道（容量最大）',
    2: '第 2 档 · 北纬 29°~47°',
    3: '第 3 档 · 北纬 47°~56°',
    4: '第 4 档 · 北纬 56°~65°',
};

const STAGE_LABELS = {
    recalc: '排除电力重算',
    rows: '整数机器行',
    flow: '守恒流重建',
    layout: '行装配与布线',
    band: '纬带贴合',
    encode: '编码自检',
};

export default function BlueprintGeneratorPanel({
    needs_list, settings, onSettingsChange, autoGenerateToken = 0, onGenerated,
}) {
    const game_info = useContext(GameInfoContext);
    const global_state = useContext(GlobalStateContext);
    const [open, set_open] = useState(false);
    const [tier, set_tier] = useState(1);
    const [busy, set_busy] = useState(false);
    const [stage, set_stage] = useState(null);
    const [error, set_error] = useState(null);
    const [generated, set_generated] = useState(null); // {blueprint, stats, pasteHint, warnings, excluded, name}
    const [copied, set_copied] = useState(false);
    const [densityModules, set_densityModules] = useState({fractionalPitch: false, anchorBasis: false});
    const clientRef = useRef(null);
    const fingerprintRef = useRef(null);
    const autoGenerateRef = useRef(0);
    const generateRef = useRef(null);

    const needsEntries = useMemo(
        () => Object.entries(needs_list || {}).filter(([, count]) => Number(count) > 0),
        [needs_list],
    );

    const getClient = () => {
        if (!clientRef.current) clientRef.current = new BlueprintGeneratorClient();
        return clientRef.current;
    };

    const handle_generate = async () => {
        if (busy || !needsEntries.length) return;
        const beltLevels = settings?.beltLevels || [];
        const inserterLevels = settings?.inserterLevels || [];
        if (!beltLevels.length) {
            set_error('至少选择一种允许带级');
            return;
        }
        if (!inserterLevels.length) {
            set_error('至少选择一种允许分拣器');
            return;
        }
        set_busy(true);
        set_error(null);
        set_generated(null);
        set_copied(false);
        set_stage(STAGE_LABELS.recalc);
        const payload = {
            gameSource: game_info?.game_name || 'Vanilla',
            needs: needsEntries.map(([id, count]) => ({id, name: id, count: Number(count)})),
            schemeData: global_state?.scheme_data,
            settings: global_state?.settings,
            sprayCosts: global_state?.sprayCosts,
            tier,
            beltLevels: [...beltLevels].sort((a, b) => a - b),
            inserterLevels: [...inserterLevels].sort((a, b) => a - b),
            safety: Number(settings?.safety) || 0.85,
            density: {...densityModules},
        };
        fingerprintRef.current = blueprintPlanFingerprint(payload);
        try {
            const result = await getClient().generate(payload, (stageKey, current, total) => {
                set_stage(`${STAGE_LABELS[stageKey] || stageKey} ${current}/${total}`);
            });
            set_generated(result);
            onGenerated?.(result.blueprint); // 自动载入预览
        } catch (err) {
            if (err?.code !== 'GEN_E_CANCELLED') {
                set_error(err?.code ? `${err.code}: ${err.message}` : (err?.message || String(err)));
            }
        } finally {
            set_busy(false);
            set_stage(null);
        }
    };
    generateRef.current = handle_generate;

    // 主页面「生成蓝图」入口：展开面板并自动生成一次
    useEffect(() => {
        if (!autoGenerateToken || autoGenerateRef.current === autoGenerateToken) return;
        if (!needsEntries.length) {
            set_open(true);
            autoGenerateRef.current = autoGenerateToken;
            return;
        }
        if (busy) return;
        autoGenerateRef.current = autoGenerateToken;
        set_open(true);
        generateRef.current?.();
    }, [autoGenerateToken, needsEntries.length, busy]);

    const handle_copy = async () => {
        if (!generated) return;
        try {
            await navigator.clipboard.writeText(generated.blueprint);
            set_copied(true);
            setTimeout(() => set_copied(false), 2000);
        } catch {
            // 剪贴板不可用时用临时 textarea 复制，不依赖已移除的蓝图串展示区
            const textarea = document.createElement('textarea');
            textarea.value = generated.blueprint;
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

    // dev 专用测试钩子（生产构建剔除）
    if (import.meta.env.DEV) {
        window.__bpGenerate = {
            generate: handle_generate,
            setTier: set_tier,
            setBeltLevels: (levels) => onSettingsChange?.({beltLevels: levels}),
            setInserterLevels: (levels) => onSettingsChange?.({inserterLevels: levels}),
            // 兼容旧调试脚本：单值 = 只允许该等级
            setBeltLv: (level) => onSettingsChange?.({beltLevels: [level]}),
            setInserterLv: (level) => onSettingsChange?.({inserterLevels: [level]}),
            setSafety: (safety) => onSettingsChange?.({safety: String(safety)}),
            set_densityModules,
        };
    }

    return (
        <div className="border rounded mb-2" style={{background: 'var(--bs-tertiary-bg)'}}>
            <button
                type="button"
                className="btn btn-sm w-100 d-flex align-items-center gap-2 text-start px-2 py-1"
                onClick={() => set_open(o => !o)}
                aria-expanded={open}
            >
                <FaMagic className="text-primary"/>
                <span className="fw-bold">从计算结果生成蓝图</span>
                <span className="text-muted ssmall">双排优先</span>
                <span className="ms-auto text-muted ssmall">{open ? '收起 ▲' : '展开 ▼'}</span>
            </button>
            {open && (
                <div className="px-2 pb-2">
                    {needsEntries.length === 0 && (
                        <div className="text-muted ssmall">需求表为空——请先在计算页填入目标产量，再来生成蓝图。</div>
                    )}
                    {needsEntries.length > 0 && (
                        <>
                            <div className="d-flex flex-wrap gap-3 align-items-center ssmall">
                                <label className="d-inline-flex align-items-center gap-1 mb-0">
                                    <span className="text-muted">纬带</span>
                                    <select
                                        className="form-select form-select-sm"
                                        style={{width: 250}}
                                        value={tier}
                                        onChange={(e) => set_tier(Number(e.target.value))}
                                    >
                                        {[1, 2, 3, 4].map(t => <option key={t} value={t}>{TIER_LABELS[t]}</option>)}
                                    </select>
                                </label>
                                <button
                                    type="button"
                                    className="btn btn-sm btn-primary"
                                    disabled={busy}
                                    onClick={handle_generate}
                                >
                                    {busy ? '生成中…' : '生成蓝图'}
                                </button>
                                {busy && stage && <span className="text-muted">{stage}</span>}
                            </div>
                            <div className="d-flex flex-wrap gap-3 align-items-center ssmall mt-1">
                                <span className="text-muted" title="默认关闭；预检失败会自动回退">密铺</span>
                                {[
                                    ['fractionalPitch', '小数节距', '压缩机器行间距'],
                                    ['anchorBasis', '推荐纬度', '电力/碰撞按该纬度的逐行实际格距计算'],
                                ].map(([key, label, hint]) => (
                                    <label key={key} className="form-check form-check-inline mb-0" title={hint}>
                                        <input
                                            className="form-check-input"
                                            type="checkbox"
                                            checked={densityModules[key]}
                                            onChange={() => set_densityModules((previous) => ({
                                                ...previous,
                                                [key]: !previous[key],
                                            }))}
                                        />
                                        <span className="form-check-label">{label}</span>
                                    </label>
                                ))}
                            </div>
                            <div className="text-muted ssmall mt-1">
                                目标：{needsEntries.map(([id, count]) => `${id}×${count}`).join('、')}
                                <span title="带级按每条流选满足流量的最低允许等级；分拣器每个臂同理，单臂不足时自动升到集装级。发电/燃料、喷涂网络不入图。">
                                    ；按允许等级自动选级
                                </span>
                            </div>
                        </>
                    )}
                    {error && <div className="alert alert-danger py-1 px-2 ssmall mt-2 mb-0">{error}</div>}
                    {generated && (() => {
                        const pasteLat = /块中心约\s*([-\d.]+)°/.exec(generated.pasteHint || '')?.[1];
                        const warningText = generated.warnings.join('；');
                        const excludedByReason = new Map();
                        for (const entry of generated.excluded) {
                            // 外部输入（采矿/分馏等按外部供给接入）不需要提示
                            if (/外部供给/.test(entry.reason || '')) continue;
                            const reason = entry.reason || '未说明';
                            if (!excludedByReason.has(reason)) excludedByReason.set(reason, []);
                            excludedByReason.get(reason).push(entry.item);
                        }
                        const hasExcluded = excludedByReason.size > 0;
                        const anchorBasis = generated.stats.densityModules?.anchorBasis === true;
                        return (
                            <div className="mt-2">
                                <div className="d-flex flex-wrap gap-2 align-items-center ssmall">
                                    <span className="text-muted">{generated.stats.width}×{generated.stats.height} 格</span>
                                    {anchorBasis && pasteLat && (
                                        <span className="text-info" title={generated.pasteHint}>建议纬度 {pasteLat}°</span>
                                    )}
                                    <button type="button" className="btn btn-sm btn-outline-primary ms-auto" onClick={handle_copy}>
                                        {copied ? '已复制 ✓' : '复制蓝图串'}
                                    </button>
                                </div>
                                {(generated.warnings.length > 0 || hasExcluded) && (
                                    <div className="ssmall text-warning mt-1">
                                        {generated.warnings.length > 0 && (
                                            <div title={warningText}>警告：{generated.warnings.join('；')}</div>
                                        )}
                                        {hasExcluded && (
                                            <div className="mt-1">
                                                不入图：{[...excludedByReason.entries()]
                                                    .map(([reason, items]) => `${items.join('、')}（${reason}）`)
                                                    .join('；')}
                                            </div>
                                        )}
                                    </div>
                                )}
                            </div>
                        );
                    })()}
                </div>
            )}
        </div>
    );
}
