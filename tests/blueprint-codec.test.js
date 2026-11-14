import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';

import {
    decodeBlueprint,
    encodeBlueprint,
    decodeBinary,
    unzip,
    withItemIcons,
    md5f,
    BlueprintError,
} from '../src/engine/blueprint/codec/index.js';

/**
 * 测试向量来源：dyson-sphere-box 仓库（gitee.com/Dark-Skl/dyson-sphere-box，MIT, DarkSKL）。
 * - refinery-same-side.txt：helper/blueprint/density/data（Go 侧断言过 13 建筑/1 区域/200 段）
 * - dense-73125-proliferator.txt：社区超密度蓝图，与其 Go 解码记录 reference-units.json
 *   （sourceSha256 锁定）逐字段对照。
 */
const FIXTURE_DIR = new URL('./fixtures/blueprint/', import.meta.url);
const REFINERY_TEXT = readFileSync(new URL('refinery-same-side.txt', FIXTURE_DIR), 'utf8').trim();
const DENSE_TEXT = readFileSync(new URL('dense-73125-proliferator.txt', FIXTURE_DIR), 'utf8').trim();
const REFERENCE_UNITS = JSON.parse(readFileSync(new URL('reference-units.json', FIXTURE_DIR), 'utf8'));

/** 构造最小合成文档（v2 记录为主），供往返与错误路径测试 */
function makeSyntheticDoc() {
    return {
        envelopeVersion: 1,
        binaryVersion: 2,
        name: '测试蓝图',
        description: '含中文与,逗号',
        author: 'tester',
        gameVersion: '0.10.35.29151',
        createdAt: '',
        checksum: '',
        checksumValid: false,
        cursorOffset: {x: 0, y: 0},
        cursorTargetArea: 0,
        dragBoxSize: {x: 10, y: 10},
        primaryAreaIndex: 0,
        areas: [{
            index: 0, parentIndex: -1, tropicAnchor: 0, areaSegments: 200,
            anchorLocalOffsetX: 0, anchorLocalOffsetY: 0, width: 10, height: 10,
        }],
        buildings: [
            // 传送带 v2（只写 Tilt）
            {
                num: -102, recordLayout: 'v2', index: 1, itemId: 2001, modelIndex: 35, areaIndex: 0,
                localOffset: {x: 1.5, y: 2.5, z: 0}, yaw: 90, tilt: 0, pitch: 0,
                localOffset2: {x: 1.5, y: 2.5, z: 0}, yaw2: 90, tilt2: 0, pitch2: 0,
                outputObjIdx: 2, inputObjIdx: -1,
                outputToSlot: 1, inputFromSlot: -1, outputFromSlot: 0, inputToSlot: -1,
                outputOffset: 0, inputOffset: 0, recipeId: 0, filterId: 0, parameters: [], content: '',
            },
            // 分拣器 v2（双端点）
            {
                num: -102, recordLayout: 'v2', index: 2, itemId: 2011, modelIndex: 36, areaIndex: 0,
                localOffset: {x: 3, y: 2, z: 0}, yaw: 0, tilt: 0.5, pitch: 0,
                localOffset2: {x: 4, y: 2, z: 0}, yaw2: 0, tilt2: 0.5, pitch2: 0,
                outputObjIdx: -1, inputObjIdx: 1,
                outputToSlot: -1, inputFromSlot: 0, outputFromSlot: 0, inputToSlot: -1,
                outputOffset: 0, inputOffset: 0, recipeId: 0, filterId: 0, parameters: [1, 2, 3], content: '机器备注',
            },
            // 机器 v2（带配方/参数/content）
            {
                num: -102, recordLayout: 'v2', index: 5, itemId: 2303, modelIndex: 37, areaIndex: 0,
                localOffset: {x: 6.5, y: 3.5, z: 0}, yaw: 180, tilt: 0, pitch: 0,
                localOffset2: {x: 6.5, y: 3.5, z: 0}, yaw2: 180, tilt2: 0, pitch2: 0,
                outputObjIdx: -1, inputObjIdx: -1,
                outputToSlot: -1, inputFromSlot: -1, outputFromSlot: -1, inputToSlot: -1,
                outputOffset: 0, inputOffset: 0, recipeId: 1, filterId: 0, parameters: [], content: '',
            },
            // v1-old 记录
            {
                num: -100, recordLayout: 'v1-old', index: 7, itemId: 2101, modelIndex: 62, areaIndex: 0,
                localOffset: {x: 8, y: 1, z: 0}, yaw: 0, tilt: 0, pitch: 0,
                localOffset2: {x: 9, y: 1, z: 0}, yaw2: 0, tilt2: 0, pitch2: 0,
                outputObjIdx: -1, inputObjIdx: -1,
                outputToSlot: -1, inputFromSlot: -1, outputFromSlot: -1, inputToSlot: -1,
                outputOffset: 0, inputOffset: 0, recipeId: 0, filterId: 0, parameters: [], content: '',
            },
            // legacy 记录（Index 必须大于 -100）
            {
                num: 8, recordLayout: 'legacy', index: 8, itemId: 2003, modelIndex: 35, areaIndex: 0,
                localOffset: {x: 9.5, y: 1.5, z: 0}, yaw: 270, tilt: 0, pitch: 0,
                localOffset2: {x: 10.5, y: 1.5, z: 0}, yaw2: 270, tilt2: 0, pitch2: 0,
                outputObjIdx: -1, inputObjIdx: -1,
                outputToSlot: -1, inputFromSlot: -1, outputFromSlot: -1, inputToSlot: -1,
                outputOffset: 0, inputOffset: 0, recipeId: 0, filterId: 0, parameters: [], content: '',
            },
        ],
        patch: 1,
        reform: null,
        trailingBytes: 0,
        rawTail: new Uint8Array(0),
        envelopeFields: [],
        originalGzip: new Uint8Array(0),
        summary: {buildingCount: 5, areaCount: 1, itemCounts: {}},
    };
}

/**
 * float32 语义的深度相等：JSON 记录里是 Go 的 float32 最短十进制表示（如 16.842525），
 * 解码侧是同一 float32 的精确 float64 升位值（如 16.842525482177734），按 Math.fround 归一后必须相同。
 */
function deepEqualF32(actual, expected) {
    if (typeof actual === 'number' && typeof expected === 'number') {
        if (actual === expected) return true;
        return Math.fround(actual) === Math.fround(expected);
    }
    if (Array.isArray(actual) && Array.isArray(expected)) {
        return actual.length === expected.length && actual.every((v, i) => deepEqualF32(v, expected[i]));
    }
    if (actual && expected && typeof actual === 'object' && typeof expected === 'object') {
        const ka = Object.keys(actual);
        const kb = Object.keys(expected);
        return ka.length === kb.length && ka.every((k) => deepEqualF32(actual[k], expected[k]));
    }
    return actual === expected;
}

/** 断言抛出指定错误码的 BlueprintError */
function assertErrorCode(fn, code) {
    try {
        fn();
    } catch (err) {
        assert.ok(err instanceof BlueprintError, `应抛 BlueprintError，实际 ${err}`);
        assert.equal(err.code, code);
        return err;
    }
    assert.fail(`应抛出 ${code}`);
}

test('MD5F 与标准 MD5 不同（游戏变体的存在性护栏）', () => {
    const data = new TextEncoder().encode('BLUEPRINT:1,10');
    const standard = createHash('md5').update(data).digest('hex').toUpperCase();
    const ours = md5f(data);
    assert.notEqual(ours, standard, '游戏改写了初始状态/K 表，实现不能退化成标准 MD5');
    assert.equal(ours, md5f(data));
    assert.match(ours, /^[0-9A-F]{32}$/);
});

test('炼油厂蓝图：严格解码（v0 信封，含 MD5F 校验）', () => {
    const doc = decodeBlueprint(REFINERY_TEXT, true);
    assert.equal(doc.checksumValid, true);
    assert.equal(doc.envelopeVersion, 0);
    assert.equal(doc.name, '炼油厂');
    assert.equal(doc.gameVersion, '0.10.33.27026');
    // 对齐参考仓库 helper/blueprint/density/refinery.go 的硬断言
    assert.equal(doc.summary.buildingCount, 13);
    assert.equal(doc.areas.length, 1);
    assert.equal(doc.areas[0].areaSegments, 200);
    assert.equal(doc.buildings[0].itemId, 2308);
    assert.equal(doc.buildings[0].modelIndex, 63);
});

test('炼油厂蓝图：无改动往返逐字节还原', () => {
    const doc = decodeBlueprint(REFINERY_TEXT, true);
    const result = encodeBlueprint(doc, doc.envelopeVersion);
    assert.equal(result.verified, true);
    assert.equal(result.blueprint, REFINERY_TEXT);
    assert.equal(result.checksum, doc.checksum);
});

test('超密度蓝图：严格解码 + 无改动往返逐字节还原（v1 信封/多区域）', () => {
    const doc = decodeBlueprint(DENSE_TEXT, true);
    assert.equal(doc.checksumValid, true);
    assert.equal(doc.envelopeVersion, 1);
    assert.ok(doc.areas.length > 1, '超密度蓝图应包含多区域');
    const result = encodeBlueprint(doc, doc.envelopeVersion);
    assert.equal(result.blueprint, DENSE_TEXT);
});

test('超密度蓝图：解码字段与参考仓库 Go 解码记录逐字段一致', () => {
    // 对原始文件字节（含尾部换行）计算，验证向量与 reference-units.json 的锁源一致
    const rawFile = readFileSync(new URL('dense-73125-proliferator.txt', FIXTURE_DIR));
    assert.equal(createHash('sha256').update(rawFile).digest('hex'), REFERENCE_UNITS.sourceSha256);
    const doc = decodeBlueprint(DENSE_TEXT, true);
    assert.equal(doc.gameVersion, REFERENCE_UNITS.gameVersion);
    assert.deepEqual(doc.areas, REFERENCE_UNITS.areas);
    const byIndex = new Map(doc.buildings.map((b) => [b.index, b]));
    let compared = 0;
    for (const unit of REFERENCE_UNITS.units) {
        for (const expected of unit.records) {
            const actual = byIndex.get(expected.index);
            assert.ok(actual, `记录 index=${expected.index} 应存在`);
            assert.ok(deepEqualF32(actual, expected), `记录 index=${expected.index} 字段不一致`);
            compared += 1;
        }
    }
    assert.ok(compared >= 10, `应至少对照 10 条 Go 记录，实际 ${compared}`);
});

test('合成文档：四种记录布局往返一致', () => {
    const doc = makeSyntheticDoc();
    const first = encodeBlueprint(doc, 1);
    assert.equal(first.verified, true);
    const decoded = decodeBlueprint(first.blueprint, true);
    assert.deepEqual(decoded.buildings, doc.buildings);
    assert.deepEqual(decoded.areas, doc.areas);
    assert.equal(decoded.name, doc.name);
    assert.equal(decoded.description, doc.description);
    assert.equal(decoded.author, doc.author);
    // 同一文档重复编码必须逐字节稳定（gzip mtime 固定）
    const second = encodeBlueprint(doc, 1);
    assert.equal(second.blueprint, first.blueprint);
});

test('改名后重编码：建筑负载复用原 gzip，元数据更新', () => {
    const doc = decodeBlueprint(REFINERY_TEXT, true);
    const originalPayload = REFINERY_TEXT.slice(REFINERY_TEXT.indexOf('"') + 1, REFINERY_TEXT.length - 33);
    doc.name = '改造后的炼油厂';
    const result = encodeBlueprint(doc, doc.envelopeVersion);
    const reparsed = decodeBlueprint(result.blueprint, true);
    assert.equal(reparsed.name, '改造后的炼油厂');
    assert.equal(reparsed.summary.buildingCount, 13);
    // 只有信封变化 → 二进制不变 → 原 gzip 应被复用（base64 段逐字节一致）
    const newPayload = result.blueprint.slice(result.blueprint.indexOf('"') + 1, result.blueprint.length - 33);
    assert.equal(newPayload, originalPayload);
    assert.notEqual(result.blueprint, REFINERY_TEXT);
});

test('封面图标：写入槽位与布局编号并往返', () => {
    const doc = decodeBlueprint(REFINERY_TEXT, true);
    const withIcons = withItemIcons(doc, [1101, 1102, 1101, 0, -3]);
    assert.deepEqual(withIcons.envelopeFields.slice(2, 7), ['1101', '1102', '0', '0', '0']);
    assert.equal(withIcons.envelopeFields[1], '20'); // 两个图标 → 布局 20
    const result = encodeBlueprint(withIcons, withIcons.envelopeVersion);
    const reparsed = decodeBlueprint(result.blueprint, true);
    assert.deepEqual(reparsed.envelopeFields.slice(2, 7), ['1101', '1102', '0', '0', '0']);
    assert.deepEqual(reparsed.buildings, doc.buildings, '图标不改变建筑数据');
});

test('错误路径：格式/校验/base64/gzip', () => {
    assertErrorCode(() => decodeBlueprint('hello world'), 'BP_E_FORMAT');
    // 校验值被篡改：严格模式拒绝，宽松模式放行并标记无效
    const tampered = REFINERY_TEXT.slice(0, -1) + (REFINERY_TEXT.endsWith('0') ? '1' : '0');
    assertErrorCode(() => decodeBlueprint(tampered, true), 'BP_E_HASH');
    const lax = decodeBlueprint(tampered, false);
    assert.equal(lax.checksumValid, false);
    // 负载不是 gzip（先拼合法校验值，确保失败点落在 gzip 段）
    const doc = decodeBlueprint(REFINERY_TEXT, true);
    const notGzipB64 = btoa('not gzip');
    const head = 'BLUEPRINT:' + doc.envelopeFields.join(',') + '"' + notGzipB64;
    assertErrorCode(() => decodeBlueprint(head + '"' + md5f(new TextEncoder().encode(head)), false), 'BP_E_PAYLOAD');
    // base64 非法字符
    const badB64Head = 'BLUEPRINT:' + doc.envelopeFields.join(',') + '"####';
    assertErrorCode(() => decodeBlueprint(badB64Head + '"' + md5f(new TextEncoder().encode(badB64Head)), false), 'BP_E_BASE64');
});

test('错误路径：截断的二进制负载（直接操作 decodeBinary）', () => {
    const encoded = encodeBlueprint(makeSyntheticDoc(), 1);
    const doc = decodeBlueprint(encoded.blueprint, true);
    const raw = unzip(doc.originalGzip);
    assertErrorCode(() => decodeBinary(raw.slice(0, raw.length - 1)), 'BP_E_TRUNCATED');
});

test('错误路径：legacy 判别字冲突 / 未知布局 / 非有限坐标 / 空文档 / content 越权', () => {
    const doc = makeSyntheticDoc();
    assertErrorCode(() => encodeBlueprint({...doc, buildings: [], areas: []}, 1), 'BP_E_EMPTY');
    const badLegacy = {
        ...doc,
        buildings: [doc.buildings[4], {...doc.buildings[4], index: -105, num: -105}],
    };
    assertErrorCode(() => encodeBlueprint(badLegacy, 1), 'BP_E_RECORD');
    assertErrorCode(() => encodeBlueprint({
        ...doc,
        buildings: [{...doc.buildings[0], recordLayout: 'future-layout'}],
    }, 1), 'BP_E_RECORD');
    assertErrorCode(() => encodeBlueprint({
        ...doc,
        buildings: [{...doc.buildings[2], localOffset: {x: NaN, y: 0, z: 0}}],
    }, 1), 'BP_E_RECORD');
    // legacy 记录携带 content
    assertErrorCode(() => encodeBlueprint({
        ...doc,
        buildings: [{...doc.buildings[4], content: 'legacy 不该有 content'}],
    }, 1), 'BP_E_RECORD');
});

test('信封时间：ticks 往返与改写触发', () => {
    const doc = decodeBlueprint(REFINERY_TEXT, true);
    assert.match(doc.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
    // 相同 createdAt 不应触发时间字段改写（往返逐字节一致已隐式覆盖），这里显式验证改写路径
    const doc2 = decodeBlueprint(REFINERY_TEXT, true);
    doc2.createdAt = '2024-06-01T12:00:00.25Z';
    const result = encodeBlueprint(doc2, doc2.envelopeVersion);
    const reparsed = decodeBlueprint(result.blueprint, true);
    assert.equal(reparsed.createdAt, '2024-06-01T12:00:00.25Z');
});
