# 碰撞数据与规则说明

> 模块实现备忘：碰撞数据来源、坐标映射与实现边界。现行碰撞口径以 [游戏机制与源码事实](../../../../../docs/游戏机制与源码事实.md) 与 [蓝图分析器](../../../../../docs/蓝图分析器.md) 为准。

## 数据来源

- `data/game-colliders-25955035.json`
- 游戏版本：`0.10.35.29151`，Steam build `25955035`
- 程序集：`Assembly-CSharp.dll`，SHA-256 `ef314425dade51f529f184f07be136cd3c2660a6a81515603c7226fbe7ab1d8c`
- 资源：`resources.assets`，SHA-256 `8343173562b15b06a400d70cb1510a106d7654f96342857e5925ded5fd1900d1`
- 提取：源项目 `dyson-sphere-box` 的 `scripts/factory/extract-build-colliders.py`（UnityPy 1.25.4），只含数值，不含模型/美术/反编译代码。
- 目录自身带 `source`、`rules`、`caveats`、`coverage` 元数据；分析器加载时会校验 schema、buildId 与程序集哈希。
- 复核（2026-12）：对本机游戏 `0.10.35.29659`（晚于目录来源版本）从 `resources.assets` 重新提取比对——63 个模型 `buildColliders` 数值不变（float32 容差内）、`ItemProtoSet.Signature` 不变、`CanBuild` 物品映射全覆盖；该版本新增模型（665–684）均为植被/装饰，无新增可建造建筑。目录数据因此仍覆盖当前游戏，未改动。可复跑：`python scripts/verify-game-colliders.py`（只读游戏文件，需 UnityPy；脚本按 `PrefabDesc.ReadPrefab` 规则提取比对）。

## 坐标适配（`frame.js`）

| 源（Unity 原型局部） | 本项目蓝图局部 |
|---|---|
| x = right | x = 东/经向 |
| y = up | z = 高度/天顶 |
| z = forward | y = 北/纬向 |

映射：`(x, y, z)Unity → (x, z, y)Blueprint`，再绕 +Z 旋转 `-yaw`（yaw=0 朝 +Y/北，与生成器 `BELT_DIR.PLUS_Y=0` 一致）。
手性差异不影响结果：建造盒关于中心对称，反射一个轴不改变点集；所有盒使用同一基。

## 已实现检查

- 静态建筑：`buildColliders` 的 15 轴 SAT；8 m 空间哈希宽相位；相切不算交叠。
- 带节点：半径 0.23 m，球心抬高 0.2 m；两侧都有带邻居时检查缩短胶囊；与建筑盒同时侵入才报冲突。
- 带 vs 建筑豁免：3 跳内带/建筑连接、带—建筑分拣器连接、监测器宿主带、喷涂机附加通道。
- 带 vs 带：无连接带段 < 0.46 m 仅作为“源项目保守告警”（Q16 口径）。
- 分拣器：端点跨度范围（带↔带 0.4–5 m、带↔建筑 0.6–5.5 m、建筑↔建筑 0.9–7.5 m）。
- 密铺候选合并：由 `dense-candidates.js` 在更早阶段按现行口径整图拒绝。

## 未覆盖/未验证

- 不执行 Unity Physics；不检查地形、既有世界实体、建造顺序、科技限制。
- 分拣器动态拉伸盒已按原生公式复刻；槽位修正/角度/0.8 m 自动匹配已通过反编译核对，
  生成器 `preflight.js` 已检查槽位修正，但分析器对输入蓝图尚未逐条检查。
- 带与带碰撞取决于粘贴 `dotsCursor`，蓝图不存该值，只输出未验证提示。
- 带段陡坡（原生 `TooSteep`）按切平面近似比对 `|Δz|/|seg| > 0.6`；垂直建造科技满足该要求，发提示 `AN_I_BELT_TOO_STEEP`（`severity: 'hint'`，不是警告）；与碰撞盒缺失分开计数，与 `AN_W_COLLISION_UNVERIFIED` 互不混计。
- 喷涂机附加通道使用源项目数值近似；分流器/其它不支持建筑在阶段 A 已整图拒绝。
- 结论只能写“源项目离线模型判定冲突/未发现冲突”，不能写“游戏内必定贴不进去”。
