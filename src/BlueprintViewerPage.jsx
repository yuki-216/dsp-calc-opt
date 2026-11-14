import {useCallback, useContext, useEffect, useMemo, useRef, useState} from 'react';
import {FaCubes} from 'react-icons/fa';
import BlueprintPreviewPanel from './BlueprintPreviewPanel';
import {decodeBlueprint} from './engine/blueprint/codec/index.js';
import {GameInfoContext} from './contexts.jsx';
import atlasVanilla from '../icon/Vanilla.json';
import atlasGenesisBook from '../icon/GenesisBook.json';
import atlasOrbitalRing from '../icon/OrbitalRing.json';

/**
 * 蓝图查看器页：粘贴/导入蓝图串 → 摘要 + 行星球面预览。
 *
 * M1.5 独立入口；M2 生成器完成后，生成结果可直接复用本页预览。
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

/** 大蓝图提示阈值：纯展示策略，不限制预览打开（方案 §7） */
const SLOW_PREVIEW_THRESHOLD = 10000;

export default function BlueprintViewerPage() {
    const game_info = useContext(GameInfoContext);
    const [showIcons, set_showIcons] = useState(true);
    const [beltAnimation, set_beltAnimation] = useState(false); // 默认关：暂停动态渲染时相机静止即零 GPU 占用
    const [projection, set_projection] = useState('sphere');    // 'sphere' 球面 | 'flat' 平面（等距 2.5D）
    const [input, set_input] = useState('');

    const [doc, set_doc] = useState(null);
    const [renderStats, set_renderStats] = useState(null);
    const [error, set_error] = useState(null);
    const [selected, set_selected] = useState(null);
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
        };
    }, [game_info?.game_name]);

    const iconsOption = useMemo(() => ({url: gameDataLookup.url, resolve: gameDataLookup.resolveIcon}), [gameDataLookup]);

    const load_text = useCallback((text, sourceLabel) => {
        set_selected(null);
        set_renderStats(null);
        const trimmed = (text || '').trim();
        if (!trimmed) {
            set_doc(null);
            set_error(`${sourceLabel}为空`);
            return;
        }
        try {
            const decoded = decodeBlueprint(trimmed, true);
            set_input(trimmed.length > 400 ? `${trimmed.slice(0, 400)}…` : trimmed);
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

    const handle_select = useCallback((info) => {
        set_selected(info);
    }, []);

    const handle_render_error = useCallback((err) => {
        set_error(err?.message || String(err));
    }, []);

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

    return (
        // flex:1 填满 #root 剩余视口（全局布局已是纵向 flex）：标题/输入/摘要固定，预览面板吸收剩余高度
        <div className="container-fluid px-4 py-3" style={{flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column'}}>
            <div className="d-flex align-items-center gap-2 mb-2">
                <FaCubes className="text-secondary"/>
                <h5 className="mb-0">蓝图查看器</h5>
                <span className="text-muted ssmall">粘贴蓝图串或导入 .txt / .dspbp 文件，在行星上预览布局（预览落位为建议纬带，仅原版 200 分段行星）</span>
            </div>
            <div className="d-flex gap-2 mb-2 align-items-start">
                <textarea
                    className="form-control form-control-sm font-monospace"
                    style={{minHeight: 64, resize: 'vertical', fontSize: 11}}
                    placeholder="粘贴 BLUEPRINT:... 蓝图串"
                    value={input}
                    onChange={(e) => set_input(e.target.value)}
                />
                <div className="d-flex flex-column gap-1">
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
                <div className="border rounded p-2 mb-2 ssmall d-flex flex-wrap gap-3" style={{background: 'var(--bs-body-tertiary-bg)'}}>
                    <span className="fw-bold">{doc.name || '(未命名)'}</span>
                    <span>游戏版本 {doc.gameVersion || '未知'}</span>
                    <span>{doc.summary.areaCount} 区域</span>
                    <span>{doc.summary.buildingCount} 建筑</span>
                    {doc.summary.buildingCount > SLOW_PREVIEW_THRESHOLD && (
                        <span className="text-warning">建筑超过 {SLOW_PREVIEW_THRESHOLD}，渲染可能较慢</span>
                    )}
                    {itemCounts.length > 0 && (
                        <span className="text-muted">
                            构成：{itemCounts.map((it) => `${gameDataLookup.itemName(it.id)}×${it.count}`).join('、')}
                        </span>
                    )}
                    {renderStats?.warnings?.length > 0 && (
                        <span className="text-warning">{renderStats.warnings.join('；')}</span>
                    )}
                    <span className="form-check form-check-inline mb-0">
                        <input
                            type="checkbox"
                            className="form-check-input"
                            id="toggle-recipe-icons"
                            checked={showIcons}
                            onChange={(e) => set_showIcons(e.target.checked)}
                        />
                        <label className="form-check-label ssmall" htmlFor="toggle-recipe-icons">配方图标</label>
                    </span>
                    <span className="form-check form-check-inline mb-0">
                        <input
                            type="checkbox"
                            className="form-check-input"
                            id="toggle-belt-animation"
                            checked={beltAnimation}
                            onChange={(e) => set_beltAnimation(e.target.checked)}
                        />
                        <label className="form-check-label ssmall" htmlFor="toggle-belt-animation">传送带动画</label>
                    </span>
                    <span className="d-inline-flex align-items-center gap-2">
                        <span className="text-muted ssmall">视角</span>
                        <span className="btn-group btn-group-sm" role="group" aria-label="预览视角">
                            <button
                                type="button"
                                className={`btn btn-outline-secondary ${projection === 'sphere' ? 'active' : ''}`}
                                onClick={() => set_projection('sphere')}
                            >
                                球面
                            </button>
                            <button
                                type="button"
                                className={`btn btn-outline-secondary ${projection === 'flat' ? 'active' : ''}`}
                                onClick={() => set_projection('flat')}
                            >
                                平面
                            </button>
                        </span>
                    </span>
                </div>
            )}
            {doc && (
                <BlueprintPreviewPanel
                    ref={panelRef}
                    code={doc.rawText}
                    fill
                    projection={projection}
                    icons={iconsOption}
                    iconsVisible={showIcons}
                    beltAnimation={beltAnimation}
                    onBuildingSelect={handle_select}
                    onError={handle_render_error}
                    onReady={set_renderStats}
                />
            )}
            {selected && (
                <div className="border rounded p-2 mt-2 ssmall" style={{background: 'var(--bs-body-tertiary-bg)'}}>
                    选中建筑 · {gameDataLookup.itemName(selected.building.itemId)}
                    · 区域={selected.building.areaIndex}
                    {selected.building.recipeId > 0 && ` · 配方：${gameDataLookup.recipeName(selected.building.recipeId) || '未知'}`}
                    · 位置=({selected.building.localOffset.x.toFixed(1)}, {selected.building.localOffset.y.toFixed(1)})
                </div>
            )}
        </div>
    );
}
