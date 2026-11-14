/**
 * M1 预览竖切的演示入口（dev 专用，不进应用构建）：
 * 验收标准 = 载入真实蓝图串渲染正确（建筑数与摘要一致）、1.4 万建筑不卡帧。
 */

import {decodeBlueprint, BlueprintError} from '../src/engine/blueprint/codec/index.js';
import {BlueprintPreview} from '../src/engine/blueprint/preview/blueprint-preview.js';

const stage = document.getElementById('stage');
const statsEl = document.getElementById('stats');
const errEl = document.getElementById('err');
const selectionEl = document.getElementById('selection');
const codeEl = document.getElementById('code');

// 调试钩子：验收期在控制台/自动化里定量检查场景（工厂函数：平面模式切换时重建实例）
let lastText = null;
let lastLabel = '粘贴蓝图';
function createPreview() {
    const p = new BlueprintPreview(stage, {
        projection: document.getElementById('toggle-flat').checked ? 'flat' : 'sphere',
        onSelect: (info) => {
            if (!info) {
                selectionEl.style.display = 'none';
                return;
            }
            const b = info.building;
            selectionEl.style.display = 'block';
            selectionEl.textContent = `建筑 #${info.index} · itemId=${b.itemId} · modelIndex=${b.modelIndex}`
                + ` · 区域=${b.areaIndex} · 配方=${b.recipeId || '无'} · 位置=(${b.localOffset.x.toFixed(1)}, ${b.localOffset.y.toFixed(1)})`;
        },
        onError: (err) => showError(err),
    });
    window.__preview = p;
    return p;
}
let preview = createPreview();

// 传送带动画开关（默认关：按需渲染下相机静止即零 GPU 占用）
document.getElementById('toggle-anim').addEventListener('change', (e) => {
    preview.setBeltAnimation(e.target.checked);
});

// 平面/球面切换：整实例重建后重载当前蓝图
document.getElementById('toggle-flat').addEventListener('change', async () => {
    preview.dispose();
    preview = createPreview();
    if (lastText) await loadText(lastText, lastLabel);
});

function showError(err) {
    errEl.style.display = 'block';
    errEl.textContent = err instanceof BlueprintError ? `${err.code}: ${err.message}` : String(err?.stack || err);
    statsEl.textContent = '载入失败';
}

function clearError() {
    errEl.style.display = 'none';
    errEl.textContent = '';
}

async function loadText(text, label) {
    lastText = text;
    lastLabel = label;
    clearError();
    try {
        const t0 = performance.now();
        const doc = decodeBlueprint(text, true);
        const decoded = performance.now();
        const result = await preview.load(doc, {
            onProgress: (done, total) => {
                statsEl.textContent = `${label}：加载模型 ${done}/${total}…`;
            },
        });
        const rendered = performance.now();
        statsEl.textContent = `${label}：${result.areaCount} 区域 / ${result.buildingCount} 建筑 · `
            + `解码 ${(decoded - t0).toFixed(0)}ms · 建场景 ${(rendered - decoded).toFixed(0)}ms`
            + (result.warnings.length ? ` · 警告：${result.warnings.join('；')}` : '');
    } catch (err) {
        showError(err);
    }
}

document.getElementById('load-paste').addEventListener('click', () => {
    const text = codeEl.value.trim();
    if (!text) {
        showError(new Error('请先粘贴蓝图串'));
        return;
    }
    loadText(text, '粘贴蓝图');
});

async function loadFixture(file, label) {
    clearError();
    const response = await fetch(`../tests/fixtures/blueprint/${file}`);
    if (!response.ok) {
        showError(new Error(`示例加载失败：HTTP ${response.status}`));
        return;
    }
    const text = (await response.text()).trim();
    codeEl.value = text.length > 240 ? `${text.slice(0, 240)}…（完整串已载入）` : text;
    loadText(text, label);
}

document.getElementById('load-refinery').addEventListener('click', () => loadFixture('refinery-same-side.txt', '炼油厂示例'));
document.getElementById('load-dense').addEventListener('click', () => loadFixture('dense-73125-proliferator.txt', '超密度示例'));
