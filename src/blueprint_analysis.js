/**
 * 蓝图分析器主线程客户端（阶段 D）。
 *
 * 单飞行：新请求 terminate 旧 Worker 重建；requestId 守护过期结果。
 * Worker 懒创建；分析/优化都在 Worker 内完成，主线程只做状态与渲染。
 */

export class BlueprintAnalysisClient {
    constructor() {
        this.worker = null;
        this.seq = 0;
        this.pending = new Map();
    }

    _ensure() {
        if (this.worker) return;
        // new URL(...) 必须直接内嵌在 new Worker(...) 里（原因见 blueprint_generator.js）
        this.worker = new Worker(new URL('../workers/blueprintAnalysisWorker.js', import.meta.url), {type: 'module'});
        this.worker.onmessage = (event) => {
            const {type, id} = event.data || {};
            const entry = this.pending.get(id);
            if (!entry) return;
            if (type === 'progress') {
                entry.onProgress?.(event.data.stage, event.data.current, event.data.total);
            } else if (type === 'done') {
                this.pending.delete(id);
                entry.resolve(event.data.result);
            } else if (type === 'error') {
                this.pending.delete(id);
                entry.reject(Object.assign(new Error(event.data.message || '分析失败'), {code: event.data.code}));
            }
        };
        this.worker.onerror = (event) => {
            const error = Object.assign(new Error(event?.message || '分析 Worker 异常'), {code: 'AN_E_WORKER'});
            for (const [, entry] of this.pending) entry.reject(error);
            this.pending.clear();
            this.worker?.terminate();
            this.worker = null;
        };
    }

    /**
     * @param {'analyze'|'optimize'} type
     * @param {{blueprint: string, gameSource?: string, options?: Object}} payload
     * @param {Function} [onProgress]
     * @returns {Promise<Object>}
     */
    request(type, payload, onProgress) {
        this.cancel();
        this._ensure();
        this.seq += 1;
        const id = this.seq;
        return new Promise((resolve, reject) => {
            this.pending.set(id, {resolve, reject, onProgress});
            this.worker.postMessage({type, id, payload});
        });
    }

    analyze(payload, onProgress) {
        return this.request('analyze', payload, onProgress);
    }

    optimize(payload, onProgress) {
        return this.request('optimize', payload, onProgress);
    }

    cancel() {
        if (this.worker) {
            this.worker.terminate();
            this.worker = null;
        }
        for (const [, entry] of this.pending) {
            entry.reject(Object.assign(new Error('已取消'), {code: 'AN_E_CANCELLED'}));
        }
        this.pending.clear();
    }
}
