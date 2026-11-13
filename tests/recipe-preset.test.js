import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {getViteServer, closeViteServer} from './helpers/vite-game-data.mjs';

const server = await getViteServer();
const {get_game_data, init_scheme_data, getAllowedRecipes, build_item_data} =
    await server.ssrLoadModule('/src/game_data.jsx');
const {build_recipe_preset, matches_recipe_preset} =
    await server.ssrLoadModule('/src/recipe-preset.js');

test.after(async () => {
    await closeViteServer();
});

const raw = JSON.parse(fs.readFileSync(new URL('../data/Vanilla.json', import.meta.url), 'utf8'));
const recipe_index_by_name = new Map(raw.recipes.map((recipe, index) => [recipe.Name, index]));

function position_of(item_data, item, recipe_name) {
    const recipe_index = recipe_index_by_name.get(recipe_name);
    assert.notEqual(recipe_index, undefined, `找不到配方 ${recipe_name}`);
    const pos = item_data[item]?.indexOf(recipe_index, 1);
    assert.ok(pos >= 1, `${item} 的配方列表里找不到 ${recipe_name}`);
    return pos;
}

test('高效预设:指定物品使用第二配方或直接采集配方', () => {
    const gd = get_game_data('Vanilla');
    const item_data = build_item_data(gd.recipe_data);
    const allowed_recipes = getAllowedRecipes('Vanilla');
    const efficient = build_recipe_preset({
        recipe_data: gd.recipe_data, item_data, allowed_recipes, mode: 'efficient',
    });

    const expected = {
        '卡西米尔晶体': '卡西米尔晶体（高效）',
        '石墨烯': '石墨烯（高效）',
        '碳纳米管': '碳纳米管（高效）',
        '晶格硅': '晶格硅（高效）',
        '金刚石': '金刚石（高效）',
        '粒子容器': '粒子容器（高效）',
        '临界光子': '[射线接收带透镜]临界光子',
        '氢': '[无中生有]氢',
        '重氢': '[无中生有]重氢',
        '硫酸': '[无中生有]硫酸',
        '有机晶体': '[无中生有]有机晶体',
    };

    for (const [item, recipe_name] of Object.entries(expected)) {
        assert.equal(efficient[item], position_of(item_data, item, recipe_name),
            `${item} 高效预设应选 ${recipe_name}`);
    }
});

test('普通预设:所有物品使用第一配方', () => {
    const gd = get_game_data('Vanilla');
    const item_data = build_item_data(gd.recipe_data);
    const allowed_recipes = getAllowedRecipes('Vanilla');
    const normal = build_recipe_preset({
        recipe_data: gd.recipe_data, item_data, allowed_recipes, mode: 'normal',
    });

    const expected = {
        '卡西米尔晶体': '卡西米尔晶体',
        '石墨烯': '石墨烯',
        '碳纳米管': '碳纳米管',
        '晶格硅': '晶格硅',
        '金刚石': '金刚石',
        '粒子容器': '粒子容器',
        '临界光子': '[无中生有]临界光子',
        '氢': '等离子精炼',
        '重氢': '重氢分馏',
        '硫酸': '硫酸',
        '有机晶体': '有机晶体',
    };

    for (const [item, recipe_name] of Object.entries(expected)) {
        assert.equal(normal[item], position_of(item_data, item, recipe_name),
            `${item} 普通预设应选 ${recipe_name}`);
    }
});

test('原版新方案默认使用高效预设;mod 保持普通预设', () => {
    const vanilla = get_game_data('Vanilla');
    const vanilla_item_data = build_item_data(vanilla.recipe_data);
    const vanilla_allowed = getAllowedRecipes('Vanilla');
    const vanilla_efficient = build_recipe_preset({
        recipe_data: vanilla.recipe_data, item_data: vanilla_item_data,
        allowed_recipes: vanilla_allowed, mode: 'efficient',
    });
    const vanilla_scheme = init_scheme_data(vanilla);
    assert.ok(matches_recipe_preset(vanilla_scheme.item_recipe_choices, vanilla_efficient),
        '原版新方案应默认匹配高效预设');

    const gb = get_game_data('GenesisBook');
    const gb_item_data = build_item_data(gb.recipe_data);
    const gb_normal = build_recipe_preset({
        recipe_data: gb.recipe_data, item_data: gb_item_data,
        allowed_recipes: getAllowedRecipes('GenesisBook'), mode: 'normal',
    });
    const gb_scheme = init_scheme_data(gb);
    assert.ok(matches_recipe_preset(gb_scheme.item_recipe_choices, gb_normal),
        'mod 新方案应保持第一配方默认');
});
