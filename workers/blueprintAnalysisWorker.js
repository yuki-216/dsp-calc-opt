/**
 * 蓝图分析/优化 Worker（阶段 D）。
 *
 * 协议：
 *   主线程 → {type:'analyze'|'optimize', id, payload:{blueprint, gameSource, options}}
 *   Worker → {type:'progress', id, stage, current, total}
 *          | {type:'done', id, result}
 *          | {type:'error', id, code, message}
 *
 * 取消：主线程 terminate()（与生成器同款单飞行模式）；解码/分析/优化/编码均在 Worker 内。
 */

import {decodeBlueprint} from '../src/engine/blueprint/codec/index.js';
import {analyzeBlueprint, createAnalysisContext} from '../src/engine/blueprint/analysis/analyze.js';
import {optimizeBlueprint} from '../src/engine/blueprint/analysis/optimize.js';

// 原始数据懒加载（与 blueprintWorker 相同的 dev/prod 兼容处理）
const rawDataModules = import.meta.glob('../data/*.json', {import: 'default'});
const contextCache = new Map();

/**
 * 分析上下文（带缓存）。
 *
 * 缓存键必须包含 `stationStackLayers`：它改变带格容量（塔出带层数），
 * 用错键会让改了参数的分析命中上一次的 ctx，表现为「改了没反应」。
 */
async function loadContext(gameSource, stationStackLayers) {
    const layers = Number(stationStackLayers);
    const key = `${gameSource}:${Number.isFinite(layers) ? layers : 'default'}`;
    if (contextCache.has(key)) return contextCache.get(key);
    const mod = await rawDataModules[`../data/${gameSource}.json`]();
    const rawData = mod?.recipes ? mod : mod?.default;
    if (!rawData?.recipes?.length) throw new Error(`原始数据加载失败: source=${gameSource}`);
    const ctx = createAnalysisContext(rawData, {stationStackLayers: layers});
    contextCache.set(key, ctx);
    return ctx;
}

function progress(id, stage, current, total) {
    self.postMessage({type: 'progress', id, stage, current, total});
}

self.onmessage = async (event) => {
    const {type, id, payload} = event.data || {};
    if (type !== 'analyze' && type !== 'optimize') return;
    try {
        progress(id, 'decode', 1, type === 'optimize' ? 5 : 3);
        const doc = decodeBlueprint(payload.blueprint, true);
        const options = payload.options || {};
        const ctx = await loadContext(payload.gameSource || 'Vanilla', options.stationStackLayers);

        if (type === 'analyze') {
            progress(id, 'analyze', 2, 3);
            const report = analyzeBlueprint(doc, ctx);
            progress(id, 'done', 3, 3);
            self.postMessage({type: 'done', id, result: report});
            return;
        }

        progress(id, 'analyze', 2, 5);
        const result = optimizeBlueprint(doc, ctx, {
            ...options,
            onProgress: (stage) => progress(id, stage, 3, 5),
        });
        progress(id, 'encode', 4, 5);
        progress(id, 'done', 5, 5);
        self.postMessage({type: 'done', id, result});
    } catch (err) {
        self.postMessage({
            type: 'error',
            id,
            code: err?.code || 'AN_E_WORKER',
            message: err?.message || String(err),
        });
    }
};
