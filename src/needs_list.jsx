import {useContext, useRef, useState} from 'react';
import {FaTrash, FaPlusCircle, FaGem, FaIndustry} from 'react-icons/fa';
import {CompactModeContext, GlobalStateContext} from './contexts';
import {ItemIcon} from './ui_components';
import {ItemSelect} from './item_select';

function NeedItem({item, count, set_needs_list}) {
    const [editing, setEditing] = useState(null);

    function edit_count(e) {
        let str = e.target.value;
        setEditing(str);
        // 删空数字是编辑中间态：不提交（Number('')===0 会把需求清零并触发无需求计算奇点）；
        // 失焦时 editing 置空回退显示原 count，本次编辑作废
        if (str.trim() === '') return;
        let val = Number(str);
        if (!isNaN(val)) {
            set_needs_list(prev => ({...prev, [item]: val}));
        }
    }

    function blur_count() {
        setEditing(null);
    }

    function remove() {
        set_needs_list(prev => {
            const new_list = {...prev};
            delete new_list[item];
            return new_list;
        });
    }

    return <div className="d-inline-flex align-items-center">
        <ItemIcon item={item}/>
        <span className="ms-1 me-2">x</span>
        <div className="input-group input-group-sm w-fit d-inline-flex">
            <input type="text" className={`form-control form-control-sm ${count < 0 ? 'text-supply' : ''} needs-count-input`} style={{width: '4.5em', flex: '0 0 auto'}}
                   title="负数需求表示外部供给"
                   value={editing !== null ? editing : count}
                   onChange={edit_count} onBlur={blur_count}/>
            <button className="btn btn-outline-danger" onClick={remove} title="移除该需求">
                <FaTrash/>
            </button>
        </div>
    </div>;
}

export function NeedsList({needs_list, set_needs_list, set_show_ore_popup, set_show_building_popup}) {
    const global_state = useContext(GlobalStateContext);
    const compact_mode = useContext(CompactModeContext);
    const count_ref = useRef(60);
    let item_data = global_state.item_data;
    let needs_doms = Object.entries(needs_list).map(([item, count]) => {
        return <NeedItem key={item} item={item} count={count} needs_list={needs_list} set_needs_list={set_needs_list}/>;
    });

    function add_need(item) {
        if (!(item in item_data)) {
            alert("请输入或选择正确的物品名字！");
            return;
        }
        let count = Number(count_ref.current.value);
        set_needs_list(prev => ({...prev, [item]: (prev[item] || 0) + count}));
    }

    const is_min = global_state.settings.is_time_unit_minute;

    return <>
        <div className="mt-3 d-flex align-items-center row-gap-1 flex-wrap gap-2">
            <span className="field-title">添加</span>
            <div className="input-group input-group-sm w-fit d-inline-flex">
                {/* 5 位数字宽：input-group 里 form-control 默认会 flex 拉伸，须显式定宽不伸缩 */}
                <input type="text" className="form-control form-control-sm" style={{width: '4.5em', flex: '0 0 auto'}} ref={count_ref} defaultValue={60}
                       title="每分钟 / 每秒需求数量"/>
                <span className="input-group-text">/{is_min ? "min" : "sec"}</span>
                <ItemSelect text="添加" set_item={add_need}
                            icon={<FaPlusCircle className="compact-show"/>}/>
                <button className="btn btn-sm btn-outline-danger text-nowrap"
                        onClick={() => set_needs_list({})} title="清空需求表">
                    <FaTrash/>
                    <span className="compact-hide-text">清空</span>
                </button>
            </div>

            {Object.keys(needs_list).length == 0 ||
                <div className="d-inline-flex flex-wrap gap-3 row-gap-0 align-items-center flex-grow-1">
                    {needs_doms}
                </div>
            }

            {/* 弹出面板按钮（slender 及以下显示，更宽时 CSS 隐藏） */}
            <div className="summary-popup-btn ms-auto d-inline-flex gap-1">
                {/* slender 时左列仍显示在面板,不渲染左按钮 */}
                {compact_mode !== 'slender' &&
                <button className="btn btn-sm btn-secondary btn-icon summary-popup-btn-item"
                        onClick={() => set_show_ore_popup(s => !s)}
                        title="左列:原矿化列表 & 多余产物 & 原矿需求 & 预估电力 & 占地">
                    <FaGem/>
                </button>
                }
                <button className="btn btn-sm btn-secondary btn-icon summary-popup-btn-item"
                        onClick={() => set_show_building_popup(s => !s)}
                        title="右列:建筑统计 & 其余目标值">
                    <FaIndustry/>
                </button>
            </div>
        </div>
    </>;
}

