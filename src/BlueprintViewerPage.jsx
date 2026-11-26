import {useCallback, useContext, useEffect, useMemo, useRef, useState} from 'react';
import {FaArrowLeft, FaCubes} from 'react-icons/fa';
import BlueprintPreviewPanel from './BlueprintPreviewPanel';
import BlueprintAnalysisPanel from './BlueprintAnalysisPanel';
import BlueprintOptimizerPanel from './BlueprintOptimizerPanel';
import BlueprintSharedSettings, {DEFAULT_BLUEPRINT_SETTINGS} from './BlueprintSharedSettings';
import {decodeBlueprint} from './engine/blueprint/codec/index.js';
import {GameInfoContext} from './contexts.jsx';
import atlasVanilla from '../icon/Vanilla.json';
import atlasGenesisBook from '../icon/GenesisBook.json';
import atlasOrbitalRing from '../icon/OrbitalRing.json';

/**
 * 蓝图查看器页：粘贴/导入蓝图串 → 摘要 + 行星球面预览 → 分析 / 优化。
 *
 * M1.5 独立入口。生成器（BlueprintGeneratorPanel）当前未达到发布质量，已暂时屏蔽：
 * 不在本页渲染，也不 import —— 生成器通过 new Worker(new URL(...)) 产生 756 KB 的
 * blueprintWorker chunk，且会被 PWA 预缓存，只有断开 import 才能让它彻底不进产物。
 * 源码与 workers/blueprintWorker.js 均保留，恢复时重新接回本页即可。
 *
 * 预览落位是"建议纬带"语义（按区域分段数推导），不代表游戏粘贴校验。
 * 编解码层体积小直接进主包；three 在预览面板内动态 import 成独立 chunk。
 */

/** 文本大小护栏：与编解码层上限一致（8 MiB） */
const MAX_INPUT_BYTES = 8 * 1024 * 1024;

/** 图标图集：与 UI 物品图标同源（icon/<数据源>.png + 同名 json 坐标索引） */
const ATLAS_SETS = {
    Vanilla: {url: '/icon/Vanilla.png', coords: atlasVanilla},
    GenesisBook: {url: '/icon/GenesisBook.png', coords: atlasGenesisBook},
    OrbitalRing: {url: '/icon/OrbitalRing.png', coords: atlasOrbitalRing},
};

/** 原始配方/物品表（recipeId → 主产物 → IconName 链路用） */
const rawDataBySource = Object.fromEntries(
    Object.entries(import.meta.glob('../data/*.json', {import: 'default', eager: true}))
        .map(([p, v]) => [p.replace(/^.*\/data\//, '').replace(/\.json$/, ''), v]),
);

/** 大蓝图提示阈值：纯展示策略，不限制预览打开（docs/蓝图生成与布局.md §8） */
const SLOW_PREVIEW_THRESHOLD = 10000;

export default function BlueprintViewerPage({onBack}) {
    const game_info = useContext(GameInfoContext);
    const [showIcons, set_showIcons] = useState(true);
    const [showGrid, set_showGrid] = useState(true);
    const [projection, set_projection] = useState('sphere');    // 'sphere' 球面 | 'flat' 平面（等距 2.5D）
    const [input, set_input] = useState('');
    const [editing_input, set_editing_input] = useState(false);

    const [doc, set_doc] = useState(null);
    const [renderStats, set_renderStats] = useState(null);
    const [analysisReport, set_analysis_report] = useState(null);
    const [error, set_error] = useState(null);
    const [buildAnim, set_build_anim] = useState({playing: false});
    const [buildAnimSpeed, set_build_anim_speed] = useState(1);
    const [autoPlayToken, set_auto_play_token] = useState(0);
    const [blueprintSettings, set_blueprint_settings] = useState(DEFAULT_BLUEPRINT_SETTINGS);
    const panelRef = useRef(null);
    const fileInputRef = useRef(null);

    // 游戏数据查询：名称映射 + 配方图标解析（recipeId → 主产物 → IconName → 图集坐标，回退链同 UI）
    const gameDataLookup = useMemo(() => {
        const sourceName = game_info?.game_name || 'Vanilla';
        const raw = rawDataBySource[sourceName] || rawDataBySource.Vanilla;
        const recipeById = new Map((raw.recipes || []).map((r) => [r.ID, r]));
        const itemById = new Map((raw.items || []).map((i) => [i.ID, i]));
        const chain = [sourceName, 'Vanilla'].filter((v, i, a) => a.indexOf(v) === i);
        return {
            itemName: (id) => itemById.get(id)?.Name || ('#' + id),
            resolveIcon: (recipeId) => {
                const productId = recipeById.get(recipeId)?.Results?.[0];
                const iconKey = productId ? itemById.get(productId)?.IconName : null;
                if (!iconKey) return null;
                for (const name of chain) {
                    const set = ATLAS_SETS[name];
                    const entry = set.coords[iconKey];
                    if (entry) return {url: set.url, entry};
                }
                return null;
            },
            resolveItem: (itemId) => {
                const item = itemById.get(itemId);
                const iconKey = item?.IconName;
                if (!iconKey) return null;
                for (const name of chain) {
                    const set = ATLAS_SETS[name];
                    const entry = set.coords[iconKey];
                    if (entry) return {url: set.url, entry, name: item.Name};
                }
                return null;
            },
        };
    }, [game_info?.game_name]);

    const iconsOption = useMemo(() => ({
        url: gameDataLookup.url,
        resolve: gameDataLookup.resolveIcon,
        resolveItem: gameDataLookup.resolveItem,
        itemName: gameDataLookup.itemName,
    }), [gameDataLookup]);

    const load_text = useCallback((text, sourceLabel) => {
        set_renderStats(null);
        const trimmed = (text || '').trim();
        if (!trimmed) {
            set_doc(null);
            set_error(`${sourceLabel}为空`);
            return;
        }
        try {
            const decoded = decodeBlueprint(trimmed, true);
            set_input(trimmed);
            set_editing_input(false);
            set_doc({...decoded, rawText: trimmed});
            set_error(null);
        } catch (err) {
            set_doc(null);
            set_error(err?.message ? `${err.code || ''}: ${err.message}` : String(err));
        }
    }, []);

    const handle_file = useCallback((event) => {
        const file = event.target.files?.[0];
        event.target.value = ''; // 允许重复选择同一文件
        if (!file) return;
        if (file.size > MAX_INPUT_BYTES) {
            set_doc(null);
            set_error('蓝图文件超过 8 MiB');
            return;
        }
        const reader = new FileReader();
        reader.onload = () => load_text(String(reader.result || ''), `文件「${file.name}」`);
        reader.onerror = () => set_error(`读取文件「${file.name}」失败`);
        reader.readAsText(file);
    }, [load_text]);

    const handle_render_error = useCallback((err) => {
        set_error(err?.message || String(err));
    }, []);

    const update_blueprint_settings = useCallback((patch) => {
        set_blueprint_settings((previous) => ({...previous, ...patch}));
    }, []);

    // 优化结果应用到预览：只重新载入，不触发自动优化（避免循环）。
    // 回放动画原本只由生成流程自动触发；生成器屏蔽后仍保留"应用优化结果后回放一次"的观感。
    const handle_applied = useCallback((blueprint) => {
        load_text(blueprint, '优化蓝图');
        set_auto_play_token((token) => token + 1);
    }, [load_text]);

    // dev 专用测试钩子（生产构建剔除）：自动化验证用
    useEffect(() => {
        if (import.meta.env.DEV) {
            window.__bpViewer = {load: load_text};
        }
        return () => { delete window.__bpViewer; };
    }, [load_text]);

    // 建筑类型统计（按数量降序取前 8，配合 id 便于核对蓝图构成）
    const itemCounts = doc
        ? Object.entries(doc.summary.itemCounts)
            .map(([id, count]) => ({id: Number(id), count}))
            .sort((a, b) => b.count - a.count)
            .slice(0, 8)
        : [];

    const issueMarkers = useMemo(
        () => (analysisReport?.power?.uncovered || []).map((entry) => ({
            index: entry.index,
            severity: entry.severity === 'warning' ? 'warning' : 'hint',
        })),
        [analysisReport],
    );

    return (
        // flex:1 填满 #root 剩余视口；overflowY 让面板展开后整页可滚动，
        // 预览器保留最小高度（flex-basis），避免被上方内容挤没。
        <div
            className="container-fluid px-4 py-3"
            style={{flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflowY: 'auto', overflowX: 'hidden'}}
        >
            <div className="d-flex align-items-center gap-2 mb-2">
                {onBack && (
                    <button
                        type="button"
                        className="btn btn-sm btn-outline-primary d-inline-flex align-items-center gap-1"
                        onClick={onBack}
                    >
                        <FaArrowLeft/>
                        <span>返回计算器</span>
                    </button>
                )}
                <FaCubes className="text-secondary"/>
                <h5 className="mb-0">蓝图查看器</h5>
                <span
                    className="text-muted ssmall"
                    title="预览落位为建议纬带，仅原版 200 分段行星"
                >
                    粘贴或导入蓝图串，预览行星布局
                </span>
            </div>
            <BlueprintSharedSettings value={blueprintSettings} onChange={update_blueprint_settings}/>
            <BlueprintAnalysisPanel
                blueprint={doc?.rawText}
                onReport={set_analysis_report}
            />
            <BlueprintOptimizerPanel
                blueprint={doc?.rawText}
                settings={blueprintSettings}
                onSettingsChange={update_blueprint_settings}
                onApplied={handle_applied}
            />
            <div className="d-flex gap-2 mb-2 align-items-stretch" style={{position: 'relative'}}>
                <div style={{position: 'relative', flex: 1, minWidth: 0, height: 44}}>
                    <textarea
                        className="form-control form-control-sm font-monospace"
                        style={{
                            width: '100%',
                            height: editing_input ? 220 : 44,
                            minHeight: editing_input ? 220 : 44,
                            resize: editing_input ? 'vertical' : 'none',
                            overflow: editing_input ? 'auto' : 'hidden',
                            whiteSpace: editing_input ? 'pre-wrap' : 'nowrap',
                            fontSize: 11,
                            position: editing_input ? 'absolute' : 'relative',
                            top: 0,
                            left: 0,
                            zIndex: editing_input ? 20 : 'auto',
                            boxShadow: editing_input ? '0 8px 24px rgba(0,0,0,0.35)' : 'none',
                        }}
                        placeholder="粘贴蓝图串…"
                        wrap={editing_input ? 'soft' : 'off'}
                        title={editing_input ? '失焦收起' : '点击展开完整蓝图串'}
                        value={editing_input ? input : (input.length > 400 ? `${input.slice(0, 400)}…` : input)}
                        onFocus={() => set_editing_input(true)}
                        onBlur={() => set_editing_input(false)}
                        onChange={(e) => {
                            set_input(e.target.value);
                            set_editing_input(true);
                        }}
                    />
                </div>
                <div className="d-flex gap-1" style={{flex: '0 0 auto'}}>
                    <button
                        type="button"
                        className="btn btn-sm btn-primary text-nowrap"
                        onClick={() => load_text(input, '粘贴蓝图')}
                    >
                        载入预览
                    </button>
                    <button
                        type="button"
                        className="btn btn-sm btn-outline-secondary text-nowrap"
                        onClick={() => fileInputRef.current?.click()}
                    >
                        导入文件
                    </button>
                    <button
                        type="button"
                        className="btn btn-sm btn-outline-secondary text-nowrap"
                        onClick={() => panelRef.current?.resetView()}
                        disabled={!doc}
                    >
                        复位视角
                    </button>
                </div>
                <input
                    ref={fileInputRef}
                    type="file"
                    accept=".txt,.dspbp"
                    style={{display: 'none'}}
                    onChange={handle_file}
                />
            </div>
            {error && <div className="alert alert-danger py-1 px-2 ssmall mb-2">{error}</div>}
            {doc && (
                <div
                    className="border rounded p-2 mb-2 ssmall d-flex flex-wrap gap-2 align-items-center"
                    style={{background: 'var(--bs-tertiary-bg)'}}
                >
                    <span className="fw-bold" title={`游戏版本 ${doc.gameVersion || '未知'}`}>
                        {doc.name || '(未命名)'}
                    </span>
                    <span>{doc.summary.buildingCount} 建筑</span>
                    {doc.summary.buildingCount > SLOW_PREVIEW_THRESHOLD && (
                        <span className="text-warning">建筑较多，渲染可能较慢</span>
                    )}
                    {itemCounts.length > 0 && (
                        <span
                            className="text-muted text-truncate"
                            style={{maxWidth: '56%'}}
                            title={itemCounts.map((it) => `${gameDataLookup.itemName(it.id)}×${it.count}`).join('、')}
                        >
                            构成：{itemCounts.map((it) => `${gameDataLookup.itemName(it.id)}×${it.count}`).join('、')}
                        </span>
                    )}
                    {renderStats?.warnings?.length > 0 && (
                        <span className="text-warning">{renderStats.warnings.join('；')}</span>
                    )}
                    {issueMarkers.length > 0 && (
                        <span className="text-muted" title="红=确定未覆盖 / 黄=宽格距提示">
                            标记 {issueMarkers.length} 处
                        </span>
                    )}
                </div>
            )}
            {doc && (
                // 预览最小 360px；上方面板展开后整页滚动，而不是把预览挤到视口外
                <div style={{position: 'relative', flex: '1 0 360px', minHeight: 360, display: 'flex'}}>
                    <BlueprintPreviewPanel
                        ref={panelRef}
                        code={doc.rawText}
                        fill
                        projection={projection}
                        icons={iconsOption}
                        iconsVisible={showIcons}
                        gridVisible={showGrid}
                        beltItems={analysisReport?.diagnostics?.beltItems || []}
                        buildSequenceDoc={doc.buildings}
                        autoPlayToken={autoPlayToken}
                        onBuildAnimChange={set_build_anim}
                        issueMarkers={issueMarkers}
                        onError={handle_render_error}
                        onReady={set_renderStats}
                    />
                    {/* 渲染窗口右上角覆盖控件：与左上角操作提示对称 */}
                    <div
                        className="ssmall d-inline-flex align-items-center gap-3"
                        style={{
                            position: 'absolute', top: 10, right: 10, zIndex: 5,
                            background: 'rgba(11,14,20,0.72)', border: '1px solid rgba(63,79,102,0.55)',
                            borderRadius: 6, padding: '3px 10px', minHeight: 32, lineHeight: 1,
                        }}
                    >
                        <label
                            className="d-inline-flex align-items-center gap-1 mb-0"
                            style={{color: '#cfd8e3', cursor: 'pointer', height: 24, lineHeight: 1}}
                        >
                            <input
                                type="checkbox"
                                className="form-check-input"
                                id="toggle-recipe-icons"
                                checked={showIcons}
                                onChange={(e) => set_showIcons(e.target.checked)}
                                style={{margin: 0, width: 14, height: 14}}
                            />
                            <span>配方图标</span>
                        </label>
                        <label
                            className="d-inline-flex align-items-center gap-1 mb-0"
                            style={{color: '#cfd8e3', cursor: 'pointer', height: 24, lineHeight: 1}}
                        >
                            <input
                                type="checkbox"
                                className="form-check-input"
                                id="toggle-sphere-grid"
                                checked={showGrid}
                                onChange={(e) => set_showGrid(e.target.checked)}
                                style={{margin: 0, width: 14, height: 14}}
                            />
                            <span>格点</span>
                        </label>
                        <span className="d-inline-flex align-items-center gap-2" style={{height: 24, lineHeight: 1}}>
                            <button
                                type="button"
                                className={`btn btn-sm ${buildAnim.playing ? 'btn-outline-warning' : 'btn-outline-info'} d-inline-flex align-items-center`}
                                style={{height: 24, padding: '0 8px', fontSize: 11, lineHeight: 1}}
                                title={buildAnim.playing ? '跳过回放动画' : '按施工顺序回放生成过程'}
                                onClick={() => {
                                    if (buildAnim.playing) {
                                        panelRef.current?.stopBuildSequence();
                                        set_build_anim({playing: false});
                                    } else {
                                        panelRef.current?.setBuildAnimSpeed(buildAnimSpeed);
                                        panelRef.current?.playBuildSequence();
                                    }
                                }}
                            >
                                {buildAnim.playing ? '跳过' : '播放动画'}
                            </button>
                            <select
                                className="form-select form-select-sm"
                                style={{height: 24, width: 62, fontSize: 11, padding: '0 4px'}}
                                value={buildAnimSpeed}
                                onChange={(e) => {
                                    const speed = Number(e.target.value);
                                    set_build_anim_speed(speed);
                                    panelRef.current?.setBuildAnimSpeed(speed);
                                }}
                            >
                                {[0.5, 1, 2, 4].map((speed) => <option key={speed} value={speed}>{speed}×</option>)}
                            </select>
                        </span>
                        <span className="d-inline-flex align-items-center gap-2" style={{height: 24, lineHeight: 1}}>
                            <span style={{color: '#8fa3bf'}}>视角</span>
                            <span className="btn-group" role="group" aria-label="预览视角" style={{height: 24}}>
                                <button
                                    type="button"
                                    className={`btn btn-sm btn-outline-secondary d-inline-flex align-items-center ${projection === 'sphere' ? 'active' : ''}`}
                                    style={{height: 24, padding: '0 8px', fontSize: 11, lineHeight: 1}}
                                    onClick={() => set_projection('sphere')}
                                >
                                    球面
                                </button>
                                <button
                                    type="button"
                                    className={`btn btn-sm btn-outline-secondary d-inline-flex align-items-center ${projection === 'flat' ? 'active' : ''}`}
                                    style={{height: 24, padding: '0 8px', fontSize: 11, lineHeight: 1}}
                                    onClick={() => set_projection('flat')}
                                >
                                    平面
                                </button>
                            </span>
                        </span>
                    </div>
                </div>
            )}
        </div>
    );
}
