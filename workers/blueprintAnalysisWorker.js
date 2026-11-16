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

async function loadContext(gameSource) {
    if (contextCache.has(gameSource)) return contextCache.get(gameSource);
    const mod = await rawDataModules[`../data/${gameSource}.json`]();
    const rawData = mod?.recipes ? mod : mod?.default;
    if (!rawData?.recipes?.length) throw new Error(`原始数据加载失败: source=${gameSource}`);
    const ctx = createAnalysisContext(rawData);
    contextCache.set(gameSource, ctx);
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
        const ctx = await loadContext(payload.gameSource || 'Vanilla');

        if (type === 'analyze') {
            progress(id, 'analyze', 2, 3);
            const report = analyzeBlueprint(doc, ctx);
            progress(id, 'done', 3, 3);
            self.postMessage({type: 'done', id, result: report});
            return;
        }

        progress(id, 'analyze', 2, 5);
        const options = payload.options || {};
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
