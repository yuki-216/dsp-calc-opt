import {Modal} from 'bootstrap';
import {useCallback, useContext, useEffect, useMemo, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {CompactModeContext, GameInfoContext} from './contexts.jsx';
import {ItemIcon} from './ui_components';
import fuzzysort from 'fuzzysort'

const RESULT_LIMIT = 10;

function ItemSelectPanel({fuzz_result, onSelect, icon_grid, icon_size}) {
    let fuzz_set = new Set(fuzz_result);

    const doms = icon_grid.icons.map(({col, row, item}) => {
        let class_opacity = fuzz_set.has(item) ? "" : "opacity-25";
        return <div key={col + "#" + row}
                    className={`bg-body-secondary bg-opacity-10 cursor-pointer hover-bg-opacity-50 ${class_opacity}`}
                    style={{gridRow: row, gridColumn: col}}
                    onClick={() => onSelect(item)}>
            <ItemIcon item={item} size={icon_size}/>
        </div>;
    })

    return <div className="p-3 py-4 w-fit rounded-3 gap-1"
                style={{
                    display: "grid",
                    gridTemplateColumns: `repeat(${icon_grid.ncol}, max-content)`,
                    gridTemplateRows: `repeat(${icon_grid.nrow}, max-content)`,
                }}>
        {doms}
    </div>;
}

export function ItemSelect({item, set_item, text, btn_class, icon}) {
    const ref = useRef();
    const ref_modal = useRef();
    const input_ref = useRef();

    const game_info = useContext(GameInfoContext);
    const compact_mode = useContext(CompactModeContext);
    const icon_size = compact_mode === "narrow" ? 40 : 48;
    const search_icon_size = compact_mode === "narrow" ? 32 : 40;
    const all_target_items = game_info.all_target_items;
    const [fuzz_result, set_fuzz_result] = useState([]);

    // 拼音索引懒构建：pinyin-pro 打包后约 137 KB gzip，只有打开搜索框时才需要。
    // 首次打开模态框时后台加载，在此之前搜索退化为中文子串匹配；加载完成后自动重跑当前输入。
    const pyTargetsRef = useRef(null);      // 含拼音键的搜索目标，加载成功后构建一次
    const pyLoadingRef = useRef(null);      // 加载中的 Promise，避免重复 import
    const lastQueryRef = useRef('');        // 当前搜索词，拼音就绪后据此重跑
    const genRef = useRef(0);               // 数据源代数，用于作废在飞的旧加载
    const [pyReady, setPyReady] = useState(false);

    // 数据源切换后旧索引失效：清空缓存，等下次打开搜索框重建。
    // 同时递增代数，让切换前已开始的那次 build 在完成时自行丢弃，
    // 否则它会把旧数据源的拼音表写进 pyTargetsRef（新数据源搜索到已不存在的物品）。
    useEffect(() => {
        genRef.current += 1;
        pyTargetsRef.current = null;
        pyLoadingRef.current = null;
        setPyReady(false);
    }, [all_target_items]);

    /** 拼音未就绪时的搜索目标：拼音键留空，让中文子串匹配立刻可用 */
    const plainTargets = useMemo(
        () => all_target_items.map(name => ({item: name, py_first: '', py_full: ''})),
        [all_target_items]
    );

    const loadPinyin = useCallback(() => {
        if (pyLoadingRef.current) return pyLoadingRef.current;
        const gen = genRef.current;
        pyLoadingRef.current = import('pinyin-pro')
            .then(({pinyin}) => {
                if (gen !== genRef.current) return;  // 数据源已换，本次结果作废
                // 每个物品只转换一次（原实现在每次渲染都重算 2×N 次，176 个物品即 352 次）
                pyTargetsRef.current = all_target_items.map(name => ({
                    item: name,
                    py_first: pinyin(name, {pattern: 'first', type: 'array'}).join(""),
                    py_full: pinyin(name, {toneType: 'none'}),
                }));
                setPyReady(true);
            })
            .catch(() => { /* 拼音不可用：保持中文匹配，不阻断搜索 */ });
        return pyLoadingRef.current;
    }, [all_target_items]);

    const runSearch = useCallback((value) => {
        if (!value) {
            set_fuzz_result(all_target_items);
            return;
        }
        const pinyinTargets = pyTargetsRef.current;
        const search_result = fuzzysort.go(
            value,
            pinyinTargets || plainTargets,
            {keys: ["item", "py_first", "py_full"], limit: RESULT_LIMIT}
        );
        set_fuzz_result(search_result.map(e => e.obj.item));
    }, [all_target_items, plainTargets]);

    // 拼音加载完成（或数据源切换后重新加载）时，用当前输入重跑一次，用户不必重打
    useEffect(() => {
        if (pyReady && lastQueryRef.current) runSearch(lastQueryRef.current);
    }, [pyReady, runSearch]);

    useEffect(() => {
        set_fuzz_result(game_info.all_target_items);
    }, [game_info]);

    function do_search(value) {
        lastQueryRef.current = value;
        runSearch(value);
    }

    function on_select_item(selected) {
        set_item(selected);
        ref_modal.current.hide();
    }

    let search_result_doms = fuzz_result.length > RESULT_LIMIT ? [] : fuzz_result.map((name, i) => {
        let hl_class = i == 0 ? "bg-opacity-75" : "bg-opacity-25";
        return <>
            <div key={name} className={`text-white bg-secondary ${hl_class} rounded-3\
      p-1 d-flex align-items-center gap-2 cursor-pointer`}
                 onClick={() => on_select_item(name)}>
                <ItemIcon item={name} tooltip={false} size={search_icon_size}/>
                <small>{name}</small>
            </div>
        </>
    });

    function on_search_keydown(e) {
        if (e.keyCode == 13 && fuzz_result.length > 0 && fuzz_result.length <= RESULT_LIMIT) {
            on_select_item(fuzz_result[0]);
        }
    }

    useEffect(() => {
        ref_modal.current = new Modal(ref.current);
        ref.current.addEventListener('hidden.bs.modal', () => {
            document.activeElement?.blur();
        });
    }, [ref]);

    btn_class = btn_class || "btn-outline-primary";

    function show() {
        ref_modal.current.show();
        // 打开搜索框即代表大概率要用拼音：提前拉取，但不阻塞模态框与中文匹配
        loadPinyin();
        if (input_ref.current) {
            input_ref.current.select();
            input_ref.current.focus();
        }
    }

    return <>
        <button className={`btn py-1 px-2 ${btn_class} d-inline-flex align-items-center gap-1`}
                onClick={show} title={text}>
            {item && <><ItemIcon item={item} size={24} tooltip={false}/>
                <span className="ms-1"></span></>}
            {icon}
            {(item) ?
                <small className="text-nowrap">{item}</small>
                : <span className="text-nowrap compact-hide-text">{text}</span>}
        </button>

        {createPortal(
            <div ref={ref} className="modal" tabIndex="-1">
                <div className="modal-dialog mw-fit">
                    <div className="modal-content bg-dark flex-column" style={{"--bs-bg-opacity": 0.85}}>
                        <div className="px-3 pt-3 pb-1 d-flex flex-column gap-2">
                            <input ref={input_ref} className="round rounded-3 py-1 px-2"
                                   placeholder={pyReady ? "搜索（支持拼音）" : "搜索"}
                                   onChange={e => do_search(e.target.value)} onKeyDown={on_search_keydown}/>
                            {search_result_doms.length > 0 &&
                                <div className="d-flex flex-column gap-1">{search_result_doms}</div>}
                        </div>
                        <div className="modal-body-scroll">
                            <ItemSelectPanel fuzz_result={fuzz_result} icon_grid={game_info.icon_grid}
                                             onSelect={on_select_item} icon_size={icon_size}/>
                        </div>
                    </div>
                </div>
            </div>
            , document.body)}
    </>;
}
