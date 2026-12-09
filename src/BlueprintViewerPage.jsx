import {useCallback, useContext, useEffect, useMemo, useRef, useState} from 'react';
import {FaArrowLeft, FaCubes} from 'react-icons/fa';
import BlueprintPreviewPanel from './BlueprintPreviewPanel';
import BlueprintAnalysisPanel from './BlueprintAnalysisPanel';
import BlueprintOptimizerPanel from './BlueprintOptimizerPanel';
import BlueprintSharedSettings, {DEFAULT_BLUEPRINT_SETTINGS} from './BlueprintSharedSettings';
import SelectedBuildingPanel from './SelectedBuildingPanel';
import {decodeBlueprint} from './engine/blueprint/codec/index.js';
import {describeSoftwareRendering, detectWebglBackend, isMobileBrowser} from './engine/blueprint/preview/webgl-backend.js';
import {persistGet, persistRemove, persistSet} from './sandbox.js';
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

/**
 * 预览区高度（px）。预览在页面最上方、高度不随下方面板展开变化，
 * 这样展开/收起分析、优化面板时 3D 画面完全不动。
 * 底部手柄可上下拖动改高度（双击复位），拖后的值持久化到 localStorage。
 */
const PREVIEW_HEIGHT = 480;
const PREVIEW_MIN_HEIGHT = 240;
const PREVIEW_HEIGHT_KEY = 'bp-preview-height';

/** 大蓝图提示阈值：纯展示策略，不限制预览打开（docs/蓝图生成与布局.md §8） */
const SLOW_PREVIEW_THRESHOLD = 10000;

export default function BlueprintViewerPage({onBack}) {
    const game_info = useContext(GameInfoContext);
    const [showIcons, set_showIcons] = useState(true);
    // 格点常开（不再提供开关）：球面经纬网/平面网格是判断落位与对齐的基准
    const showGrid = true;
    const [beltFlow, set_belt_flow] = useState(true);
    /** 货物流模式：'flow-through' 末端湮灭 | 'jam' 堵塞（v2） */
    const [cargoMode, set_cargo_mode] = useState('flow-through');
    // 软件渲染（WARP/SwiftShader/llvmpipe）时软件光栅化每帧要重画整幅画面，
    // 动画会把 CPU 打满、帧率掉到个位数。检测到就一次性把「流向」降级关掉。
    // 惰性初始化只执行一次：后端取决于浏览器/驱动，不会在会话中途变化，故无需重测。
    const [softwareBackend] = useState(() => {
        const backend = detectWebglBackend();
        return backend.software ? backend : null;
    });
    // 用户在被自动降级后仍可手动重新开启（不反复强制关闭），仅用于切换提示文案
    const [flowManuallyRestored, set_flow_manually_restored] = useState(false);
    // 系统要求减少动态效果时，默认关掉传送带流动（用户仍可手动开启）
    const [reducedMotion, set_reduced_motion] = useState(false);
    useEffect(() => {
        if (softwareBackend) set_belt_flow(false);
    }, [softwareBackend]);
    useEffect(() => {
        if (typeof matchMedia === 'undefined') return undefined;
        const mq = matchMedia('(prefers-reduced-motion: reduce)');
        const apply = () => {
            set_reduced_motion(mq.matches);
            if (mq.matches) set_belt_flow(false);
        };
        apply();
        mq.addEventListener('change', apply);
        return () => mq.removeEventListener('change', apply);
    }, []);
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
    // 软件渲染告警：浏览器没有可用 GPU 时（WARP/SwiftShader/llvmpipe）预览会非常吃 CPU，
    // 网页无法替用户开启硬件加速，只能提示。文案区分桌面端与移动端。
    // 优先用渲染器实测结果（含真实 unmasked renderer）；实例未就绪时用挂载时的探测值。
    const softwareRendering = useMemo(() => {
        const tip = describeSoftwareRendering(
            renderStats?.backend ?? softwareBackend,
            isMobileBrowser(),
        );
        return tip ? {...tip, degraded: !beltFlow, restored: flowManuallyRestored} : null;
    }, [renderStats, softwareBackend, beltFlow, flowManuallyRestored]);

    // 3D 里点击选中建筑 → 侧栏详情（{indexes, primary, building} | null）
    const [selection, set_selection] = useState(null);
    const panelRef = useRef(null);
    const fileInputRef = useRef(null);

    // 预览高度可拖：初值取上次拖动结果（沙盒窗口走 sessionStorage，见 sandbox.js）
    const [previewHeight, set_preview_height] = useState(() => {
        const saved = Number(persistGet(PREVIEW_HEIGHT_KEY));
        return Number.isFinite(saved) && saved >= PREVIEW_MIN_HEIGHT ? saved : PREVIEW_HEIGHT;
    });
    const previewDragRef = useRef(null);
    // 双击判定基准时间戳：pointerdown 常被 preventDefault，个别内核因此不再派发 dblclick
    const lastResizeDownRef = useRef(0);

    // 双击复位：时间戳判定与 onDoubleClick 两条路都保留，谁先到谁生效（复位是幂等的）。
    const reset_preview_height = () => {
        previewDragRef.current = null;
        set_preview_height(PREVIEW_HEIGHT);
        persistRemove(PREVIEW_HEIGHT_KEY);
    };

    // 拖动期间在 window 上监听：蓝图分析是同步重活，元素级 pointermove 会被卡掉/丢帧，
    // 窗口级监听能补齐拖动中断后的事件，指针离开手柄也不断线。
    const handle_resize_start = (event) => {
        if (event.button !== 0) return;
        const now = event.timeStamp || performance.now();
        const isDoubleClick = now - lastResizeDownRef.current < 350;
        lastResizeDownRef.current = now;
        if (isDoubleClick) {
            reset_preview_height();
            return;
        }
        event.preventDefault();
        const drag = {
            pointerId: event.pointerId,
            startY: event.clientY,
            startHeight: previewHeight,
            currentHeight: previewHeight,
        };
        previewDragRef.current = drag;

        const onMove = (moveEvent) => {
            if (moveEvent.pointerId !== drag.pointerId) return;
            const dragState = previewDragRef.current;
            if (!dragState) return;
            // 上限给到 1.5 倍视口高：再大就只能靠页面滚动看完整，拖拽已失去意义
            const maxHeight = Math.max(PREVIEW_MIN_HEIGHT + 100, Math.round(window.innerHeight * 1.5));
            const next = Math.round(
                Math.min(maxHeight, Math.max(PREVIEW_MIN_HEIGHT, dragState.startHeight + moveEvent.clientY - dragState.startY)),
            );
            dragState.currentHeight = next;
            set_preview_height(next);
        };
        const onUp = (upEvent) => {
            if (upEvent.pointerId !== drag.pointerId) return;
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            window.removeEventListener('pointercancel', onUp);
            const dragState = previewDragRef.current;
            previewDragRef.current = null;
            if (dragState) persistSet(PREVIEW_HEIGHT_KEY, String(dragState.currentHeight));
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
    };

    // 游戏数据查询：名称映射 + 配方图标解析（recipeId → 主产物 → IconName → 图集坐标，回退链同 UI）
    const gameDataLookup = useMemo(() => {
        const sourceName = game_info?.game_name || 'Vanilla';
        const raw = rawDataBySource[sourceName] || rawDataBySource.Vanilla;
        const recipeById = new Map((raw.recipes || []).map((r) => [r.ID, r]));
        const itemById = new Map((raw.items || []).map((i) => [i.ID, i]));
        const chain = [sourceName, 'Vanilla'].filter((v, i, a) => a.indexOf(v) === i);
        return {
            itemName: (id) => itemById.get(id)?.Name || ('#' + id),
            recipeName: (id) => recipeById.get(id)?.Name || null,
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

    /**
     * 单机满速速率（分析失败时的兜底）：配方 TimeSpend（tick, 60/s）× 机器 Speed。
     * 返回与 report.diagnostics.machineRates 同形状，面板无需分叉。
     */
    const recipeRates = useMemo(() => {
        const sourceName = game_info?.game_name || 'Vanilla';
        const raw = rawDataBySource[sourceName] || rawDataBySource.Vanilla;
        const recipeById = new Map((raw.recipes || []).map((r) => [r.ID, r]));
        const itemById = new Map((raw.items || []).map((i) => [i.ID, i]));
        return (building) => {
            const recipe = recipeById.get(building.recipeId);
            if (!recipe) return null;
            const timeSpend = Number(recipe.TimeSpend);
            if (!Number.isFinite(timeSpend) || timeSpend <= 0) return null;
            // 机器 Speed：建筑物品的 Speed 字段（1 = 1x），缺省 1x
            const machineSpeed = Number(itemById.get(building.itemId)?.Speed) || 1;
            const craftsPerMinute = (3600 / timeSpend) * machineSpeed;
            const inputs = new Map();
            const outputs = new Map();
            (recipe.Items || []).forEach((itemId, index) => {
                if (itemId > 0 && recipe.ItemCounts?.[index] > 0) {
                    inputs.set(itemId, recipe.ItemCounts[index] * craftsPerMinute);
                }
            });
            (recipe.Results || []).forEach((itemId, index) => {
                if (itemId > 0 && recipe.ResultCounts?.[index] > 0) {
                    outputs.set(itemId, recipe.ResultCounts[index] * craftsPerMinute);
                }
            });
            return {index: building.index, recipeId: building.recipeId, inputs, outputs, stackSize: 1};
        };
    }, [game_info?.game_name]);

    const load_text = useCallback((text, sourceLabel) => {
        set_renderStats(null);
        set_selection(null);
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

    // Esc 取消选中（与 3D 预览的选中状态同步）
    useEffect(() => {
        const onKeyDown = (event) => {
            if (event.key !== 'Escape') return;
            const target = event.target;
            if (target instanceof HTMLElement
                && target.closest('input, textarea, select, [contenteditable="true"]')) return;
            panelRef.current?.clearSelection();
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, []);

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
            {softwareRendering && (
                <div className="alert alert-warning py-1 px-2 ssmall mb-2 d-flex gap-2 align-items-start">
                    <div className="flex-grow-1">
                        <div className="fw-bold">
                            {softwareRendering.title}
                            {softwareRendering.degraded && <span className="fw-normal">（已自动关闭「流向」动画以降低占用）</span>}
                            {softwareRendering.restored && <span className="fw-normal">（已按你的选择重新开启，可能很卡）</span>}
                        </div>
                        <div className="text-muted">{softwareRendering.detail}</div>
                    </div>
                    {softwareRendering.degraded ? (
                        <button
                            type="button"
                            className="btn btn-sm btn-outline-secondary ssmall py-0 px-2"
                            style={{whiteSpace: 'nowrap'}}
                            onClick={() => {
                                set_belt_flow(true);
                                set_flow_manually_restored(true);
                            }}
                            title="强制开启后帧率可能很低，CPU 占用会很高"
                        >
                            仍要开启流向
                        </button>
                    ) : (
                        <span
                            className="text-muted text-truncate"
                            style={{maxWidth: 220, whiteSpace: 'nowrap'}}
                            title={softwareRendering.renderer}
                        >
                            {softwareRendering.renderer}
                        </span>
                    )}
                </div>
            )}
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
                // 预览用**固定高度**（不参与 flex 分配）：预览在页面最上方，
                // 下面的分析/优化面板展开收起不会改变它的尺寸，画面不会跳动。
                // mb-2 与下方各栏保持同一条间隙；高度由底部手柄拖动调整。
                <div style={{position: 'relative', height: previewHeight, minHeight: PREVIEW_MIN_HEIGHT, display: 'flex', flex: '0 0 auto', marginBottom: 8}}>
                    <BlueprintPreviewPanel
                        ref={panelRef}
                        code={doc.rawText}
                        fill
                        projection={projection}
                        icons={iconsOption}
                        iconsVisible={showIcons}
                        gridVisible={showGrid}
                        beltFlow={beltFlow && !reducedMotion}
                        cargoMode={cargoMode}
                        beltUtilization={analysisReport?.ok ? analysisReport.diagnostics?.beltUtilization : null}
                        beltRuns={analysisReport?.ok ? analysisReport.diagnostics?.runs : null}
                        beltTransfers={analysisReport?.ok ? analysisReport.diagnostics?.beltTransfers : null}
                        beltItems={analysisReport?.diagnostics?.beltItems || []}
                        machineRates={analysisReport?.ok ? analysisReport.diagnostics?.machineRates : null}
                        sprayLevel={analysisReport?.ok ? (analysisReport.spray?.level || 0) : 0}
                        buildSequenceDoc={doc.buildings}
                        autoPlayToken={autoPlayToken}
                        onBuildAnimChange={set_build_anim}
                        issueMarkers={issueMarkers}
                        onError={handle_render_error}
                        onReady={set_renderStats}
                        onSelectionChange={set_selection}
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
                            style={{color: reducedMotion ? '#6f7f93' : '#cfd8e3', cursor: reducedMotion ? 'default' : 'pointer', height: 24, lineHeight: 1}}
                            title={
                                reducedMotion
                                    ? '系统设置了减少动态效果，流向动画已停止'
                                    : (softwareBackend
                                        ? '检测到浏览器正在用 CPU 软件渲染，已自动关闭流向动画；手动开启会明显变卡'
                                        : '传送带箭头流动')
                            }
                        >
                            <input
                                type="checkbox"
                                className="form-check-input"
                                id="toggle-belt-flow"
                                checked={beltFlow && !reducedMotion}
                                disabled={reducedMotion}
                                onChange={(e) => {
                                    set_belt_flow(e.target.checked);
                                    // 手动重新开启也让提示文案改口，与「仍要开启流向」按钮保持一致
                                    if (softwareBackend) set_flow_manually_restored(e.target.checked);
                                }}
                                style={{margin: 0, width: 14, height: 14}}
                            />
                            <span>流向</span>
                        </label>
                        <span className="d-inline-flex align-items-center gap-1" style={{height: 24, lineHeight: 1}}>
                            <span style={{color: '#8fa3bf'}}>货物</span>
                            <span className="btn-group" role="group" aria-label="货物出带方式" style={{height: 24}}>
                                <button
                                    type="button"
                                    className={`btn btn-sm ${cargoMode === 'flow-through' ? 'btn-info' : 'btn-outline-secondary'}`}
                                    style={{height: 24, padding: '0 6px', fontSize: 11, lineHeight: 1}}
                                    title="默认：货物走到链尾即离开（带子匀速，密度反映实际流量）"
                                    onClick={() => set_cargo_mode('flow-through')}
                                >
                                    湮灭
                                </button>
                                <button
                                    type="button"
                                    className={`btn btn-sm ${cargoMode === 'jam' ? 'btn-info' : 'btn-outline-secondary'}`}
                                    style={{height: 24, padding: '0 6px', fontSize: 11, lineHeight: 1}}
                                    title="堵塞：链尾是硬墙，货物在带上压实堆积、上游被顶停（游戏真实边界）"
                                    onClick={() => set_cargo_mode('jam')}
                                >
                                    堵塞
                                </button>
                            </span>
                        </span>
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
                    {/* 底部高度手柄：拖动改预览高度，双击复位到默认 480 */}
                    <div
                        role="separator"
                        aria-orientation="horizontal"
                        title="拖动调整预览高度，双击复位"
                        onPointerDown={handle_resize_start}
                        onDoubleClick={reset_preview_height}
                        style={{
                            position: 'absolute', left: '50%', bottom: -8, transform: 'translateX(-50%)',
                            width: 64, height: 8, zIndex: 6, cursor: 'ns-resize',
                            display: 'flex', alignItems: 'center', justifyContent: 'center',
                            touchAction: 'none',
                        }}
                    >
                        <span style={{
                            width: 32, height: 3, borderRadius: 1.5,
                            // 用主题次要文字色：深色页面上是浅灰、浅色页面自动变深灰
                            background: 'var(--bs-secondary-color)',
                            opacity: 0.9,
                        }}/>
                    </div>
                </div>
            )}
            {doc && selection?.building && (
                <SelectedBuildingPanel
                    selection={selection}
                    doc={doc}
                    machineRates={analysisReport?.ok ? analysisReport.diagnostics?.machineRates : null}
                    lookup={gameDataLookup}
                    recipeRates={recipeRates}
                    sprayLevel={analysisReport?.ok ? (analysisReport.spray?.level || 0) : 0}
                    onSelectAll={(itemId) => panelRef.current?.selectAllByItem(itemId)}
                    onClose={() => panelRef.current?.clearSelection()}
                />
            )}
            <BlueprintSharedSettings value={blueprintSettings} onChange={update_blueprint_settings}/>
            <BlueprintAnalysisPanel
                blueprint={doc?.rawText}
                stationStackLayers={blueprintSettings.stationStackLayers}
                onReport={set_analysis_report}
            />
            <BlueprintOptimizerPanel
                blueprint={doc?.rawText}
                settings={blueprintSettings}
                onSettingsChange={update_blueprint_settings}
                onApplied={handle_applied}
            />
        </div>
    );
}
