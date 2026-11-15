import test from 'node:test';
import assert from 'node:assert/strict';

import {buildProducts} from '../src/engine/blueprint/analysis/final-products.js';
import {createVanillaAnalysisContext, itemId} from './helpers/blueprint-fixture.js';

const ctx = createVanillaAnalysisContext();
const IRON_PLATE = itemId('铁块');
const GEAR = itemId('齿轮');

function flowOf(entries) {
    const maps = {
        produced: new Map(), consumed: new Map(), groundExit: new Map(),
        stationIn: new Map(), stationOut: new Map(),
        storageIn: new Map(), storageOut: new Map(),
    };
    for (const [key, itemIdValue, amount] of entries) {
        maps[key].set(itemIdValue, amount);
    }
    return maps;
}

test('地面出口带 → final，速率等于地面出口流量', () => {
    const products = buildProducts(flowOf([
        ['produced', GEAR, 100],
        ['groundExit', GEAR, 100],
    ]), ctx, []);
    assert.equal(products.length, 1);
    assert.equal(products[0].kind, 'final');
    assert.equal(products[0].rate, 100);
});

test('塔/仓剩余超过 5% → final 剩余量', () => {
    const products = buildProducts(flowOf([
        ['produced', GEAR, 100],
        ['stationIn', GEAR, 100],
        ['stationOut', GEAR, 94],
    ]), ctx, []);
    assert.equal(products[0].kind, 'final');
    assert.equal(products[0].rate, 6);
    assert.equal(products[0].evidence.surplus, 6);
});

test('塔/仓剩余不超过 5% → intermediate', () => {
    const products = buildProducts(flowOf([
        ['produced', GEAR, 100],
        ['stationIn', GEAR, 100],
        ['stationOut', GEAR, 96],
    ]), ctx, []);
    assert.equal(products[0].kind, 'intermediate');
    assert.equal(products[0].rate, 100);
});

test('同一物品可同时是最终产物和其他设备原料', () => {
    const products = buildProducts(flowOf([
        ['produced', IRON_PLATE, 100],
        ['consumed', IRON_PLATE, 40],
        ['groundExit', IRON_PLATE, 60],
    ]), ctx, []);
    assert.equal(products[0].kind, 'final');
    assert.equal(products[0].rate, 60);
    assert.equal(products[0].evidence.consumed, 40);
});

test('外部供料大于塔仓接收（C>R）不产生剩余产物', () => {
    const products = buildProducts(flowOf([
        ['stationOut', IRON_PLATE, 500],
        ['consumed', IRON_PLATE, 500],
    ]), ctx, []);
    assert.equal(products.length, 0);
});
