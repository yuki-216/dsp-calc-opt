/**
 * 双排密度技术（首版：参考项目通用相向双排的整数网格版）。
 *
 * 拓扑：
 *   上排输入带  ─────────→
 *   上排机器    [M] [M] [M]   yaw+180
 *   共享输出带  ─────────→   （上下排共同喂）
 *   下排机器    [M] [M] [M]   yaw
 *   下排输入带  ←─────────   （东端进，向西）
 *
 * 输入是一条连续 U 形带：下排东端进 → 西行 → 西侧 U 桥 → 上排东行。
 * 输出每条物料一条共享带，位于两排之间；上下排输出臂错位，避免同格。
 *
 * 首版范围：机器类型 1/2/4/6（研究站 5×5、每侧 3 槽），1~3 输入/输出道。
 * 每个物料每台机器只放 1 臂；容量不足由分拣器选型自动升级并提示。
 * 研究站只接底层端口，双排上层机器的堆叠层由 row-layout 的栈发射器补齐。
 */

import {allocateMachineUnits} from '../machine-levels.js';

const SUPPORTED_KINDS = new Set([1, 2, 4, 6]);

// 输入道在机器侧面的物理 X 偏移（相对中心）。1/2/3 道时居中排开。
const INPUT_OFFSETS = {
    1: [0],
    2: [-1, 0],
    3: [-1, 0, 1],
};

// 输出共享带：下排从西侧起排；上排用不同的偏移，保证同一道上下两排不共格。
const LOWER_OUTPUT_OFFSETS = {
    1: [-1],
    2: [-1, 0],
    3: [-1, 0, 1],
};
const UPPER_OUTPUT_OFFSETS = {
    1: [1],
    2: [0, 1],
    3: [0, 1, -1],
};

/** 双排资格：配方/机器类型/道数/输入输出不回流。 */
export function doubleRowEligible(row, plan) {
    if (!SUPPORTED_KINDS.has(row.kind)) return false;
    if (!(row.count > 1)) return false;
    if (plan.inLanes.length < 1 || plan.inLanes.length > 3) return false;
    if (plan.outLanes.length < 1 || plan.outLanes.length > 3) return false;
    const inputs = Object.keys(row.inputs || {});
    const outputs = Object.keys(row.outputs || {});
    if (inputs.some((item) => outputs.includes(item))) return false;
    const laneInputs = new Set(plan.inLanes.map((lane) => lane.item));
    if (plan.outLanes.some((lane) => laneInputs.has(lane.item))) return false;
    return true;
}

/**
 * 生成双排 plan；不满足条件返回 null（调用方回退单排）。
 * @param {Object} row buildMachineRows 的逻辑行
 * @param {Object} basePlan row-layout 已排好的单排基础计划（含 inLanes/outLanes/mY）
 * @param {Object} ctx {specs, actualUnits}
 */
export function planDoubleRow(row, basePlan, {specs, actualUnits, density = {}}) {
    if (!doubleRowEligible(row, basePlan)) return null;
    if (!Array.isArray(specs) || specs.length !== row.count) return null;
    // link 输入双排的 feeder 会走东侧走廊；复杂蓝图里可能与既有竖段交叉。
    // 首版允许“只 source 输入双排”的回退档位。
    if (density?.doubleRowLink === false && basePlan.inLanes.some((lane) => lane.mode === 'link')) {
        return null;
    }

    const {halfAcross, spacing, size, geo} = basePlan;
    const nIn = basePlan.inLanes.length;
    const nOut = basePlan.outLanes.length;
    // 宽机器（研究站 5 格）的左缘比 3 格机器更靠西，U 形回程列需要再外扩，
    // 否则 x=-1 的竖段会穿过机器占格。
    const uExtra = Math.max(0, Math.floor(size.along / 2) - 1);
    const lowerCount = Math.ceil(row.count / 2);
    const upperCount = row.count - lowerCount;
    const maxCount = Math.max(lowerCount, upperCount);
    const rowSpan = (maxCount - 1) * spacing + size.along;
    const laneEnd = (maxCount - 1) * spacing + 1 + Math.floor(size.along / 2);

    const mYLower = basePlan.mY;
    const outY0 = basePlan.outLanes[0].y;
    const outYLast = basePlan.outLanes[nOut - 1].y;
    const axisY = (outY0 + outYLast) / 2;
    const mYUpper = 2 * axisY - mYLower;
    const yMin = mYLower - halfAcross - nIn;
    const yMax = mYUpper + halfAcross + nIn;

    const inputOffsets = INPUT_OFFSETS[nIn];
    const lowerOutputOffsets = LOWER_OUTPUT_OFFSETS[nOut];
    const upperOutputOffsets = UPPER_OUTPUT_OFFSETS[nOut];
    const inputs = basePlan.inLanes.map((lane, k) => ({
        ...lane,
        lowerY: mYLower - halfAcross - 1 - k,
        upperY: mYUpper + halfAcross + 1 + k,
        uCol: -1 - k - uExtra,
        armOffset: inputOffsets[k],
    }));
    const outputs = basePlan.outLanes.map((lane, k) => ({
        ...lane,
        lowerOffset: lowerOutputOffsets[k],
        upperOffset: upperOutputOffsets[k],
        lowerDist: k + 1,
        upperDist: nOut - k,
    }));

    // 等级沿 U 形路线排：下排东→西，然后上排西→东；路线终点=上排东端。
    const routeSpecs = specs.slice().sort((a, b) => a.capacity - b.capacity || a.levelIndex - b.levelIndex);
    const routeWeights = allocateMachineUnits(routeSpecs, actualUnits, 'west');
    const machines = [];
    for (let i = 0; i < lowerCount; i += 1) {
        const routePos = lowerCount - 1 - i;
        machines.push({
            side: 'lower',
            i,
            x: 1 + i * spacing,
            y: mYLower,
            yaw: geo.yaw,
            mirrored: false,
            spec: routeSpecs[routePos],
            weight: routeWeights[routePos],
        });
    }
    for (let i = 0; i < upperCount; i += 1) {
        const routePos = lowerCount + i;
        machines.push({
            side: 'upper',
            i,
            x: 1 + i * spacing,
            y: mYUpper,
            yaw: (geo.yaw + 180) % 360,
            mirrored: true,
            spec: routeSpecs[routePos],
            weight: routeWeights[routePos],
        });
    }

    return {
        kind: 'double',
        lowerCount,
        upperCount,
        mYLower,
        mYUpper,
        yMin,
        yMax,
        rowSpan,
        laneEnd,
        halfAcross,
        uExtra,
        inputs,
        outputs,
        machines,
        routeSpecs,
        routeWeights,
        installedCapacity: row.installedCapacity,
        actualUnits,
    };
}
