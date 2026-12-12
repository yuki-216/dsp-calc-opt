import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {ItemIcon} from './ui_components';
import {
    GRAPH_DIRECTIONS, GRAPH_DIRECTION_LABELS,
    normalize_graph_direction, is_horizontal_direction,
} from './dependency-graph-orientation.js';
import {layoutRunGraph, RUN_GRAPH_CARD} from './blueprint-run-graph-layout.js';

/**
 * 蓝图物品产量图（阶段 D 补充）。
 *
 * 把分析报告 diagnostics.runGraph 画成"卡片 + 连线"（按物品种类聚合，不按带链）：
 *  - 卡片 = 一种物品：内部生产的显示理论产量/最大铭牌产量/利用率，外部供料的显示总消耗；
 *  - 连线 = 配方上下游：原料物品 → 产物物品（配方关系，绿）；
 *  - 分层用 SCC 缩点 + Kahn（生产回路同层绘制），复用依赖图的重心排序与方向变换。
 *
 * 渲染架构与依赖图页一致：SVG 只画连线（在底层），节点是浮在上面的 HTML 卡片。
 */

// 引线按原料物品分色（依赖图 assign_edge_colors 同思路，20 色循环）
const EDGE_COLORS = [
    '#4a9eff', '#ff6b6b', '#51cf66', '#ffd43b', '#cc5de8',
    '#ff922b', '#22b8cf', '#e64980', '#94d82d', '#845ef7',
    '#20c997', '#fd7e14', '#748ffc', '#f06595', '#63e6be',
    '#e8590c', '#868e96', '#4dabf7', '#69db7c', '#ffa94d',
];
const FIRST_LAYER_ORDER_KEY = 'bp-item-graph-first-layer-order';
const LAYER_ORDERS_KEY = 'bp-item-graph-layer-orders';
const NODE_OFFSETS_KEY = 'bp-item-graph-node-offsets-v1';
/** 卡片外圈模式色（与预览配方图标圆环同源：icon-layer.js PRODUCTION_MODE_COLORS，浮点 RGB 转 CSS） */
const MODE_RING_COLORS = {
    1: '#33d1f2', // 加速
    2: '#fab833', // 增产（额外产出）
};

/** 卡片右上角标签：具体生产设备类型+台数（如「熔炉*2」），无类型数据时回退旧「内部生产」口径 */
function producerTypeLabel(node) {
    const types = node.producerTypes || [];
    if (!types.length) return `内部生产*${node.producers}`;
    const parts = types.map((type) => `${type.name}*${type.count}`);
    return parts.length > 2 ? `${parts[0]}/${parts[1]}等${parts.length}种` : parts.join('/');
}

/** 悬浮提示里的设备明细：每种设备各多少台 */
function producerTypeDetail(node) {
    const types = node.producerTypes || [];
    if (!types.length) return `内部生产*${node.producers}`;
    return types.map((type) => `${type.name}*${type.count}`).join('、');
}

function utilizationColor(utilization, capacity) {
    if (!capacity) return '#adb5bd';
    // 按显示口径（一位小数百分比）分档：原始值 99.96% 会显示为 100.0%，
    // 若拿未取整值比阈值就会出现「显示 100.0% 却是橙色」
    const pct = Math.round((utilization || 0) * 1000) / 10;
    if (pct >= 100) return '#e03131';
    if (pct >= 85) return '#f76707';
    if (pct >= 70) return '#f59f00';
    return '#40c057';
}

function fmtRate(value) {
    if (!Number.isFinite(value)) return '?';
    return value.toFixed(1);
}

const CARD_HALF_W = RUN_GRAPH_CARD.w / 2;
const CARD_HALF_H = RUN_GRAPH_CARD.h / 2;

/**
 * 从卡片中心朝目标方向的射线与卡片边框的交点。
 * 连线必须从卡片边缘出发：从中心画会被卡片盖住，箭头也看不到。
 */
function cardBoundaryPoint(cx, cy, tx, ty) {
    const dx = tx - cx;
    const dy = ty - cy;
    if (dx === 0 && dy === 0) return {x: cx, y: cy};
    const scale = Math.min(
        dx === 0 ? Number.POSITIVE_INFINITY : CARD_HALF_W / Math.abs(dx),
        dy === 0 ? Number.POSITIVE_INFINITY : CARD_HALF_H / Math.abs(dy),
    );
    return {x: cx + dx * scale, y: cy + dy * scale};
}

/** 卡片中心坐标 → 边缘到边缘的三次贝塞尔（主方向决定控制点走向） */
function edgePath(from, to) {
    const start = cardBoundaryPoint(from.x, from.y, to.x, to.y);
    const end = cardBoundaryPoint(to.x, to.y, from.x, from.y);
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    if (Math.abs(dy) >= Math.abs(dx)) {
        return `M ${start.x} ${start.y} C ${start.x} ${start.y + dy * 0.45}, ${end.x} ${end.y - dy * 0.45}, ${end.x} ${end.y}`;
    }
    return `M ${start.x} ${start.y} C ${start.x + dx * 0.45} ${start.y}, ${end.x - dx * 0.45} ${end.y}, ${end.x} ${end.y}`;
}

export default function BlueprintRunGraph({runGraph, height = 480}) {
    const containerRef = useRef(null);
    const [direction, set_direction] = useState(() => {
        try {
            return normalize_graph_direction(localStorage.getItem('bp-run-graph-direction'));
        } catch {
            return 'TB';
        }
    });
    const [containerSize, set_containerSize] = useState({width: 0, height: height});
    const [view, set_view] = useState({k: 1, tx: 0, ty: 0});
    const [hoverId, set_hoverId] = useState(null);
    const [tooltip, set_tooltip] = useState(null);
    const [dragging, set_dragging] = useState(false);
    const dragRef = useRef(null);

    useEffect(() => {
        try {
            localStorage.setItem('bp-run-graph-direction', direction);
        } catch {
            /* 隐私模式忽略 */
        }
    }, [direction]);

    const {nodes = [], edges = []} = runGraph || {};
    // 默认间距随画面尺寸：层间隙按容器宽/高比例在卡片可读下限与上限间取（依赖图 default_layer_gap 同思路，按卡片尺寸放大）
    const horizontalLayout = is_horizontal_direction(direction);
    const layerGap = horizontalLayout
        ? Math.min(320, Math.max(215, (containerSize.width || 0) / 5))
        : Math.min(190, Math.max(125, (containerSize.height || 0) / 3.2));
    // 各层拖动换位顺序（按层秩持久化）；旧版仅首层 key 作为 rank 0 迁移读入
    const [layerOrders, set_layerOrders] = useState(() => {
        try {
            const parsed = JSON.parse(localStorage.getItem(LAYER_ORDERS_KEY) || 'null');
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
            const legacy = JSON.parse(localStorage.getItem(FIRST_LAYER_ORDER_KEY) || '[]');
            return Array.isArray(legacy) && legacy.length ? {0: legacy} : {};
        } catch { return {}; }
    });
    useEffect(() => {
        try { localStorage.setItem(LAYER_ORDERS_KEY, JSON.stringify(layerOrders)); } catch { /* 隐私模式忽略 */ }
    }, [layerOrders]);
    // 卡片自由拖动偏移（相对布局位置，按物品 id 持久化；复位/换图时清除）
    const [nodeOffsets, set_nodeOffsets] = useState(() => {
        try {
            const parsed = JSON.parse(localStorage.getItem(NODE_OFFSETS_KEY) || 'null');
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        } catch { return {}; }
    });
    useEffect(() => {
        try { localStorage.setItem(NODE_OFFSETS_KEY, JSON.stringify(nodeOffsets)); } catch { /* 隐私模式忽略 */ }
    }, [nodeOffsets]);
    const layout = useMemo(
        () => layoutRunGraph(nodes, edges, {direction, layerGap, layerOrders}),
        [nodes, edges, direction, layerGap, layerOrders],
    );
    const layoutRef = useRef(null);
    useEffect(() => { layoutRef.current = layout; }, [layout]);
    const [nodeDrag, set_nodeDrag] = useState(null);
    const edgeColorIndex = useMemo(() => {
        const sources = [...new Set(edges.map((edge) => edge.from))].sort((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0));
        return new Map(sources.map((id, index) => [id, index % EDGE_COLORS.length]));
    }, [edges]);

    // 容器尺寸（缩放适配用）
    useEffect(() => {
        const element = containerRef.current;
        if (!element) return undefined;
        const update = () => set_containerSize({width: element.clientWidth, height: element.clientHeight});
        update();
        if (typeof ResizeObserver === 'function') {
            const observer = new ResizeObserver(update);
            observer.observe(element);
            return () => observer.disconnect();
        }
        window.addEventListener('resize', update);
        return () => window.removeEventListener('resize', update);
    }, []);

    // 复位 = 1:1 并回到内容起点（与依赖图一致）；大图不再默认缩到看不清。
    const resetView = useCallback(() => {
        if (!containerSize.width || !layout.width) return;
        set_view({
            k: 1,
            tx: layout.width <= containerSize.width
                ? (containerSize.width - layout.width) / 2
                : 16,
            ty: layout.height <= containerSize.height
                ? (containerSize.height - layout.height) / 2
                : 16,
        });
    }, [containerSize, layout]);

    // 手动复位：视图复位 + 清除手动拖动偏移与旧版换位顺序（布局变化自动复位不清偏移，见下方 layoutKey effect）
    const resetAll = useCallback(() => {
        set_nodeOffsets({});
        set_layerOrders({});
        resetView();
    }, [resetView]);

    // 全览 = 缩放到能看见整张图（大图会很小，需要时再滚轮放大）。
    const fitView = useCallback(() => {
        if (!containerSize.width || !layout.width) return;
        const k = Math.min(
            containerSize.width / layout.width,
            containerSize.height / layout.height,
            1,
        );
        set_view({
            k,
            tx: (containerSize.width - layout.width * k) / 2,
            ty: (containerSize.height - layout.height * k) / 2,
        });
    }, [containerSize, layout]);

    // 只在布局本身变化时复位；页面滚动条出现导致的容器宽度变化不打断用户平移。
    const layoutKeyRef = useRef(null);
    useEffect(() => {
        if (!containerSize.width || !layout.width) return;
        const key = `${direction}|${nodes.length}|${edges.length}|${Math.round(layout.width)}x${Math.round(layout.height)}`;
        if (layoutKeyRef.current === key) return;
        const hadPreviousLayout = layoutKeyRef.current !== null;
        layoutKeyRef.current = key;
        // 换图/换方向后旧偏移无意义：清除手动拖动偏移再复位（首次挂载不清刚读入的持久化偏移）
        if (hadPreviousLayout) set_nodeOffsets({});
        resetView();
    }, [containerSize, layout, direction, nodes.length, edges.length, resetView]);

    // 滚轮缩放：原生非 passive 监听才能 preventDefault
    useEffect(() => {
        const element = containerRef.current;
        if (!element) return undefined;
        const onWheel = (event) => {
            event.preventDefault();
            set_view((previous) => {
                const rect = element.getBoundingClientRect();
                const mx = event.clientX - rect.left;
                const my = event.clientY - rect.top;
                const k = Math.min(2.5, Math.max(0.15, previous.k * Math.exp(-event.deltaY * 0.0015)));
                return {
                    k,
                    tx: mx - (mx - previous.tx) * k / previous.k,
                    ty: my - (my - previous.ty) * k / previous.k,
                };
            });
        };
        element.addEventListener('wheel', onWheel, {passive: false});
        return () => element.removeEventListener('wheel', onWheel);
    }, []);

    // 平移在 window 上收尾：指针捕获到容器后、卡片区里的边界事件（leave 等）时序不可靠，
    // 会误触发 onPointerUp 打断拖动；改为 pointerdown 后到 window 监听 move/up 并按 id 过滤，
    // 拖出画布范围也能续拖
    const onPointerDown = (event) => {
        if (event.button !== 0 || dragRef.current) return;
        event.preventDefault();
        dragRef.current = {pointerId: event.pointerId, x: event.clientX, y: event.clientY, tx: view.tx, ty: view.ty};
        set_dragging(true);
        const onMove = (moveEvent) => {
            const drag = dragRef.current;
            if (!drag || moveEvent.pointerId !== drag.pointerId) return;
            set_view((previous) => ({
                ...previous,
                tx: drag.tx + moveEvent.clientX - drag.x,
                ty: drag.ty + moveEvent.clientY - drag.y,
            }));
        };
        const onUp = (upEvent) => {
            if (upEvent.pointerId !== event.pointerId) return;
            dragRef.current = null;
            set_dragging(false);
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            window.removeEventListener('pointercancel', onUp);
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
    };

    // 任意层卡片都可沿层内方向拖动换位：拖过邻居槽位中点即交换，
    // 顺序按所在层持久化；拖动中卡片跟随光标（偏移量在布局坐标内），其余布局不跳动
    // 卡片自由拖动：双向跟随光标，松手把相对布局位置的偏移持久化停留在落点（复位/换图清除）
    const onCardPointerDown = (id) => (event) => {
        if (event.button !== 0 || !layoutRef.current?.positions?.has(id)) return;
        event.stopPropagation();
        event.preventDefault();
        const startX = event.clientX;
        const startY = event.clientY;
        const k = view.k || 1;
        const base = nodeOffsets[id] || {dx: 0, dy: 0};
        let latest = {id, dx: base.dx, dy: base.dy};
        set_nodeDrag(latest);
        const onMove = (moveEvent) => {
            latest = {
                id,
                dx: base.dx + (moveEvent.clientX - startX) / k,
                dy: base.dy + (moveEvent.clientY - startY) / k,
            };
            set_nodeDrag(latest);
        };
        const onUp = (upEvent) => {
            if (upEvent.pointerId !== event.pointerId) return;
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            window.removeEventListener('pointercancel', onUp);
            set_nodeDrag(null);
            if (latest.dx !== base.dx || latest.dy !== base.dy) {
                set_nodeOffsets((previous) => ({...previous, [id]: {dx: latest.dx, dy: latest.dy}}));
            }
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
    };

    const neighbors = useMemo(() => {
        if (hoverId == null) return null;
        const set = new Set([hoverId]);
        for (const edge of edges) {
            if (edge.from === hoverId) set.add(edge.to);
            if (edge.to === hoverId) set.add(edge.from);
        }
        return set;
    }, [hoverId, edges]);

    const handleCardEnter = (event, node) => {
        set_hoverId(node.id);
        const rect = containerRef.current?.getBoundingClientRect();
        set_tooltip({
            node,
            x: event.clientX - (rect?.left || 0) + 12,
            y: event.clientY - (rect?.top || 0) + 12,
        });
    };
    const handleCardLeave = () => {
        set_hoverId(null);
        set_tooltip(null);
    };

    const cardOpacity = (id) => (neighbors && !neighbors.has(id) ? 0.25 : 1);
    const edgeOpacity = (edge) => (neighbors && !(neighbors.has(edge.from) && neighbors.has(edge.to)) ? 0.15 : 1);

    // 卡片实际位置 = 布局位置 + 偏移（拖动中取实时偏移，松手后取持久化偏移）；
    // 带偏移端点的边按偏移端点实时重算简单贝塞尔（不用预计算避障路径，否则线不跟卡片走）
    const offsetOf = (id) => {
        if (nodeDrag?.id === id) return nodeDrag;
        const saved = nodeOffsets[id];
        return saved && (saved.dx || saved.dy) ? saved : null;
    };
    const posOf = (id) => {
        const p = layout.positions.get(id);
        if (!p) return p;
        const off = offsetOf(id);
        return off ? {x: p.x + off.dx, y: p.y + off.dy} : p;
    };
    const edgePathOf = (edge, index) => {
        const from = posOf(edge.from);
        const to = posOf(edge.to);
        if (!from || !to) return null;
        const involvesOffset = offsetOf(edge.from) || offsetOf(edge.to);
        return involvesOffset ? edgePath(from, to) : (layout.edgePaths?.[index] || edgePath(from, to));
    };

    // 引线出点圆点：不再用箭头（箭头取向与入卡段角度不一致），每条边在源卡片出边处
    // 画一个同色圆点（取路径起点坐标），单独一层 svg 在卡片之后渲染，免被卡片底色盖住一半
    const edgeDots = edges.map((edge, index) => {
        const d = edgePathOf(edge, index);
        if (!d) return null;
        const match = d.match(/^M\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/);
        if (!match) return null;
        return {
            key: `${edge.from}-${edge.to}-${index}`,
            x: Number(match[1]),
            y: Number(match[2]),
            color: EDGE_COLORS[edgeColorIndex.get(edge.from) ?? 0],
            opacity: edgeOpacity(edge),
        };
    }).filter(Boolean);

    if (!nodes.length) {
        return <div className="text-muted ssmall mt-1">没有可分析的物品（蓝图没有机器生产或消耗物品）。</div>;
    }

    return (
        <div className="mt-1" style={{height: '100%', display: 'flex', flexDirection: 'column'}}>
            {layout.cycleGroups.length > 0 && (
                <div className="text-warning ssmall mt-1">
                    存在 {layout.cycleGroups.length} 组循环供给（如副产回路），组内卡片绘制在同一层。
                </div>
            )}
            <div
                ref={containerRef}
                className="position-relative mt-1"
                style={{height: height === '100%' ? undefined : height, flex: 1, minHeight: 0, overflow: 'hidden', background: 'var(--bg-canvas)', borderRadius: 'var(--r-md)', cursor: dragging ? 'grabbing' : 'grab', touchAction: 'none'}}
                onPointerDown={onPointerDown}
                onDoubleClick={resetAll}
            >
            <div
                className="d-flex flex-wrap align-items-center gap-2 ssmall"
                style={{position: 'absolute', top: 10, right: 10, zIndex: 6, background: 'rgba(11,14,20,.78)', border: '1px solid var(--border)', borderRadius: 'var(--r-md)', padding: '3px 10px', minHeight: 32, backdropFilter: 'blur(4px)'}}
                // 工具栏在平移容器内：拦下 pointerdown，否则父级 preventDefault 会让方向 select 打不开
                onPointerDown={(event) => event.stopPropagation()}
            >
                <select
                    className="form-select form-select-sm"
                    style={{width: 110}}
                    value={direction}
                    onChange={(event) => set_direction(event.target.value)}
                    aria-label="运行图布局方向"
                >
                    {GRAPH_DIRECTIONS.map((value) => (
                        <option key={value} value={value}>{GRAPH_DIRECTION_LABELS[value]}</option>
                    ))}
                </select>
                <button type="button" className="btn btn-outline-secondary btn-sm py-0" onClick={fitView} title="缩放到整张图">
                    全览
                </button>
                <button type="button" className="btn btn-outline-secondary btn-sm py-0" onClick={resetAll} title="1:1 并回到内容起点（清除手动拖动）">
                    复位
                </button>
                                            </div>
                <div className="d-inline-flex align-items-center gap-1 text-muted ssmall" style={{position: 'absolute', right: 10, bottom: 10, zIndex: 6, background: 'rgba(11,14,20,.72)', border: '1px solid rgba(63,79,102,.55)', borderRadius: 6, padding: '3px 10px', lineHeight: 1}} title="卡片边框颜色 = 利用率（理论产量 ÷ 最大铭牌产量）">

                    利用率
                    <span style={{display: 'inline-block', width: 10, height: 10, borderRadius: 2, background: '#40c057'}}/>
                    &lt;70%
                    <span style={{display: 'inline-block', width: 10, height: 10, borderRadius: 2, background: '#f59f00'}}/>
                    70~85%
                    <span style={{display: 'inline-block', width: 10, height: 10, borderRadius: 2, background: '#f76707'}}/>
                    85~100%
                    <span style={{display: 'inline-block', width: 10, height: 10, borderRadius: 2, background: '#e03131'}}/>
                    ≥100%
                    {nodes.some((node) => node.proliferatorMode) && (
                        <>
                            <span className="text-muted">外圈模式</span>
                            <span style={{display: 'inline-block', width: 10, height: 10, borderRadius: 2, background: MODE_RING_COLORS[2]}}/>
                            增产
                            <span style={{display: 'inline-block', width: 10, height: 10, borderRadius: 2, background: MODE_RING_COLORS[1]}}/>
                            加速
                        </>
                    )}
                                </div>
                {/* 卡片和 SVG 必须在同一个变换容器里：只给 SVG 加 transform 会让连线与卡片错位。 */}
                <div
                    style={{
                        position: 'absolute', top: 0, left: 0, width: 1, height: 1,
                        transform: `translate(${view.tx}px, ${view.ty}px) scale(${view.k})`,
                        transformOrigin: '0 0',
                    }}
                >
                    <svg width="1" height="1" style={{position: 'absolute', top: 0, left: 0, overflow: 'visible', pointerEvents: 'none'}}>
                        {edges.map((edge, index) => {
                            const d = edgePathOf(edge, index);
                            if (!d) return null;
                            const colorIndex = edgeColorIndex.get(edge.from) ?? 0;
                            const stroke = EDGE_COLORS[colorIndex];
                            return (
                                <g key={`${edge.kind}-${edge.from}-${edge.to}-${index}`} opacity={edgeOpacity(edge)}>
                                    <path
                                        d={d}
                                        fill="none"
                                        stroke={stroke}
                                        strokeWidth={2}
                                    >
                                        <title>
                                            {`配方关系 ×${edge.count} · ${fmtRate(edge.flow || 0)}/min${edge.recipes.length ? `，配方 ${edge.recipes.join('/')}` : ''}`}
                                        </title>
                                    </path>
                                </g>
                            );
                        })}
                    </svg>
                    {[...nodes].map((node) => {
                        const position = layout.positions.get(node.id);
                        if (!position) return null;
                        const color = utilizationColor(node.utilization, node.nameplate);
                        return (
                            <div
                                key={node.id}
                                className="position-absolute border rounded px-1 py-1"
                                style={{
                                    left: position.x,
                                    top: position.y,
                                    width: RUN_GRAPH_CARD.w,
                                    // 卡片中心对齐布局坐标
                                    transform: `translate(-50%, -50%) translate(${offsetOf(node.id)?.dx || 0}px, ${offsetOf(node.id)?.dy || 0}px)`,
                                    // 外圈模式色：物品由加速/增产模式且生效的机器生产时加外框（与预览圆环逻辑一致）
                                    boxShadow: node.proliferatorMode ? `0 0 0 2px ${MODE_RING_COLORS[node.proliferatorMode]}` : undefined,
                                    borderWidth: 2,
                                    borderColor: color,
                                    background: 'var(--bg-raised)',
                                    opacity: cardOpacity(node.id),
                                    fontSize: 12,
                                    lineHeight: 1.15,
                                    pointerEvents: 'auto',
                                    userSelect: 'none',
                                    cursor: 'grab',
                                }}
                                onPointerDown={onCardPointerDown(node.id)}
                                onMouseEnter={(event) => handleCardEnter(event, node)}
                                onMouseLeave={handleCardLeave}
                            >
                                <div className="d-flex align-items-center gap-1">
                                    <ItemIcon item={node.itemName} size={26} tooltip={false}/>
                                    <span className="text-truncate flex-grow-1" style={{maxWidth: RUN_GRAPH_CARD.w - 60}}>
                                        {node.itemName}
                                    </span>
                                    <span className="text-muted" style={{fontSize: 10}} title={node.external ? undefined : producerTypeDetail(node)}>
                                        {node.external ? '外部供料' : producerTypeLabel(node)}
                                    </span>
                                </div>
                                <div className="d-flex justify-content-between" style={{fontSize: 11}}>
                                    <span className="text-muted">{node.external ? `消耗 ${fmtRate(node.consumed)}/min` : `理论 ${fmtRate(node.theoretical)}/min`}</span>
                                    <span style={{color, fontWeight: (node.utilization || 0) >= 0.8495 ? 700 : 400}}>
                                        {node.utilization == null ? '—' : `${(node.utilization * 100).toFixed(1)}%`}
                                    </span>
                                </div>
                                <div style={{fontSize: 11}}>
                                    {node.nameplate > 0
                                        ? `铭牌 ${fmtRate(node.nameplate)}/min`
                                        : (node.mixedExternal ? '外部补差' : '无内部生产')}
                                </div>
                            </div>
                        );
                    })}
                    <svg width="1" height="1" style={{position: 'absolute', top: 0, left: 0, overflow: 'visible', pointerEvents: 'none'}}>
                        {edgeDots.map((dot) => (
                            <circle key={dot.key} cx={dot.x} cy={dot.y} r={4} fill={dot.color} stroke="var(--bs-body-bg)" strokeWidth={1} opacity={dot.opacity}/>
                        ))}
                    </svg>
                </div>
                {tooltip && (
                    <div
                        className="position-absolute px-2 py-1"
                        style={{
                            left: Math.min(tooltip.x, (containerSize.width || 9999) - 190),
                            top: tooltip.y,
                            maxWidth: 190,
                            fontSize: 11,
                            pointerEvents: 'none',
                            zIndex: 10,
                            background: 'var(--bg-overlay)',
                            borderRadius: 'var(--r-md)',
                            boxShadow: 'var(--shadow-md)',
                        }}
                    >
                        <div className="fw-bold text-truncate">{tooltip.node.itemName}</div>
                        <div className="text-muted">
                            {tooltip.node.external
                                ? (tooltip.node.mixedExternal ? '外部供料（补差）' : '外部供料（无内部生产）')
                                : producerTypeDetail(tooltip.node)}
                        </div>
                        {tooltip.node.external ? (
                            <>
                                <div>外部实供 {fmtRate(tooltip.node.theoretical)}/min · 最大铭牌 {fmtRate(tooltip.node.nameplate)}/min</div>
                                <div>利用率 {tooltip.node.utilization == null ? '—' : `${(tooltip.node.utilization * 100).toFixed(1)}%`}</div>
                                {tooltip.node.mixedExternal && (
                                    <div className="text-muted">本卡消耗 {fmtRate(tooltip.node.consumed)}/min</div>
                                )}
                                {(tooltip.node.supplyBelts || []).length >= 2 && (
                                    <div className="text-muted" style={{marginTop: 2}}>
                                        {(tooltip.node.supplyBelts).map((sb) => (
                                            <div key={sb.belt}>
                                                带#{sb.belt}：运力 {fmtRate(sb.capacity)} · 流量 {fmtRate(sb.flow)} · {sb.utilization == null ? '—' : `${(sb.utilization * 100).toFixed(1)}%`}
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </>
                        ) : (
                            <>
                                <div>理论产量 {fmtRate(tooltip.node.theoretical)}/min · 最大铭牌 {fmtRate(tooltip.node.nameplate)}/min</div>
                                <div>利用率 {(tooltip.node.utilization * 100).toFixed(1)}%</div>
                                <div className="text-muted">总消耗 {fmtRate(tooltip.node.consumed)}/min</div>
                            </>
                        )}
                    </div>
                )}
                <div
                    className="position-absolute text-muted"
                    style={{left: 6, bottom: 4, fontSize: 10, pointerEvents: 'none'}}
                >
                    滚轮缩放 · 拖动平移 · 双击复位
                </div>
            </div>
        </div>
    );
}
