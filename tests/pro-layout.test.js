import test from 'node:test';
import assert from 'node:assert/strict';

import {migrate_scheme_layout, first_available_mode, default_pro_level} from '../src/pro-layout.js';

function makeRecipes() {
    return [
        {增产: 1}, // 只能加速
        {增产: 2}, // 只能增产
        {增产: 3}, // 加速/增产
        {增产: 4}, // 透镜
        {增产: 0}, // 不可增产
    ];
}

function makeLevelScheme() {
    return {
        pro_layout: 'level',
        scheme_for_recipe: [
            {增产剂等级: 0, 增产模式: 1}, // 关闭（无在等级列）
            {增产剂等级: 3, 增产模式: 2}, // 开启：增产 Mk.III
            {增产剂等级: 2, 增产模式: 1}, // 开启：加速 Mk.II
            {增产剂等级: 1, 增产模式: 3}, // 开启：透镜 Mk.I
            {增产剂等级: 0, 增产模式: 0},
        ],
    };
}

/** 引擎实际生效口径：等级>0 && 模式>0 */
function effectiveStates(scheme, layout) {
    return scheme.scheme_for_recipe.map((r, i) => {
        const level = Number(r['增产剂等级']) || 0;
        const mode = Number(r['增产模式']) || 0;
        const enabled = layout === 'mode' ? mode > 0 : level > 0;
        return {i, enabled, mode: enabled ? mode : 0, level};
    });
}

test('level→mode：关闭状态迁移为 模式=0+保留等级，开启状态不变', () => {
    const recipes = makeRecipes();
    const level = makeLevelScheme();
    const mode = migrate_scheme_layout(level, recipes, 'mode', 3);

    assert.equal(mode.pro_layout, 'mode');
    assert.deepEqual(mode.scheme_for_recipe[0], {增产剂等级: 3, 增产模式: 0});
    assert.deepEqual(mode.scheme_for_recipe[1], {增产剂等级: 3, 增产模式: 2});
    assert.deepEqual(mode.scheme_for_recipe[2], {增产剂等级: 2, 增产模式: 1});
    assert.deepEqual(mode.scheme_for_recipe[3], {增产剂等级: 1, 增产模式: 3});
    assert.deepEqual(mode.scheme_for_recipe[4], {增产剂等级: 0, 增产模式: 0});

    // 实际计算口径不变
    assert.deepEqual(
        effectiveStates(mode, 'mode').map(s => ({i: s.i, enabled: s.enabled, mode: s.mode})),
        effectiveStates(level, 'level').map(s => ({i: s.i, enabled: s.enabled, mode: s.mode}))
    );
});

test('mode→level：关闭状态迁移为 等级=0+保留模式，开启状态不变', () => {
    const recipes = makeRecipes();
    const mode = migrate_scheme_layout(makeLevelScheme(), recipes, 'mode', 3);
    const level = migrate_scheme_layout(mode, recipes, 'level', 3);

    assert.equal(level.pro_layout, 'level');
    assert.deepEqual(level.scheme_for_recipe[0], {增产剂等级: 0, 增产模式: 1});
    assert.deepEqual(level.scheme_for_recipe[1], {增产剂等级: 3, 增产模式: 2});
    assert.deepEqual(level.scheme_for_recipe[2], {增产剂等级: 2, 增产模式: 1});
    assert.deepEqual(level.scheme_for_recipe[3], {增产剂等级: 1, 增产模式: 3});

    assert.deepEqual(
        effectiveStates(level, 'level').map(s => ({i: s.i, enabled: s.enabled, mode: s.mode})),
        effectiveStates(mode, 'mode').map(s => ({i: s.i, enabled: s.enabled, mode: s.mode}))
    );
});

test('同一布局下迁移是幂等的，且返回同一对象', () => {
    const recipes = makeRecipes();
    const level = makeLevelScheme();
    assert.equal(migrate_scheme_layout(level, recipes, 'level', 3), level);

    const mode = migrate_scheme_layout(level, recipes, 'mode', 3);
    assert.equal(migrate_scheme_layout(mode, recipes, 'mode', 3), mode);
});

test('旧方案缺少 pro_layout 时按 level 处理并补标记', () => {
    const recipes = makeRecipes();
    const old = makeLevelScheme();
    delete old.pro_layout;
    const migrated = migrate_scheme_layout(old, recipes, 'level', 3);
    assert.notEqual(migrated, old);
    assert.equal(migrated.pro_layout, 'level');
    // 字段本身无需改动
    assert.deepEqual(migrated.scheme_for_recipe, old.scheme_for_recipe);
});

test('非法模式回落为第一个可用模式；mode 布局下等级=0 自动补默认等级', () => {
    const recipes = makeRecipes();
    const scheme = {
        pro_layout: 'mode',
        scheme_for_recipe: [
            {增产剂等级: 3, 增产模式: 2},  // 配方只支持加速，模式 2 非法
            {增产剂等级: 0, 增产模式: 0},  // 等级缺失
            {增产剂等级: 0, 增产模式: 2},  // 等级缺失但开启
        ],
    };
    const migrated = migrate_scheme_layout(scheme, recipes, 'mode', 3);
    assert.deepEqual(migrated.scheme_for_recipe[0], {增产剂等级: 3, 增产模式: 1});
    assert.deepEqual(migrated.scheme_for_recipe[1], {增产剂等级: 3, 增产模式: 0});
    assert.deepEqual(migrated.scheme_for_recipe[2], {增产剂等级: 3, 增产模式: 2});
});

test('辅助函数：首个可用模式与默认等级', () => {
    assert.equal(first_available_mode({增产: 2}), 2);
    assert.equal(first_available_mode({增产: 1}), 1);
    assert.equal(first_available_mode({增产: 4}), 3);
    assert.equal(first_available_mode({增产: 0}), 0);
    assert.equal(default_pro_level([{增产剂: null}, {增产剂: 'Mk.I'}, {增产剂: null}, {增产剂: 'Mk.III'}]), 3);
    assert.equal(default_pro_level([{增产剂: null}]), 1);
});
