/**
 * 生成器最终电力最小覆盖阶段。
 *
 * 行布局不再放 2201；机器/带/分拣器完成后，按整个档位最保守东西格距
 * （最靠赤道的纬行）求覆盖所有机器/分拣器的最小电塔集合。
 */

import {
    POWER_NODE_ITEM_ID, POWER_COVER_RADIUS, POWER_CONNECT_DISTANCE,
} from '../analysis/power.js';
import {
    BLUEPRINT_GRID_METERS,
} from '../analysis/coordinates.js';
import {
    selectPowerPoles, powerPoint, powerDistance, eastWestMetersFor,
} from '../analysis/power-cover.js';
import {getDefaultColliderCatalog} from '../analysis/collision/catalog.js';
import {colliderToLocalBox} from '../analysis/collision/frame.js';
import {ITEM_MODEL_INDEX} from '../preview/catalog.js';
import {LATITUDE_STEP} from '../preview/surface-mapping.js';

const MARGIN = 0;

/** 整个档位最保守的东西格距：取该档最靠赤道纬行。 */
export function conservativeEastWestMeters(band) {
    const wideRow = band.low <= 0 && band.high >= 0
        ? 0
        : (band.low > 0 ? band.low : band.high);
    return 200 * Math.cos(wideRow * LATITUDE_STEP) * (2 * Math.PI / (band.seg * 5));
}

function buildBlockedCells(placed, eastWestMeters) {
    const blocked = new Set();
    const catalog = getDefaultColliderCatalog();
    const ewAt = (y) => eastWestMetersFor(eastWestMeters, y);
    const mark = (x, y, margin = MARGIN) => {
        for (let dx = -margin; dx <= margin; dx += 1) {
            for (let dy = -margin; dy <= margin; dy += 1) {
                blocked.add(`${x + dx},${y + dy}`);
            }
        }
    };
    for (const building of placed.buildings) {
        if (building.type === 'belt') {
            // 带格可能是分数坐标（槽位精确端点/小数节距）——floor/ceil 邻域全部禁占，
            // 否则电杆候选整数格会贴着带节点（<0.3 m）造成粘贴碰撞
            const x0 = Math.floor(building.x);
            const x1 = Math.ceil(building.x);
            const y0 = Math.floor(building.y);
            const y1 = Math.ceil(building.y);
            for (const x of new Set([x0, x1])) {
                for (const y of new Set([y0, y1])) {
                    mark(x, y);
                }
            }
            continue;
        }
        if (building.type === 'inserter') {
            const x1 = Math.round(building.x);
            const y1 = Math.round(building.y);
            const x2 = Math.round(building.x2 ?? building.x);
            const y2 = Math.round(building.y2 ?? building.y);
            const steps = Math.abs(x2 - x1) + Math.abs(y2 - y1);
            for (let step = 0; step <= steps; step += 1) {
                const ratio = steps > 0 ? step / steps : 0;
                mark(Math.round(x1 + (x2 - x1) * ratio), Math.round(y1 + (y2 - y1) * ratio));
            }
            continue;
        }
        const model = catalog.resolve(building.itemId, ITEM_MODEL_INDEX[building.itemId] ?? 0);
        const colliders = model?.colliders?.length
            ? model.colliders
            : (model?.buildEnvelope ? [model.buildEnvelope] : []);
        let marked = false;
        for (const collider of colliders) {
            const box = colliderToLocalBox({
                itemId: building.itemId,
                modelIndex: ITEM_MODEL_INDEX[building.itemId] ?? 0,
                localOffset: {x: building.x, y: building.y, z: 0},
                yaw: building.yaw || 0,
            }, collider);
            if (!box) continue;
            const halfX = Math.abs(box.axes[0][0]) * box.half[0]
                + Math.abs(box.axes[1][0]) * box.half[1]
                + Math.abs(box.axes[2][0]) * box.half[2];
            const halfY = Math.abs(box.axes[0][1]) * box.half[0]
                + Math.abs(box.axes[1][1]) * box.half[1]
                + Math.abs(box.axes[2][1]) * box.half[2];
            const ew = ewAt(building.y);
            // box 用默认赤道格距构造：先把横向中心还原成建筑原点 + 碰撞盒偏移（米），
            // 再按该行实际东西格距换算成网格，避免高纬碰撞盒在网格里被低估。
            const cx = building.x + (box.center[0] - building.x * BLUEPRINT_GRID_METERS) / ew;
            const cy = box.center[1] / BLUEPRINT_GRID_METERS;
            const rx = halfX / ew;
            const ry = halfY / BLUEPRINT_GRID_METERS;
            for (let x = Math.floor(cx - rx); x <= Math.ceil(cx + rx); x += 1) {
                for (let y = Math.floor(cy - ry); y <= Math.ceil(cy + ry); y += 1) {
                    blocked.add(`${x},${y}`);
                }
            }
            marked = true;
        }
        if (!marked) mark(Math.round(building.x), Math.round(building.y), 1);
    }
    return blocked;
}

function collectConsumers(placed, eastWestMeters) {
    const targets = [];
    placed.buildings.forEach((building, index) => {
        if (building.type !== 'machine' && building.type !== 'inserter') return;
        targets.push({
            key: `${building.type}|${index}`,
            index,
            kind: building.type,
            x: building.x,
            y: building.y,
            point: powerPoint({x: building.x, y: building.y}, eastWestMeters),
        });
    });
    return targets;
}

function selectionCoversAll(selection, targets) {
    if (!selection?.selected) return false;
    if (!selection.connected) return false;
    for (const target of targets) {
        let covered = false;
        for (const pole of selection.selected) {
            if (powerDistance(pole.point, target.point) <= POWER_COVER_RADIUS + 1e-6) {
                covered = true;
                break;
            }
        }
        if (!covered) return false;
    }
    return true;
}

/**
 * 在 placed 上追加最小数量 2201；可能扩张/平移整个块。
 * 扩张/平移后不重新纬带贴合（电杆碰撞体积小，对块尺寸影响可忽略），
 * 调用方沿用电力阶段前的贴合结果。
 * @param {{band: object, eastWestMeters?: number|((y:number)=>number)}} args
 *   eastWestMeters：显式东西格距覆盖；数字=档内极值/旧调用，函数=逐行实际格距
 *   （anchorBasis 模块按推荐纬度传入）。缺省按整个档位最宽（最靠赤道纬行）计算，
 *   保证任意粘贴纬度都能覆盖。
 * @returns {{ok:true, placed, stats}|{ok:false, code, message}}
 */
export function placeGeneratedPower(placed, {band, eastWestMeters, maxExpand = 8} = {}) {
    const spacing = typeof eastWestMeters === 'function'
        ? eastWestMeters
        : (Number.isFinite(eastWestMeters) && eastWestMeters > 0
            ? eastWestMeters
            : conservativeEastWestMeters(band));
    const targets = collectConsumers(placed, spacing);
    const blocked = buildBlockedCells(placed, spacing);
    let selection = null;
    let lastTrial = null;
    let expansion = 0;
    for (expansion = 0; expansion <= maxExpand; expansion += 1) {
        const bounds = {
            minX: -expansion,
            minY: -expansion,
            maxX: placed.width - 1 + expansion,
            maxY: placed.height - 1 + expansion,
        };
        const trial = selectPowerPoles({
            targets,
            blocked,
            bounds,
            eastWestMeters: spacing,
            coverRadius: POWER_COVER_RADIUS,
            connectDistance: POWER_CONNECT_DISTANCE,
            existingPoles: [],
        });
        lastTrial = trial;
        if (trial.selected && selectionCoversAll(trial, targets)) {
            selection = trial;
            break;
        }
    }
    if (!selection) {
        return {
            ok: false,
            code: 'GEN_E_POWER_LAYOUT',
            message: `无法在现有块及 ±${maxExpand} 格内用 2201 覆盖全部 ${targets.length} 个用电设备`
                + `（最后方案 ${lastTrial?.selected?.length ?? 0} 塔，连通 ${lastTrial?.connected ? '是' : '否'}）`,
        };
    }

    const poles = selection.selected.map((entry) => ({
        type: 'pole',
        itemId: POWER_NODE_ITEM_ID,
        x: entry.x,
        y: entry.y,
        z: 0,
        yaw: 0,
    }));
    const all = [...placed.buildings, ...poles];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const building of all) {
        minX = Math.min(minX, building.x);
        minY = Math.min(minY, building.y);
        maxX = Math.max(maxX, building.x);
        maxY = Math.max(maxY, building.y);
        if (building.type === 'inserter') {
            minX = Math.min(minX, building.x2 ?? building.x);
            minY = Math.min(minY, building.y2 ?? building.y);
            maxX = Math.max(maxX, building.x2 ?? building.x);
            maxY = Math.max(maxY, building.y2 ?? building.y);
        }
    }
    if (minX < 0 || minY < 0) {
        for (const building of all) {
            building.x -= minX;
            building.y -= minY;
            if (building.type === 'inserter') {
                building.x2 -= minX;
                building.y2 -= minY;
            }
        }
        maxX -= minX;
        maxY -= minY;
    }
    placed.buildings = all;
    placed.width = maxX + 1;
    placed.height = maxY + 1;
    placed.stats.poles = poles.length;
    placed.stats.powerOptimal = selection.optimal;
    placed.stats.powerLowerBound = selection.lowerBound;
    placed.stats.powerExpansion = expansion;
    return {ok: true, placed, stats: selection};
}
