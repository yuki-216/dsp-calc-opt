import test from 'node:test';
import assert from 'node:assert/strict';

import {checkStationSpacing} from '../src/engine/blueprint/analysis/collision/analyze-collision.js';

/**
 * 物流塔间距（游戏 TankTooClose 规则，与碰撞盒无关）。
 *
 * 来源：BuildTool_BlueprintPaste.CheckBuildConditions 的 `if (desc.isStation)` 分支：
 *   num67 = 225  (15²)  普通站 ↔ 普通站
 *   num68 = 625  (25²)  采矿机
 *   num69 = 841  (29²)  任一方是星际物流塔
 *   num70 = 14297       轨道采集器
 * 用平方距离与阈值比较，命中 → EBuildCondition.TowerTooClose。
 *
 * 关键认知：这是**纯距离**规则，不走 buildColliders（OBB/SAT）。
 * 塔的建造盒只有 8×26×5.5 左右，但间距要求 15/29 m，远大于盒子。
 */

/** 造一个最小 graph（只需 stations） */
function makeGraph(stations) {
    return {
        stations: new Map(stations.map((s) => [s.index, s])),
    };
}

/** 造一座塔，offset 是蓝图网格坐标（1 格 ≈ 1.256637 m） */
function station(index, itemId, gx, gy, areaIndex = 0) {
    return {
        index,
        itemId,
        record: {index, itemId, areaIndex, localOffset: {x: gx, y: gy, z: 0}},
    };
}

/** 蓝图格 → 米（赤道，1 格 ≈ 1.256637 m）；文档用，单位换算由 blueprintPointToMeters 内部完成 */

test('普通站阈值 15 m：不够报、够了不报', () => {
    const close = checkStationSpacing(makeGraph([
        station(1, 2103, 0, 0),
        station(2, 2103, 10, 0),   // 约 12.6 m
    ]));
    assert.equal(close.length, 1);
    assert.equal(close[0].code, 'AN_W_STATION_TOO_CLOSE');
    assert.equal(close[0].minimum, 15);
    assert.ok(close[0].distance < 15);
    assert.ok(close[0].message.includes('TowerTooClose'));

    const far = checkStationSpacing(makeGraph([
        station(1, 2103, 0, 0),
        station(2, 2103, 15, 0),   // 约 18.8 m
    ]));
    assert.equal(far.length, 0);
});

test('任一方是星际物流塔 → 阈值 29 m（不是 15 m）', () => {
    // 25 m：普通站间距够、但星际塔不够，这是区分两档的关键值
    const warnings = checkStationSpacing(makeGraph([
        station(1, 2104, 0, 0),
        station(2, 2103, 20, 0),   // 约 25.1 m
    ]));
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].minimum, 29);

    // 30 m 超过 29 m
    assert.equal(checkStationSpacing(makeGraph([
        station(1, 2104, 0, 0),
        station(2, 2104, 24, 0),
    ])).length, 0);
});

test('采矿机 25 m、轨道采集器约 119.57 m', () => {
    const miner = checkStationSpacing(makeGraph([
        station(1, 2306, 0, 0),
        station(2, 2103, 18, 0),   // 约 22.6 m
    ]));
    assert.equal(miner[0].minimum, 25);

    const collector = checkStationSpacing(makeGraph([
        station(1, 2107, 0, 0),
        station(2, 2103, 50, 0),   // 约 62.8 m
    ]));
    assert.ok(Math.abs(collector[0].minimum - Math.sqrt(14297)) < 1e-6);
});

test('不同 area 的塔互不比较（跨区域用另一套坐标）', () => {
    const graph = makeGraph([
        station(1, 2103, 0, 0, 0),
        station(2, 2103, 5, 0, 1),
    ]);
    assert.equal(checkStationSpacing(graph).length, 0);
});

test('两塔完全同位置 → 距离 0，报错且不产生 NaN', () => {
    const graph = makeGraph([
        station(1, 2103, 10, 10),
        station(2, 2103, 10, 10),
    ]);
    const warnings = checkStationSpacing(graph);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].distance, 0);
    assert.ok(Number.isFinite(warnings[0].distance));
});

test('警告里带两个塔的 index，便于定位', () => {
    const graph = makeGraph([
        station(11, 2103, 0, 0),
        station(22, 2103, 8, 0),
    ]);
    const [w] = checkStationSpacing(graph);
    assert.deepEqual(w.stations, [11, 22]);
});
