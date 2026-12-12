import {createContext, useEffect, useState, useMemo, useCallback, useRef} from 'react';
import {GameInfo, GlobalState} from './game_data';
import {get_game_data, GAME_DATA_SOURCES, init_scheme_data} from "./game_data.js";
import {useSetState} from "ahooks";
import {CoreEngine} from './engine/index.js';
import './engine/debug.js'; // 仅副作用:初始化 __DEBUG 全局开关
import {persistGet, persistSet} from './sandbox.js';
import {migrate_scheme_layout, default_pro_level, normalize_pro_layout} from './pro-layout.js';
import {LAUNCH_ITEMS, expandLaunchNeeds, launchPowerSummary} from './launch-rate';
import {RESEARCH_UPLOAD_ITEMS, expandResearchNeeds, researchPowerSummary} from './research-rate';

/** set_game_name_and_data(game_name, game_data) */
export const GameInfoSetterContext = createContext(null);
export const SchemeDataSetterContext = createContext(null);
/** set_settings({prop: value}) */
export const SettingsSetterContext = createContext(null);
export const GlobalStateContext = createContext(null);
export const SettingsContext = createContext(null);
export const GameInfoContext = createContext(null);
export const EngineGraphDataContext = createContext(null);
export const EngineCalculateContext = createContext(null);
export const CalculationErrorContext = createContext(null);
/** LP 求解失败弹窗消息(非 null 时显示),关闭用 CalculationFailureDismissContext */
export const CalculationFailureContext = createContext(null);
export const CalculationFailureDismissContext = createContext(null);
export const FuelContext = createContext(null);
export const FuelSetterContext = createContext(null);

const DEFAULT_SETTINGS = {
    // 3 接口:核心计算轨道采集器的"单采集器实际产量"(净产出,单位 /min)
    mining_speed_hydrogen: 234.26,
    mining_speed_deuterium: 43.79,
    mining_speed_gas_hydrate: 76.11,
    // 轨道采集器:采集速度(科技%,默认100%,10%步进)与 3 类气态行星默认参数(独立维度,各2速率)
    gas_collect_speed: 1.0,
    gas_planet_types: {
        冰巨: {氢: 0.3281, 可燃冰: 0.6902},
        气巨: {氢: 0.9151, 重氢: 0.0443},
        高产气巨: {氢: 0.8502, 重氢: 0.1616},
    },

    // 挖矿简化:单位采集耗电滑块(0%=采矿机 2.333, 100%=大型采矿机 9.19 kW/个);
    // 采集速度(科技,%)与轨道采集器面板共享 gas_collect_speed
    mining_power_slider: 0,
    // 分馏塔带速(每秒过带数) = 带速/min ÷ 60;默认 7200/min = 极速带×4 堆叠
    fractionating_speed: 120,

    is_time_unit_minute: true,
    fixed_num: 2,
    stack_research_lab: 15,
    proliferate_itself: true,
    proliferate_no_accelerate: false,
    proliferate_allowed_levels: [3],  // 默认仅允许 Mk.III；1=MK1, 2=MK2, 3=MK3
    proliferate_flexible_levels: false,  // 自动优化时是否允许各级增产剂自由选择(≤最高等级)，不受优化增产等级限制
    pro_layout: 'level', // 「无」选项位置: 'level'=增产剂列(当前), 'mode'=增产模式列(原布局)
    rare_ore_practicality: true,  // 珍稀矿实用性修正（刺笋结晶/金伯利矿石/分形硅石按可替代普通矿折算稀缺度）
    exclude_miner_power: false,  // 不计挖矿电力（原矿采集设备耗电不计入总电力）

    mineralize_list: [],
    ore_quantities: {}, // {矿名: 可用量}，用于最大瓶颈法优化
    ore_quantity_star_num: 64,
    ore_quantity_mode: 'amount', // 'amount' | 'point'
    factory_optimize_mode: 'compact', // 整数优化方向(仅中间等级设备): 'compact'(紧凑/向下取整) | 'economy'(省料/向上取整);最低级固定紧凑、最高级固定省料
};
export const DefaultSettingsContext = createContext(DEFAULT_SETTINGS);

// 基于整个视口宽度(window.innerWidth):full≥1440 | compact 1350-1439 | semi 1150-1349(设备等级列下拉) | mid 1024-1149(增产等级列下拉) | slender 900-1023(整数建议悬浮+右列收纳) | narrow<820
function get_compact_mode(width) {
    if (width >= 1440) return "full";
    if (width >= 1350) return "compact";
    if (width >= 1150) return "semi";   // 设备等级列改下拉
    if (width >= 1024) return "mid";    // 增产等级列改下拉
    if (width >= 820) return "slender"; // 右列收纳(820-1023)
    return "narrow";                    // <820:整数建议列简化 + 顶部三图标简化
}

export const CompactModeContext = createContext("full");

export function safe_parse_json(str) {
    try {
        return JSON.parse(str);
    } catch {
        return null;
    }
}

/** 读取上次选择的数据源(localStorage game_source),非法/缺失时回退原版 */
function getInitialSourceName() {
    try {
        const saved = persistGet('game_source');
        if (saved && GAME_DATA_SOURCES[saved]) return saved;
    } catch { /* localStorage 不可用时默认原版 */ }
    return 'Vanilla';
}

export function ContextProvider({children}) {
    const [initialGameData] = useState(() => get_game_data(getInitialSourceName()));
    const [game_info, set_game_info] = useState(() => new GameInfo(initialGameData));
    const [scheme_data, set_scheme_data] = useState(() => {
        const game_name = initialGameData.game_name;
        const all = safe_parse_json(persistGet("auto_scheme")) || {};
        const saved = all[game_name];
        if (saved && saved.scheme_for_recipe &&
            saved.scheme_for_recipe.length === initialGameData.recipe_data.length) {
            // 兼容旧数据：将增产点数转换为增产剂等级
            for (const recipe of saved.scheme_for_recipe) {
                if (recipe['增产点数'] !== undefined && recipe['增产剂等级'] === undefined) {
                    recipe['增产剂等级'] = recipe['增产点数'];
                    delete recipe['增产点数'];
                }
            }
            // 清理遗留死数据：cost_weight 从未被引擎/优化器读取，仅占位
            delete saved.cost_weight;
            return saved;
        }
        return init_scheme_data(initialGameData);
    });
    const [settings, set_settings] = useSetState(() => {
        const saved = safe_parse_json(persistGet("auto_settings"));
        let merged = saved ? {...DEFAULT_SETTINGS, ...saved} : {...DEFAULT_SETTINGS};
        // 移除不在 DEFAULT_SETTINGS 中的旧字段（如 blue_buff）
        for (const key of Object.keys(merged)) {
            if (!(key in DEFAULT_SETTINGS)) {
                delete merged[key];
            }
        }
        // 速率单位固定按分钟(is_time_unit_minute 变常量):删除设置控件后仍强制 true,
        // 防止用户旧存档中的 is_time_unit_minute:false 经 auto_settings 合并复活。
        merged.is_time_unit_minute = true;
        // 优化增产等级已改为单选：旧存档/导入的多选值收敛到最高等级。
        if (!Array.isArray(merged.proliferate_allowed_levels) || merged.proliferate_allowed_levels.length === 0) {
            merged.proliferate_allowed_levels = [3];
        } else if (merged.proliferate_allowed_levels.length > 1) {
            merged.proliferate_allowed_levels = [Math.max(...merged.proliferate_allowed_levels)];
        }
        return merged;
    });
    const [compact_mode, set_compact_mode] = useState(() => get_compact_mode(window.innerWidth));

    useEffect(() => {
        // 监听必须与 get_compact_mode 的断点一一对应,否则边界移动不会被及时触发
        const mql_full = window.matchMedia("(min-width: 1440px)");
        const mql_compact = window.matchMedia("(min-width: 1350px)");
        const mql_semi = window.matchMedia("(min-width: 1150px)");
        const mql_mid = window.matchMedia("(min-width: 1024px)");
        const mql_slender = window.matchMedia("(min-width: 820px)");

        function on_resize() {
            set_compact_mode(get_compact_mode(window.innerWidth));
        }

        mql_full.addEventListener("change", on_resize);
        mql_compact.addEventListener("change", on_resize);
        mql_semi.addEventListener("change", on_resize);
        mql_mid.addEventListener("change", on_resize);
        mql_slender.addEventListener("change", on_resize);
        return () => {
            mql_full.removeEventListener("change", on_resize);
            mql_compact.removeEventListener("change", on_resize);
            mql_semi.removeEventListener("change", on_resize);
            mql_mid.removeEventListener("change", on_resize);
            mql_slender.removeEventListener("change", on_resize);
        };
    }, []);

    // Auto-save scheme_data(沙盒子窗口写 sessionStorage,不覆盖父窗口)
    const game_name = game_info.game_data.game_name;
    useEffect(() => {
        let all = safe_parse_json(persistGet("auto_scheme")) || {};
        all[game_name] = scheme_data;
        persistSet("auto_scheme", JSON.stringify(all));
    }, [scheme_data, game_name]);

    // Auto-save settings
    useEffect(() => {
        persistSet("auto_settings", JSON.stringify(settings));
    }, [settings]);

    // 增产剂「无」布局归一化：设置切换、配置导入或换数据源后，
    // 把方案迁移到当前布局的表示方式（migrate 无变化时返回原对象，不会触发循环）。
    useEffect(() => {
        const target = normalize_pro_layout(settings.pro_layout);
        const defaultLevel = default_pro_level(game_info.game_data.proliferator_data);
        set_scheme_data(prev => migrate_scheme_layout(
            prev, game_info.game_data.recipe_data, target, defaultLevel
        ));
    }, [scheme_data, settings.pro_layout, game_info, set_scheme_data]);

    const global_state = useMemo(() => {
        return new GlobalState(game_info, scheme_data, settings);
    }, [game_info, scheme_data, settings]);

    // 主引擎（CoreEngine）
    const engine = useMemo(() => {
        return new CoreEngine(game_info.game_data, scheme_data, settings, global_state.sprayCosts);
    }, [game_info, scheme_data, settings, global_state.sprayCosts]);

    const [engineGraphData, setEngineGraphData] = useState(null);
    const [calculationError, setCalculationError] = useState(null);
    const [calcFailure, setCalcFailure] = useState(null);  // LP 求解失败弹窗消息(非 null 显示)
    const lastGoodSchemeRef = useRef(null);  // 上次成功计算的方案快照(失败回退用)

    // 主引擎计算函数（Task 4 后 calculate 为 async，此处改为异步等待）
    const engineCalculate = useMemo(() => {
        return async function(needs_dict) {
            // needs_dict 格式: {物品名: 数量}；发射伪项并入对应弹射物需求（expandLaunchNeeds）
            const researchRecipeIndexForExpand = game_info?.game_data?.recipe_data?.findIndex(r => r.isResearchUpload) ?? -1;
            const researchSprayLevelForExpand = researchRecipeIndexForExpand >= 0 ? (scheme_data?.scheme_for_recipe?.[researchRecipeIndexForExpand]?.['增产剂等级'] || 0) : 0;
            const mergedNeeds = expandResearchNeeds(expandLaunchNeeds(needs_dict, new Set(Object.keys(settings?.mineralize_list || {}))), new Set(Object.keys(settings?.mineralize_list || {})), researchSprayLevelForExpand);
            const needsArray = Object.entries(mergedNeeds)
                .filter(([, count]) => Number(count) !== 0)
                .map(([id, count]) => ({
                    id,
                    name: id,
                    count
                }));
            // 有效需求为空（删空数字到 0 等奇点状态）时不进 LP：清错误并返回空结果
            if (needsArray.length === 0) {
                setTimeout(() => setCalculationError(null), 0);
                return null;
            }
            try {
                const result = await engine.calculate(
                    needsArray,
                    game_info.game_data.recipe_data,
                    new Set(),
                    false
                );
                // 发射耗电：LP 图不含发射设备，按利用率事后叠加到总耗电/需求电力与建筑统计
                {
                    const mineralized = new Set(Object.keys(settings?.mineralize_list || {}));
                    const rates = {};
                    const sprayLevels = {};
                    for (const launchName of Object.keys(LAUNCH_ITEMS)) {
                        const rate = Number(needs_dict?.[launchName]) || 0;
                        if (!(rate > 0) || mineralized.has(launchName)) continue;
                        rates[launchName] = rate;
                        const bulletName = LAUNCH_ITEMS[launchName].bulletName;
                        const recipeId = game_info?.item_data?.[bulletName]?.[scheme_data?.item_recipe_choices?.[bulletName]];
                        sprayLevels[launchName] = recipeId !== undefined
                            ? (scheme_data?.scheme_for_recipe?.[recipeId]?.['增产剂等级'] || 0)
                            : 0;
                    }
                    const launchPower = launchPowerSummary(rates, sprayLevels);
                    if (launchPower.totalMW > 0) {
                        result.totalEnergyCost = (result.totalEnergyCost || 0) + launchPower.totalMW;
                        result.energyCost = result.totalEnergyCost;
                        result.totalPowerDemand = (result.totalPowerDemand || 0) + launchPower.totalMW;
                        result.buildingList = result.buildingList || {};
                        for (const [deviceName, count] of Object.entries(launchPower.counts)) {
                            result.buildingList[deviceName] = (result.buildingList[deviceName] || 0) + count;
                        }
                    }
                }
                // 研究上传耗电：LP 图不含研究站，按同步速率（最大单色）与研究行方案（增产剂等级/实验室等级）事后叠加
                {
                    const mineralizedUploads = new Set(Object.keys(settings?.mineralize_list || {}));
                    const sugarRates = {};
                    for (const [uploadName, spec] of Object.entries(RESEARCH_UPLOAD_ITEMS)) {
                        const rate = Number(needs_dict?.[uploadName]) || 0;
                        if (!(rate > 0) || mineralizedUploads.has(uploadName)) continue;
                        sugarRates[spec.matrixName] = rate;
                    }
                    const researchRecipeIndex = game_info?.game_data?.recipe_data?.findIndex(r => r.isResearchUpload) ?? -1;
                    const researchScheme = researchRecipeIndex >= 0 ? scheme_data?.scheme_for_recipe?.[researchRecipeIndex] : null;
                    const researchPower = researchPowerSummary(sugarRates, researchScheme?.['增产剂等级'] || 0, researchScheme?.['建筑'] || 0);
                    if (researchPower.totalMW > 0) {
                        result.totalEnergyCost = (result.totalEnergyCost || 0) + researchPower.totalMW;
                        result.energyCost = result.totalEnergyCost;
                        result.totalPowerDemand = (result.totalPowerDemand || 0) + researchPower.totalMW;
                        const labGroup = researchRecipeIndex >= 0 ? game_info.game_data.factory_data[game_info.game_data.recipe_data[researchRecipeIndex]['设施']] : null;
                        const labName = labGroup?.[researchScheme?.['建筑'] || 0]?.['名称'] || '矩阵研究站';
                        result.buildingList = result.buildingList || {};
                        result.buildingList[labName] = (result.buildingList[labName] || 0) + researchPower.labs;
                    }
                }
                // 记录本次成功的方案快照(下次求解失败时回退用)
                lastGoodSchemeRef.current = structuredClone(scheme_data);
                // 使用 setTimeout 延迟更新状态，避免在渲染过程中触发状态更新
                setTimeout(() => setCalculationError(null), 0);
                if (engine.graph && engine.edges) {
                    const graphData = {
                        edges: engine.edges,
                        graph: engine.graph,
                        proliferatorEdgeKeys: engine.proliferatorEdgeKeys || new Set()
                        // 注意:sccs 字段移除——依赖图页浅层化后不再消费(Task 7)
                    };
                    setTimeout(() => setEngineGraphData(graphData), 0);
                }
                return result;
            } catch (e) {
                setTimeout(() => setCalculationError(e.message), 0);
                // LP 求解失败:弹窗提示 + 回退到上次成功的配方选择,避免卡在计算失败。
                // 仅当方案与快照确有差异时回写：同值回写会制造新引用→重算→再失败的死循环。
                setCalcFailure(e.message);
                if (lastGoodSchemeRef.current
                    && JSON.stringify(lastGoodSchemeRef.current) !== JSON.stringify(scheme_data)) {
                    set_scheme_data(structuredClone(lastGoodSchemeRef.current));
                }
                return null;
            }
        };
    }, [engine, game_info, scheme_data, settings]);

    // 燃料选择状态（从 scheme_data 中读取）
    const selected_fuel = scheme_data.selected_fuel || "无";

    // 燃料选择 setter
    const set_selected_fuel = useCallback((fuelName) => {
        set_scheme_data(prev => {
            // 确保 prev 是对象且 selected_fuel 字段被正确更新
            if (!prev || typeof prev !== 'object') return prev;
            if (prev.selected_fuel === fuelName) return prev; // 值未变，跳过更新
            return {...prev, selected_fuel: fuelName};
        });
    }, [set_scheme_data]);

    /** 切换数据源(或初始化):重建 GameInfo + 恢复/初始化该源方案 + 持久化选择 + 清空源相关设置 */
    const set_game_data = useCallback((game_data) => {
        set_game_info(new GameInfo(game_data));
        const all = safe_parse_json(persistGet("auto_scheme")) || {};
        const saved = all[game_data.game_name];
        set_scheme_data(saved && saved.scheme_for_recipe &&
            saved.scheme_for_recipe.length === game_data.recipe_data.length
            ? saved
            : init_scheme_data(game_data));
        persistSet('game_source', game_data.game_name);
        // 数据源相关设置(矿物可用量/原矿化列表)基于原版矿名,切换后清空避免错配;
        // 增产剂等级过滤为当前数据源存在的等级(如创世之书仅"增产剂",移除 Mk.I/Mk.II)
        const validLevels = game_data.proliferator_data
            .map((d, i) => (d?.增产剂 ? i : -1))
            .filter(i => i > 0);
        set_settings(prev => {
            const filtered = (prev.proliferate_allowed_levels || [3]).filter(l => validLevels.includes(l));
            return {
                ...prev,
                proliferate_allowed_levels: [filtered.length ? Math.max(...filtered) : Math.max(...validLevels, 3)],
                ore_quantities: {},
                mineralize_list: [],
            };
        });
    }, [set_settings]);

    return <CompactModeContext.Provider value={compact_mode}>
        <GameInfoContext.Provider value={game_info}>
            <GlobalStateContext.Provider value={global_state}>
                <EngineCalculateContext.Provider value={engineCalculate}>
                    <CalculationErrorContext.Provider value={calculationError}>
                        <CalculationFailureContext.Provider value={calcFailure}>
                        <CalculationFailureDismissContext.Provider value={() => setCalcFailure(null)}>
                        <EngineGraphDataContext.Provider value={engineGraphData}>
                            <GameInfoSetterContext.Provider value={set_game_data}>
                                <SchemeDataSetterContext.Provider value={set_scheme_data}>
                                    <SettingsSetterContext.Provider value={set_settings}>
                                        <SettingsContext.Provider value={settings}>
                                            <FuelContext.Provider value={selected_fuel}>
                                                <FuelSetterContext.Provider value={set_selected_fuel}>
                                                    {children}
                                                </FuelSetterContext.Provider>
                                            </FuelContext.Provider>
                                        </SettingsContext.Provider>
                                    </SettingsSetterContext.Provider>
                                </SchemeDataSetterContext.Provider>
                            </GameInfoSetterContext.Provider>
                        </EngineGraphDataContext.Provider>
                        </CalculationFailureDismissContext.Provider>
                        </CalculationFailureContext.Provider>
                    </CalculationErrorContext.Provider>
                </EngineCalculateContext.Provider>
            </GlobalStateContext.Provider>
        </GameInfoContext.Provider>
    </CompactModeContext.Provider>
}
