/**
 * 蓝图生成器主线程客户端（M2）：Worker 生命周期 + 请求竞态护栏。
 *
 * - 单飞行设计：新请求 terminate 掉旧 Worker 重建（生成不可中断计算，docs/蓝图生成与布局.md §1 采纳
 *   terminate 取消）；planId 指纹比对防止过期结果回填状态。
 * - Worker 懒创建：只在首次生成时启动，避免拖慢页面首屏。
 */

/** 请求指纹：payload 变化 → 旧结果作废 */
export function blueprintPlanFingerprint(payload) {
    const keys = ['gameSource', 'needs', 'schemeData', 'settings', 'tier',
        'beltLevels', 'inserterLevels', 'safety', 'beltLv', 'inserterLv', 'name'];
    const seed = keys.map(k => JSON.stringify(payload[k] ?? null)).join('|');
    let hash = 5381;
    for (let i = 0; i < seed.length; i += 1) {
        hash = ((hash << 5) + hash + seed.charCodeAt(i)) | 0;
    }
    return `${hash}`;
}

export class BlueprintGeneratorClient {
    constructor() {
        this.worker = null;
        this.seq = 0;
        this.pending = new Map(); // id → {resolve, reject, onProgress}
    }

    _ensure() {
        if (this.worker) return;
        // new URL(...) 必须直接内嵌在 new Worker(...) 里：赋给变量后 Vite 不会按
        // Worker 打包，而会把源文件当静态资源内联成 data: URL（内含未解析 import，
        // 在 Toy 等沙箱/严格 CSP 环境构造即失败）。
        this.worker = new Worker(new URL('../workers/blueprintWorker.js', import.meta.url), {type: 'module'});
        this.worker.onmessage = (event) => {
            const {type, id} = event.data || {};
            const entry = this.pending.get(id);
            if (!entry) return; // 过期结果（已被 terminate/替换）直接丢弃
            if (type === 'progress') {
                entry.onProgress?.(event.data.stage, event.data.current, event.data.total);
            } else if (type === 'done') {
                this.pending.delete(id);
                entry.resolve(event.data.result);
            } else if (type === 'error') {
                this.pending.delete(id);
                entry.reject(Object.assign(new Error(event.data.message || '生成失败'), {code: event.data.code}));
            }
        };
        this.worker.onerror = (event) => {
            // Worker 级失败（脚本加载失败等）：拒绝全部在途请求并销毁实例
            const error = Object.assign(new Error(event?.message || '生成 Worker 异常'), {code: 'GEN_E_WORKER'});
            for (const [, entry] of this.pending) entry.reject(error);
            this.pending.clear();
            this.worker?.terminate();
            this.worker = null;
        };
    }

    /**
     * 发起生成。同一时刻仅保留最新请求：调用即取消旧请求。
     * @param {Object} payload generateBlueprint 入参（gameData/rawData 除外，由 Worker 组装）
     * @param {Function} [onProgress] (stage, current, total)
     * @returns {Promise<object>} generateBlueprint 的 ok 结果；失败 reject（err.code）
     */
    generate(payload, onProgress) {
        this.cancel();
        this._ensure();
        this.seq += 1;
        const id = this.seq;
        return new Promise((resolve, reject) => {
            this.pending.set(id, {resolve, reject, onProgress});
            this.worker.postMessage({type: 'generate', id, payload});
        });
    }

    /** 取消在途请求（terminate 重建，下次 generate 懒重启） */
    cancel() {
        if (this.worker) {
            this.worker.terminate();
            this.worker = null;
        }
        for (const [, entry] of this.pending) {
            entry.reject(Object.assign(new Error('已取消'), {code: 'GEN_E_CANCELLED'}));
        }
        this.pending.clear();
    }
}
