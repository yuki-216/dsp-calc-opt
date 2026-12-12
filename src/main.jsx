import {useState, useEffect, useCallback} from 'react';
import ReactDOM from 'react-dom/client';
import App from './App.jsx';
import {Header, IconStyles, ThemeProvider} from './ui_components.jsx';
import {ContextProvider} from './contexts.jsx';
import {DependencyGraphPage} from './DependencyGraphPage.jsx';
import SeedViewerPage from './SeedViewerPage.jsx';
import BlueprintViewerPage from './BlueprintViewerPage.jsx';
import {persistGet, persistSet} from './sandbox.js';

// Not using 'bootstrap/dist/js/bootstrap.min.js' here, because it breaks dropdown-list
import 'bootstrap';

import 'bootstrap/scss/bootstrap.scss';
// 设计 token（覆盖 Bootstrap 变量）与统一控件规格，须在 App.css 之前
import '../css/tokens.css';
import '../css/components.css';
// app-specific CSS
import '../css/App.css';
// 页面样式须排在 Bootstrap / 统一控件规格之后，否则同优先级规则会被 Bootstrap 覆盖
import './DependencyGraph.css';
import './SeedViewer.css';

ReactDOM.createRoot(document.getElementById('icon-styles')).render(
    <IconStyles/>
)

/**
 * 根应用组件，包含页面切换逻辑
 * ContextProvider 和 Header 在此组件内渲染，确保切换页面时 context 不丢失
 * needs_list 状态提升到此处，确保切换页面时需求列表不丢失
 */
const STORAGE_KEY_NEEDS = 'dsp-calc-needs-list';

function RootApp() {
    const [page, setPage] = useState('calculator'); // 'calculator' | 'dependency-graph' | 'seed-viewer' | 'blueprint-viewer'
    const [newTabData, setNewTabData] = useState(null);
    const [needs_list, set_needs_list] = useState(() => {
        try {
            // 检查是否有新标签页数据(中转 key:父子窗口共享,直连 localStorage,读后即删)
            const saved = localStorage.getItem('dsp-calc-new-tab-data');
            if (saved) {
                const data = JSON.parse(saved);
                localStorage.removeItem('dsp-calc-new-tab-data');
                // 延迟设置newTabData，避免在useState initializer中调用setState
                setTimeout(() => setNewTabData(data), 0);
                // 导航栏「新窗口」开出的空白计算页:需求表为空,不继承
                if (data.blank) return {};
                // 返回包含新物品的需求表
                return { [data.item]: data.count };
            }
        } catch { /* 解析失败则忽略新标签页数据 */ }
        try {
            const saved = persistGet(STORAGE_KEY_NEEDS);
            if (saved) return JSON.parse(saved);
        } catch { /* 解析失败则回退到默认空需求 */ }
        return {};
    });

    // 需求表变更时持久化(沙盒子窗口写自己的 sessionStorage,不覆盖父窗口)
    useEffect(() => {
        persistSet(STORAGE_KEY_NEEDS, JSON.stringify(needs_list));
    }, [needs_list]);

    // 页面切换（注：蓝图生成器已暂时屏蔽，navigate 不再接受 generate 选项）
    const navigate = useCallback((next_page) => {
        setPage(next_page);
    }, []);

    // 使用 CSS display 切换而非条件渲染，避免切换页面时卸载/重挂组件导致 useMemo 重复计算
    // display: contents 让子组件像直接子元素一样布局，display: none 保持挂载但隐藏
    return <ThemeProvider>
        <ContextProvider>
            <Header onNavigate={navigate} currentPage={page}/>
            <div style={{display: page === 'calculator' ? 'contents' : 'none'}}>
                <App needs_list={needs_list} set_needs_list={set_needs_list} newTabData={newTabData} onNavigate={navigate}/>
            </div>
            <div style={{display: page === 'dependency-graph' ? 'contents' : 'none'}}>
                <DependencyGraphPage onBack={() => navigate('calculator')} needs_list={needs_list} isActive={page === 'dependency-graph'}/>
            </div>
            <div style={{display: page === 'seed-viewer' ? 'contents' : 'none'}}>
                <SeedViewerPage onNavigate={navigate} isActive={page === 'seed-viewer'}/>
            </div>
            <div style={{display: page === 'blueprint-viewer' ? 'contents' : 'none'}}>
                <BlueprintViewerPage onBack={() => navigate('calculator')} isActive={page === 'blueprint-viewer'}/>
            </div>
        </ContextProvider>
    </ThemeProvider>;
}

ReactDOM.createRoot(document.getElementById('root')).render(
    <RootApp/>
)

// PWA registration requires Service Worker support — skip entirely on legacy
// browsers (e.g. IE11) so the rest of the app still renders.
if ('serviceWorker' in navigator) {
    import('./ui_components.jsx').then(({ReloadPrompt}) => {
        ReactDOM.createRoot(document.getElementById('pwa-prompt')).render(
            <ThemeProvider>
                <ReloadPrompt/>
            </ThemeProvider>
        )
    }).catch(e => {
        console.warn('PWA registration unavailable:', e);
    });
}
