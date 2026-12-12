import {useContext, useRef, useState} from 'react';
import {FaTrash, FaPlusCircle, FaGem, FaIndustry} from 'react-icons/fa';
import {CompactModeContext, GlobalStateContext} from './contexts';
import {ItemIcon} from './ui_components';
import {ItemSelect} from './item_select';
import {RESEARCH_MATRICES, RESEARCH_UPLOAD_ITEMS} from './research-rate';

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

// 矩阵分组条目（普通糖需求 / 上传伪项各一组，相互独立）：图标并排 + 单个统一量编辑框同步全部在列条目。
// 单删小叉在图标右上角（避开图标右下角的研究站角标贴图）。
function MatrixGroupNeed({entries, syncTitle, unsyncedTitle, inputTitle, removeAllTitle, set_needs_list}) {
    const [editing, setEditing] = useState(null);
    const counts = entries.map(([, count]) => Number(count) || 0);
    const synced = counts.every((value) => value === counts[0]);
    const syncCount = synced ? counts[0] : Math.max(...counts);

    function edit_count(e) {
        let str = e.target.value;
        setEditing(str);
        // 与单条目一致：删空是编辑中间态，不提交（见 NeedItem.edit_count）
        if (str.trim() === '') return;
        let val = Number(str);
        if (!isNaN(val)) {
            set_needs_list(prev => {
                const next = {...prev};
                for (const [item] of entries) next[item] = val;
                return next;
            });
        }
    }

    function remove_one(item) {
        set_needs_list(prev => {
            const next = {...prev};
            delete next[item];
            return next;
        });
    }

    function remove_all() {
        set_needs_list(prev => {
            const next = {...prev};
            for (const [item] of entries) delete next[item];
            return next;
        });
    }

    return <div className="d-inline-flex align-items-center" title={synced ? syncTitle : unsyncedTitle}>
        {entries.map(([item]) => (
            <span key={item} className="position-relative d-inline-block" style={{lineHeight: 0, marginRight: 4}}>
                <ItemIcon item={item}/>
                <button className="btn btn-sm p-0 text-danger position-absolute"
                        style={{top: -4, right: -4, width: 14, height: 14, fontSize: 13, fontWeight: 700, lineHeight: 1, background: 'transparent', border: 'none', zIndex: 2}}
                        onClick={() => remove_one(item)} title={`移除 ${item}`}>×</button>
            </span>
        ))}
        <span className="ms-1 me-2">x</span>
        <div className="input-group input-group-sm w-fit d-inline-flex">
            <input type="text" className={`form-control form-control-sm ${syncCount < 0 ? 'text-supply' : ''} needs-count-input`} style={{width: '4.5em', flex: '0 0 auto'}}
                   title={inputTitle}
                   value={editing !== null ? editing : syncCount}
                   onChange={edit_count} onBlur={() => setEditing(null)}/>
            <button className="btn btn-outline-danger" onClick={remove_all} title={removeAllTitle}>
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
    const upload_names = RESEARCH_MATRICES.map(matrix => `${matrix}上传`).filter(name => Object.prototype.hasOwnProperty.call(RESEARCH_UPLOAD_ITEMS, name));
    const upload_set = new Set(upload_names);
    const sugar_set = new Set(RESEARCH_MATRICES);
    const all_entries = Object.entries(needs_list);
    const upload_entries = upload_names.filter(name => name in needs_list).map(name => [name, needs_list[name]]);
    const sugar_entries = RESEARCH_MATRICES.filter(name => name in needs_list).map(name => [name, needs_list[name]]);
    let needs_doms = all_entries
        .filter(([item]) => !upload_set.has(item) && !sugar_set.has(item))
        .map(([item, count]) => {
            return <NeedItem key={item} item={item} count={count} needs_list={needs_list} set_needs_list={set_needs_list}/>;
        });
    const group_doms = [];
    if (upload_entries.length > 0) {
        group_doms.push(<MatrixGroupNeed key="__uploads__" entries={upload_entries}
                                         syncTitle="研究上传：所有糖同速率同步消耗"
                                         unsyncedTitle="各糖上传量不一致（显示最大值），编辑后同步为同一值"
                                         inputTitle="同步上传量（件/min·色）：编辑即同步全部在列糖的上传需求"
                                         removeAllTitle="移除全部上传需求"
                                         set_needs_list={set_needs_list}/>);
    }
    if (sugar_entries.length > 0) {
        group_doms.push(<MatrixGroupNeed key="__sugars__" entries={sugar_entries}
                                         syncTitle="糖需求：统一编辑（同步量）"
                                         unsyncedTitle="各糖需求不一致（显示最大值），编辑后同步为同一值"
                                         inputTitle="同步需求量（件/min·色）：编辑即同步全部在列糖的需求"
                                         removeAllTitle="移除全部糖需求"
                                         set_needs_list={set_needs_list}/>);
    }
    needs_doms = [...group_doms, ...needs_doms];

    function add_need(item) {
        if (!(item in item_data)) {
            alert("请输入或选择正确的物品名字！");
            return;
        }
        let count = Number(count_ref.current.value);
        set_needs_list(prev => {
            const next = {...prev};
            const group_names = upload_set.has(item) ? upload_names : sugar_set.has(item) ? RESEARCH_MATRICES : null;
            if (group_names) {
                if (item in prev) {
                    // 同种再次添加：正常累加（仅该种）
                    next[item] = (Number(prev[item]) || 0) + count;
                } else {
                    // 新种类：不在已有量上叠加，取已有同步值（最大值）与本次输入的较大值；已有种类不变
                    const existing = group_names.filter(name => name in prev);
                    const base = existing.length > 0 ? Math.max(...existing.map(name => Number(prev[name]) || 0)) : 0;
                    next[item] = Math.max(base, count);
                }
            } else {
                next[item] = (prev[item] || 0) + count;
            }
            return next;
        });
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

