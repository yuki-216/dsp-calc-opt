/**
 * 蓝图分析参数：仅塔出带堆叠层数（分析/渲染专用）。
 *
 * `stationStackLayers` 是全图参数：游戏里实际层数 = min(集装科技上限, 塔自身「输出堆叠」选项)，
 * 两者都是玩家侧状态、蓝图不保存。生成器写蓝图时仍按 4 层硬编码，不受此项影响。
 * 允许带级/允许分拣器/安全线只影响生成与优化，已移入优化面板（生成器恢复时在生成侧另行组合）。
 */

export const DEFAULT_BLUEPRINT_SETTINGS = {
    beltLevels: [1, 2, 3],
    inserterLevels: [1, 2, 3, 4],
    safety: '0.95',
    stationStackLayers: 4,
};

export default function BlueprintSharedSettings({value, onChange, disabled = false}) {
    const settings = value || DEFAULT_BLUEPRINT_SETTINGS;

    return (
        <div className="mb-2">
            <div className="d-flex flex-wrap align-items-center gap-3 ssmall">
                <span className="fw-bold">蓝图参数</span>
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
