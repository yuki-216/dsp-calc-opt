import {useEffect, useImperativeHandle, useRef, useState, forwardRef} from 'react';

/**
 * 蓝图 3D 预览面板：蓝图串 → 行星球面渲染。
 *
 * three.js 经动态 import 切成独立 chunk，仅在首次挂载时加载；
 * 预览器实例随 code 变化整实例重建（库内重复 load 会泄漏纹理，见渲染模块注释）。
 * 10000 建筑折叠阈值等展示策略由调用方决定（本组件只回报建筑数）。
 */
/** 动态 chunk 拉取失败（页面过期/服务重启）给可操作提示，其余原样透出 */
function describeLoadError(err) {
    const message = err?.message || String(err);
    if (/Failed to fetch dynamically imported module|error loading dynamically imported module/i.test(message)) {
        return '预览模块加载失败——通常是页面过期或开发服务已重启，刷新页面后重试';
    }
    return message;
}

const BlueprintPreviewPanel = forwardRef(function BlueprintPreviewPanel(
    {code, height = 420, fill = false, active = true, projection = 'sphere', onError, onReady, onSelectionChange, icons, iconsVisible = true, gridVisible = true, beltFlow = true, cargoMode = 'flow-through', beltUtilization = null, beltRuns = null, beltTransfers = null, beltItems = [], machineRates = null, sprayLevel = 0, sprayerFeedBelts = [], issueMarkers = [], buildSequenceDoc = null, autoPlayToken = 0, onBuildAnimChange},
    ref,
) {
    const containerRef = useRef(null);
    const previewRef = useRef(null);
    const activeRef = useRef(active);
    // 回调走 ref，避免父组件传内联函数导致实例反复重建
    const onErrorRef = useRef(onError);
    const onReadyRef = useRef(onReady);
    const onSelectionChangeRef = useRef(onSelectionChange);
    const issueMarkersRef = useRef(issueMarkers);
    const beltItemsRef = useRef(beltItems);
    const beltFlowRef = useRef(beltFlow);
    const cargoModeRef = useRef(cargoMode);
    const beltUtilizationRef = useRef(beltUtilization);
    const beltRunsRef = useRef(beltRuns);
    const beltTransfersRef = useRef(beltTransfers);
    const machineRatesRef = useRef(machineRates);
    const sprayLevelRef = useRef(sprayLevel);
    const sprayerFeedBeltsRef = useRef(sprayerFeedBelts);
    const buildSequenceRef = useRef(null);
    const autoPlayTokenRef = useRef(0);
    const onBuildAnimChangeRef = useRef(onBuildAnimChange);
    useEffect(() => {
        activeRef.current = active;
        onErrorRef.current = onError;
        onReadyRef.current = onReady;
        onSelectionChangeRef.current = onSelectionChange;
        issueMarkersRef.current = issueMarkers;
        beltItemsRef.current = beltItems;
        beltFlowRef.current = beltFlow;
        cargoModeRef.current = cargoMode;
        beltUtilizationRef.current = beltUtilization;
        beltRunsRef.current = beltRuns;
        beltTransfersRef.current = beltTransfers;
        machineRatesRef.current = machineRates;
        sprayLevelRef.current = sprayLevel;
        sprayerFeedBeltsRef.current = sprayerFeedBelts;
        onBuildAnimChangeRef.current = onBuildAnimChange;
    });

    const [error, setError] = useState(null);
    const [loading, setLoading] = useState(false);
    const [modelProgress, setModelProgress] = useState(null);
    /** 图集加载失败提示：不阻断预览，角落提示条 + 原地重试（重试成功自动消失） */
    const [atlasError, setAtlasError] = useState(false);
    const [atlasRetrying, setAtlasRetrying] = useState(false);

    // 图标显隐/异常标记走实例方法，不触发重建
    useEffect(() => {
        previewRef.current?.setIconsVisible(iconsVisible);
    }, [iconsVisible, modelProgress]);

    // 页面不在前台显示时停转预览渲染循环（页面常驻挂载、返回主页面后不再空转）
    useEffect(() => {
        previewRef.current?.setRenderActive(active);
    }, [active, modelProgress]);

    useEffect(() => {
        previewRef.current?.setGridVisible(gridVisible);
    }, [gridVisible, modelProgress]);

    useEffect(() => {
        previewRef.current?.setBeltFlowEnabled(beltFlow);
    }, [beltFlow, modelProgress]);

    // 货物流模式（末端湮灭 / 堵塞）：切换时重建孔图，不重置相位
    useEffect(() => {
        previewRef.current?.setCargoMode(cargoMode);
    }, [cargoMode, modelProgress]);

    useEffect(() => {
        previewRef.current?.setBeltUtilization(beltUtilization, beltRuns, beltTransfers);
    }, [beltUtilization, beltRuns, beltTransfers, modelProgress]);

    useEffect(() => {
        previewRef.current?.setBeltItemMap(beltItems);
    }, [beltItems, modelProgress]);

    // 增产/加速生效指示：环色=模式，环内底色=增产剂等级
    useEffect(() => {
        previewRef.current?.setProliferatorEffects(machineRates, sprayLevel);
    }, [machineRates, sprayLevel, modelProgress]);

    useEffect(() => {
        previewRef.current?.setIssueMarkers(issueMarkers);
    }, [issueMarkers, modelProgress]);

    // 增产剂供料带上的增产剂货按自喷涂等级补侧面喷涂标记
    useEffect(() => {
        previewRef.current?.setSprayerFeedBelts(sprayerFeedBelts);
    }, [sprayerFeedBelts, modelProgress]);

    useEffect(() => {
        if (!code) return undefined;
        let cancelled = false;
        let instance = null;
        setLoading(true);
        setError(null);
        setAtlasError(false);
        setModelProgress(null);
        (async () => {
            try {
                const [{decodeBlueprint}, {BlueprintPreview}] = await Promise.all([
                    import('./engine/blueprint/codec/index.js'),
                    import('./engine/blueprint/preview/blueprint-preview.js'),
                ]);
                if (cancelled || !containerRef.current) return;
                const doc = decodeBlueprint(code, true);
                instance = new BlueprintPreview(containerRef.current, {
                    projection,
                    onError: (err) => {
                        setError(err?.message || String(err));
                        onErrorRef.current?.(err);
                    },
                    onAtlasError: () => {
                        if (!cancelled) setAtlasError(true);
                    },
                });
                previewRef.current = instance;
                if (import.meta.env.DEV) window.__bpPreview = instance;
                // 选中回调在 load 之前注册：load 结束时的 setSelected 也会通知到 UI
                instance.onSelectionChange((payload) => onSelectionChangeRef.current?.(payload));
                const result = await instance.load(doc, {
                    icons,
                    onProgress: (done, total) => {
                        if (!cancelled) setModelProgress(total > 0 ? {done, total} : null);
                    },
                });
                if (cancelled) return;
                instance.setBeltItemMap(beltItemsRef.current);
                instance.setBeltFlowEnabled(beltFlowRef.current);
                instance.setCargoMode(cargoModeRef.current);
                instance.setBeltUtilization(beltUtilizationRef.current, beltRunsRef.current, beltTransfersRef.current);
                instance.setProliferatorEffects(machineRatesRef.current, sprayLevelRef.current);
                instance.setSprayerFeedBelts(sprayerFeedBeltsRef.current);
                instance.setIssueMarkers(issueMarkersRef.current);
                instance.setRenderActive(activeRef.current);
                setModelProgress(null);
                onReadyRef.current?.(result);
                if (autoPlayTokenRef.current > 0) playSequence(instance);
            } catch (err) {
                if (!cancelled) {
                    setError(describeLoadError(err));
                    onErrorRef.current?.(err);
                }
            } finally {
                if (!cancelled) setLoading(false);
            }
        })();
        return () => {
            cancelled = true;
            instance?.dispose();
            if (import.meta.env.DEV && window.__bpPreview === instance) delete window.__bpPreview;
            previewRef.current = null;
        };
    }, [code, icons, projection]);

    const playSequence = async (instance) => {
        const target = instance || previewRef.current;
        if (!target || !buildSequenceRef.current?.length) return false;
        try {
            const {buildBuildSequence} = await import('./engine/blueprint/preview/build-sequence.js');
            const sequence = buildBuildSequence({buildings: buildSequenceRef.current});
            const started = target.playBuildSequence(sequence, {
                onDone: () => onBuildAnimChangeRef.current?.({playing: false}),
            });
            if (started) onBuildAnimChangeRef.current?.({playing: true, total: sequence.steps.length});
            return started;
        } catch {
            return false;
        }
    };

    useEffect(() => {
        autoPlayTokenRef.current = autoPlayToken;
    }, [autoPlayToken]);

    useEffect(() => {
        buildSequenceRef.current = buildSequenceDoc;
    }, [buildSequenceDoc]);

    useImperativeHandle(ref, () => ({
        resetView: () => previewRef.current?.resetView(),
        setIconsVisible: (v) => previewRef.current?.setIconsVisible(v),
        setGridVisible: (v) => previewRef.current?.setGridVisible(v),
        setBeltItemMap: (items) => previewRef.current?.setBeltItemMap(items),
        setIssueMarkers: (markers) => previewRef.current?.setIssueMarkers(markers),
        setHighlightFilter: (filter) => previewRef.current?.setHighlightFilter(filter),
        clearSelection: () => previewRef.current?.clearSelection(),
        playBuildSequence: () => playSequence(),
        stopBuildSequence: () => previewRef.current?.stopBuildSequence(),
        setBuildAnimSpeed: (v) => previewRef.current?.setBuildAnimSpeed(v),
        setBuildAnimPaused: (v) => previewRef.current?.setBuildAnimPaused(v),
    }));

    /** 图集加载失败后原地重试：图标层重建 + 货物纹理重载，成功后提示条消失 */
    const handleAtlasRetry = async () => {
        if (!previewRef.current || atlasRetrying) return;
        setAtlasRetrying(true);
        try {
            const ok = await previewRef.current.retryIconAtlas();
            if (ok) setAtlasError(false);
        } finally {
            setAtlasRetrying(false);
        }
    };

    return (
        // fill 模式：由父级 flex 布局吸收剩余高度（引擎 ResizeObserver 自适应容器尺寸）
        <div style={fill
            ? {position: 'relative', flex: 1, minHeight: 240}
            : {position: 'relative', height, minHeight: 240}}>
            <div ref={containerRef} style={{position: 'absolute', inset: 0}} />
            {loading && (
                <div style={{
                    position: 'absolute', inset: 0, display: 'flex', alignItems: 'center',
                    justifyContent: 'center', color: '#8fa3bf', fontSize: 13, pointerEvents: 'none',
                }}>
                    {modelProgress ? `加载建筑模型 ${modelProgress.done}/${modelProgress.total}…` : '预览载入中…'}
                </div>
            )}
            {error && (
                <div style={{
                    position: 'absolute', inset: 0, display: 'flex', alignItems: 'center',
                    justifyContent: 'center', color: '#ff8080', fontSize: 13,
                    background: 'rgba(11, 14, 20, 0.85)', padding: 16, textAlign: 'center',
                }}>
                    预览暂不可用：{error}
                </div>
            )}
            {atlasError && (
                <div style={{
                    // top 下移避让画布左上角的塔出带堆叠浮层（查看器页叠加）
                    position: 'absolute', top: 52, left: 8, zIndex: 5, display: 'flex',
                    alignItems: 'center', gap: 8, background: 'rgba(11,14,20,0.88)',
                    border: '1px solid rgba(255,180,84,0.55)', color: '#ffd9a0',
                    fontSize: 12, padding: '6px 10px', borderRadius: 6,
                }}>
                    <span>图标图集加载失败，配方与货物图标暂不可用（不影响模型查看）</span>
                    <button
                        type="button"
                        disabled={atlasRetrying}
                        onClick={handleAtlasRetry}
                        style={{
                            background: 'rgba(255,180,84,0.16)', color: '#ffd9a0', cursor: atlasRetrying ? 'wait' : 'pointer',
                            border: '1px solid rgba(255,180,84,0.55)', borderRadius: 4, padding: '2px 10px', fontSize: 12,
                        }}
                    >
                        {atlasRetrying ? '重试中…' : '重试'}
                    </button>
                    <button
                        type="button"
                        onClick={() => setAtlasError(false)}
                        style={{
                            background: 'transparent', color: '#ffd9a0', cursor: 'pointer',
                            border: '1px solid rgba(255,180,84,0.35)', borderRadius: 4, padding: '2px 8px', fontSize: 12,
                        }}
                    >
                        关闭
                    </button>
                </div>
            )}
        </div>
    );
});

export default BlueprintPreviewPanel;
