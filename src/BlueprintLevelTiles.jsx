import {ItemIcon} from './ui_components';

/**
 * 等级图标磁贴（分析与生成面板共用）。
 *
 * selected 是等级数组：多选由调用方在 onToggle 里切换；单选传 [value] 并在
 * onToggle 里直接替换即可。样式与设置页的增产等级磁贴一致。
 */

export const BELT_LEVEL_ITEMS = [
    {level: 1, item: '传送带', label: 'Mk.I', hint: '360/min'},
    {level: 2, item: '高速传送带', label: 'Mk.II', hint: '720/min'},
    {level: 3, item: '极速传送带', label: 'Mk.III', hint: '1800/min'},
];

export const INSERTER_LEVEL_ITEMS = [
    {level: 1, item: '分拣器', label: '黄'},
    {level: 2, item: '高速分拣器', label: '绿'},
    {level: 3, item: '极速分拣器', label: '蓝'},
    {level: 4, item: '集装分拣器', label: '白'},
];

export default function LevelTiles({items, selected, onToggle}) {
    return (
        <div className="d-flex" style={{gap: '2px'}}>
            {items.map(({level, item, label, hint}) => {
                const isSelected = selected.includes(level);
                const title = `${item} ${label}${hint ? `（${hint}）` : ''} · ${isSelected ? '已选' : '未选'}`;
                return (
                    <div
                        key={level}
                        className={`py-1 px-1 d-flex align-items-center cursor-pointer small border rounded
                            ${isSelected ? 'bg-selected' : 'bg-unselected'}`}
                        onClick={() => onToggle(level)}
                        title={title}
                    >
                        <ItemIcon item={item} size={30} tooltip={false}/>
                    </div>
                );
            })}
        </div>
    );
}
