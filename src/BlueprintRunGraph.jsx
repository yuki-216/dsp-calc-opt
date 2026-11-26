import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {ItemIcon} from './ui_components';
import {
    GRAPH_DIRECTIONS, GRAPH_DIRECTION_LABELS,
    normalize_graph_direction,
} from './dependency-graph-orientation.js';
import {layoutRunGraph, RUN_GRAPH_CARD} from './blueprint-run-graph-layout.js';

/**
 * 蓝图 run 卡片图（阶段 D 补充）。
 *
 * 把分析报告 diagnostics.runGraph 画成"卡片 + 连线"：
 *  - 卡片 = 一个 run（带链）：物品图标 + 头类型徽标 + 峰值流量/容量/利用率；
 *  - 连线 = run 关系：机器加工（绿）/ 并带（灰）/ 带转送（蓝虚线）；
 *  - 分层用 SCC 缩点 + Kahn（生产回路同层绘制），复用依赖图的重心排序与方向变换。
 *
 * 渲染架构与依赖图页一致：SVG 只画连线（在底层），节点是浮在上面的 HTML 卡片。
 */

const HEAD_LABELS = {
    external: '原料',
    station: '塔出',
    storage: '仓出',
    machine: '机器产出',
    merge: '并带',
    transfer: '带转送',
};

const EDGE_STYLES = {
    machine: {color: '#40c057', dash: null, label: '机器加工'},
    merge: {color: '#adb5bd', dash: null, label: '并带'},
    transfer: {color: '#339af0', dash: '7 4', label: '带转送'},
};

function utilizationColor(utilization, capacity) {
    if (!capacity) return '#adb5bd';
    if (utilization >= 1) return '#e03131';
    if (utilization >= 0.85) return '#f76707';
    if (utilization >= 0.7) return '#f59f00';
    return '#40c057';
}

function fmtRate(value) {
    if (!Number.isFinite(value)) return '?';
    if (Math.abs(value) >= 100) return String(Math.round(value));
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
    const labelX = (start.x + end.x) / 2;
    const labelY = (start.y + end.y) / 2;
    if (Math.abs(dy) >= Math.abs(dx)) {
        return {
            d: `M ${start.x} ${start.y} C ${start.x} ${start.y + dy * 0.45}, ${end.x} ${end.y - dy * 0.45}, ${end.x} ${end.y}`,
            labelX,
            labelY,
        };
    }
    return {
        d: `M ${start.x} ${start.y} C ${start.x + dx * 0.45} ${start.y}, ${end.x - dx * 0.45} ${end.y}, ${end.x} ${end.y}`,
        labelX,
        labelY,
    };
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
    const layout = useMemo(
        () => layoutRunGraph(nodes, edges, {direction}),
        [nodes, edges, direction],
    );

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
        layoutKeyRef.current = key;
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

    const onPointerDown = (event) => {
        if (event.button !== 0) return;
        dragRef.current = {x: event.clientX, y: event.clientY, tx: view.tx, ty: view.ty};
        set_dragging(true);
        event.currentTarget.setPointerCapture(event.pointerId);
    };
    const onPointerMove = (event) => {
        const drag = dragRef.current;
        if (!drag) return;
        set_view((previous) => ({
            ...previous,
            tx: drag.tx + event.clientX - drag.x,
            ty: drag.ty + event.clientY - drag.y,
        }));
    };
    const onPointerUp = () => {
        dragRef.current = null;
        set_dragging(false);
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

    if (!nodes.length) {
        return <div className="text-muted ssmall mt-1">没有可绘制的带链（蓝图没有传送带，或分析未产出 run）。</div>;
    }

    return (
        <div className="mt-1">
            <div className="d-flex flex-wrap align-items-center gap-2 ssmall">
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
                <button type="button" className="btn btn-outline-secondary btn-sm py-0" onClick={resetView} title="1:1 并回到内容起点">
                    复位
                </button>
                {Object.entries(EDGE_STYLES).map(([kind, style]) => (
                    <span key={kind} className="d-inline-flex align-items-center gap-1 text-muted">
                        <span style={{
                            display: 'inline-block', width: 18, height: 0,
                            borderTop: `2px ${style.dash ? 'dashed' : 'solid'} ${style.color}`,
                        }}/>
                        {style.label}
                    </span>
                ))}
                <span className="d-inline-flex align-items-center gap-1 text-muted" title="卡片边框颜色 = 峰值利用率">
                    利用率
                    <span style={{display: 'inline-block', width: 10, height: 10, borderRadius: 2, background: '#40c057'}}/>
                    &lt;70%
                    <span style={{display: 'inline-block', width: 10, height: 10, borderRadius: 2, background: '#f59f00'}}/>
                    70~85%
                    <span style={{display: 'inline-block', width: 10, height: 10, borderRadius: 2, background: '#f76707'}}/>
                    85~100%
                    <span style={{display: 'inline-block', width: 10, height: 10, borderRadius: 2, background: '#e03131'}}/>
                    ≥100%
                </span>
            </div>
            {layout.cycleGroups.length > 0 && (
                <div className="text-warning ssmall mt-1">
                    存在 {layout.cycleGroups.length} 组循环供给（如副产回路），组内卡片绘制在同一层。
                </div>
            )}
            <div
                ref={containerRef}
                className="position-relative border rounded mt-1"
                style={{height, overflow: 'hidden', background: 'var(--bs-tertiary-bg)', cursor: dragging ? 'grabbing' : 'grab', touchAction: 'none'}}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerLeave={onPointerUp}
                onDoubleClick={resetView}
            >
                {/* 卡片和 SVG 必须在同一个变换容器里：只给 SVG 加 transform 会让连线与卡片错位。 */}
                <div
                    style={{
                        position: 'absolute', top: 0, left: 0, width: 1, height: 1,
                        transform: `translate(${view.tx}px, ${view.ty}px) scale(${view.k})`,
                        transformOrigin: '0 0',
                    }}
                >
                    <svg width="1" height="1" style={{position: 'absolute', top: 0, left: 0, overflow: 'visible', pointerEvents: 'none'}}>
                        <defs>
                            {Object.entries(EDGE_STYLES).map(([kind, style]) => (
                                <marker
                                    key={kind}
                                    id={`bp-run-arrow-${kind}`}
                                    viewBox="0 0 10 10"
                                    refX="9"
                                    refY="5"
                                    markerWidth="7"
                                    markerHeight="7"
                                    orient="auto-start-reverse"
                                >
                                    <path d="M 0 0 L 10 5 L 0 10 z" fill={style.color}/>
                                </marker>
                            ))}
                        </defs>
                        {edges.map((edge, index) => {
                            const from = layout.positions.get(edge.from);
                            const to = layout.positions.get(edge.to);
                            if (!from || !to) return null;
                            const style = EDGE_STYLES[edge.kind] || EDGE_STYLES.machine;
                            const path = edgePath(from, to);
                            return (
                                <g key={`${edge.kind}-${edge.from}-${edge.to}-${index}`} opacity={edgeOpacity(edge)}>
                                    <path
                                        d={path.d}
                                        fill="none"
                                        stroke={style.color}
                                        strokeWidth={2}
                                        strokeDasharray={style.dash || undefined}
                                        markerEnd={`url(#bp-run-arrow-${EDGE_STYLES[edge.kind] ? edge.kind : 'machine'})`}
                                    >
                                        <title>
                                            {`${style.label} ×${edge.count}${edge.recipes.length ? `，配方 ${edge.recipes.join('/')}` : ''}`}
                                        </title>
                                    </path>
                                    {edge.count > 1 && (
                                        <text
                                            x={path.labelX}
                                            y={path.labelY - 4}
                                            textAnchor="middle"
                                            fontSize={11}
                                            fill={style.color}
                                            style={{paintOrder: 'stroke', stroke: 'var(--bs-body-bg)', strokeWidth: 3}}
                                        >
                                            ×{edge.count}
                                        </text>
                                    )}
                                </g>
                            );
                        })}
                    </svg>
                    {[...nodes].map((node) => {
                        const position = layout.positions.get(node.id);
                        if (!position) return null;
                        const color = utilizationColor(node.utilization, node.capacity);
                        return (
                            <div
                                key={node.id}
                                className="position-absolute border rounded px-1 py-1"
                                style={{
                                    left: position.x,
                                    top: position.y,
                                    width: RUN_GRAPH_CARD.w,
                                    // 卡片中心对齐布局坐标
                                    transform: `translate(-50%, -50%)`,
                                    borderWidth: 2,
                                    borderColor: color,
                                    background: 'var(--bs-body-bg)',
                                    opacity: cardOpacity(node.id),
                                    fontSize: 12,
                                    lineHeight: 1.15,
                                    pointerEvents: 'auto',
                                    userSelect: 'none',
                                }}
                                onMouseEnter={(event) => handleCardEnter(event, node)}
                                onMouseLeave={handleCardLeave}
                            >
                                <div className="d-flex align-items-center gap-1">
                                    <ItemIcon item={node.itemName} size={26} tooltip={false}/>
                                    <span className="text-truncate flex-grow-1" style={{maxWidth: RUN_GRAPH_CARD.w - 60}}>
                                        {node.itemName}
                                    </span>
                                    <span className="text-muted" style={{fontSize: 10}}>
                                        {HEAD_LABELS[node.headKind] || node.headKind}
                                    </span>
                                </div>
                                <div className="d-flex justify-content-between" style={{fontSize: 11}}>
                                    <span className="text-muted">#{node.id} · {node.cells}格</span>
                                    <span style={{color, fontWeight: node.utilization >= 0.85 ? 700 : 400}}>
                                        {Math.round(node.utilization * 100)}%
                                    </span>
                                </div>
                                <div style={{fontSize: 11}}>
                                    {fmtRate(node.flow)} / {fmtRate(node.capacity)}/min
                                </div>
                            </div>
                        );
                    })}
                </div>
                {tooltip && (
                    <div
                        className="position-absolute border rounded px-2 py-1"
                        style={{
                            left: Math.min(tooltip.x, (containerSize.width || 9999) - 190),
                            top: tooltip.y,
                            maxWidth: 190,
                            fontSize: 11,
                            pointerEvents: 'none',
                            zIndex: 10,
                            background: 'var(--bs-body-bg)',
                            boxShadow: '0 2px 8px rgba(0,0,0,0.25)',
                        }}
                    >
                        <div className="fw-bold text-truncate">{tooltip.node.itemName}</div>
                        <div className="text-muted">
                            run #{tooltip.node.id} · {HEAD_LABELS[tooltip.node.headKind] || tooltip.node.headKind}
                            {tooltip.node.headIndex != null ? `#${tooltip.node.headIndex}` : ''}
                        </div>
                        <div>
                            峰值 {fmtRate(tooltip.node.flow)} / {fmtRate(tooltip.node.capacity)}/min
                            （{Math.round(tooltip.node.utilization * 100)}%）
                        </div>
                        <div className="text-muted">
                            {tooltip.node.cells} 格 · 末端 {fmtRate(tooltip.node.tailFlow)}/min
                            {tooltip.node.hasProducer ? ' · 含机器产出' : ''}
                        </div>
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
