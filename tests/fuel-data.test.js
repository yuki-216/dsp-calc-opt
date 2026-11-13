import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {getViteServer, closeViteServer} from './helpers/vite-game-data.mjs';

// ~ 加载 game_data.jsx（import.meta.glob 需要 Vite SSR）
const server = await getViteServer();
const {get_game_data, getFuelData, getFuelRecipe} =
    await server.ssrLoadModule('/src/game_data.jsx');

test.after(async () => {
    await closeViteServer();
});

// 用户给出的原始热量（MJ）；火力发电厂基础热效率 80%，表内应为原始值 × 0.8
const NEW_THERMAL_FUELS = [
    ['增产剂\u00A0Mk.I', 3.24],
    ['增产剂\u00A0Mk.II', 8.85],
    ['增产剂\u00A0Mk.III', 21.2],
    ['燃烧单元', 9.72],
    ['爆破单元', 21.6],
    ['晶石爆破单元', 54.0],
];

test('新增火力燃料:名称/热值/图标/配方逐项匹配', () => {
    const gd = get_game_data('Vanilla');
    const fuels = getFuelData(gd);
    const sprite = JSON.parse(fs.readFileSync(new URL('../icon/Vanilla.json', import.meta.url), 'utf8'));

    for (const [name, rawHeat] of NEW_THERMAL_FUELS) {
        const fuel = fuels.find(f => f.name === name);
        assert.ok(fuel, `燃料列表缺少 ${JSON.stringify(name)}（名称须逐字符一致，增产剂含 U+00A0）`);
        assert.equal(fuel.device, '火力发电厂', `${name} 应为火力发电厂燃料`);
        assert.ok(Math.abs(fuel.heatValue - rawHeat * 0.8) < 1e-9,
            `${name} 热值应为原始 ${rawHeat} × 0.8，实际 ${fuel.heatValue}`);

        // 图标索引：数据里的 Name -> IconName -> 雪碧图坐标
        const iconName = gd.item_icon_name[name];
        assert.ok(iconName, `${name} 缺少 item_icon_name 映射（名称空格不一致？）`);
        assert.ok(sprite[iconName], `${name} 的图标 ${iconName} 不在 Vanilla 雪碧图坐标中`);

        // 燃料配方应已按该名字生成
        assert.ok(getFuelRecipe(name, gd), `${name} 缺少燃料配方`);
    }
});

test('增产剂燃料名使用不换行空格(U+00A0)', () => {
    const fuels = getFuelData(get_game_data('Vanilla'));
    for (const name of ['增产剂\u00A0Mk.I', '增产剂\u00A0Mk.II', '增产剂\u00A0Mk.III']) {
        assert.ok(fuels.some(f => f.name === name), `缺少 ${JSON.stringify(name)}`);
        assert.ok(!fuels.some(f => f.name === name.replace('\u00A0', ' ')),
            '不应存在用普通空格写的增产剂名称');
    }
});
