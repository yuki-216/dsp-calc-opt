import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import {resolveModelKey, isProceduralModel, buildingKind} from '../src/engine/blueprint/preview/catalog.js';
import {collectParts} from '../src/engine/blueprint/preview/model-library.js';
import {frameBounds} from '../src/engine/blueprint/preview/camera-rig.js';

test('模型键解析：modelIndex 优先于 itemId，传送带为程序化绘制', () => {
    assert.equal(resolveModelKey(2303, 65), 'assembler-1');
    assert.equal(resolveModelKey(2303, 456), 'assembler-4');
    assert.equal(resolveModelKey(2308), 'oil-refinery');
    assert.equal(resolveModelKey(2011, 41), 'inserter-1');
    assert.equal(resolveModelKey(2318, 456), 'assembler-4');
    assert.equal(resolveModelKey(9999), null, '未知物品无模型键');
    assert.equal(isProceduralModel('belt-1'), true, '传送带 GLB 为空节点，程序化绘制');
    assert.equal(isProceduralModel('assembler-1'), false);
    assert.equal(buildingKind(2002), 'belt');
    assert.equal(buildingKind(2012), 'sorter');
    assert.equal(buildingKind(2303), 'machine');
    assert.equal(buildingKind(2104), 'station');
});

test('collectParts：LOD/碰撞体/隐藏特效跳过，世界变换烘焙进几何体', async () => {
    const root = new THREE.Group();
    const makeMesh = (name, x) => {
        const geometry = new THREE.BoxGeometry(1, 1, 1);
        const material = new THREE.MeshStandardMaterial({name});
        const mesh = new THREE.Mesh(geometry, material);
        mesh.name = name;
        mesh.position.set(x, 0, 0);
        mesh.updateMatrix();
        return mesh;
    };
    root.add(makeMesh('assembler-mk-1', 0));            // 机身：套原生颜色（橙）
    root.add(makeMesh('assembler-mk-1-lod1', 10));      // LOD：跳过
    root.add(makeMesh('xxx-collider', 20));             // 碰撞体：跳过
    root.add(makeMesh('smelter-2-effect', 30));         // 隐藏特效：跳过
    root.add(makeMesh('xxx-glass', 40));                // 玻璃罩：半透明
    root.updateMatrixWorld(true);

    const result = await collectParts(root, async () => null);
    assert.ok(result, '应有可渲染部件');
    assert.equal(result.parts.length, 2, '只保留机身与玻璃罩');

    const [solid, glass] = result.parts;
    assert.equal(solid.material.transparent, false, '机身不透明');
    // 方案 A（对齐 dsp2b）：颜色在贴图里，**不再做整体染色** —— 材质色保持纯白
    assert.ok(Math.abs(solid.material.color.r - 1) < 1e-6, `机身色应为白（贴图自带颜色），实际 r=${solid.material.color.r}`);
    assert.ok(Math.abs(solid.material.color.g - 1) < 1e-6, `机身色应为白，实际 g=${solid.material.color.g}`);
    assert.ok(Math.abs(solid.material.color.b - 1) < 1e-6, `机身色应为白，实际 b=${solid.material.color.b}`);
    // 机身走受光材质（吃场景光照），玻璃仍走 Basic（辉光面片吃光照会变脏）
    assert.ok(solid.material.isMeshLambertMaterial || solid.material.isMeshStandardMaterial,
        '机身应为受光材质');
    assert.ok(glass.material.isMeshBasicMaterial, '玻璃应为不受光材质');
    // 世界变换已烘焙：盒子位于 x=0 → 包围盒中心 x=0
    solid.geometry.computeBoundingBox();
    const solidCenter = new THREE.Vector3();
    solid.geometry.boundingBox.getCenter(solidCenter);
    assert.ok(Math.abs(solidCenter.x - 0) < 1e-6, `几何体应烘焙位置，center.x=${solidCenter.x}`);

    assert.equal(glass.material.transparent, true, '玻璃罩半透明');
    glass.geometry.computeBoundingBox();
    const glassCenter = new THREE.Vector3();
    glass.geometry.boundingBox.getCenter(glassCenter);
    assert.ok(Math.abs(glassCenter.x - 40) < 1e-6, `玻璃罩偏移烘焙到 x=40，实际 ${glassCenter.x}`);
});

test('collectParts：anisotropy 选项只在 >1 时写回源纹理', async () => {
    const map = new THREE.Texture();
    const emissiveMap = new THREE.Texture();
    const root = new THREE.Group();
    const material = new THREE.MeshStandardMaterial({name: 'assembler-mk-1', map, emissiveMap});
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material);
    mesh.name = 'assembler-mk-1';
    root.add(mesh);
    root.updateMatrixWorld(true);

    assert.equal(map.anisotropy, 1, '纹理默认各向异性为 1');
    await collectParts(root, async () => null);
    assert.equal(map.anisotropy, 1, '未给选项时保持默认（软件后端路径）');

    const result = await collectParts(root, async () => null, {anisotropy: 8});
    assert.ok(result);
    assert.equal(map.anisotropy, 8);
    assert.equal(emissiveMap.anisotropy, 8);
});

test('collectParts：空场景返回 null（走占位盒体路径）', async () => {
    const root = new THREE.Group();
    const lodOnly = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    lodOnly.name = 'xxx-lod1';
    root.add(lodOnly);
    root.updateMatrixWorld(true);
    assert.equal(await collectParts(root, async () => null), null);
});

test('frameBounds：margin 0.98 时蓝图占限界尺寸接近满幅，距离随画幅收紧', () => {
    const R = 200;
    // 注视点 (0,0,R) 切平面上 ±10 的方形包围点（≈20m 见方蓝图中部）
    const points = [
        new THREE.Vector3(-10, -10, R), new THREE.Vector3(10, -10, R),
        new THREE.Vector3(-10, 10, R), new THREE.Vector3(10, 10, R),
    ];
    const opts = {R, fov: 50, aspect: 2, tilt: 0};
    const fitted = frameBounds(points, {...opts, margin: 0.98});
    const loose = frameBounds(points, {...opts, margin: 0.55});
    assert.ok(fitted.distance < loose.distance,
        `margin 越大距离应越近：0.85→${fitted.distance}，0.55→${loose.distance}`);
    // 高度方向限界：最上沿点在视锥中的占比应约等于 margin
    const tanV = Math.tan((50 / 2) * Math.PI / 180);
    const fill = 10 / (fitted.distance * tanV);
    assert.ok(fill > 0.95 && fill < 1.0, `填充比应约 0.98，实际 ${fill}`);
});
