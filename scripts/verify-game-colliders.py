#!/usr/bin/env python3
"""
对照本机当前游戏安装，复核碰撞目录（game-colliders-*.json）是否仍然有效。

只读游戏文件，不回写目录数据。检查项：
  1. ItemProtoSet.Signature 与目录 provenance 一致（物品表未变）；
  2. CanBuild 物品的 ModelIndex..+ModelCount-1 与目录 items 映射一致（无新增可建造建筑漏收）；
  3. 每个目录模型的 PrefabPath 未变，且按 PrefabDesc.ReadPrefab 规则从当前游戏
     预制体提取的 buildColliders 与目录数值一致（float32 容差内）。

用法：
  python scripts/verify-game-colliders.py [--game-dir <Dyson Sphere Program 目录>]

依赖：UnityPy 1.25.4；TypeTreeGeneratorAPI（缺失时跳过第 1/2 项并提示）。
规则口径与目录 JSON 的 rules 字段一致（ColliderData.InitFromCollider 等）。
"""

import argparse
import json
import struct
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
DEFAULT_CATALOG = REPO / "src/engine/blueprint/analysis/collision/data/game-colliders-25955035.json"

COLLIDER_TYPES = {"BoxCollider", "SphereCollider", "CapsuleCollider", "MeshCollider"}


def f32(x):
    return struct.unpack("f", struct.pack("f", float(x)))[0]


def find_game_dir(explicit):
    if explicit:
        return Path(explicit)
    candidates = [
        Path(r"D:\Steam\steamapps\common\Dyson Sphere Program"),
        Path(r"C:\Program Files (x86)\Steam\steamapps\common\Dyson Sphere Program"),
        Path(r"C:\SteamLibrary\steamapps\common\Dyson Sphere Program"),
        Path(r"D:\SteamLibrary\steamapps\common\Dyson Sphere Program"),
    ]
    for c in candidates:
        if (c / "DSPGAME_Data" / "resources.assets").exists():
            return c
    raise SystemExit("找不到游戏安装，请用 --game-dir 指定 Dyson Sphere Program 目录")


def vec(v):
    if v is None:
        return [0.0, 0.0, 0.0]
    return [float(getattr(v, "x", 0) or 0), float(getattr(v, "y", 0) or 0), float(getattr(v, "z", 0) or 0)]


def quat_mul(a, b):
    ax, ay, az, aw = a
    bx, by, bz, bw = b
    return [
        aw * bx + ax * bw + ay * bz - az * by,
        aw * by - ax * bz + ay * bw + az * bx,
        aw * bz + ax * by - ay * bx + az * bw,
        aw * bw - ax * bx - ay * by - az * bz,
    ]


def quat_rotate(q, v):
    qx, qy, qz, qw = q
    tx = 2 * (qy * v[2] - qz * v[1])
    ty = 2 * (qz * v[0] - qx * v[2])
    tz = 2 * (qx * v[1] - qy * v[0])
    return [
        v[0] + qw * tx + (qy * tz - qz * ty),
        v[1] + qw * ty + (qz * tx - qx * tz),
        v[2] + qw * tz + (qx * ty - qy * tx),
    ]


def ptr_id(ptr):
    return getattr(ptr, "path_id", 0) or 0


class PrefabIndex:
    """resources.assets 中 GameObject/Transform 索引 + 按 PrefabDesc 规则提取建造盒。"""

    def __init__(self, env):
        self.objs = {o.path_id: o for o in env.objects}
        self.gos = {}
        self.transforms = {}
        self.go_of_transform = {}
        self.transform_of_go = {}
        for o in env.objects:
            if o.type.name == "GameObject":
                d = self._read(o)
                if d is not None:
                    self.gos[o.path_id] = d
            elif o.type.name == "Transform":
                d = self._read(o)
                if d is not None:
                    self.transforms[o.path_id] = d
                    go_pid = ptr_id(getattr(d, "m_GameObject", None))
                    self.go_of_transform[o.path_id] = go_pid
                    self.transform_of_go[go_pid] = o.path_id
        self.by_name = {}
        for pid, go in self.gos.items():
            self.by_name.setdefault(getattr(go, "m_Name", None), []).append(pid)

    @staticmethod
    def _read(o):
        try:
            return o.read()
        except Exception:
            return None

    def is_root(self, go_pid):
        t = self.transforms.get(self.transform_of_go.get(go_pid))
        return t is None or not ptr_id(getattr(t, "m_Father", None))

    def collect(self, root_go_pid):
        out = []

        def walk(go_pid, parent_pos, parent_q, parent_scale):
            go = self.gos.get(go_pid)
            if go is None:
                return
            t = self.transforms.get(self.transform_of_go.get(go_pid))
            if t is not None:
                lr = getattr(t, "m_LocalRotation", None)
                local_q = (
                    [float(getattr(lr, a, 0) or 0) for a in ("x", "y", "z")]
                    + [float(getattr(lr, "w", 1) or 1)]
                    if lr
                    else [0, 0, 0, 1]
                )
                local_pos = vec(getattr(t, "m_LocalPosition", None))
                local_scale = vec(getattr(t, "m_LocalScale", None)) or [1, 1, 1]
                scaled = [local_pos[i] * parent_scale[i] for i in range(3)]
                rp = quat_rotate(parent_q, scaled)
                world_pos = [parent_pos[i] + rp[i] for i in range(3)]
                world_q = quat_mul(parent_q, local_q)
                world_scale = [parent_scale[i] * local_scale[i] for i in range(3)]
            else:
                world_pos, world_q, world_scale = parent_pos, parent_q, parent_scale

            for comp in getattr(go, "m_Components", []) or []:
                cptr = getattr(comp, "component", comp)
                cpid = ptr_id(cptr)
                co = self.objs.get(cpid)
                if co is None or co.type.name not in COLLIDER_TYPES:
                    continue
                cd = self._read(co)
                if cd is None:
                    continue
                center = vec(getattr(cd, "m_Center", None))
                rc = quat_rotate(world_q, [center[i] * world_scale[i] for i in range(3)])
                entry = {
                    "componentType": co.type.name,
                    "isTrigger": bool(getattr(cd, "m_IsTrigger", False)),
                    "pos": [world_pos[i] + rc[i] for i in range(3)],
                    "q": world_q,
                }
                if co.type.name == "BoxCollider":
                    entry["ext"] = [s * 0.5 for s in vec(getattr(cd, "m_Size", None))]
                out.append(entry)

            if t is not None:
                for ch in getattr(t, "m_Children", []) or []:
                    ch_go = self.go_of_transform.get(ptr_id(ch))
                    if ch_go:
                        walk(ch_go, world_pos, world_q, world_scale)

        walk(root_go_pid, [0, 0, 0], [0, 0, 0, 1], [1, 1, 1])
        return out

    @staticmethod
    def build_colliders(colliders, independent):
        # ColliderData.InitFromCollider: trigger -> Build（independent 时为 Through），
        # 非 trigger -> Physics；buildCollider 取最后一个 Build+Box，
        # n<=2 时 buildColliders 为全部，n>2 时为前 n-1 个。
        boxes = []
        for c in colliders:
            if c["componentType"] != "BoxCollider":
                continue
            usage = ("Through" if independent else "Build") if c["isTrigger"] else "Physics"
            if usage == "Build":
                boxes.append({"pos": c["pos"], "ext": c["ext"], "q": c["q"]})
        return boxes if len(boxes) <= 2 else boxes[:-1]


def boxes_max_diff(a, b):
    if len(a) != len(b):
        return float("inf")
    md = 0.0
    for x, y in zip(a, b):
        for f in ("pos", "ext", "q"):
            for u, v in zip(x[f], y.get(f, [0, 0, 0, 1])):
                md = max(md, abs(f32(u) - f32(v)))
    return md


def check_item_table(env, game_dir, catalog):
    """用类型树读取 ItemProtoSet/ModelProtoSet 并核对（可选，缺依赖时跳过）。"""
    try:
        from UnityPy.helpers.TypeTreeGenerator import TypeTreeGenerator
    except Exception as e:  # noqa: BLE001
        print(f"[跳过] 类型树不可用（{e}），未核对物品表")
        return True

    scripts = {}
    for o in env.objects:
        if o.type.name == "MonoScript":
            d = PrefabIndex._read(o)
            cn = getattr(d, "m_ClassName", "") if d else ""
            if cn in ("ItemProtoSet", "ModelProtoSet"):
                scripts[cn] = o.path_id
    if len(scripts) < 2:
        print(f"[跳过] 未找到 ProtoSet 脚本 {scripts}")
        return True

    # MonoBehaviour 序列化头：GameObject PPtr(12B) + Enabled(1B) + padding(3B) +
    # Script PPtr(fileId@16, pathId@20)。按脚本指针定位目标对象，再以
    # TableName 校验，避免误判类。
    wanted = {pid: cn for cn, pid in scripts.items()}
    found = {}
    for o in env.objects:
        if o.type.name != "MonoBehaviour":
            continue
        raw = o.get_raw_data()
        if len(raw) < 28:
            continue
        _file_id, script_pid = struct.unpack_from("<iq", raw, 16)
        cn = wanted.get(script_pid)
        if cn and cn not in found:
            found[cn] = o
    if len(found) < 2:
        print(f"[跳过] 未定位到 ProtoSet 对象 {list(found)}")
        return True

    gen = TypeTreeGenerator("2022.3.62f3c1")
    gen.load_local_game(str(game_dir))
    ok = True
    tables = {}
    for cn, obj in found.items():
        tt = obj.read_typetree(gen.get_nodes_up("Assembly-CSharp", cn))
        tables[cn] = (tt.get("TableName"), tt.get("Signature"), tt.get("dataArray") or [])

    item_table, item_sig, item_recs = tables["ItemProtoSet"]
    expected_sig = catalog.get("source", {}).get("protoTables", {}).get("Item", {}).get("signature", "")
    if item_sig != expected_sig:
        print(f"[物品表] Signature 变化：now={item_sig} catalog={expected_sig}")
        ok = False
    else:
        print(f"[物品表] Signature 一致（{item_sig}），记录数 {len(item_recs)}")

    cat_items = {}
    for mid, m in catalog["models"].items():
        for i in m.get("items", []):
            cat_items.setdefault(i, []).append(int(mid))
    for r in item_recs:
        if not r.get("CanBuild"):
            continue
        idx = r.get("ModelIndex") or 0
        if not idx:
            continue  # 地形工具等无模型物品（1131），目录正确地不收
        covered = list(range(idx, idx + (r.get("ModelCount") or 1)))
        if sorted(cat_items.get(r["ID"], [])) != covered:
            print(f"[物品表] 物品 {r['ID']} 模型映射不一致：game={covered} catalog={sorted(cat_items.get(r['ID'], []))}")
            ok = False
    print("[物品表] CanBuild 映射核对完成" if ok else "[物品表] 存在映射不一致")
    return ok


def main():
    ap = argparse.ArgumentParser(description="复核碰撞目录与本机游戏数据是否仍一致")
    ap.add_argument("--game-dir", default=None, help="Dyson Sphere Program 安装目录")
    ap.add_argument("--catalog", default=str(DEFAULT_CATALOG), help="碰撞目录 JSON 路径")
    args = ap.parse_args()

    import UnityPy

    game_dir = find_game_dir(args.game_dir)
    catalog = json.load(open(args.catalog, encoding="utf-8"))
    print(f"游戏目录：{game_dir}")
    print(f"目录文件：{args.catalog}（build {catalog.get('source', {}).get('steamBuildId')}）")

    res = game_dir / "DSPGAME_Data" / "resources.assets"
    ggm = game_dir / "DSPGAME_Data" / "globalgamemanagers.assets"
    files = [str(res)] + ([str(ggm)] if ggm.exists() else [])
    env = UnityPy.load(*files)
    index = PrefabIndex(env)

    ok = check_item_table(env, game_dir, catalog)

    # 模型 prefabPath 以目录内记录为准；物品表复核已保证无新增可建造模型时无需再枚举。
    matched = 0
    models = catalog["models"]
    for mid, m in sorted(models.items(), key=lambda kv: int(kv[0])):
        path = m.get("modelProto", {}).get("prefabPath") or m.get("prefabPath") or ""
        base = path.rsplit("/", 1)[-1]
        has_base = base in index.by_name
        has_cl = (base + "-cl") in index.by_name
        independent = bool(has_base and has_cl)  # ModelProto.Preload 规则
        use_name = base + "-cl" if independent else base
        roots = [pid for pid in index.by_name.get(use_name, []) if index.is_root(pid)]
        cat_boxes = m.get("buildColliders") or []
        best = float("inf")
        for pid in roots:
            boxes = index.build_colliders(index.collect(pid), independent)
            best = min(best, boxes_max_diff(boxes, cat_boxes))
        if roots and best <= 1e-4:
            matched += 1
        else:
            ok = False
            print(f"[模型 {mid}] {path} roots={len(roots)} independent={independent} "
                  f"与目录最大差={best if best != float('inf') else '无候选'}")
    print(f"[模型] {matched}/{len(models)} 与当前游戏一致（float32 容差 1e-4，同名多副本取任一命中）")
    print("结果：", "全部一致，目录数据仍覆盖当前游戏" if ok else "存在不一致，见上")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
