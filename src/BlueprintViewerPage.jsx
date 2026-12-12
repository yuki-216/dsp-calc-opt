import {useCallback, useContext, useEffect, useMemo, useRef, useState} from 'react';
import {FaArrowLeft, FaCubes} from 'react-icons/fa';
import BlueprintPreviewPanel from './BlueprintPreviewPanel';
import BlueprintRunGraph from './BlueprintRunGraph';
import {Icon, ItemIcon} from './ui_components.jsx';
import BlueprintAnalysisPanel from './BlueprintAnalysisPanel';
import BlueprintOptimizerPanel from './BlueprintOptimizerPanel';
import BlueprintSharedSettings, {DEFAULT_BLUEPRINT_SETTINGS} from './BlueprintSharedSettings';
import SelectedBuildingPanel from './SelectedBuildingPanel';
import {decodeBlueprint, encodeBlueprint} from './engine/blueprint/codec/index.js';
import {describeSoftwareRendering, detectWebglBackend, isMobileBrowser} from './engine/blueprint/preview/webgl-backend.js';
import {GameInfoContext} from './contexts.jsx';
import {persistGet, persistSet} from './sandbox.js';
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

/**
 * 图标图集：与 UI 物品图标同源（icon/<数据源>.png + 同名 json 坐标索引）。
 * URL 必须拼 BASE_URL（构建 base 为 "./"，线上是 GitHub Pages 项目子路径）：
 * 写死根绝对路径会请求到域名根下并 404，配方图标与货物图标同时丢失。
 */
const ATLAS_SETS = {
    Vanilla: {url: `${import.meta.env.BASE_URL}icon/Vanilla.png`, coords: atlasVanilla},
    GenesisBook: {url: `${import.meta.env.BASE_URL}icon/GenesisBook.png`, coords: atlasGenesisBook},
    OrbitalRing: {url: `${import.meta.env.BASE_URL}icon/OrbitalRing.png`, coords: atlasOrbitalRing},
};

/**
 * 蓝图封面图标版式（游戏源码 EIconLayout，UIBlueprintInspector.SetIconRect 口径）：
 * 每槽 [x, y, w] 为相对封面中心的锚点（y 向上）与边长；布局值存信封第 2 字段，
 * 五个图标槽依次为信封第 3–7 字段（icon0..icon4）。
 */
const ICON_LAYOUT_RECTS = {
    10: [[-1, 9, 80]],
    11: [[-1, 9, 40]],
    20: [[-19, 9, 40], [18, 9, 40]],
    21: [[-3, 9, 80], [20, -12, 40]],
    22: [[-3, 9, 80], [20, 31, 40]],
    23: [[2, 9, 80], [-21, 31, 40]],
    24: [[2, 9, 80], [-21, -12, 40]],
    30: [[0, 26, 40], [-19, -9, 40], [19, -9, 40]],
    31: [[0, -9, 40], [-19, 26, 40], [19, 26, 40]],
    32: [[-1, 9, 80], [-21, 31, 40], [20, -12, 40]],
    33: [[-1, 9, 80], [20, 31, 40], [-21, -12, 40]],
    40: [[-19, 26, 40], [18, 26, 40], [-19, -11, 40], [18, -11, 40]],
    41: [[-23, 8, 40], [23, 8, 40], [0, 30, 40], [0, -14, 40]],
    50: [[-19, 26, 40], [18, 26, 40], [-19, -12, 40], [18, -12, 40], [0, 7, 40]],
    51: [[-15, -14, 40], [14, -14, 40], [-25, 13, 40], [24, 13, 40], [-1, 32, 40]],
};

/** 已知科技图标名录（信号 ID 43901 = 科技 3901 研究速度） */
const TECH_ICON_NAMES = {3901: '研究速度'};

// 游戏内布局下拉文案（thumbLayoutCombo 预设文本：无 /<图标数>-<序号>，与 EIconLayout 枚举同序）
const ICON_LAYOUT_LABELS = {
    10: '1-1', 11: '1-2', 20: '2-1', 21: '2-2', 22: '2-3',
    23: '2-4', 24: '2-5', 30: '3-1', 31: '3-2', 32: '3-3',
    33: '3-4', 40: '4-1', 41: '4-2', 50: '5-1', 51: '5-2',
};

/** 原始配方/物品表（recipeId → 主产物 → IconName 链路用） */
const rawDataBySource = Object.fromEntries(
    Object.entries(import.meta.glob('../data/*.json', {import: 'default', eager: true}))
        .map(([p, v]) => [p.replace(/^.*\/data\//, '').replace(/\.json$/, ''), v]),
);


/** 大蓝图提示阈值：纯展示策略，不限制预览打开（docs/蓝图生成与布局.md §8） */
const SLOW_PREVIEW_THRESHOLD = 10000;

/** 最近成功载入的蓝图历史（仅本机浏览器，换蓝图入口用） */
const HISTORY_KEY = 'bp-history';

function format_history_time(ts) {
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '';
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return d.toDateString() === new Date().toDateString()
        ? `${hh}:${mm}`
        : `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`;
}

/**
 * 蓝图内容指纹（去重用）：只取建筑本体字段（编号/物品/模型/位置/出入连接/参数），
 * 不含信封时间/校验等每次导出都会变的字段——同一蓝图换个导出时间再载入也算一条。
 */
export function blueprintFingerprint(doc) {
    const rows = (doc?.buildings || []).map((b) => [
        b.index, b.itemId, b.modelIndex,
        b.localOffset?.x, b.localOffset?.y, b.localOffset?.z,
        b.outputObjIdx ?? -1, b.inputObjIdx ?? -1,
        b.outputToSlot ?? 0, b.inputFromSlot ?? 0,
        b.parameters || [],
    ]);
    rows.sort((a, b) => a[0] - b[0]);
    return JSON.stringify(rows);
}

export default function BlueprintViewerPage({onBack, isActive = true}) {
    const game_info = useContext(GameInfoContext);
    const [showIcons, set_showIcons] = useState(true);
    /** 电力告警图标显隐（默认开；关掉只隐藏标记不影响面板告警计数） */
    const [showPowerWarnings, set_show_power_warnings] = useState(true);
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

    const [doc, set_doc] = useState(null);
    const [renderStats, set_renderStats] = useState(null);
    const [analysisReport, set_analysis_report] = useState(null);
    const [error, set_error] = useState(null);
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
    // 主窗口内容：三维预览 / 完整分析图（页签切换；两者常驻挂载只切显隐，预览实例不重建）
    const [mainView, set_main_view] = useState('preview');
    // 右侧停靠栏：页签 + 收起窄轨 + 悬浮展开
    const [dockTab, set_dock_tab] = useState('info');
    const [dockCollapsed, set_dock_collapsed] = useState(false);
    const [dockHoverOpen, set_dock_hover_open] = useState(false);
    const [highlightedIndexes, set_highlighted_indexes] = useState(null);
    // 信息页编辑模式（介绍/作者/封面图标）：草稿态，保存时重新编码写回蓝图代码
    const [infoEditing, set_info_editing] = useState(false);
    const [draftDescription, set_draft_description] = useState('');
    const [draftAuthor, set_draft_author] = useState('');
    const [draftLayout, set_draft_layout] = useState('0');
    const [draftSlots, set_draft_slots] = useState(['', '', '', '', '']);
    const [draftError, set_draft_error] = useState(null);
    const handle_toggle_diff_highlight = useCallback((indexes) => {
        const active = highlightedIndexes && highlightedIndexes.length === indexes.length
            && highlightedIndexes.every((v, i) => v === indexes[i]) ? null : indexes;
        set_highlighted_indexes(active);
        panelRef.current?.setHighlightFilter(active ? {indexes: active} : null);
        if (active) set_main_view('preview');
    }, [highlightedIndexes]);
    const handle_selection = useCallback((payload) => {
        set_selection(payload);
        if (payload?.building) {
            set_dock_tab('info');
            set_dock_collapsed(false);
            set_dock_hover_open(false);
        }
    }, []);

    const handle_copy_code = useCallback(async () => {
        if (!doc) return;
        try {
            await navigator.clipboard.writeText(doc.rawText);
            set_code_copied(true);
            setTimeout(() => set_code_copied(false), 1800);
        } catch { set_error('复制失败：浏览器未授予剪贴板权限'); }
    }, [doc]);
    const handle_save_file = useCallback(() => {
        if (!doc) return;
        const name = (doc.name || 'blueprint').replace(/[\\/:*?"<>|]/g, '_');
        const blob = new Blob([doc.rawText], {type: 'text/plain'});
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${name}.txt`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }, [doc]);
    const fileInputRef = useRef(null);

    // 游戏数据查询：名称映射 + 配方图标解析（recipeId → 主产物 → IconName → 图集坐标，回退链同 UI）
    const gameDataLookup = useMemo(() => {
        const sourceName = game_info?.game_name || 'Vanilla';
        const raw = rawDataBySource[sourceName] || rawDataBySource.Vanilla;
        const recipeById = new Map((raw.recipes || []).map((r) => [r.ID, r]));
        const itemById = new Map((raw.items || []).map((i) => [i.ID, i]));
        const itemIdByNameMap = new Map();
        for (const it of raw.items || []) {
            if (it.Name && !itemIdByNameMap.has(it.Name)) itemIdByNameMap.set(it.Name, it.ID);
        }
        const recipeIdByNameMap = new Map();
        for (const r of raw.recipes || []) {
            if (r.Name && !recipeIdByNameMap.has(r.Name)) recipeIdByNameMap.set(r.Name, r.ID);
        }
        const chain = [sourceName, 'Vanilla'].filter((v, i, a) => a.indexOf(v) === i);
        return {
            itemName: (id) => itemById.get(id)?.Name || ('#' + id),
            recipeName: (id) => recipeById.get(id)?.Name || null,
            // 信号三段映射（SignalProtoSet）：<20000 物品、20000–39999 配方（-20000）、≥40000 科技（-40000）
            hasRecipe: (id) => recipeById.has(id),
            recipeIconName: (id) => recipeById.get(id)?.IconName || null,
            recipeProductName: (id) => {
                const pid = recipeById.get(id)?.Results?.[0];
                return pid ? itemById.get(pid)?.Name || null : null;
            },
            itemIdByName: (name) => itemIdByNameMap.get(name) || 0,
            recipeIdByName: (name) => recipeIdByNameMap.get(name) || 0,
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

    // 信息编辑：信号槽位文本（名称或数字信号 ID）↔ 信号 ID 互转（科技名录见 TECH_ICON_NAMES）
    const signalNameOptions = useMemo(() => {
        const raw = rawDataBySource[game_info?.game_name || 'Vanilla'] || rawDataBySource.Vanilla;
        const names = new Set();
        for (const it of raw.items || []) if (it.Name) names.add(it.Name);
        for (const r of raw.recipes || []) if (r.Name) names.add(r.Name);
        return [...names];
    }, [game_info?.game_name]);
    const signalLabel = useCallback((id) => {
        if (!(id > 0)) return '';
        if (id >= 40000) return TECH_ICON_NAMES[id - 40000] || String(id);
        if (id >= 20000) return gameDataLookup.recipeName(id - 20000) || String(id);
        const n = gameDataLookup.itemName(id);
        return n.startsWith('#') ? String(id) : n;
    }, [gameDataLookup]);
    const resolveSignalText = useCallback((text) => {
        const t = (text || '').trim();
        if (!t) return 0;
        if (/^\d+$/.test(t)) return parseInt(t, 10);
        for (const [tid, name] of Object.entries(TECH_ICON_NAMES)) {
            if (name === t) return 40000 + Number(tid);
        }
        const itemId = gameDataLookup.itemIdByName(t);
        if (itemId) return itemId;
        const recipeId = gameDataLookup.recipeIdByName(t);
        if (recipeId) return recipeId + 20000;
        return null;
    }, [gameDataLookup]);
    const start_info_edit = useCallback(() => {
        if (!doc) return;
        set_draft_description(doc.description || '');
        set_draft_author(doc.author || '');
        set_draft_layout(String(parseInt(doc.envelopeFields?.[1], 10) || 0));
        set_draft_slots([0, 1, 2, 3, 4].map((i) => signalLabel(parseInt(doc.envelopeFields?.[2 + i], 10) || 0)));
        set_draft_error(null);
        set_info_editing(true);
    }, [doc, signalLabel]);
    const save_info_edit = useCallback(() => {
        if (!doc) return;
        const ids = [];
        for (let i = 0; i < 5; i += 1) {
            const id = resolveSignalText(draftSlots[i]);
            if (id == null) {
                set_draft_error(`图标槽 ${i + 1} 无法识别：${draftSlots[i]}`);
                return;
            }
            ids.push(id);
        }
        const fields = [...(doc.envelopeFields || [])];
        while (fields.length < 15) fields.push('0');
        fields[1] = String(parseInt(draftLayout, 10) || 0);
        ids.forEach((id, i) => { fields[2 + i] = String(id); });
        // 保存统一写 v1 信封（游戏原生写入即 v1）：v0 信封不存作者，升级后介绍/作者都可落盘，
        // 字段已补齐到 v1 长度，编码层会原样保留图标布局字段
        const edited = {...doc, description: draftDescription, author: draftAuthor, envelopeFields: fields, envelopeVersion: 1};
        try {
            const {blueprint: text} = encodeBlueprint(edited, 1);
            const decoded = decodeBlueprint(text, true);
            set_doc({...decoded, rawText: text});
            const fp = blueprintFingerprint(decoded);
            if (fp) {
                set_history((prev) => {
                    let changed = false;
                    const next = prev.map((e) => {
                        if (e.fp && e.fp === fp && e.rawText !== text) { changed = true; return {...e, rawText: text}; }
                        return e;
                    });
                    if (changed) {
                        try { persistSet(HISTORY_KEY, JSON.stringify(next)); } catch { /* 配额超限则本次不落盘 */ }
                    }
                    return changed ? next : prev;
                });
            }
            set_info_editing(false);
            set_draft_error(null);
        } catch (err) {
            set_draft_error(err?.message ? `保存失败：${err.message}` : '保存失败');
        }
    }, [doc, draftAuthor, draftDescription, draftLayout, draftSlots, resolveSignalText]);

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

    // 独立载入页状态 + 最近打开历史（只存校验通过的蓝图，条数与总体积双护栏）
    const [landingInput, set_landing_input] = useState('');
    const [landingOpen, set_landing_open] = useState(true);
    const [codeCopied, set_code_copied] = useState(false);
    const [history, set_history] = useState(() => {
        try {
            const parsed = JSON.parse(persistGet(HISTORY_KEY) || '[]');
            if (!Array.isArray(parsed)) return [];
            // 旧条目补指纹并顺手按指纹/原文去重（保留靠前的一条）
            const seen = new Set();
            const out = [];
            for (const e of parsed.filter((entry) => entry && typeof entry.rawText === 'string')) {
                let fp = e.fp || null;
                if (!fp) {
                    try { fp = blueprintFingerprint(decodeBlueprint(e.rawText, true)); } catch { fp = null; }
                }
                const key = fp || e.rawText;
                if (seen.has(key)) continue;
                seen.add(key);
                out.push(fp ? {...e, fp} : e);
            }
            return out;
        } catch { return []; }
    });
    const record_history = useCallback((rawText, name, decodedDoc) => {
        const fp = decodedDoc ? blueprintFingerprint(decodedDoc) : null;
        set_history((prev) => {
            // 已有同一蓝图（原文相同或内容指纹相同）则不重复记录，列表保持原样
            if (prev.some((e) => e.rawText === rawText || (fp && e.fp && e.fp === fp))) return prev;
            const entry = {name: name || '未命名蓝图', rawText, openedAt: Date.now(), ...(fp ? {fp} : {})};
            let next = [entry, ...prev].slice(0, 8);
            while (next.length > 1 && next.reduce((sum, e) => sum + e.rawText.length, 0) > 4000000) next = next.slice(0, -1);
            try { persistSet(HISTORY_KEY, JSON.stringify(next)); } catch { /* 配额超限则本次不落盘 */ }
            return next;
        });
    }, []);
    const clear_history = useCallback(() => {
        set_history([]);
        try { persistSet(HISTORY_KEY, '[]'); } catch { /* 忽略 */ }
    }, []);

    const load_text = useCallback((text, sourceLabel) => {
        set_renderStats(null);
        set_selection(null);
        set_info_editing(false);
        set_draft_error(null);
        const trimmed = (text || '').trim();
        if (!trimmed) {
            set_doc(null);
            set_error(`${sourceLabel}为空`);
            return;
        }
        try {
            const decoded = decodeBlueprint(trimmed, true);
            set_doc({...decoded, rawText: trimmed});
            set_error(null);
            set_highlighted_indexes(null);
            record_history(trimmed, decoded.name, decoded);
            set_landing_open(false);
        } catch (err) {
            set_doc(null);
            set_error(err?.message ? `${err.code || ''}: ${err.message}` : String(err));
        }
    }, [record_history]);

    // 剪贴板/拖拽载入必须在 load_text 之后定义：依赖数组在渲染期求值，提前引用会触发 TDZ 崩溃
    const handle_paste_clipboard = useCallback(async () => {
        try {
            const text = await navigator.clipboard.readText();
            if (!text?.trim()) { set_error('剪贴板为空'); return; }
            load_text(text, '剪贴板');
        } catch { set_error('无法读取剪贴板：请先允许访问剪贴板，或直接粘贴到文本框'); }
    }, [load_text]);
    const handle_drop = useCallback((e) => {
        e.preventDefault();
        const file = e.dataTransfer?.files?.[0];
        if (!file) return;
        if (file.size > MAX_INPUT_BYTES) { set_error('蓝图文件超过 8 MiB'); return; }
        const reader = new FileReader();
        reader.onload = () => load_text(String(reader.result || ''), `文件「${file.name}」`);
        reader.onerror = () => set_error(`读取文件「${file.name}」失败`);
        reader.readAsText(file);
    }, [load_text]);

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
    // 生成回放控件已屏蔽（未来生成页面实现），此处不再自动播放。
    const handle_applied = useCallback((blueprint) => {
        load_text(blueprint, '优化蓝图');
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
    // 封面布局：信封第 2 字段为 EIconLayout，五个图标槽依次为第 3–7 字段；
    // 按版式表把各槽合成一张封面图（游戏内合成形态），放蓝图名左侧。
    const iconLayout = doc ? (parseInt(doc.envelopeFields?.[1], 10) || 0) : 0;
    const coverRects = ICON_LAYOUT_RECTS[iconLayout] || [];
    const coverBounds = coverRects.length > 0 ? {
        minX: Math.min(...coverRects.map(([x, , w]) => x - w / 2)),
        maxX: Math.max(...coverRects.map(([x, , w]) => x + w / 2)),
        minY: Math.min(...coverRects.map(([, y, w]) => y - w / 2)),
        maxY: Math.max(...coverRects.map(([, y, w]) => y + w / 2)),
    } : null;
    // 缩放到蓝图名组件高度（标签+名称两行约 44px），保持版式比例
    const COVER_TARGET_HEIGHT = 44;
    const coverScale = coverBounds ? COVER_TARGET_HEIGHT / (coverBounds.maxY - coverBounds.minY) : 1;
    // 信号 ID → 图标元素（封面槽与编辑预览共用）：科技 / 配方（优先配方专属图）/ 物品三段映射
    const signalIconElement = (iconId, size) => {
        if (!(iconId > 0)) return null;
        if (iconId >= 40000) {
            return <Icon icon={`tech-${iconId - 40000}`} size={size} mod={coverIconMod}/>;
        }
        if (iconId >= 20000) {
            const recipeId = iconId - 20000;
            if (!gameDataLookup.hasRecipe(recipeId)) return null;
            const recipeIconName = gameDataLookup.recipeIconName(recipeId);
            const productName = gameDataLookup.recipeProductName(recipeId);
            const hasRecipeIcon = recipeIconName
                && (atlasVanilla[recipeIconName] || atlasGenesisBook[recipeIconName] || atlasOrbitalRing[recipeIconName]);
            if (hasRecipeIcon) return <Icon icon={recipeIconName} size={size} mod={coverIconMod}/>;
            return productName ? <ItemIcon item={productName} size={size}/> : null;
        }
        if (gameDataLookup.itemName(iconId) === `#${iconId}`) return null;
        return <ItemIcon item={gameDataLookup.itemName(iconId)} size={size}/>;
    };
    const signalTitle = (iconId) => {
        if (iconId >= 40000) return TECH_ICON_NAMES[iconId - 40000] || `科技 ${iconId - 40000}`;
        if (iconId >= 20000) {
            const recipeId = iconId - 20000;
            return gameDataLookup.recipeName(recipeId) || gameDataLookup.recipeProductName(recipeId) || `配方 ${recipeId}`;
        }
        return gameDataLookup.itemName(iconId);
    };
    const renderCoverSlot = (slotIndex, [gx, gy, gw]) => {
        const iconId = parseInt(doc?.envelopeFields?.[2 + slotIndex], 10) || 0;
        const size = gw * coverScale;
        const el = signalIconElement(iconId, size);
        if (!el) return null;
        return (
            <span
                key={slotIndex}
                style={{
                    position: 'absolute',
                    left: (gx - gw / 2 - coverBounds.minX) * coverScale,
                    top: (coverBounds.maxY - (gy + gw / 2)) * coverScale,
                    width: size, height: size,
                }}
                title={signalTitle(iconId)}
            >
                {el}
            </span>
        );
    };
    const coverIconMod = game_info?.game_name || 'Vanilla';
    const itemCounts = doc
        ? Object.entries(doc.summary.itemCounts)
            .map(([id, count]) => ({id: Number(id), count}))
            .sort((a, b) => b.count - a.count)
            .slice(0, 8)
        : [];

    // 电力告警标记总数（信息面板计数用，不受显隐开关影响）
    const powerMarkerCount = analysisReport?.power?.uncovered?.length || 0;
    const issueMarkers = useMemo(
        () => (showPowerWarnings ? (analysisReport?.power?.uncovered || []) : []).map((entry) => ({
            index: entry.index,
            severity: entry.severity === 'warning' ? 'warning' : 'hint',
        })),
        [analysisReport, showPowerWarnings],
    );

    const sprayLevel = analysisReport?.ok ? (analysisReport.spray?.level || 0) : 0;

    // 增产剂供料带（带 index → 自喷涂等级）：供料带上的增产剂货在预览侧面补喷涂标记
    const sprayerFeedBelts = useMemo(
        () => (analysisReport?.diagnostics?.sprayerSources || [])
            .filter((source) => Number.isInteger(source.feedBeltIndex))
            .map((source) => ({beltIndex: source.feedBeltIndex, level: source.level})),
        [analysisReport],
    );

    return (
        // 工作台布局：主窗口（预览/分析图页签切换）+ 右侧停靠栏（信息/操作/分析/优化），
        // 画布占满剩余高度、不再整页滚动；其他页面（计算器主页等）保持原布局不动。
        <div className="bp-viewer-root">
            <div className="bp-viewer-head">
                {onBack && (
                    <button
                        type="button"
                        className="btn btn-sm btn-outline-primary"
                        onClick={onBack}
                    >
                        <FaArrowLeft/>
                        <span>返回计算器</span>
                    </button>
                )}
                <div className="bp-viewtabs" role="tablist" aria-label="主窗口内容">
                            <button
                                type="button"
                                role="tab"
                                aria-selected={mainView === 'preview'}
                                className={mainView === 'preview' ? 'active' : ''}
                                onClick={() => set_main_view('preview')}
                            >
                                蓝图预览
                            </button>
                            <button
                                type="button"
                                role="tab"
                                aria-selected={mainView === 'graph'}
                                className={mainView === 'graph' ? 'active' : ''}
                                onClick={() => set_main_view('graph')}
                            >
                                分析图
                            </button>
                        </div>
                        {doc && (
                            <button type="button" className="btn btn-sm btn-outline-secondary" onClick={() => set_landing_open(true)}>
                                换蓝图
                            </button>
                        )}
                {doc && (
                    <>
                        <span className="fw-bold" title={`游戏版本 ${doc.gameVersion || '未知'}`}>
                            {doc.name || '(未命名)' }
                        </span>
                        <span className="text-muted ssmall">{doc.summary.buildingCount} 建筑</span>
                        {doc.summary.buildingCount > SLOW_PREVIEW_THRESHOLD && (
                            <span className="text-warning ssmall">建筑较多，渲染可能较慢</span>
                        )}
                    </>
                )}
            </div>
            {error && <div className="alert alert-danger py-1 px-2 ssmall" style={{marginBottom: 0}}>{error}</div>}
            {softwareRendering && (
                <div className="alert alert-warning py-1 px-2 ssmall d-flex gap-2 align-items-start" style={{marginBottom: 0}}>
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
            <input
                ref={fileInputRef}
                type="file"
                accept=".txt,.dspbp"
                style={{display: 'none'}}
                onChange={handle_file}
            />
            <div className={`bp-workbench${dockCollapsed ? ' is-collapsed' : ''}${dockHoverOpen ? ' is-hover-open' : ''}`}>
                {landingOpen && (
                    <div className="bp-landing" onDragOver={(e) => e.preventDefault()} onDrop={handle_drop}>
                        <div className="bp-landing-card">
                            <h2>预览戴森球计划蓝图</h2>
                            <p className="bp-landing-sub">粘贴从游戏复制的蓝图代码，或者把蓝图 .txt 文件拖到这里。</p>
                            <textarea
                                className="bp-landing-code"
                                placeholder="BLUEPRINT:…"
                                value={landingInput}
                                onChange={(e) => set_landing_input(e.target.value)}
                                spellCheck={false}
                            />
                            <div className="bp-landing-row">
                                <button type="button" className="btn btn-info btn-sm" onClick={handle_paste_clipboard}>从剪贴板粘贴</button>
                                <button type="button" className="btn btn-outline-secondary btn-sm" onClick={() => fileInputRef.current?.click()}>选择文件</button>
                                {landingInput.trim() && (
                                    <button type="button" className="btn btn-primary btn-sm" onClick={() => load_text(landingInput, '粘贴蓝图')}>载入</button>
                                )}
                                <span className="text-muted ssmall" style={{marginLeft: 'auto'}}>支持到游戏 {game_info?.game_data?.game_version || ''}</span>
                            </div>
                            {history.length > 0 && (
                                <>
                                    <div className="bp-landing-history-head">
                                        <span className="text-muted ssmall">最近打开</span>
                                        <button type="button" className="bp-history-clear" onClick={clear_history}>清空记录</button>
                                    </div>
                                    <div className="bp-landing-history">
                                        {history.map((entry, i) => (
                                            <button key={i} type="button" className="bp-history-item" onClick={() => load_text(entry.rawText, '最近打开')}>
                                                <FaCubes className="text-secondary"/>
                                                <span className="bp-history-name">{entry.name || '未命名蓝图'}</span>
                                                <span className="bp-history-time">{format_history_time(entry.openedAt)}</span>
                                            </button>
                                        ))}
                                    </div>
                                </>
                            )}
                            <div className="d-flex align-items-center gap-2 mt-2">
                                <span className="text-muted ssmall flex-grow-1">只保存在这台设备的浏览器里。</span>
                                {doc && (
                                    <button type="button" className="btn btn-sm btn-outline-secondary" onClick={() => set_landing_open(false)}>返回预览</button>
                                )}
                            </div>
                        </div>
                    </div>
                )}
                <div className="bp-canvascol">
                    <div className="bp-canvas-wrap">
                        <div style={{display: mainView === 'preview' ? 'flex' : 'none', flex: 1, minHeight: 0, position: 'relative'}}>
                            {doc ? (
                                <>
                                <BlueprintPreviewPanel
                                    ref={panelRef}
                                    code={doc.rawText}
                                    fill
                                    active={isActive && mainView === 'preview'}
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
                                    sprayLevel={sprayLevel}
                                    sprayerFeedBelts={sprayerFeedBelts}
                                    issueMarkers={issueMarkers}
                                    onError={handle_render_error}
                                    onReady={set_renderStats}
                                    onSelectionChange={handle_selection}
                                />
                                {/* 塔出带堆叠（全图参数）：位于画布左上角浮层，随预览页签切换显隐 */}
                                <div className="bp-canvas-stack ssmall">
                                    <BlueprintSharedSettings value={blueprintSettings} onChange={update_blueprint_settings}/>
                                </div>
                                {/* 视图控制全部收进画布浮层（参考编辑器）：图标/流向/货物/回放/视角 */}
                                <div className="bp-canvas-tools ssmall">
                                    <label className="d-inline-flex align-items-center gap-1 mb-0" style={{color: '#cfd8e3', cursor: 'pointer', height: 24, lineHeight: 1}}>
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
                                    <label className="d-inline-flex align-items-center gap-1 mb-0" style={{color: '#cfd8e3', cursor: 'pointer', height: 24, lineHeight: 1}} title="显隐供电未覆盖的告警图标（红色=确定未覆盖，黄色=提示）">
                                        <input
                                            type="checkbox"
                                            className="form-check-input"
                                            id="toggle-power-warnings"
                                            checked={showPowerWarnings}
                                            onChange={(e) => set_show_power_warnings(e.target.checked)}
                                            style={{margin: 0, width: 14, height: 14}}
                                        />
                                        <span>电力警告</span>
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
                                {sprayLevel > 0 && (
                                    <div className="bp-legend-chip">
                                        <span className="d-inline-flex align-items-center gap-1">
                                            <span>圆环</span>
                                            <span className="bp-legend-ring" style={{borderColor: '#fab833'}}/>增产
                                            <span className="bp-legend-ring" style={{borderColor: '#33d1f2'}}/>加速
                                        </span>
                                        <span className="d-inline-flex align-items-center gap-1">
                                            <span>填充</span>
                                            <span className="bp-legend-fill" style={{background: '#c17b15'}}/>Mk.I
                                            <span className="bp-legend-fill" style={{background: '#06c28a'}}/>Mk.II
                                            <span className="bp-legend-fill" style={{background: '#037bbf'}}/>Mk.III
                                        </span>
                                    </div>
                                )}
                                </>
                            ) : (
                                <div className="bp-canvas-empty">
                                    <div>粘贴或导入蓝图串后开始预览</div>
                                </div>
                            )}
                        </div>
                        <div style={{display: mainView === 'graph' ? 'flex' : 'none', flex: 1, minHeight: 0, position: 'relative', flexDirection: 'column'}}>
                            {analysisReport?.ok ? (
                                <BlueprintRunGraph runGraph={analysisReport.diagnostics?.runGraph} height="100%"/>
                            ) : (
                                <div className="bp-canvas-empty">
                                    <div>{doc ? '分析完成后可在这里查看完整产量图' : '先载入蓝图并完成分析'}</div>
                                </div>
                            )}
                        </div>
                    </div>
                </div>
                <aside
                    className="bp-dock"
                    onMouseEnter={() => { if (dockCollapsed) set_dock_hover_open(true); }}
                    onMouseLeave={() => set_dock_hover_open(false)}
                >
                    <div className="bp-dock-head">
                        <div className="bp-dock-tabs">
                            {[['info', '信息'], ['analysis', '分析'], ['optimize', '优化']].map(([key, label]) => (
                                <button
                                    key={key}
                                    type="button"
                                    className={`bp-dock-tab${dockTab === key ? ' active' : ''}`}
                                    onClick={() => set_dock_tab(key)}
                                >
                                    {label}
                                </button>
                            ))}
                        </div>
                        <button
                            type="button"
                            className="bp-dock-toggle"
                            title={dockCollapsed ? '展开面板（悬浮窄轨也可展开）' : '收起面板'}
                            onClick={() => { set_dock_collapsed((v) => !v); set_dock_hover_open(false); }}
                        >
                            {dockCollapsed ? '‹' : '›'}
                        </button>
                    </div>
                    <div className="bp-dock-body">
                        <div style={{display: dockTab === 'info' ? 'flex' : 'none', flexDirection: 'column', gap: 12}}>
                                <div className="d-flex gap-1 flex-wrap">
                                    <button type="button" className="btn btn-sm btn-primary" disabled={!doc} onClick={handle_copy_code}>
                                        {codeCopied ? '已复制' : '复制蓝图代码'}
                                    </button>
                                    <button type="button" className="btn btn-sm btn-outline-secondary" disabled={!doc} onClick={handle_save_file}>
                                        保存为文件
                                    </button>
                                    {infoEditing ? (
                                        <>
                                            <button type="button" className="btn btn-sm btn-primary" onClick={save_info_edit}>
                                                保存并退出编辑
                                            </button>
                                            <button type="button" className="btn btn-sm btn-outline-secondary" onClick={() => { set_info_editing(false); set_draft_error(null); }}>
                                                取消
                                            </button>
                                        </>
                                    ) : (
                                        <button type="button" className="btn btn-sm btn-outline-secondary" disabled={!doc} onClick={start_info_edit}>
                                            编辑信息
                                        </button>
                                    )}
                                </div>
                                {infoEditing && draftError && (
                                    <div style={{color: 'var(--bs-danger)'}}>{draftError}</div>
                                )}
                                {doc ? (
                                    <div className="ssmall" style={{display: 'flex', flexDirection: 'column', gap: 8}}>
                                        <div style={{display: 'flex', gap: 10, alignItems: 'center'}}>
                                            {coverRects.length > 0 && coverBounds && (
                                                <div
                                                    className="bp-blueprint-cover"
                                                    style={{width: (coverBounds.maxX - coverBounds.minX) * coverScale, height: COVER_TARGET_HEIGHT}}
                                                >
                                                    {coverRects.map((rect, i) => renderCoverSlot(i, rect))}
                                                </div>
                                            )}
                                            <div style={{minWidth: 0}}>
                                                <div className="text-muted">蓝图名</div>
                                                <div className="fw-bold" style={{wordBreak: 'break-word'}}>{doc.name || '(未命名)'}</div>
                                            </div>
                                        </div>
                                        {infoEditing ? (
                                            <>
                                                <div>
                                                    <div className="text-muted">蓝图介绍</div>
                                                    <textarea
                                                        className="form-control form-control-sm"
                                                        rows={4}
                                                        value={draftDescription}
                                                        placeholder="蓝图介绍（可留空）"
                                                        onChange={(e) => set_draft_description(e.target.value)}
                                                    />
                                                </div>
                                                <div>
                                                    <div className="text-muted">作者</div>
                                                    <input
                                                        className="form-control form-control-sm"
                                                        value={draftAuthor}
                                                        placeholder="作者（可留空）"
                                                        onChange={(e) => set_draft_author(e.target.value)}
                                                    />
                                                </div>
                                                <div>
                                                    <div className="text-muted">封面图标</div>
                                                    <select
                                                        className="form-select form-select-sm"
                                                        value={draftLayout}
                                                        onChange={(e) => set_draft_layout(e.target.value)}
                                                    >
                                                        <option value="0">无</option>
                                                        {Object.keys(ICON_LAYOUT_RECTS).map((v) => (
                                                            <option key={v} value={v}>{ICON_LAYOUT_LABELS[v] || v}</option>
                                                        ))}
                                                    </select>
                                                    <datalist id="bp-signal-options">
                                                        {signalNameOptions.map((n) => (<option key={n} value={n}/>))}
                                                    </datalist>
                                                    <div style={{display: 'flex', flexDirection: 'column', gap: 4, marginTop: 6}}>
                                                        {draftSlots.map((text, i) => {
                                                            const sid = resolveSignalText(text);
                                                            return (
                                                                <div key={i} style={{display: 'flex', gap: 6, alignItems: 'center'}}>
                                                                    <span style={{width: 32, height: 32, flex: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center'}}>
                                                                        {sid != null ? signalIconElement(sid, 28) : null}
                                                                    </span>
                                                                    <input
                                                                        className="form-control form-control-sm"
                                                                        list="bp-signal-options"
                                                                        value={text}
                                                                        placeholder={`槽位 ${i + 1}：物品/配方名或信号 ID`}
                                                                        onChange={(e) => {
                                                                            const v = e.target.value;
                                                                            set_draft_slots((prev) => prev.map((s, j) => (j === i ? v : s)));
                                                                        }}
                                                                    />
                                                                    {text && (
                                                                        <button
                                                                            type="button"
                                                                            className="btn btn-sm btn-outline-secondary"
                                                                            onClick={() => set_draft_slots((prev) => prev.map((s, j) => (j === i ? '' : s)))}
                                                                        >
                                                                            清除
                                                                        </button>
                                                                    )}
                                                                </div>
                                                            );
                                                        })}
                                                    </div>
                                                    <div className="text-muted" style={{marginTop: 4}}>
                                                        槽位按版式顺序；留空不显示。科技信号填 40000+科技ID（如 43901）。
                                                    </div>
                                                </div>
                                            </>
                                        ) : (
                                            <>
                                                <div>
                                                    <div className="text-muted">蓝图介绍</div>
                                                    <div style={{wordBreak: 'break-word', whiteSpace: 'pre-wrap'}}>{doc.description || '—'}</div>
                                                </div>
                                                <div>
                                                    <div className="text-muted">作者</div>
                                                    <div>{doc.author || '—'}</div>
                                                </div>
                                            </>
                                        )}
                                        <div>
                                            <div className="text-muted">创建版本号</div>
                                            <div>{doc.gameVersion || '未知'}</div>
                                        </div>
                                        <div>
                                            <div className="text-muted">创建时间</div>
                                            <div style={{wordBreak: 'break-all'}}>
                                                {doc.createdAt && !Number.isNaN(Date.parse(doc.createdAt))
                                                    ? new Date(doc.createdAt).toLocaleString()
                                                    : (doc.createdAt || '—')}
                                            </div>
                                        </div>
                                        <div>
                                            <div className="text-muted">建筑数 / 区域数</div>
                                            <div>{doc.summary.buildingCount} / {doc.summary.areaCount}</div>
                                        </div>
                                        {itemCounts.length > 0 && (
                                            <div>
                                                <div className="text-muted">构成</div>
                                                <div style={{wordBreak: 'break-word', lineHeight: 1.6}} title={itemCounts.map((it) => `${gameDataLookup.itemName(it.id)}×${it.count}`).join('、')}>
                                                    {itemCounts.map((it) => `${gameDataLookup.itemName(it.id)}×${it.count}`).join('、')}
                                                </div>
                                            </div>
                                        )}
                                        {renderStats?.warnings?.length > 0 && (
                                            <div className="text-warning">{renderStats.warnings.join('；')}</div>
                                        )}
                                        {powerMarkerCount > 0 && (
                                            <div title="红=确定未覆盖 / 黄=宽格距提示">
                                                <span className="text-muted">异常标记 </span>
                                                <span className="text-warning">{powerMarkerCount} 处</span>
                                            </div>
                                        )}
                                    </div>
                                ) : (
                                    <div className="text-muted ssmall">尚未载入蓝图。</div>
                                )}
                                {selection?.building ? (
                                    <SelectedBuildingPanel
                                        selection={selection}
                                        doc={doc}
                                        machineRates={analysisReport?.ok ? analysisReport.diagnostics?.machineRates : null}
                                        lookup={gameDataLookup}
                                        recipeRates={recipeRates}
                                        sprayLevel={sprayLevel}
                                        stationStackLayers={blueprintSettings.stationStackLayers}
                                        onClose={() => panelRef.current?.clearSelection()}
                                    />
                                ) : null}
                        </div>
                        <div style={{display: dockTab === 'analysis' ? 'flex' : 'none', flexDirection: 'column', gap: 12}}>
                                <BlueprintAnalysisPanel
                                    blueprint={doc?.rawText}
                                    stationStackLayers={blueprintSettings.stationStackLayers}
                                    onReport={set_analysis_report}
                                    onOpenGraph={() => set_main_view('graph')}
                                    onToggleHighlight={handle_toggle_diff_highlight}
                                    highlightedIndexes={highlightedIndexes}
                                />
                        </div>
                        <div style={{display: dockTab === 'optimize' ? 'flex' : 'none', flexDirection: 'column', gap: 12}}>
                            <BlueprintOptimizerPanel
                                blueprint={doc?.rawText}
                                settings={blueprintSettings}
                                onSettingsChange={update_blueprint_settings}
                                onApplied={handle_applied}
                                onToggleDiffHighlight={handle_toggle_diff_highlight}
                                diffHighlighted={highlightedIndexes !== null}
                            />
                        </div>
                    </div>
                </aside>
            </div>
        </div>
    );
}
