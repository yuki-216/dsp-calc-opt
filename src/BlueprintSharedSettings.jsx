import LevelTiles, {BELT_LEVEL_ITEMS, INSERTER_LEVEL_ITEMS} from './BlueprintLevelTiles';

/**
 * 蓝图共享参数：生成器与分析/优化器共用。
 *
 * 允许带级、允许分拣器、安全线三项同时驱动：
 *  - 生成器：所有设备按满速需求 / 安全线选最低允许等级；
 *  - 优化器：整排降级与末台定向降级都使用同一安全线。
 *
 * `stationStackLayers` 是**分析/渲染专用**的全图参数（塔出带堆叠层数）：
 * 游戏里实际层数 = min(集装科技上限, 塔自身「输出堆叠」选项)，两者都是玩家侧
 * 状态、蓝图不保存。生成器写蓝图时仍按 4 层硬编码，不受此项影响。
 */

export const DEFAULT_BLUEPRINT_SETTINGS = {
    beltLevels: [1, 2, 3],
    inserterLevels: [1, 2, 3, 4],
    safety: '0.95',
    stationStackLayers: 4,
};

export default function BlueprintSharedSettings({value, onChange, disabled = false}) {
    const settings = value || DEFAULT_BLUEPRINT_SETTINGS;
    const toggleLevel = (key, level) => {
        const current = settings[key] || [];
        const next = current.includes(level)
            ? current.filter((entry) => entry !== level)
            : [...current, level].sort((a, b) => a - b);
        onChange?.({[key]: next});
    };

    return (
        <div className="mb-2">
            <div className="d-flex flex-wrap align-items-center gap-3 ssmall">
                <span className="fw-bold">蓝图参数</span>
                <span className="d-inline-flex align-items-center gap-1">
                    <span className="text-muted">允许带级</span>
                    <LevelTiles
                        items={BELT_LEVEL_ITEMS}
                        selected={settings.beltLevels}
                        onToggle={(level) => toggleLevel('beltLevels', level)}
                    />
                </span>
                <span className="d-inline-flex align-items-center gap-1">
                    <span className="text-muted">允许分拣器</span>
                    <LevelTiles
                        items={INSERTER_LEVEL_ITEMS}
                        selected={settings.inserterLevels}
                        onToggle={(level) => toggleLevel('inserterLevels', level)}
                    />
                </span>
                <label
                    className="d-inline-flex align-items-center gap-1 mb-0"
                    title={'物流塔出带的堆叠层数（分析/渲染口径）。游戏里实际层数 = min(集装科技上限, 塔「输出堆叠」选项)；生成蓝图时仍固定按 4 层写入。'}
                >
                    <span className="text-muted">塔出带堆叠</span>
                    <input
                        type="number"
                        className="form-control form-control-sm"
                        style={{width: 64}}
                        min={1}
                        max={4}
                        step={1}
                        value={settings.stationStackLayers ?? 4}
                        disabled={disabled}
                        onChange={(event) => {
                            const parsed = parseInt(event.target.value, 10);
                            if (Number.isFinite(parsed)) onChange?.({stationStackLayers: Math.min(4, Math.max(1, parsed))});
                        }}
                        aria-label="塔出带堆叠层数"
                    />
                </label>
            </div>
        </div>
    );
}
