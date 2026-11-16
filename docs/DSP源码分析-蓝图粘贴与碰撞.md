# DSP 源码分析：蓝图粘贴与碰撞边界

> **已废弃（2026-11-17）**：本文内容已合并到 [游戏机制与源码事实](游戏机制与源码事实.md) / [蓝图生成与布局](蓝图生成与布局.md) / [蓝图分析器](蓝图分析器.md) / [进度、决策与边界](进度、决策与边界.md)。保留仅供历史追溯，不作为现行口径。

> 对象：《戴森球计划》0.10.35.29151（Steam build 25955035）
> 程序集：`DSPGAME_Data/Managed/Assembly-CSharp.dll`，SHA-256 `ef314425…bd8c`
> 工具：ilspycmd 8.2.0.7535（.NET 8 SDK，`DOTNET_ROLL_FORWARD=LatestMajor`），反编译 3117 个 `.cs`
> 目的：核对蓝图粘贴的真实流程、碰撞判定与生成边界；区分“游戏原生规则”和“源项目/本项目的离线近似”。
> 结论均以本版本程序集为准，跨版本不保证。

---

## 1. 结论摘要

1. **蓝图粘贴是“预览 → 重叠节点预处理 → 逐记录条件检查 → 创建 Prebuild → 统一写连接”五段流程**，不是两套逻辑。
2. `ArrangeOverlapBP` 对**所有建筑类型**做 0.2 m 位置桶重叠合并；带要求平滑后距离 <0.5 m，非带（含分拣器/机器）只要同桶同 `PrefabDesc` 就直接合并。合并会改写节点、连接和参数。Q18 的“候选即整图拒绝”仍然成立。
3. **原生带碰撞是 0.23 m 球（沿径向抬高 0.2 m）**，不是源项目的 0.46 m 段距/缩短胶囊。带与带是否互撞取决于粘贴 `dotsCursor`：当 `dotsCursor>1` 时，同一份复制内的带按 `bpgpuiModelId` 同批豁免；`dotsCursor=1` 时仍会逐球检查。蓝图本身不存 `dotsCursor`，分析器无法确定，因此只报未验证提示，不判硬冲突。
4. **分拣器在原生粘贴中只与分拣器互撞**：分拣器与建筑/带互不碰撞；分拣器盒按端点距离动态拉伸。
5. **建筑与建筑**使用原型 `buildColliders` 的 OBB（OverlapBox）；**带与建筑**从带侧用 0.23 m 球对建筑盒检查；建筑盒方向来自建筑 yaw，带节点高度是径向 +0.2 m。
6. **分拣器参数 `parameters[0]` 是跨度（格）**；当端点未指定时，游戏用它推算另一端位置。分拣器连接建筑槽位时会做槽位修正和角度/横向偏差检查，超限报 `ErrorInserterData`。
7. **粘贴本身不检查供电覆盖/电网、配方是否匹配机器、塔槽物品是否合法**；这些是运行时/UI 层逻辑。供电覆盖用 `PowerDesc.coverRadius`（2201 原始 10.5 m）和 `connectDistance`（22.5 m），接电点默认是建筑实体位置（堆叠建筑沿连接上溯到顶层）。
8. **蓝图 `parameters` 是设计标注**：带记录固定 2 个 int（物品标记、附加数字），分拣器 1 个 int（跨度），制造设备 1 个 int（生产模式）。反编译代码中未找到把带 `parameters[1]` 解析为“六位信号（AAAA/B/C）”的原生逻辑；运行时堆叠/喷涂在 `CargoPath` 的 `stack`/`inc` 字段里。本项目的六位信号曾是分析口径/社区约定，不是运行时状态；分析器 v1.1 起不再读取。
9. 生成边界（本版本）：
   - 带→带距离平方 >5.3（约 2.30 m）→ `TooFar`；带→非带 >16 m²（4 m，采油机除外 28 m²）；
   - 非垂直建造科技下，带段方向与径向点积 >0.6 → `TooSteep`；
   - 单 Area 蓝图会按 `dotsCursor` 复制多份；多 Area 蓝图不复制；
   - Area 跨热带/空间不足/锚点不对齐/分段比例不符 → 预览阶段直接失败；
   - 同一模型/描述的建筑若落在同一 0.2 m 桶，会被粘贴器合并，生成器必须避免。

---

## 2. 反编译与代码入口

```text
BuildTool_BlueprintPaste.cs   6889 行：蓝图预览、重叠预处理、条件检查、创建/覆盖
BlueprintUtils.cs             蓝图记录 → BuildPreview、Area/坐标变换、分拣器槽位修正
BuildingParameters.cs         各类建筑 parameters 的 to/from 规则、覆盖粘贴
PrefabDesc.cs                 PrefabDesc.ReadPrefab：buildColliders/power/端口
PowerSystem.cs                电网节点/消费者覆盖
BeltComponent.cs              运行时带组件（output/back/left/right input）
CargoTraffic.cs               带/货物/信号图标
CargoPath.cs                  运行时货物 stack/inc
UIBeltWindow.cs               带的物品/信号图标 UI
```

关键方法：

| 方法 | 位置 | 作用 |
|---|---|---|
| `BlueprintUtils.InitBuildPreviewByBPData` | `BlueprintUtils.cs:1507` | 蓝图记录 → `BuildPreview`，解析连接/槽位/参数 |
| `BuildTool_BlueprintPaste.DeterminePreviewsPrestage` | `BuildTool_BlueprintPaste.cs:1039` | 刷新预览、调用 `ArrangeOverlapBP` |
| `ArrangeOverlapBP` | 同上 `:880` | 0.2 m 桶重叠节点合并与连接重写 |
| `CheckBuildConditionsPrestage` | 同上 `:1113` | 科技、气态行星、Area/热带框检查 |
| `CheckBuildConditions` | 同上 `:1780` | 距离/坡度/建造盒/分拣器/覆盖/地形检查 |
| `MatchInserter` | 同上 `:1464` | 分拣器端点缺失时的 0.8 m 球自动匹配 |
| 粘贴创建段 | 同上 `:4130` 起 | 创建 Prebuild、写连接、覆盖/升级旧建筑 |
| `PowerSystem.NewConsumerComponent` | `PowerSystem.cs:606` | 接电点位置与接电高度 |
| `PowerSystem.OnNodeAdded` | `PowerSystem.cs:904` | 覆盖/连接半径判定 |

---

## 3. 蓝图 → BuildPreview

`InitBuildPreviewByBPData` 做以下事：

1. 按 `areas.Length > 1 ? n : n * dotsCursor` 建立预览数组；单 Area 蓝图可被复制 `dotsCursor` 份。
2. 每条记录按 `itemId` 取 `ItemProto`，按 `modelIndex` 取 `LDB.models.Select(modelIndex).prefabDesc`。
3. `isConnNode = desc.isBelt`。
4. 记录里的 `outputObj`/`inputObj` 直接解析为 `BuildPreview.output/input`；同一蓝图内多份复制按 `num3 = i / n * n` 偏移。
5. 槽位、`recipeId`、`filterId`、`parameters`、`content` 原样复制。
6. `buildPreview.condition = Ok`。

**含义**：连接是蓝图记录声明的，不是按坐标自动生成的；只有分拣器缺端点时才自动匹配。带记录只有 `outputObj` 权威，`inputObj` 很多是 -1。


### 3.1 蓝图坐标不是米（本次修正）

蓝图记录的 `localOffset_x/y` 是**经纬网格数**，`localOffset_z` 是高度单位，均不是米：

- `BlueprintUtils.cs:1106-1111` 写入：
  `localOffset_x = (longitudeRad - areaAnchor.x) / longitudeRadPerGrid`，
  `localOffset_y = (latitudeRad - areaAnchor.y) / latitudeRadPerGrid`，
  `localOffset_z = (|pos| - realRadius - 0.2) / 1.3333333`。
- 粘贴时 `BlueprintUtils.cs:1966`：
  `lpos = dir * (localOffset_z * 1.3333333 + 0.2 + realRadius)`，
  `dir = GetDir(anchorLng + x*longitudeRadPerGrid, anchorLat + y*latitudeRadPerGrid)`。
- `latitudeRadPerGrid = 2π/(segment*5)`，`segment = (int)(planet.radius/4 + 0.1)*4`
  （`PlanetAuxData.cs:30`）；Vanilla `radius=200`，因此一格物理边长
  `200*2π/(200*5) = 2π/5 = 1.256637 m`。高纬 `longitudeSegmentCount` 随 `cos(lat)` 下降，
  经度角格变大，但乘 `cos(lat)` 后东西向物理格距仍约 1.256637 m。
- 建造盒 `buildColliders.pos/ext` 是**米**。把网格坐标直接当米用，会让 1 格只算 1 m，
  高纬/大蓝图里建筑被摆得比实际近约 20%，这正是本次样本 3561 条假静态碰撞的来源。

**结论**：碰撞/带节点/分拣器动态盒必须先把 `(x,y,z)` 换算成
`(x*1.256637, y*1.256637, z*1.333333)`；蓝图不保存绝对粘贴经纬度，分析只能做区域切平面近似。

---

## 4. 重叠节点预处理 `ArrangeOverlapBP`

### 4.1 位置桶

两组固定位移 + 0.200001234567891 m 步长（`hash_one`/`hash_two`，`:839`/`:857`），
桶键是 21 位三元组；`fast_round` 是“四舍五入远离 0 后截断”。这与源项目移植的常量一致。

### 4.2 节点位置

- 带：若 `output` 与 `output.output` 都是带，先反向设置 `output.input`；随后
  `p = 0.7*lpos + 0.15*(input.lpos + output.lpos)`（仅当 input/output 都存在）。
- 分拣器：`p = lpos*(71/81) + lpos2*1.4234567`（`:897`）。
- 其他建筑：`p = lpos`。

这里的 `lpos` 已是行星世界坐标（米），所以桶步长 0.2 m、带平滑距离 0.5 m 都是物理米。
分析器必须先按 3.1 换算本地网格坐标，不能直接用 `localOffset`。

### 4.3 合并规则

同一个桶、同一个 `PrefabDesc`：

- **带**：两个节点平滑位置平方距离 `< 0.25`（0.5 m）才算重叠；
- **非带**：不再做距离判断，直接算重叠；
- 合并时：`current.coverbp = previous`；`previous.condition = BlueprintBPOverlap`；
  `previous.bpgpuiModelId = -1`（后续不创建）。

随后做两轮：

1. 清空“带→带”的临时 input（`:979`）；
2. 对每个未重叠记录，沿 `coverbp` 链把 `input/output` 重定向到未重叠记录，
   并复制槽位与（带）参数；参数只在当前记录没有参数、被覆盖记录有参数时复制。

### 4.4 对分析器的意义

- 候选合并不限于带；**同模型建筑/分拣器在 0.2 m 桶内也会被合并**。
- 本项目的 `dense-candidates.js` 已按原生规则扩展到所有记录：
  - 带：平滑位置 + 0.5 m 距离；
  - 分拣器：加权端点 + 同桶即候选；
  - 其他：同桶同 `modelIndex` 即候选；
  - 任一候选 → `AN_E_DENSE_MERGE_CANDIDATE` 整图拒绝。
- 未知：跨 Area 时原生用行星世界坐标；本项目用区域局部坐标，本版按 areaIndex 分桶，跨 Area 候选可能漏检（已在报告注明）。

---

## 5. 条件检查 `CheckBuildConditions`

### 5.1 前置

`CheckBuildConditionsPrestage`：科技、气态行星、Area 跨热带/空间/锚点/分段比例。预览阶段失败，不会进入逐建筑检查。

### 5.2 分拣器自动匹配

若分拣器 `input` 或 `output` 缺失，`MatchInserter`（`:1464`）在端点 0.8 m 球内找：

- 带：带槽位方向点积 >0.9、端点方向点积 >0.8；
- 建筑：槽位方向点积 >0.9702957（约 14°）；
- 预览层 `BuildPreviewModel` 也有槽位匹配。

**含义**：蓝图可以省略分拣器连接，粘贴时按几何自动补。本项目当前仍要求 `inputObjIdx/outputObjIdx` 有效，否则 `AN_E_BROKEN_LINK`；这是后续可补的兼容项。

### 5.3 带距离/坡度

对每条带记录（`:2080` 起）：

- `output` 是带：`(output.lpos - lpos).sqrMagnitude > 5.3` → `TooFar`（约 2.30 m）。
- 无 `beltVerticalConstruction` 科技：`|dot(up, dir)| > 0.6` → `TooSteep`。
- `output` 非带：距离平方 >16（4 m）→ `TooFar`；采油机 2307 放宽到 28（约 5.29 m）。
- `input` 非带同理。

### 5.4 建造盒与碰撞

`desc.hasBuildCollider` 为真时，对 `desc.buildColliders` 逐个检查。
所有 `colliderData.pos/ext`、`lpos`、`lpos2` 都是**米**；蓝图解码后的 `localOffset` 是网格数，
必须先按 3.1 换算（`coordinates.js`）。

**分拣器动态盒**（`:2140` 附近）：

```csharp
colliderData.ext.z = Vector3.Distance(lpos2, lpos) * 0.5f + ext.z - 0.5f;
if (input 是带 / input 为空)  { pos.z -= 0.35f; ext.z += 0.35f; }
if (output 是带 / output 为空) { pos.z += 0.35f; ext.z += 0.35f; }
if (ext.z < 0.1f) ext.z = 0.1f;
pos = midpoint + quaternion * pos;
q = quaternion * q;
```

- 非带：`pos = lpos + lrot * pos; q = lrot * q;` 然后 `OverlapBoxNonAlloc`。
- **带**：`OverlapSphereNonAlloc(lpos + lpos.normalized * 0.2f, 0.23f, mask 395264)`。
- 建筑：`OverlapBoxNonAlloc`，mask 395264；矿机/采油机 mask 393216，另 `CheckBox(..., 2048)` 检查矿脉。

**碰撞过滤**（layer 18 的其它预览）：

- 同一预览 index 跳过；
- 带 vs 带：若满足 `AddonPass`（喷涂/监测器等附加通道），跳过；
  **当 `dotsCursor > 1` 时，同蓝图同一份复制内的带**（`(bpgpuiModelId-1) / 蓝图建筑数` 相同）跳过；
  `dotsCursor == 1` 时不跳过，逐球检查；
- **分拣器与非分拣器互不碰撞**；
- **非带预览不与带预览碰撞**（带侧会检查建筑，建筑侧跳过带）；
- 带 vs 建筑：从带侧 0.23 m 球 vs 建筑盒；没有“分拣器连接”豁免；
- 分拣器 vs 分拣器：动态盒 SAT；
- 与既有世界对象：同物品/同姿态可“覆盖”（coverObjId），不同物品也可覆盖替换；
  分拣器与自身 input/output 对象互不碰撞。

**结论**：

- 原生粘贴的带碰撞只有 **节点球 0.23 m**；源项目的“节点球 + 缩短胶囊 + 0.46 m 带段”是保守近似。
- **带与带是否互撞取决于 `dotsCursor`**：`dotsCursor>1` 时同一份复制内豁免，`dotsCursor=1` 时检查。
  因此“平行密铺带”能否粘贴取决于实际粘贴点位数；分析器无法从蓝图恢复该选择，只输出未验证提示。
- 分拣器与建筑/带不互撞；分拣器之间才检查动态盒。

### 5.5 接地/地形

带在建造盒检查后还有一次 `OverlapSphere`（半径 0.5，mask 2048）检查地面高度：
`planet.data.QueryModifiedHeight(lpos) - (realRadius + 0.2)`；这不是蓝图内部碰撞。

---

## 6. 粘贴创建

`:4130` 起：

1. 对 `coverObjId == 0` 的记录创建 `PrebuildData`：
   `protoId, modelIndex, pos/pos2, rot/rot2, tilt, recipeId, filterId, parameters[], content`，全部原样；
2. 库存物品扣除（手持优先），不足则 `itemRequired=1`；
3. `coverObjId != 0`：覆盖已有对象；`willRemoveCover` 时升级/替换；
4. 所有记录创建后统一写连接：
   - 条件为 `Ok` / `NotEnoughItem` / `ConnWithErrorBuilding` 且 `objId != 0`；
   - `WriteObjectConn(objId, outputFromSlot, true, outputObjId, outputToSlot)`；
   - input 同理；
5. 被覆盖的带会重建并复制 16 个连接槽；
6. 最后 `PostRefreshPrebuildDisplay`。

**含义**：

- 粘贴不校验配方/机器兼容、塔槽物品、供电、电网；这些在运行时才生效。
- `parameters`/`content` 原样写入 Prebuild，不解释。
- 连接写入发生在所有 Prebuild 创建之后，索引已在预览阶段解析。

---

## 7. 分拣器几何与槽位修正

`BlueprintUtils.cs:2015` 起：

- `parameters[0]` 是跨度（格）。若另一端未指定：
  `lpos2 = lpos + forward * gridSize * parameters[0]`（或反向）。
- 连接非带建筑时，按建筑 `slotPoses[slot]` 修正端点：
  - `correction = |delta| / gridSize`，`lateral = |dot(slot.right, delta)|`；
  - `correction > 0.8` 时：
    - 筒仓放宽到 2.5；
    - 否则 `lateral > 0.5` → 错误；
    - `lateral < 0.1 && correction > 1.6` → 错误；
    - `lateral >= 0.1 && correction > 0.8` → 错误；
  - 方向点积 < 0 → `ErrorInserterData`。
- 带端不修正，只保持朝向。

**本项目现状**：只检查 `parameters[0]` 与端点距离范围，未实现槽位修正/角度；碰撞模块的 inserter 动态盒只用于分拣器互撞，符合原生“分拣器不与建筑/带撞”的口径。

---

## 8. 供电

- `PrefabDesc.ReadPrefab` 读取 `PowerDesc.coverRadius/connectDistance`；2201 原始值 10.5 / 22.5（UI 显示 `coverRadius-0.5` 是显示口径）。
- `PowerSystem.NewConsumerComponent`：接电点 `plugPos = entityPool[entityId].pos`；
  堆叠建筑沿连接槽 `13/15` 上溯到顶层实体，最终 `plugAlt = |plugPos|`。
- `OnNodeAdded`：电塔节点位置归一化到球面，覆盖/连接用平方距离比较：
  - 消费者到节点距离² ≤ `coverRadius²`；
  - 节点间距离² ≤ max(`connectDistance²`) 连边，并查集/网络。
- 关键：`OnNodeAdded` / `OnConsumerAdded` 先按各自 `alt` 把位置归一化到同一球面：
  `node = pos / (alt/(R+0.2))`、`plug = plugPos / (plugAlt/(R+0.2))`，
  然后才比较 `coverRadius²` / `connectDistance²`。因此**建筑高度 z 不参与覆盖/连接距离**。
- 归一化后的点是半径 `R+0.2` 的球面点，原生比较的是三维**弦长**；不是网格数，也不是简单平面弧长。
- 蓝图 `localOffset_x/y` 是经纬网格，不能直接当米。单个 Area 内所有 x 共用该 Area 锚点的
  `longitudeRadPerGrid`；东西向物理格距随行纬度按 `cos(lat)` 单调减小，南北向固定约 1.256637 m。
- v1 分析不要求粘贴基准：取该 `areaSegments` 纬带最靠赤道行（宽）和最靠极行（窄）
  两个东西向格距，忽略 z，再按球面弦长。宽口径未覆盖只提示，窄口径仍未覆盖才警告；
  多 Area 的真实落位与逐行格距留到 v2。
- 能恢复的只有相对网格；蓝图不保存绝对粘贴经纬度，所以这是区域切平面近似。绝对纬度高时，
  网格物理边长仍约 1.256637 m，但蓝图整体在球面上的朝向/曲率无法完全恢复。

---

## 9. 蓝图参数与运行时状态

`BuildingParameters.ToParamsArray`（`BuildingParameters.cs`）：

| 类型 | 参数数量/含义 |
|---|---|
| Belt | 固定 2 个：`[物品标记, 附加数字]` |
| Inserter | 1 个：跨度（格） |
| Assembler | 1 个：生产模式（0 无 / 1 加速 / 2 增产；3 透镜另算） |
| Station | 2048 个原始 int（12 槽 × 6 + 其它配置） |
| Storage | 110 个（mode0/mode1 + 从索引 10 起的槽配置） |
| Monitor | 128 个 |
| Splitter | 6 个（mode0..3 + 2 个附加） |
| Dispenser | 128 个（mode0/mode1 + 2 个附加） |

- 带的 `parameters[0]` 是物品/图标标记，`parameters[1]` 在反编译代码中没有被解析成“六位信号”；
  `UIBeltWindow` 只把信号图标写到 `entitySignPool`（`SetBeltSignalIcon`），运行时货物用 `CargoPath` 的
  `item/stack/inc`。因此：
  - 本项目的 `AAAABC/BCAAAA` 六位信号是**分析口径/社区约定**；
  - 戴森球盒子生成器把 `parameters[1]` 写成“生成速度（件/min）”，不是六位信号；
  - 分析器 v1.1 起**完全不读取 `parameters[1]`**（不区分 signal/rate），只按 `parameters[0]` 物品与
    满带速边界分析；因此不再存在把速率数字误读成 B/C 喷涂/层数的问题。
- 运行时堆叠/喷涂：`CargoPath` 的 `stack`（1..4）与 `inc`（增产点数）；蓝图不保存已喷涂货物的 inc。

### 喷涂机

- `SpraycoaterDesc.incItemId` 是允许的增产剂物品；`SpraycoaterComponent` 有 `cargoBeltId` 与 `incBeltId`。
- 蓝图里喷涂机属 `BuildingType.Other`，`parameters` 为空；粘贴/放置时由 `PlanetFactory` 按
  `addonAreaColPoses` 几何重新贴带：
  - addon 0（长通道，逻辑中心在喷涂机脚下）→ **cargoBeltId**（被喷涂的货物带）；
  - addon 1（短通道，高 1.3333、向前 -1.25，旋转 90°）→ **incBeltId**（增产剂供料带，通常在高处横跨）。
- `InternalUpdate` 从 inc 带当前位置取货，识别 `incItemId`，设置 `incAbility`（1/2/3）与喷涂次数；
  从 cargo 带当前位置取货，把 `inc` 设为 `min(stack, incCount+extraIncCount) × incAbility`，最大 4。
- 因此“无供料带 = 无效”成立；但供料带靠几何通道匹配，不是 `outputObjIdx` 连接。

### 自动集装机

- `PilerComponent` 有 `inputBeltId/outputBeltId` 和 `PilerState`（None/Pile/Split）。
- 粘贴后 `RematchPilerConnection` 读两个端口的 `isOutput`：
  - slot0 是 output → Pile（输入带 → 输出带，堆叠）；
  - slot0 不是 output → Split（拆堆）；
  - 缺一端 → None（不工作）。
- Pile 模式把两个 cargo 的 stack 合并，超过 4 时拆成 4 + 余数，inc 按堆叠数加权；
  Split 模式把 stack 对半拆。需要供电（consumerRatio > 0.1）。
- 蓝图不保存 PilerState；它由带连接方向在运行时重新判定。

---

## 10. 生成边界（本版本）

1. **Area/热带**：`GenerateAreaGratBoxByBPData`/`SnapTropic` 要求 Area 段数与行星纬带一致，不能跨热带，
   单 Area 的 `width/height` 与锚点要匹配；否则 `BlueprintAreaCrossTropic` / `BlueprintAreaNotEnoughSpace` /
   `BlueprintNotAlignTropicAnchor` / `BlueprintWrongTropicRatio`。
2. **单 Area 复制**：`dotsCursor` 份复制，生成器若要生成多份需按 dots 位置计算，而不是在蓝图内写多份。
   本项目生成器当前只生成一份 Area，游戏侧可手动选择 dots；分析器读取的是蓝图记录，不推断 dots。
3. **带距离/坡度**：见 §5.3。平面整数格生成天然满足；跨行/斜带需检查。
4. **分拣器**：跨度 `parameters[0]` + 槽位修正/角度；生成器当前用整数格、跨度 1..3，满足。
5. **同模型 0.2 m 桶**：`ArrangeOverlapBP` 会合并同 desc 记录；生成器必须保证同模型建筑/分拣器不在
   同一 0.2 m 桶。当前生成器整数格、间距 ≥1，满足；后续密铺生成必须显式检查。
6. **同蓝图带互撞豁免**：带与带之间粘贴不互撞；但节点合并会重写连接。分析器仍按 Q18 拒绝候选。
7. **既有世界**：粘贴会覆盖/升级同位置同类的旧建筑；分析器不建模世界状态，不能判断“会覆盖”还是“会碰撞”。

---

## 11. 与本项目分析器的对齐

已实现/已修正：

- `dense-candidates.js`：扩展到所有记录，按原生 `PrefabDesc`（modelIndex）桶规则；带平滑距离 0.5 m，
  非带同桶即候选；分拣器加权端点。
- `collision/analyze-collision.js`：
  - 默认 `native`：带 0.23 m 球（抬高 0.2 m）对建筑盒；同蓝图带带距离只提示、按 `dotsCursor` 未验证；
    分拣器只与分拣器动态盒互撞；
  - 坐标先按网格×1.256637 m、z×1.333333 m 换算；样本中 3561 条假碰撞修正后为 0；
  - 保留 `source-conservative`：节点球+胶囊、0.46 m 带段规则，仅作源项目近似对照；
  - 建筑 OBB/8 m 空间哈希/SAT 与原生 OverlapBox 的数值语义对齐（相切不算交叠）。
- `power.js`：2201 覆盖 10.5/连接 22.5；位置按网格 1.256637 m 折算，原生归一化使高度不参与，
  再按球面弦长比较；接电点用建筑原点（堆叠建筑顶层水平位置与底层相同，近似成立）。
- `spray.js`：已按原生 addon 0/1 几何匹配货物带与高处供料带；无供料带仍判无效。
- 分拣器槽位修正/自动匹配、集装机 Pile/Split 方向、堆叠建筑接电点尚未实现，报告已标注未验证。

待补（按优先级）：

1. 分拣器槽位修正与 `parameters[0]` 长度一致性检查；
2. 分拣器端点缺失时的 0.8 m 自动匹配（提高真实蓝图兼容）；
3. 集装机 Pile/Split 方向与两端带连接；
4. 堆叠建筑（研究站/多级制造台）的接电点与碰撞；
4. 覆盖/升级已有世界对象的行为（需要世界状态，分析器不建模）；
5. 跨 Area 的 0.2 m 桶候选（需要球面世界坐标）；
6. 带→带距离/坡度、Area/热带框的静态检查（生成器已有部分）。

---

## 12. 关键代码索引

```text
BuildTool_BlueprintPaste.cs
  :839  hash_one                :857  hash_two
  :880  ArrangeOverlapBP
  :1039 DeterminePreviewsPrestage
  :1113 CheckBuildConditionsPrestage
  :1464 MatchInserter
  :1780 CheckBuildConditions
  :2080 带距离/坡度
  :2140 分拣器动态盒
  :2179 带 0.23m 球
  :2300 同蓝图带互撞豁免
  :2340 覆盖/升级旧建筑
  :4130 创建 Prebuild / 写连接

BlueprintUtils.cs
  :1507 InitBuildPreviewByBPData
  :2015 分拣器槽位修正
  :2029/2080 parameters[0] 跨度
  :2385 GenerateAreaGratBoxByBPData
  :2546 SnapTropic

BuildingParameters.cs
  :1561 PasteToFactoryObject
  :2416 CopyFromBuildPreview
  :180 带参数（2 个）
  :174 分拣器参数（1 个）

PowerSystem.cs
  :606  NewConsumerComponent（plugPos/plugAlt）
  :904  OnNodeAdded（覆盖/连接判定）

BeltComponent.cs   运行时 back/left/right input、output、speed
CargoPath.cs       运行时 stack/inc
```
