import {useContext, useMemo, useRef, useState} from 'react';
import {FaMagic} from 'react-icons/fa';
import {GlobalStateContext, GameInfoContext} from './contexts';
import {BlueprintGeneratorClient, blueprintPlanFingerprint} from './blueprint_generator';

/**
 * 蓝图生成面板（M2）：计算结果 → 双排优先 compact 蓝图串。
 *
 * 参数为 M2 最小集：纬带档位（1~4，半球固定北）+ 传送带/分拣器等级；
 * objective 固定 compact（bandFill/容量预估属 M3，docs/蓝图生成与布局.md §3）。
 * 生成在 Worker 中进行（重算+布局+编码），主线程只做状态与预览。
 */

const TIER_LABELS = {
    1: '第 1 档（跨赤道，容量最大）',
    2: '第 2 档（北纬 29°~47°）',
    3: '第 3 档（北纬 47°~56°）',
    4: '第 4 档（北纬 56°~65°）',
};

const STAGE_LABELS = {
    recalc: '排除电力重算',
    rows: '整数机器行',
    flow: '守恒流重建',
    layout: '行装配与布线',
    band: '纬带贴合',
    encode: '编码自检',
};

export default function BlueprintGeneratorPanel({needs_list, onGenerated}) {
    const game_info = useContext(GameInfoContext);
    const global_state = useContext(GlobalStateContext);
    const [open, set_open] = useState(false);
    const [tier, set_tier] = useState(1);
    const [beltLv, set_beltLv] = useState(1);
    const [inserterLv, set_inserterLv] = useState(1);
    const [busy, set_busy] = useState(false);
    const [stage, set_stage] = useState(null);
    const [error, set_error] = useState(null);
    const [generated, set_generated] = useState(null); // {blueprint, stats, pasteHint, warnings, excluded, name}
    const [copied, set_copied] = useState(false);
    const [densityModules, set_densityModules] = useState({fractionalPitch: false, anchorBasis: false});
    const clientRef = useRef(null);
    const fingerprintRef = useRef(null);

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
            beltLv,
            inserterLv,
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

    const handle_copy = async () => {
        if (!generated) return;
        try {
            await navigator.clipboard.writeText(generated.blueprint);
            set_copied(true);
            setTimeout(() => set_copied(false), 2000);
        } catch {
            // 剪贴板不可用时退化为选中文本
            document.getElementById('bp-generate-output')?.select();
        }
    };

    // dev 专用测试钩子（生产构建剔除）
    if (import.meta.env.DEV) {
        window.__bpGenerate = {
            generate: handle_generate,
            setTier: set_tier,
            setBeltLv: set_beltLv,
            setInserterLv: set_inserterLv,
            set_densityModules,
        };
    }

    return (
        <div className="border rounded mb-2" style={{background: 'var(--bs-body-tertiary-bg)'}}>
            <button
                type="button"
                className="btn btn-sm w-100 d-flex align-items-center gap-2 text-start px-2 py-1"
                onClick={() => set_open(o => !o)}
                aria-expanded={open}
            >
                <FaMagic className="text-primary"/>
                <span className="fw-bold">从计算结果生成蓝图</span>
                <span className="text-muted ssmall">双排优先 compact（M2）</span>
                <span className="ms-auto text-muted ssmall">{open ? '收起 ▲' : '展开 ▼'}</span>
            </button>
            {open && (
                <div className="px-2 pb-2">
                    {needsEntries.length === 0 && (
                        <div className="text-muted ssmall">需求表为空——请先在计算页填入目标产量，再来生成蓝图。</div>
                    )}
                    {needsEntries.length > 0 && (
                        <>
                            <div className="d-flex flex-wrap gap-3 align-items-end ssmall">
                                <div>
                                    <label className="form-label mb-0 text-muted">纬带档位</label>
                                    <select
                                        className="form-select form-select-sm"
                                        value={tier}
                                        onChange={(e) => set_tier(Number(e.target.value))}
                                    >
                                        {[1, 2, 3, 4].map(t => <option key={t} value={t}>{TIER_LABELS[t]}</option>)}
                                    </select>
                                </div>
                                <div>
                                    <label className="form-label mb-0 text-muted">传送带</label>
                                    <select
                                        className="form-select form-select-sm"
                                        value={beltLv}
                                        onChange={(e) => set_beltLv(Number(e.target.value))}
                                    >
                                        <option value={1}>Mk.I（360/min）</option>
                                        <option value={2}>Mk.II（720/min）</option>
                                        <option value={3}>Mk.III（1800/min）</option>
                                    </select>
                                </div>
                                <div>
                                    <label className="form-label mb-0 text-muted">分拣器上限</label>
                                    <select
                                        className="form-select form-select-sm"
                                        value={inserterLv}
                                        onChange={(e) => set_inserterLv(Number(e.target.value))}
                                    >
                                        <option value={1}>Mk.I</option>
                                        <option value={2}>Mk.II</option>
                                        <option value={3}>Mk.III</option>
                                        <option value={4}>集装</option>
                                    </select>
                                </div>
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
                                <span className="text-muted">密铺模块（默认关，预检失败自动回退）</span>
                                {[
                                    ['fractionalPitch', '小数节距（压缩机器行间距）'],
                                    ['anchorBasis', '按推荐基准生成（电力/碰撞按粘贴纬度）'],
                                ].map(([key, label]) => (
                                    <label key={key} className="form-check form-check-inline mb-0">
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
                                ；分拣器只生成单臂，优先不超过所选上限，单臂不足时自动升到集装级并提示；
                                发电/燃料强制不含（需自备电网），喷涂网络与采矿设施不入图（v2）。
                            </div>
                        </>
                    )}
                    {error && <div className="alert alert-danger py-1 px-2 ssmall mt-2 mb-0">{error}</div>}
                    {generated && (
                        <div className="mt-2">
                            <div className="d-flex flex-wrap gap-2 align-items-center ssmall mb-1">
                                <span className="fw-bold">{generated.name}</span>
                                <span>{generated.stats.buildingCount} 建筑（机器 {generated.stats.machines} / 带 {generated.stats.belts} / 分拣器 {generated.stats.inserters} / 电杆 {generated.stats.poles}）</span>
                                <span>块 {generated.stats.width}×{generated.stats.height} 格</span>
                                <span>电力最小覆盖{generated.stats.powerOptimal === true ? '（已证明最优）' : (generated.stats.powerOptimal === false ? '（近优）' : '')}</span>
                                <span>双排 {generated.stats.doubleRows || 0} 行 / 单排 {generated.stats.singleRows || 0} 行</span>
                                {generated.stats.inserterEscalations > 0 && (
                                    <span className="text-warning">分拣器自动升级 {generated.stats.inserterEscalations} 处</span>
                                )}
                                {generated.stats.degraded > 0 && (
                                    <span className="text-warning">交叉连接降级 {generated.stats.degraded} 条</span>
                                )}
                                {generated.preflight && (
                                    <span className="text-success">
                                        原生预检：重叠 {generated.preflight.denseCandidates} / 碰撞 {generated.preflight.collisionConflicts}
                                    </span>
                                )}
                                <button type="button" className="btn btn-sm btn-outline-primary ms-auto" onClick={handle_copy}>
                                    {copied ? '已复制 ✓' : '复制蓝图串'}
                                </button>
                            </div>
                            {generated.warnings.length > 0 && (
                                <div className="text-warning ssmall">{generated.warnings.join('；')}</div>
                            )}
                            {generated.excluded.length > 0 && (
                                <div className="text-warning ssmall">
                                    不入图：{generated.excluded.map(e => `${e.item}（${e.reason}）`).join('、')}
                                </div>
                            )}
                            <div className="text-info ssmall">{generated.pasteHint}</div>
                            <textarea
                                id="bp-generate-output"
                                className="form-control form-control-sm font-monospace mt-1"
                                style={{fontSize: 11, minHeight: 72, resize: 'vertical'}}
                                readOnly
                                value={generated.blueprint}
                                onFocus={(e) => e.target.select()}
                            />
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}
