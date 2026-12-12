import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// 游戏内置科技图标（SignalId 40000+科技ID）已补入 Vanilla 图库源目录并再生进雪碧图。
// 3901 研究速度：蓝图封面首槽 SignalId 43901 即其图标（IconPath=Icons/Tech/3901，
// 从游戏 resources.assets 的同名 Sprite 提取为 icon/Vanilla/tech-3901.png）。
test('Vanilla 图库含有 tech-3901 科技图标条目', () => {
    const sprite = JSON.parse(fs.readFileSync(new URL('../icon/Vanilla.json', import.meta.url), 'utf8'));
    const entry = sprite['tech-3901'];
    assert.ok(entry, 'tech-3901 应在雪碧图坐标中');
    assert.ok(entry.width > 0 && entry.height > 0, `尺寸异常: ${JSON.stringify(entry)}`);
    assert.ok(fs.existsSync(new URL('../icon/Vanilla/tech-3901.png', import.meta.url)), '源 PNG 应存在');
});
