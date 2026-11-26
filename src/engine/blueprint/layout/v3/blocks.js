/**
 * 产线块原型（corridor block）——生成器重做的第一块积木。
 *
 * 结构与用户 2026-11-18 手绘骨架逐格一致（6 台制造台 + 中间三条直带）：
 *
 *   下排机器 [M] [M] [M]        yaw 180（输入面朝走廊）
 *   ─ 输入带A（需求最大）──→西   y=4，跨度 1 喂下排输入槽 8
 *   ─ 输入带B ───────────→西   y=5，跨度 2 喂下排输入槽 7
 *   ─ 输出带 ────────────→西   y=6，跨度 1 收上排输出槽 0
 *   上排机器 [M] [M] [M]        yaw 180（输出面朝走廊），整排 x−1 与下排错位
 *
 * 约定（用户口径）：
 *  - 中间三条共享直带 = 产线的 2 入 1 出；带归属按需求量降序（需求最大的输入走
 *    离下排最近的 y=4 带）；
 *  - 上排的输入、下排的输出不在本块内布带——它们由相邻块/上下走廊直通，
 *    本块只是 (排 + 走廊) 镶嵌单元中的一格；
 *  - 带方向先固定向西；最终方向由块排布算法决定；
 *  - 先定带、再接分拣器；错位一格让同一条带上的取/放分拣器 x 交错不打架。
 *
 * 本模块只做几何与选型（原型，未接入主流水线）：重做后的生成器将以
 * buildCorridorBlock 为块模板，接旋转/镜像打包与块间直连。
 */

import {planGeneratorInserterArm} from '../../inserter-sizing.js';
import {BELT_ITEM_ID, DEFAULT_SLOTS} from '../geometry.js';
import {BLUEPRINT_GRID_METERS} from '../../analysis/coordinates.js';
import {ITEM_MODEL_INDEX} from '../../preview/catalog.js';

// 制造台长边端口位（碰撞目录 slotPoses）：局部 (±1 m, ∓1.1 m) → 网格 ±0.796/±0.875
const SLOT_DX = 1 / BLUEPRINT_GRID_METERS;
const SLOT_DY = 1.1 / BLUEPRINT_GRID_METERS;
const ROW_GAP = 6; // 上下排中心距（走廊容 3 条带）

/**
 * 构建一个“三接口产线块”（同配方上下两排 + 中间三条共享直带）。
 *
 * @param {Object} params
 * @param {number} params.count 每排机器数
 * @param {number} params.spacing 行内机器间距（制造台 4 / 熔炉 3）
 * @param {number} params.machineItemId 机器物品 ID
 * @param {number} params.recipeId 游戏配方 ID
 * @param {{item:string, rate:number}[]} params.inputs 输入（1~2 种，按需求降序排列）
 * @param {{item:string, rate:number}} params.output 输出
 * @param {number} params.beltLevel 传送带等级 1..3
 * @param {number[]} params.inserterLevels 允许分拣器等级
 * @param {number} params.safety 安全线
 * @returns {{buildings:Array, interfaces:Array, width:number, height:number}}
 *   buildings 为布局内部记录（含 key/inputObjKey/outputObjKey），
 *   interfaces 为块接口（各带的进/出端点，供排布后块间直连）。
 */
export function buildCorridorBlock({
    count, spacing, machineItemId, recipeId,
    inputs, output, beltLevel, inserterLevels, safety,
}) {
    if (!(count >= 1)) throw new Error('产线块 count 必须 ≥ 1');
    if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > 2) {
        throw new Error('产线块只支持 1~2 种输入（走廊三条带 = 2入1出）');
    }
    const sortedInputs = [...inputs].sort((a, b) => b.rate - a.rate);
    const lowerY = 2;                    // 骨架：下排中心 y=2
    const upperY = lowerY + ROW_GAP;     // 8
    const lowerX0 = spacing;            // 骨架：4,8,12
    const upperX0 = spacing - 1;         // 骨架：3,7,11（错位一格）
    const westX = upperX0 - 2;           // 骨架：1
    const eastX = lowerX0 + (count - 1) * spacing + 1; // 骨架：13

    const buildings = [];
    const machineAt = (mx, my, key) => buildings.push({
        type: 'machine', itemId: machineItemId, x: mx, y: my, z: 0,
        yaw: 180, recipeId, key,
    });
    const lowerMachines = [];
    const upperMachines = [];
    for (let i = 0; i < count; i += 1) {
        const lower = {x: lowerX0 + i * spacing, y: lowerY};
        const upper = {x: upperX0 + i * spacing, y: upperY};
        lowerMachines.push(lower);
        upperMachines.push(upper);
        machineAt(lower.x, lower.y, `m:low:${i}`);
        machineAt(upper.x, upper.y, `m:up:${i}`);
    }

    // 三条直带：向西流（首格=东端，尾格=西端）；带格整数，便于接口对齐
    const laneAt = (y, key) => {
        for (let x = eastX; x >= westX; x -= 1) {
            const cell = {
                type: 'belt', itemId: BELT_ITEM_ID[beltLevel], x, y, z: 0,
                yaw: 270, outputObjKey: x > westX ? `${key}:${x - 1}` : null,
                outputToSlot: DEFAULT_SLOTS.outputToSlot, key: `${key}:${x}`,
            };
            buildings.push(cell);
        }
        return {westX, eastX, y};
    };
    const inLanes = sortedInputs.map((input, k) => (
        {...input, ...laneAt(lowerY + 2 + k, `in:${k}`)}
    ));
    const outLane = {...output, ...laneAt(lowerY + 4, 'out:0')};

    const beltCellAt = (x, y) => buildings.find((b) => b.type === 'belt' && b.x === x && b.y === y) || null;

    // 分拣器：先带、后分拣器；满速份额 = 带流量 / 机器数
    const inserterOf = (belt, machineEnd, machineKey, slotIndex, kind, share) => {
        const dx = belt.x - machineEnd.x;
        const dy = belt.y - machineEnd.y;
        const span = Math.max(1, Math.round(Math.hypot(dx, dy)));
        const arm = planGeneratorInserterArm(share, span, inserterLevels, safety);
        if (!arm.level) return null;
        const yawBase = kind === 'in' ? belt : machineEnd;
        const record = {
            type: 'inserter', level: arm.level, span,
            inputObjKey: kind === 'in' ? belt.key : machineKey,
            outputObjKey: kind === 'in' ? machineKey : belt.key,
            inputFromSlot: kind === 'in' ? DEFAULT_SLOTS.inserterInputFromSlot : slotIndex,
            outputToSlot: kind === 'in' ? slotIndex : DEFAULT_SLOTS.inserterOutputToSlot,
        };
        if (kind === 'in') {
            record.x = belt.x; record.y = belt.y;
            record.x2 = machineEnd.x; record.y2 = machineEnd.y;
        } else {
            record.x = machineEnd.x; record.y = machineEnd.y;
            record.x2 = belt.x; record.y2 = belt.y;
        }
        record.yaw = record.yaw2 = inserterYawOf(yawBase, kind === 'in'
            ? {x: machineEnd.x, y: machineEnd.y} : {x: belt.x, y: belt.y});
        buildings.push(record);
        return record;
    };
    function inserterYawOf(from, to) {
        const deg = (Math.atan2(to.x - from.x, to.y - from.y) * 180) / Math.PI;
        return Math.round((((deg % 360) + 360) % 360) * 1000) / 1000;
    }

    // 下排输入：槽 8（x=mx−SLOT_DX）/ 槽 7（x=mx），输入面朝走廊（y = mY+SLOT_DY）
    const inserters = {in: 0, out: 0};
    for (const [k, lane] of inLanes.entries()) {
        const slotIndex = k === 0 ? 8 : 7;
        for (const machine of lowerMachines) {
            const slotX = k === 0 ? machine.x - SLOT_DX : machine.x;
            const machineEnd = {x: slotX, y: machine.y + SLOT_DY};
            const belt = beltCellAt(Math.round(slotX), lane.y);
            if (!belt) throw new Error(`输入带格缺失 @(${Math.round(slotX)},${lane.y})`);
            if (inserterOf(belt, machineEnd, `m:low:${lowerMachines.indexOf(machine)}`,
                slotIndex, 'in', lane.rate / count)) inserters.in += 1;
        }
    }
    // 上排输出：槽 0（x=mx+SLOT_DX），输出面朝走廊（y = mY−SLOT_DY）
    for (const [i, machine] of upperMachines.entries()) {
        const machineEnd = {x: machine.x + SLOT_DX, y: machine.y - SLOT_DY};
        const belt = beltCellAt(Math.round(machineEnd.x), outLane.y);
        if (!belt) throw new Error(`输出带格缺失 @(${Math.round(machineEnd.x)},${outLane.y})`);
        if (inserterOf(belt, machineEnd, `m:up:${i}`, 0, 'out', outLane.rate / count)) inserters.out += 1;
    }

    // 块接口：输入带东端（供料进）、输出带西端（成品出）；带方向由排布阶段决定
    const interfaces = [
        ...inLanes.map((lane, k) => ({
            kind: 'in', item: lane.item, rate: lane.rate, k,
            x: lane.eastX, y: lane.y, end: 'head',
        })),
        {kind: 'out', item: outLane.item, rate: outLane.rate, k: 0,
            x: outLane.westX, y: outLane.y, end: 'tail'},
    ];

    return {
        buildings,
        interfaces,
        inserters,
        width: eastX - westX + 1,
        height: upperY + 2,
        lowerY, upperY, westX, eastX,
    };
}

/**
 * 产线块 → 可编码的蓝图 Document（v2 记录；area 覆盖块外框）。
 * @param {Object} block buildCorridorBlock 的返回值
 * @param {Object} options {name, gameVersion, itemIdByName}
 */
export function corridorBlockDocument(block, {name = 'corridor-block', gameVersion = '0.10.35.29151'} = {}) {
    const records = block.buildings.map((b, i) => {
        const index = i + 1;
        const modelIndex = ITEM_MODEL_INDEX[b.itemId] ?? 0;
        const base = {
            num: -102, recordLayout: 'v2', index, itemId: b.itemId, modelIndex, areaIndex: 0,
            localOffset: {x: b.x, y: b.y, z: b.z || 0},
            yaw: b.yaw || 0, tilt: 0, pitch: 0,
            localOffset2: {x: b.x2 ?? b.x, y: b.y2 ?? b.y, z: b.z || 0},
            yaw2: b.yaw2 ?? (b.yaw || 0), tilt2: 0, pitch2: 0,
            outputObjIdx: -1, inputObjIdx: -1,
            outputToSlot: b.outputToSlot ?? 0, inputFromSlot: b.inputFromSlot ?? -1,
            outputFromSlot: 0, inputToSlot: b.type === 'machine' ? 1 : -1,
            outputOffset: 0, inputOffset: 0,
            recipeId: b.type === 'machine' ? (b.recipeId || 0) : 0,
            filterId: 0,
            parameters: b.type === 'inserter' ? [b.span] : (b.type === 'machine' ? [0] : []),
            content: '',
        };
        if (b.type === 'inserter') {
            base.itemId = 2010 + b.level;
        }
        return {b, record: base};
    });
    const keyToIndex = new Map(records.map(({b, record}) => [b.key, record.index]));
    const buildings = records.map(({b, record}) => {
        if (b.inputObjKey) record.inputObjIdx = keyToIndex.get(b.inputObjKey) ?? -1;
        if (b.outputObjKey) record.outputObjIdx = keyToIndex.get(b.outputObjKey) ?? -1;
        return record;
    });
    return {
        envelopeVersion: 1,
        binaryVersion: 2,
        name,
        description: '产线块原型（三接口走廊直带）',
        author: 'dsp-calc-blocks',
        gameVersion,
        createdAt: localIsoNow(),
        checksum: '',
        checksumValid: false,
        cursorOffset: {x: 0, y: 0},
        cursorTargetArea: 0,
        dragBoxSize: {x: block.width, y: block.height},
        primaryAreaIndex: 0,
        areas: [{
            index: 0, parentIndex: -1, tropicAnchor: 0, areaSegments: 200,
            anchorLocalOffsetX: 0, anchorLocalOffsetY: 0,
            width: block.width, height: block.height,
        }],
        buildings,
    };
}

/** 本地墙钟时间 → 编码器 createdAt（与主生成器同口径） */
function localIsoNow() {
    const d = new Date();
    const pad = (n, width = 2) => String(n).padStart(width, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
        + `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
        + `.${pad(d.getMilliseconds(), 3)}Z`;
}
