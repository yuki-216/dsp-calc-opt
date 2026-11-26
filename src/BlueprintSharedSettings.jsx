import LevelTiles, {BELT_LEVEL_ITEMS, INSERTER_LEVEL_ITEMS} from './BlueprintLevelTiles';

/**
 * 蓝图共享参数：生成器与分析/优化器共用。
 *
 * 允许带级、允许分拣器、安全线三项同时驱动：
 *  - 生成器：所有设备按满速需求 / 安全线选最低允许等级；
 *  - 优化器：整排降级与末台定向降级都使用同一安全线。
 * 电力补塔仍留在优化面板；推荐纬度仍留在生成器密铺模块。
 */

export const DEFAULT_BLUEPRINT_SETTINGS = {
    beltLevels: [1, 2, 3],
    inserterLevels: [1, 2, 3, 4],
    safety: '0.85',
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
        <div className="border rounded mb-2 px-2 py-1" style={{background: 'var(--bs-tertiary-bg)'}}>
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
                <label className="d-inline-flex align-items-center gap-1 mb-0" title="容量要求 = 需求 / 安全线；生成器与优化器共用">
                    <span className="text-muted">安全线</span>
                    <input
                        type="number"
                        className="form-control form-control-sm"
                        style={{width: 72}}
                        min="0.5"
                        max="1"
                        step="0.01"
                        value={settings.safety}
                        disabled={disabled}
                        onChange={(event) => onChange?.({safety: event.target.value})}
                    />
                </label>
            </div>
        </div>
    );
}
