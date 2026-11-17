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
    {code, height = 420, fill = false, projection = 'sphere', onError, onReady, icons, iconsVisible = true, gridVisible = true, beltItems = [], issueMarkers = [], buildSequenceDoc = null, autoPlayToken = 0, onBuildAnimChange},
    ref,
) {
    const containerRef = useRef(null);
    const previewRef = useRef(null);
    // 回调走 ref，避免父组件传内联函数导致实例反复重建
    const onErrorRef = useRef(onError);
    const onReadyRef = useRef(onReady);
    const issueMarkersRef = useRef(issueMarkers);
    const beltItemsRef = useRef(beltItems);
    const buildSequenceRef = useRef(null);
    const autoPlayTokenRef = useRef(0);
    const onBuildAnimChangeRef = useRef(onBuildAnimChange);
    useEffect(() => {
        onErrorRef.current = onError;
        onReadyRef.current = onReady;
        issueMarkersRef.current = issueMarkers;
        beltItemsRef.current = beltItems;
        onBuildAnimChangeRef.current = onBuildAnimChange;
    });

    const [error, setError] = useState(null);
    const [loading, setLoading] = useState(false);
    const [modelProgress, setModelProgress] = useState(null);

    // 图标显隐/异常标记走实例方法，不触发重建
    useEffect(() => {
        previewRef.current?.setIconsVisible(iconsVisible);
    }, [iconsVisible, modelProgress]);

    useEffect(() => {
        previewRef.current?.setGridVisible(gridVisible);
    }, [gridVisible, modelProgress]);

    useEffect(() => {
        previewRef.current?.setBeltItemMap(beltItems);
    }, [beltItems, modelProgress]);

    useEffect(() => {
        previewRef.current?.setIssueMarkers(issueMarkers);
    }, [issueMarkers, modelProgress]);

    useEffect(() => {
        if (!code) return undefined;
        let cancelled = false;
        let instance = null;
        setLoading(true);
        setError(null);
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
                });
                previewRef.current = instance;
                const result = await instance.load(doc, {
                    icons,
                    onProgress: (done, total) => {
                        if (!cancelled) setModelProgress(total > 0 ? {done, total} : null);
                    },
                });
                if (cancelled) return;
                instance.setBeltItemMap(beltItemsRef.current);
                instance.setIssueMarkers(issueMarkersRef.current);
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
        playBuildSequence: () => playSequence(),
        stopBuildSequence: () => previewRef.current?.stopBuildSequence(),
        setBuildAnimSpeed: (v) => previewRef.current?.setBuildAnimSpeed(v),
        setBuildAnimPaused: (v) => previewRef.current?.setBuildAnimPaused(v),
    }));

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
        </div>
    );
});

export default BlueprintPreviewPanel;
