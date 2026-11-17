import test from 'node:test';
import assert from 'node:assert/strict';

import {buildBuildSequence} from '../src/engine/blueprint/preview/build-sequence.js';

const BELT = 2001;
const SORTER = 2011;
const POLE = 2201;

function docOf(buildings) {
    return {buildings};
}

function kinds(sequence) {
    return sequence.steps.map((step) => step.kind);
}

function indexes(sequence) {
    return sequence.steps.map((step) => step.index);
}

test('施工序列：机器按产线分行 → 带链拓扑 → 分拣器 → 电杆', () => {
    const sequence = buildBuildSequence(docOf([
        {index: 0, itemId: 2302, productionIndex: 0},
        {index: 1, itemId: 2303, productionIndex: 1},
        {index: 2, itemId: 2302, productionIndex: 0},
        {index: 3, itemId: BELT, outputObjIdx: 4},
        {index: 4, itemId: BELT, outputObjIdx: 5},
        {index: 5, itemId: BELT, outputObjIdx: -1},
        {index: 6, itemId: BELT, outputObjIdx: -1},
        {index: 7, itemId: SORTER},
        {index: 8, itemId: POLE},
    ]));
    assert.deepEqual(indexes(sequence), [0, 2, 1, 3, 4, 5, 6, 7, 8]);
    assert.deepEqual(kinds(sequence), [
        'machine', 'machine', 'machine',
        'belt', 'belt', 'belt', 'belt',
        'sorter', 'pole',
    ]);
    assert.equal(sequence.chapters.length, 5, '两台单机的产线 + 带 + 分拣器 + 电杆');
    assert.deepEqual(sequence.chapters[0], {title: '产线 1（2 台机器）', from: 0, to: 2});
    assert.deepEqual(sequence.chapters[1], {title: '产线 2（1 台机器）', from: 2, to: 3});
    assert.deepEqual(sequence.chapters[2], {title: '铺设传送带', from: 3, to: 7});
    assert.equal(sequence.chapters[3].title, '安装分拣器');
    assert.equal(sequence.chapters[4].title, '架设电力网络');
});

test('施工序列：带链按链头到链尾（链头在数组里晚出现也正确）', () => {
    const sequence = buildBuildSequence(docOf([
        {index: 0, itemId: BELT, outputObjIdx: 1}, // 链中段
        {index: 1, itemId: BELT, outputObjIdx: 2},
        {index: 2, itemId: BELT, outputObjIdx: -1},
        {index: 3, itemId: BELT, outputObjIdx: 0}, // 链头，数组序最后
    ]));
    // 链头 = 3（唯一没有被指向的带）→ 3 → 0 → 1 → 2
    assert.deepEqual(indexes(sequence), [3, 0, 1, 2]);
});

test('施工序列：环带不丢节点（无链头时按数组序兜底）', () => {
    const sequence = buildBuildSequence(docOf([
        {index: 0, itemId: BELT, outputObjIdx: 1},
        {index: 1, itemId: BELT, outputObjIdx: 0},
    ]));
    assert.deepEqual(indexes(sequence), [0, 1]);
    assert.equal(sequence.steps.length, 2);
});

test('施工序列：空章节过滤（无分拣器/电杆的蓝图）', () => {
    const sequence = buildBuildSequence(docOf([
        {index: 0, itemId: 2302, productionIndex: 0},
        {index: 1, itemId: BELT, outputObjIdx: -1},
    ]));
    assert.deepEqual(sequence.chapters.map((chapter) => chapter.title), ['产线 1（1 台机器）', '铺设传送带']);
});

test('施工序列：空蓝图/缺省输入不抛错', () => {
    assert.deepEqual(buildBuildSequence({buildings: []}), {steps: [], chapters: []});
    assert.deepEqual(buildBuildSequence(null), {steps: [], chapters: []});
    assert.deepEqual(buildBuildSequence(undefined), {steps: [], chapters: []});
});

test('施工序列：章节范围连续覆盖全部 steps', () => {
    const sequence = buildBuildSequence(docOf([
        {index: 0, itemId: 2302, productionIndex: 0},
        {index: 1, itemId: BELT, outputObjIdx: -1},
        {index: 2, itemId: SORTER},
        {index: 3, itemId: POLE},
    ]));
    let cursor = 0;
    for (const chapter of sequence.chapters) {
        assert.equal(chapter.from, cursor);
        cursor = chapter.to;
    }
    assert.equal(cursor, sequence.steps.length);
});
