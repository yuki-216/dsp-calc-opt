/**
 * 建造碰撞目录：游戏 0.10.35.29151 / build 25955035 的数值建造盒。
 *
 * 数据来自 `data/game-colliders-25955035.json`（源项目脚本从游戏资源提取，
 * 只含数值，不含模型/美术/反编译代码）。目录按 modelIndex 查表，并核对 itemId
 * 映射；未知物品或模型一律返回 null，由分析器标记“未验证”，不得默认无碰撞。
 */

import colliderJson from './data/game-colliders-25955035.json' with {type: 'json'};

const EXPECTED_SCHEMA = 'dsp-build-colliders/v1';
const EXPECTED_BUILD = '25955035';
const EXPECTED_ASSEMBLY_SHA = 'ef314425dade51f529f184f07be136cd3c2660a6a81515603c7226fbe7ab1d8c';

let cached = null;

/**
 * 从 JSON 建立只读目录。
 * @param {Object} raw
 * @returns {Object}
 */
export function createColliderCatalog(raw) {
    if (!raw || raw.schema !== EXPECTED_SCHEMA) {
        throw new Error(`碰撞目录 schema 无效：${raw?.schema}`);
    }
    if (raw.mappingVerified !== true) {
        throw new Error('碰撞目录物品/模型映射未核对');
    }
    if (raw.source?.steamBuildId !== EXPECTED_BUILD || raw.source?.assemblySha256 !== EXPECTED_ASSEMBLY_SHA) {
        throw new Error('碰撞目录版本/程序集哈希与预期不符');
    }
    const models = new Map();
    const byItem = new Map();
    for (const [key, model] of Object.entries(raw.models || {})) {
        const modelId = Number(key);
        if (!Number.isInteger(modelId) || modelId <= 0 || model.mappingVerified !== true) continue;
        if (!Array.isArray(model.items) || model.items.length === 0) continue;
        const colliders = Array.isArray(model.buildColliders) ? model.buildColliders : [];
        const entry = {
            modelId,
            items: model.items.slice(),
            colliders,
            buildEnvelope: model.buildCollider || null,
            geometry: model.prefabGeometry || null,
        };
        models.set(modelId, entry);
        for (const itemId of model.items) {
            if (!byItem.has(itemId)) byItem.set(itemId, []);
            byItem.get(itemId).push(entry);
        }
    }
    return {
        version: raw.source?.gameVersion || '',
        buildId: raw.source?.steamBuildId || '',
        assemblySha256: raw.source?.assemblySha256 || '',
        models,
        byItem,
        /**
         * 按 itemId/modelIndex 取模型；modelIndex 缺失时仅当物品唯一映射才返回。
         * @param {number} itemId
         * @param {number} [modelIndex]
         * @returns {Object|null}
         */
        resolve(itemId, modelIndex) {
            if (Number.isInteger(modelIndex) && modelIndex > 0) {
                const model = models.get(modelIndex);
                if (model && model.items.includes(itemId)) return model;
                return null;
            }
            const candidates = byItem.get(itemId);
            return candidates && candidates.length === 1 ? candidates[0] : null;
        },
    };
}

/** 默认目录（懒加载，模块导入不解析 284KB JSON 两次） */
export function getDefaultColliderCatalog() {
    if (!cached) cached = createColliderCatalog(colliderJson);
    return cached;
}

export const COLLIDER_CATALOG_META = {
    schema: EXPECTED_SCHEMA,
    buildId: EXPECTED_BUILD,
    assemblySha256: EXPECTED_ASSEMBLY_SHA,
};
