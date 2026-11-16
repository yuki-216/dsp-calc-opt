/**
 * 测试辅助:共享 vite SSR 实例加载 game_data.js
 * game_data.js 顶层使用 import.meta.glob(vite 专属),纯 node 无法直接 import;
 * 通过 vite ssrLoadModule 在 node:test 中加载,全测试进程共享一个 server 实例。
 */
import { createServer } from 'vite';

/**
 * 测试用 vite 实例跳过了项目 vite.config.js,虚拟模块 virtual:pwa-register/react
 * 因此不存在;给一个最小桩,让引用它的 ui_components.jsx(被蓝图面板等组件依赖)
 * 也能在测试里被 ssrLoadModule 加载。
 */
function pwaRegisterStubPlugin() {
    const stub = [
        'export function useRegisterSW() {',
        '  return {',
        '    offlineReady: [false, () => {}],',
        '    needRefresh: [false, () => {}],',
        '    updateServiceWorker: (_reloadPage) => {},',
        '  };',
        '}',
        'export function registerSW() { return () => {}; }',
    ].join('\n');
    return {
        name: 'pwa-register-stub',
        resolveId(id) {
            if (id === 'virtual:pwa-register/react') return '\0virtual:pwa-register/react';
            return null;
        },
        load(id) {
            if (id === '\0virtual:pwa-register/react') return stub;
            return null;
        },
    };
}

let serverPromise = null;

export function getViteServer() {
    if (!serverPromise) {
        serverPromise = (async () => {
            // configFile:false 跳过项目根 vite.config.js
            // (其插件会为全部游戏图标生成精灵图,测试进程不需要也不该触发);
            // .jsx 转换与 import.meta.glob 是 Vite 内建能力,无需项目配置。
            const s = await createServer({
                configFile: false,
                server: {middlewareMode: true},
                watch: null,
                logLevel: 'error',
                plugins: [pwaRegisterStubPlugin()],
            });
            return s;
        })();
    }
    return serverPromise;
}

/** 测试结束后调用:释放 vite 实例持有的句柄,让 node --test 正常退出。 */
export async function closeViteServer() {
    if (!serverPromise) return;
    const s = await serverPromise.catch(() => null);
    serverPromise = null;
    if (s) await s.close();
}
