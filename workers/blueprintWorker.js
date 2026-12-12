/**
 * 蓝图生成 Worker（M2）：重算 + 布局 + 编码全部离主线程（docs/蓝图生成与布局.md §1）。
 *
 * 协议：
 *   主线程 → {type:'generate', id, payload:{gameSource, needs, schemeData, settings, tier,
 *              beltLevels, inserterLevels, density, name}}（旧 beltLv/inserterLv 兼容）
 *   Worker → {type:'progress', id, stage, current, total}
 *          | {type:'done', id, result}          // result = generateBlueprint 的 ok 结果
 *          | {type:'error', id, code, message}
 *
 * 取消：主线程直接 terminate()（v1 足够，docs/蓝图生成与布局.md §1）；竞态由主线程 requestId 守护。
 */

import {get_game_data} from '../src/game_data.js';
import {generateBlueprint} from '../src/engine/blueprint/layout/generate.js';

// 原始数据（游戏 ID / 设备 itemId 映射来源）：按数据源懒加载
const rawDataModules = import.meta.glob('../data/*.json', {import: 'default'});

self.onmessage = async (event) => {
    const {type, id, payload} = event.data || {};
    if (type !== 'generate') return;
    try {
        const gameData = get_game_data(payload.gameSource);
        // 懒 glob 的值是加载函数；dev 下 JSON 模块可能返回 namespace 而非解包 default
        const mod = await rawDataModules[`../data/${payload.gameSource}.json`]();
        const rawData = mod?.recipes ? mod : mod?.default;
        if (!rawData?.recipes?.length) {
            throw new Error(`原始数据加载失败: source=${payload.gameSource}`);
        }
        const result = await generateBlueprint({
            gameData,
            schemeData: payload.schemeData,
            settings: payload.settings,
            needs: payload.needs,
            sprayCosts: payload.sprayCosts ?? null,
            rawData: rawData || {items: [], recipes: []},
            tier: payload.tier,
            beltLevels: payload.beltLevels,
            inserterLevels: payload.inserterLevels,
            safety: payload.safety,
            // 旧字段兼容：调用方仍传 beltLv/inserterLv 时由 generateBlueprint 展开
            beltLv: payload.beltLv,
            inserterLv: payload.inserterLv,
            density: payload.density ?? {},
            name: payload.name,
            onProgress: (stage, current, total) => {
                self.postMessage({type: 'progress', id, stage, current, total});
            },
        });
        if (result.ok) {
            self.postMessage({type: 'done', id, result});
        } else {
            self.postMessage({type: 'error', id, code: result.code, message: result.message});
        }
    } catch (err) {
        self.postMessage({type: 'error', id, code: err?.code || 'GEN_E_FAIL', message: err?.message || String(err)});
    }
};
