/**
 * 机器等级排序与占流分摊（单排/双排共用）。
 *
 * 单排按物理东西端调换；双排按 U 形输入路线（下排东→西，上排西→东）排序，
 * 路线起点为来源端，终点为最远端。两排权重合计仍为 1，不重复计量整条边。
 */

/**
 * 生成后的设备等级调换：把高等级设备放到“限制原料入口”的最远端。
 *
 * specs 为一条机器行上的设备规格（levelIndex/capacity/itemId）。返回新顺序，不修改入参。
 * westRatio / eastRatio 是从西/东端进入的原料最小供应率（null=该方向没有原料入口）。
 *  - 单侧供应不足：最高等级换到该侧最远端（西侧入口 → 东端；东侧入口 → 西端）；
 *  - 双侧都不足且供应率相等：两端各放一台最高等级（两台高等级设备）；
 *  - 双侧都不足但不等：只调换供应率较低一侧的远端。
 * 一个方向只调换一台：即使双排/对称布置，分拣器端口在带上有前后顺序，最远端唯一。
 */
export function arrangeMachineLevels(specs, {westRatio = null, eastRatio = null} = {}) {
    if (specs.length <= 1) return specs.slice();
    const sorted = specs.slice().sort((a, b) => a.capacity - b.capacity || a.levelIndex - b.levelIndex);
    const sides = [];
    if (Number.isFinite(westRatio)) sides.push({side: 'west', ratio: westRatio});
    if (Number.isFinite(eastRatio)) sides.push({side: 'east', ratio: eastRatio});
    const starved = sides.filter((entry) => entry.ratio < 1 - 1e-9);
    if (starved.length === 0) return sorted;

    const highAt = new Set();
    if (starved.length === 1) {
        highAt.add(starved[0].side === 'west' ? 'east' : 'west');
    } else {
        const [a, b] = starved;
        if (Math.abs(a.ratio - b.ratio) <= 1e-6) {
            highAt.add('west');
            highAt.add('east');
        } else {
            const lower = a.ratio < b.ratio ? a : b;
            highAt.add(lower.side === 'west' ? 'east' : 'west');
        }
    }

    if (highAt.has('west') && highAt.has('east')) {
        if (sorted.length === 2) return [sorted[1], sorted[0]];
        const middle = sorted.slice(0, sorted.length - 2);
        return [sorted[sorted.length - 1], ...middle, sorted[sorted.length - 2]];
    }
    if (highAt.has('west')) {
        return [sorted[sorted.length - 1], ...sorted.slice(0, sorted.length - 1)];
    }
    // 仅东端欠载：升序本身已经把最高等级放在东端。
    return sorted;
}

/**
 * 把一块机器行的实际执行量（基础等级设备当量）分到各台设备。
 * 从来源端开始依次跑满，剩余量只让最远端一台欠载；返回归一化权重（和=1）。
 */
export function allocateMachineUnits(specs, actualUnits, sourceSide = 'west') {
    const capacities = specs.map((spec) => spec.capacity);
    const totalCapacity = capacities.reduce((sum, value) => sum + value, 0);
    const target = Math.max(0, Math.min(actualUnits, totalCapacity));
    const units = new Array(specs.length).fill(0);
    const order = specs.map((_, index) => index);
    if (sourceSide === 'east') order.reverse();
    let remaining = target;
    for (const index of order) {
        if (remaining <= 1e-9) break;
        const take = Math.min(capacities[index], remaining);
        units[index] = take;
        remaining -= take;
    }
    const sum = units.reduce((acc, value) => acc + value, 0);
    return sum > 0 ? units.map((value) => value / sum) : units;
}
