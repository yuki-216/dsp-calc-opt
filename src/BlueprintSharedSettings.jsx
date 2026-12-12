import {useState} from 'react';

/**
 * 蓝图分析参数：仅塔出带堆叠层数（分析/渲染专用）。
 *
 * `stationStackLayers` 是全图参数（集装科技上限）：仅塔设为「跟随科技」时生效，
 * 塔自身在蓝图里写死的输出堆叠层数优先、不受此参数影响；
 * 两者都是玩家侧状态、蓝图不保存。生成器写蓝图时仍按 4 层硬编码，不受此项影响。
 * 控件现位于预览画布左上角浮层（原在分析面板停靠栏），形态为下拉编辑框：
 * 聚焦/点击输入框弹出自绘菜单给出 1..4 快选，手输数值同样钳制到 1..4 后生效。
 * 不用原生 datalist：其候选样式与唤出方式不可控，容易被看成没有下拉框。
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
    const layers = settings.stationStackLayers ?? 4;
    const [open, setOpen] = useState(false);

    const apply = (raw) => {
        const parsed = parseInt(raw, 10);
        if (Number.isFinite(parsed)) onChange?.({stationStackLayers: Math.min(4, Math.max(1, parsed))});
    };

    return (
        <label
            className="d-inline-flex align-items-center gap-1 mb-0"
            style={{color: '#cfd8e3', height: 24, lineHeight: 1, cursor: disabled ? 'default' : 'pointer'}}
            title={'集装科技上限（1-4 层）：只对塔设为「跟随科技」的出带生效；塔自身写死的输出堆叠层数优先，不受此参数影响。生成蓝图时仍固定按 4 层写入。'}
            onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
            }}
        >
            <span>塔出带堆叠</span>
            <span style={{position: 'relative', display: 'inline-flex'}}>
                <input
                    type="text"
                    inputMode="numeric"
                    className="form-control form-control-sm"
                    style={{width: 34, height: 24, padding: '0 6px', fontSize: 12}}
                    value={layers}
                    disabled={disabled}
                    onChange={(event) => apply(event.target.value)}
                    onFocus={() => setOpen(true)}
                    onClick={() => setOpen(true)}
                    onKeyDown={(event) => {
                        if (event.key === 'Escape') setOpen(false);
                    }}
                    aria-label="塔出带堆叠层数"
                    aria-haspopup="listbox"
                    aria-expanded={open}
                />
                {open && !disabled && (
                    <span
                        role="listbox"
                        aria-label="塔出带堆叠层数选项"
                        style={{
                            position: 'absolute', top: 'calc(100% + 4px)', left: 0, zIndex: 20, minWidth: 48,
                            display: 'flex', flexDirection: 'column', padding: 2,
                            background: '#15202f', border: '1px solid rgba(63,79,102,0.85)', borderRadius: 6,
                            boxShadow: '0 6px 16px rgba(0,0,0,0.45)',
                        }}
                    >
                        {[1, 2, 3, 4].map((optionLayers) => (
                            <button
                                key={optionLayers}
                                type="button"
                                role="option"
                                aria-selected={optionLayers === layers}
                                onMouseDown={(event) => {
                                    event.preventDefault();
                                    apply(optionLayers);
                                    setOpen(false);
                                }}
                                style={{
                                    textAlign: 'left', padding: '4px 8px', fontSize: 12, lineHeight: 1.4,
                                    color: '#cfd8e3', border: 0, borderRadius: 4, cursor: 'pointer',
                                    background: optionLayers === layers ? 'rgba(93,180,231,0.28)' : 'transparent',
                                }}
                            >
                                {optionLayers}
                            </button>
                        ))}
                    </span>
                )}
            </span>
        </label>
    );
}
