import test from 'node:test';
import assert from 'node:assert/strict';

import {resolvePreviewBeltItems} from '../src/engine/blueprint/preview/belt-items.js';

function belt(index, options = {}) {
    return {
        index,
        itemId: 2001,
        outputObjIdx: -1,
        inputObjIdx: -1,
        parameters: [],
        ...options,
    };
}

test('预览：带链只有一种标记时传播到整条链', () => {
    const doc = {buildings: [
        belt(1, {outputObjIdx: 2, parameters: [1001, 0]}),
        belt(2, {outputObjIdx: 3}),
        belt(3, {inputObjIdx: 2}),
    ]};
    const items = resolvePreviewBeltItems(doc);
    assert.equal(items.get(1), 1001);
    assert.equal(items.get(2), 1001);
    assert.equal(items.get(3), 1001);
});

test('预览：同链多个不同标记时不猜，只保留各自标记', () => {
    const doc = {buildings: [
        belt(1, {outputObjIdx: 2, parameters: [1001, 0]}),
        belt(2, {parameters: [1002, 0]}),
        belt(3, {inputObjIdx: 2}),
    ]};
    const items = resolvePreviewBeltItems(doc);
    assert.equal(items.get(1), 1001);
    assert.equal(items.get(2), 1002);
    assert.equal(items.has(3), false);
});

test('预览：无标记组件保持未知', () => {
    const doc = {buildings: [
        belt(1, {outputObjIdx: 2}),
        belt(2),
    ]};
    assert.equal(resolvePreviewBeltItems(doc).size, 0);
});
