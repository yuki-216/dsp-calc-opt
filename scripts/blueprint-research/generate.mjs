/**
 * 参考蓝图逐条文档生成（固化版）。
 * 用法：
 *   node scripts/blueprint-research/generate.mjs collection <records.json> <manifest300.json 可选>
 *   node scripts/blueprint-research/generate.mjs top300 <records.json> <manifest300.json>
 * 输出到 docs/blueprint-research/ 下（collection → TTenYX全流程蓝图包v9.7/ + 00-总结.md；
 * top300 → 全站Top300/ + 01-全站Top300.md）。records.json 由 extract.mjs 生成。
 * 排除口径（用户定稿）：建筑超市、仙术、混带（信封名/文件名含「混带」或分析码 AN_E_MIXED_BELT）
 * 跳过；纯单建筑物品不算超市（超市文件夹内、最终产物仅一种建筑类物品且速率>0 者补文）。
 */
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const MODE = process.argv[2];
const RECORDS = process.argv[3];
const MANIFEST = process.argv[4] || null;
if (!['collection','top300'].includes(MODE) || !RECORDS) {
  console.error('用法: node generate.mjs <collection|top300> <records.json> [manifest300.json]'); process.exit(2);
}
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ROOT = path.join(repoRoot, 'docs', 'blueprint-research');
const COLL = path.join(ROOT, 'TTenYX全流程蓝图包v9.7');
const TOP = path.join(ROOT, '全站Top300');
const records = JSON.parse(fs.readFileSync(RECORDS, 'utf8'));
const manifest = MANIFEST ? JSON.parse(fs.readFileSync(MANIFEST, 'utf8')) : [];
const manifestByRel = new Map((manifest||[]).filter(m=>m.rel).map(m=>[m.rel, m]));

const FAIL_EXPLAIN = {
  AN_E_UNSUPPORTED_BUILDING: '含分析器不支持的建筑（常见为特殊建筑/黑雾建筑/接收站类），整图拒绝输出产量；下方结构度量（构成、节距、z 分层、并带/转送计数）仍由解码数据直接统计，依然有效。',
  AN_E_DENSE_MERGE_CANDIDATE: '存在同模型 0.2 m 合并桶候选（机器间距被压进合并阈值），分析器按既定口径整图拒绝。本条因此是强密铺证据：节距度量见下文，与现有 fractionalPitch 模块的解析节距可对照。',
  AN_E_DISPENSER_UNSUPPORTED: '含物流配送器（2107）：分析器按虚拟端点建模（挂箱/方向/过滤/本地接口封顶），远程配送吞吐未建模（记未验证警告）。',
  AN_E_MIXED_BELT: '同一带链出现多物品标记（混带），分析器无法唯一确定带内物品、整图拒绝。',
  AN_E_UNKNOWN_ITEM: '含当前 Vanilla 数据中不存在的物品（多为黑雾物品或版本差异），无法命名与建模。',
  AN_E_ITEM_AMBIGUOUS: '带链物品标记缺失或含糊（塔供需区、无标记拼接带常见），无法唯一确定带内物品。',
  AN_E_ITEM_CONFLICT: '同一带链出现互相冲突的物品标记（混带/拼接接口未隔离），分析器整图拒绝。',
  AN_E_UNSUPPORTED_FLOW: '含分析器不支持的流型（见失败信息），整图拒绝输出产量；结构度量仍有效。',
  AN_E_BROKEN_LINK: '连接指向不存在的建筑索引。拼接型半成品模块常预留外部接口而形成断链，属预期结构而非数据损坏。',
};
const CAT_NOTE = {
  '【0】战斗部分': '战斗建筑与弹药供给：看点不在产量守恒，而在炮塔/发射器间距、弹药补给带与黑雾材料收集回路。对生成器的价值主要是「防御建筑本体块 + 弹药接口」的拼接范式。',
  '【1】初期建筑': '前期低等级建筑与箱子缓存：节距多为整数格基准，适合作为生成器「标准节距」对照组；带+分拣器三级组合可读出早期科技下的选级逻辑。超市子目录已按要求排除。',
  '【1】彩糖产线': '红/黄/蓝/绿/紫矩阵中速产线：与三糖、有机晶体等模块存在明确拼接接口，余氢/余油出口处理是主要看点。',
  '【2】初期电力': '风电/太阳能/信塔充电的纬带布局：圈数与纬度档位换算是核心，适合校核生成器纬带贴合口径。',
  '【2】过渡建筑': '中低级建筑过渡组件（传送带/分拣器本体、精炼/分馏小组合）：单体模块拆分清晰，可直接对照生成器机器行模板。',
  '【3】中间材料': '单品中间品产线：配方选型（低效无余氢 vs 高效需处理余氢/精炼油）与余料出口是主线；多为一条龙直连结构。',
  '【3】物流运输': '物流站/运输机/配送器等建筑本体产线：超长带与箱子缓存是其标志性手法，塔本体在分析器中只按端口计入、不生产。',
  '【4】星际开荒': '跨星补给体系：极地小太阳、矿星转运塔、抽水机阵等；普遍为「星际塔供需 + 本地需求」混合接口，离开塔网络不可独立运行。',
  '【4】增产喷涂': '增产剂本体产线与自喷涂回路：混带供剂、本地需求塔、预涂出口是常见手法；混带部分按口径跳过（见跳过登记）。',
  '【4】燃料棒': '黑/绿/黄燃料棒与发电闭环：出厂预涂增产、核电/小太阳消耗口径是看点。',
  '【5】原矿建筑': '矿机/抽水/分馏等原矿建筑模块：低级过渡版与高级版并存，适合对照建筑升级前后的节距与吞吐差异。',
  '【5】戴森球 初建': '戴森球初建期（太阳帆、发射井）：以消耗型出口为主，产量对账看发射消耗而非库存。',
  '【6】戴森球 扩建': '弹射器阵列、射线接收站、垂直发射井扩建：接收站朝向、弹射器排布与纬带档位是核心；接收站类建筑分析器多不支持。',
  '【7】后期消耗': '发射井 + 弹射器消耗闭环（火箭/太阳帆持续发射）：看惰性气体与翘曲器本地补给接口。',
  '【7】宇宙矩阵': '白糖（宇宙矩阵）终局线：全珍奇/非黑雾/单球变体集中，极端密铺样本最多；另见专题深挖文档。',
};
const SPACE = [['精炼厂',6],['粒子对撞机',10],['化工厂',7],['研究站',5],['分馏塔',4],['制造台',4],['熔炉',3]];
function stdSpace(itemCounts){
  let best=null;
  for (const [k,v] of SPACE) {
    for (const [name,count] of Object.entries(itemCounts||{})) {
      if (name.includes(k) && (!best || count>best.count)) best={name, space:v, count};
    }
  }
  return best;
}
const BUILDING_ITEM_NAMES = new Set(['地基','传送带','蓝传送带','绿传送带','极速传送带','分拣器','蓝分拣器','绿分拣器','极速分拣器','集装分拣器','电力感应塔','小型储物仓','大型储物仓','行星内物流运输站','星际物流运输站','物流配送器','轨道采集器','喷涂机','矩阵研究站','自演化研究站','抽水站','原油萃取站','分馏塔','原油精炼厂','卫星配电站','战场分析基站','信号塔','高频激光塔','磁化电浆炮','聚变发电站','垂直发射井','电磁弹射器','射线接收站','行星护盾发生器','人造恒星','太阳能板','风力涡轮机','蓄电器','火力发电厂','地热发电站','重组式制造台','位面熔炉','负熵熔炉','微型粒子对撞机','制造台','电弧熔炉']);
function isPureSingleBuilding(r){
  const finals=(r.products||[]).filter(p=>p.kind==='final' && p.rate>0.001);
  return finals.length===1 && BUILDING_ITEM_NAMES.has(finals[0].name);
}
// 战斗建筑关键词（仅非【0】分类的兜底；弹药/组件生产名（炮弹组/弹箱/导弹组）按普通产线纳入）
const COMBAT_RE = /炮塔|激光塔|导弹塔|机枪塔|高斯机枪|加农炮|电浆炮|护卫舰|驱逐舰|攻击无人机|精准无人机|原型机|战场分析基站|行星护盾|防御塔|黑奴牧场|引怪模块|黑雾养殖/;
function skipReason(r){
  const name=r.name||'', file=r.fileName||'';
  // 战斗口径（用户定稿 Q1-b，子类整类定性）：仅放置战斗建筑的子类跳过（防御建筑/飞机/黑雾养殖/X防中继站降落专用）；
  // 弹药与组件生产子类（单元/弹箱/导弹组/胶囊/炮弹组）是普通产线，照常分析（仍受下方混带等口径约束）。
  if (r.category==='【0】战斗部分') {
    if (['防御建筑','飞机','黑雾养殖','X防中继站降落专用'].includes(r.subcategory)) return '战斗蓝图（按要求避开）';
  } else if (COMBAT_RE.test(name) || COMBAT_RE.test(file)) return '战斗蓝图（按要求避开）';
  if (MODE==='collection') {
    if (file.includes('仙术')) return '无带仙术（按要求避开）';
    const isSuper = r.category==='【6】建筑超市' || (r.subcategory && r.subcategory.includes('建筑超市'));
    if (isSuper && !isPureSingleBuilding(r)) return '建筑超市（按要求避开）';
    if (isSuper && isPureSingleBuilding(r)) return null; // 纯单建筑物品不算超市
  } else {
    if (r.rel.includes('_超市候选待复核') && !isPureSingleBuilding(r)) return '建筑超市（按要求避开；复核无纯单建筑物品）';
    if (name.includes('仙术') && !name.includes('无仙术')) return '仙术（按要求避开）';
  }
  if (name.includes('混带') || file.includes('混带') || (r.subcategory && r.subcategory.includes('混带')) || r.code==='AN_E_MIXED_BELT') return '混带（按要求避开）';
  return null;
}
function sanitize(name){
  let s = String(name||'未命名').replace(/[\\/:*?"<>|\s]+/g,' ').trim().replace(/[. ]+$/,'');
  if (s.length>80) s = s.slice(0,80);
  return s || '未命名蓝图';
}
const esc = (s)=>String(s==null?'':s).replace(/\|/g,'\\|').replace(/\n/g,' ');
function relLink(fromDir, toPath){
  const targetDir = path.dirname(toPath);
  let rel = path.relative(fromDir, targetDir).split(path.sep).join('/');
  const base = path.posix.basename(toPath.split(path.sep).join('/'));
  return rel && rel!=='.' ? `${rel}/${base}` : base;
}

// ---------- per-blueprint docs ----------
function buildDoc(r, skipped, manEntry){
  const L = r.layout || {};
  const lines = [];
  const title = (r.name && r.name.trim()) ? r.name.trim() : r.fileName;
  lines.push(`# ${esc(title)}`);
  lines.push('');
  if (MODE==='collection') lines.push(`> 来源：【TTenYX】全流程蓝图包 v9.7（dsp2b 合集 65b9a8b2fd4cad5497944848）／${esc(r.rel)}`);
  else lines.push(`> 来源：dsp2b 全站复制榜 Top300 第 ${manEntry?manEntry.rank:'?'} 名（复制量 ${manEntry?manEntry.detail_copies??manEntry.copies:'?'}，作者 ${esc(manEntry?manEntry.detail_author||manEntry.author:'?')}）／${esc(r.rel)}`);
  lines.push(`> 本文档由批量管线基于解码数据生成（解码严格校验 + 本项目分析器复跑），结构度量为实测统计；「要点」由度量按规则推导，个别推断已在文中标注。`);
  lines.push('');
  if (skipped) {
    lines.push('## 跳过登记（未分析）');
    lines.push('');
    lines.push(`- 跳过原因：${skipped}。`);
    lines.push(`- 分类：${esc(r.category)}${r.subcategory?'/'+esc(r.subcategory):''}；文件：${esc(r.fileName)}（${r.bytes} 字符蓝图串）`);
    lines.push(`- 信封名称：${esc(r.name||'（无）')}；游戏版本：${esc(r.gameVersion||'（无）')}`);
    lines.push('');
    lines.push(MODE==='collection' ? '该条仅登记、不做分块/密铺/连接分析；汇总见 [整体总结](../../00-总结.md)。' : '该条仅登记、不做分块/密铺/连接分析；汇总见 [Top300 总结](../../01-全站Top300.md)。');
    // fix relative depth generically below via placeholder replaced by caller? keep computed in caller by passing? (handled: caller rewrites)
    return lines.join('\n')+'\n';
  }
  const areasStr = (r.areas||[]).map(a=>`seg=${a.areaSegments}，${a.width}×${a.height} 格`).join('；');
  const segToTier = {200:'第一纬带档（seg=200，C=1000）',160:'第二纬带档（seg=160，C=800）',120:'第三纬带档（seg=120，C=600）',100:'第四纬带档（seg=100，C=500）'};
  const tiers = [...new Set((r.areas||[]).map(a=>segToTier[a.areaSegments]||('seg='+a.areaSegments)))];
  lines.push('## 元数据');
  lines.push('');
  lines.push('| 项 | 值 |');
  lines.push('|---|---|');
  lines.push(`| 信封名称 | ${esc(r.name||'（无）')} |`);
  lines.push(`| 作者 | ${esc(r.author||'（无）')} |`);
  lines.push(`| 游戏版本 | ${esc(r.gameVersion||'（无）')} |`);
  lines.push(`| 创建时间 | ${esc(r.createdAt||'（无）')} |`);
  lines.push(`| 分类 | ${esc(r.category)}${r.subcategory?'/'+esc(r.subcategory):''} |`);
  if (manEntry) lines.push(`| 全站复制榜 | 第 ${manEntry.rank} 名，复制量 ${manEntry.detail_copies??manEntry.copies} |`);
  lines.push(`| Area | ${esc(areasStr||'（无）')} |`);
  lines.push(`| 纬带档位 | ${tiers.join('；')||'（无）'} |`);
  lines.push(`| 建筑总数 | ${r.stats?r.stats.buildings:Object.values(r.itemCountsById||{}).reduce((a,b)=>a+b,0)}（带 ${r.stats?r.stats.belts:L.beltCount}／分拣器 ${r.stats?r.stats.sorters:L.inserterCount}／机器 ${r.stats?r.stats.machines:L.machineLikeCount}） |`);
  lines.push(`| 严格解码 | ${r.strictOk?'通过（MD5F 校验一致）':'非严格通过（结构可解、校验不一致，疑转录/改版）'} |`);
  lines.push('');
  lines.push('原文描述（信封 description，节录）：');
  lines.push('');
  const desc = String(r.description||'').trim();
  lines.push(desc ? desc.split('\n').slice(0,40).map(l=>'> '+l).join('\n') : '> （无）');
  lines.push('');
  lines.push('## 建筑构成（实测）');
  lines.push('');
  lines.push('| 建筑 | 数量 |');
  lines.push('|---|---:|');
  for (const [k,v] of Object.entries(r.itemCounts||{}).slice(0,18)) lines.push(`| ${esc(k)} | ${v} |`);
  lines.push('');
  lines.push('## 产量对账（分析器复跑）');
  lines.push('');
  if (r.ok) {
    lines.push('分析器结论：通过（静态带流 + 物品守恒）。最终产物与中间品理论流量如下；与描述标称值的差异需结合描述原文人工核对（标题速率常为设计值，实测受瓶颈/降级影响）。');
    lines.push('');
    lines.push('| 物品 | 速率（件/min） | 类别 |');
    lines.push('|---|---:|---|');
    for (const p of (r.products||[]).slice(0,20)) lines.push(`| ${esc(p.name)} | ${p.rate} | ${p.kind==='final'?'最终产物':'中间品'} |`);
    if ((r.bottlenecks||[]).length) {
      lines.push('');
      lines.push('主要瓶颈（按产出物计、利用率最高的设备）：');
      lines.push('');
      const seenBottleneck = new Set();
      for (const b of r.bottlenecks) {
        const key = `${b.item}|${b.flow}|${b.capacity}`;
        if (seenBottleneck.has(key)) continue;
        seenBottleneck.add(key);
        lines.push(`- 产出「${esc(b.item)}」的瓶颈设备：流量 ${b.flow}/min ÷ 铭牌 ${b.capacity}/min，利用率 ${Math.round(b.utilization*1000)/10}%`);
        if (seenBottleneck.size >= 3) break;
      }
    }
    const nom = [...new Set((desc.match(/[\d.]+[kK]?\s*\/\s*(?:min|分钟)/g)||[]))].slice(0,8);
    if (nom.length) lines.push(`\n描述中出现的标称速率（自动抽取，未校对）：${nom.join('、')}`);
  } else {
    lines.push(`分析器结论：整图拒绝，错误码 \`${r.code||'未知'}\`。${esc(r.message||'')}`);
    lines.push('');
    lines.push(`判读：${FAIL_EXPLAIN[r.code]||'见失败信息；结构度量仍有效。'}`);
  }
  if (r.power) {
    lines.push('');
    lines.push(`电力：覆盖${r.power.ok?'通过':'未完全通过'}，电杆 ${r.power.poles} 根／用电设备 ${r.power.consumers} 个，宽/窄双口径未覆盖 ${r.power.uncoveredWide}/${r.power.uncoveredNarrow}。注：分析器对未知粘贴纬度采用宽/窄双口径近似，与按推荐纬度生成的口径不同。`);
  }
  if (r.collision) {
    lines.push('');
    lines.push(`碰撞（分析器离线模型）：${r.collision.ok?'通过':'检出 '+r.collision.conflicts+' 处冲突'}（${Object.entries(r.collision.byType).map(([k,v])=>`${k} ${v}`).join('、')||'无'}），未验证条目 ${r.collision.unverified}。注：分析器按固定格距近似实际纬度，密铺蓝图在此项的结论仅供参考。`);
  }
  if (r.warningCount) {
    lines.push('');
    lines.push(`警告 ${r.warningCount} 条，代码分布：${Object.entries(r.warningCodes).map(([k,v])=>`${k}×${v}`).join('、')}`);
  }
  lines.push('');
  lines.push('## 布局度量（分块／密铺／排列／连接）');
  lines.push('');
  lines.push('| 度量 | 值 |');
  lines.push('|---|---:|');
  lines.push(`| 传送带 | ${L.beltCount} |`);
  lines.push(`| 分拣器 | ${L.inserterCount}（其中带↔带转送型 ${L.transferInserters}） |`);
  lines.push(`| 机器类建筑 | ${L.machineLikeCount} |`);
  lines.push(`| 非整数坐标建筑 | ${L.fractionalBuildings}（机器类 ${L.fractionalMachines}） |`);
  lines.push(`| 行内节距（同行同类相邻中心距，中位/最小） | ${L.pitchMedian==null?'无样本':L.pitchMedian+' / '+L.pitchMin} 格（样本 ${L.pitchSamples}） |`);
  lines.push(`| 抬高带（z≠0） | ${L.elevatedBelts}；z 分布 ${esc(Object.entries(L.beltZ||{}).map(([k,v])=>`z=${k}×${v}`).join('、')||'无')} |`);
  lines.push(`| 并带汇入带 | ${L.mergeBelts} 条 → ${L.mergeTargetCount} 个目标格 |`);
  lines.push(`| 机器主朝向 | ${esc(Object.entries(L.yawDist||{}).map(([k,v])=>`${k}°×${v}`).join('、')||'无')} |`);
  lines.push('');
  // ---- 分布与走线（重点节） ----
  const D = L.dist||{}, R = L.routing||{};
  lines.push('## 分布与走线（实测）');
  lines.push('');
  lines.push('### 分布：行列组织与密度');
  lines.push('');
  lines.push('| 度量 | 值 |');
  lines.push('|---|---:|');
  lines.push(`| 建筑包围盒（格） | ${D.bboxW??'—'} × ${D.bboxH??'—'} |`);
  lines.push(`| 机器类密度（台/格） | ${D.density??'—'} |`);
  lines.push(`| 机器行（y 簇） | ${D.rowCount??'—'}（其中 ≥2 台的主行 ${D.mainRows??'—'}） |`);
  lines.push(`| 行距（相邻行中心距中位/最小） | ${D.rowSpacingMedian??'—'} / ${D.rowSpacingMin??'—'} 格 |`);
  lines.push(`| 最密行（y=中心，台数） | ${esc((D.topRows||[]).map(t=>`y=${t.y}×${t.count}`).join('、')||'无')} |`);
  for (const t of (D.topTypes||[])) {
    lines.push(`| 主导机型节距 | ${esc(t.name||('#'+t.itemId))} ×${t.count} 台：中位 ${t.pitchMedian??'—'} / 最小 ${t.pitchMin??'—'} 格（样本 ${t.pitchSamples}） |`);
  }
  lines.push('');
  lines.push('### 走线：带链形态与分拣配对');
  lines.push('');
  lines.push('| 度量 | 值 |');
  lines.push('|---|---:|');
  lines.push(`| 带链数（run） | ${R.runCount??'—'}（头 ${R.heads??'—'}／尾 ${R.tails??'—'}；未归入链的带 ${R.unvisitedBelts??'—'}） |`);
  lines.push(`| 带链长度（中位/最大，格） | ${R.runMedian??'—'} / ${R.runMax??'—'}；分布 ${esc(Object.entries(R.lenBuckets||{}).map(([k,v])=>`${k}×${v}`).join('、')||'无')} |`);
  lines.push(`| 转折 | 总 ${R.totalTurns??'—'} 次，含转折带链 ${R.runsWithTurns??'—'} 条，单链最多 ${R.maxTurnsPerRun??'—'} 次 |`);
  lines.push(`| 坡段（相邻带 z 变化） | ${R.slopeSegs??'—'} 段，涉及带链 ${R.runsWithSlope??'—'} 条 |`);
  lines.push(`| 并带汇流点 | ${L.mergeTargetCount??'—'} 个（单点最多 ${L.maxUpstream??'—'} 条上游带汇入） |`);
  lines.push(`| 带等级（Mk.I/II/III） | ${esc(Object.entries(R.beltLevels||{}).map(([k,v])=>`${k==='2001'?'Mk.I':k==='2002'?'Mk.II':'Mk.III'}×${v}`).join('、')||'无')} |`);
  lines.push(`| 分拣器跨度（parameters[0]） | ${esc(Object.entries(R.inserterSpan||{}).map(([k,v])=>`${k}×${v}`).join('、')||'无')} |`);
  lines.push(`| 分拣器端点配对（输入端→输出端） | ${esc(Object.entries(R.inserterPairs||{}).sort((a,b)=>b[1]-a[1]).slice(0,8).map(([k,v])=>`${k}×${v}`).join('、')||'无')} |`);
  lines.push('');
  lines.push('### 要点（由度量推导）');
  lines.push('');
  const pts = [];
  const ml = L.machineLikeCount||1;
  const fracRatio = (L.fractionalMachines||0)/ml;
  if ((L.fractionalMachines||0) > 0 && fracRatio > 0.3) pts.push(`密铺证据强：机器类建筑中 ${Math.round(fracRatio*100)}% 中心坐标偏离整数格，符合「按碰撞盒真实宽度压缩节距」的分数节距手法；与本项目 fractionalPitch 模块可直接对照参数。`);
  else if ((L.fractionalMachines||0) > 0) pts.push(`存在少量非整数坐标（机器类 ${L.fractionalMachines} 个），多为端口槽位几何或拼接对位偏移，非整行分数节距。`);
  else pts.push('未见分数节距：机器中心落在整数格，按标准节距排布。');
  const ss = stdSpace(r.itemCounts||{});
  if (L.pitchMedian!=null && ss && L.pitchMedian < ss.space - 0.05 && L.pitchMin >= ss.space*0.45) pts.push(`节距压缩：行内中心距中位 ${L.pitchMedian} 格 < 主导机型 ${esc(ss.name)} 标准节距 ${ss.space} 格，压缩量约 ${Math.round((1-L.pitchMedian/ss.space)*100)}%（最小 ${L.pitchMin} 格）。`);
  else if (L.pitchMedian!=null && ss) pts.push(`节距：行内中心距中位 ${L.pitchMedian} 格，主导机型 ${esc(ss.name)} 标准节距 ${ss.space} 格${L.pitchMedian > ss.space+0.05 ? '（有放大，多为带道/端口预留或错排）':''}；注：节距样本混有栈层/错列干扰，中位仅作参考。`);
  const zkeys = Object.keys(L.beltZ||{}).filter(k=>+k!==0);
  if (zkeys.length) pts.push(`z 分层跨带：抬高带分布于 ${zkeys.map(k=>'z='+k).join('、')}，以抬高层跨越下层带道/设备，交叉布线不靠平面绕行。`);
  if ((L.mergeBelts||0)>0) pts.push(`并带连接：${L.mergeBelts} 条带以并带槽位汇入 ${L.mergeTargetCount} 个目标格，同格多上游汇流，是紧凑汇流的常用结构。`);
  if ((L.transferInserters||0)>0) pts.push(`带↔带转送分拣器 ${L.transferInserters} 个：共享带中途分支/转送的证据，与同物品共享道 + 转送口设计对应。`);
  const towerNames = Object.keys(r.itemCounts||{}).filter(k=>/物流站|轨道|运输站|星际/.test(k));
  if (towerNames.length) pts.push(`塔类接口存在（${towerNames.join('、')}）：进出料以塔端口/带端接口约定，离开塔网络后需按接口补齐供需。`);
  if ((r.areas||[]).length>1 || (r.areas||[]).some(a=>a.areaSegments===100)) pts.push('小 seg（高纬带）或多 Area：东西向格距随纬度收缩明显，节距与电力覆盖必须按纬带档位复核。');
  if (D.density!=null && (D.topTypes||[]).length) {
    const backlog = (R.lenBuckets?.['41+']||0);
    if (backlog>0) pts.push(`走线以长直带为主：41 格以上带链 ${backlog} 条（共 ${R.runCount} 条），长距离直连、少转折是其特征，适合主干道/总线式布局解读。`);
    if ((R.totalTurns||0) > (R.runCount||1)*1.5) pts.push(`走线多转折：平均每链转折 ${Math.round(R.totalTurns/Math.max(1,R.runCount)*10)/10} 次，折线绕行为常态，多为避让机器行/跨带爬升。`);
    if ((R.slopeSegs||0)>0) pts.push(`含坡段爬升 ${R.slopeSegs} 段（涉及 ${R.runsWithSlope} 条链），抬高跨越靠逐格坡道而非平面绕行。`);
    const pairs = R.inserterPairs||{};
    const mb = (pairs['机器→带']||0)+(pairs['塔→带']||0), bm=(pairs['带→机器']||0)+(pairs['带→塔']||0);
    if (mb||bm) pts.push(`分拣配对以「${mb>=bm?'机器/塔→带（出料）':'带→机器/塔（进料）'}」为主（出料 ${mb}／进料 ${bm}），与产线在供需链中的位置对应。`);
  }
  const catNote = CAT_NOTE[r.category];
  if (catNote) pts.push(catNote);
  for (const p of pts) lines.push('- '+p);
  lines.push('');
  lines.push('### 对生成器的判语');
  lines.push('');
  const reuse = [];
  if (fracRatio>0.3) reuse.push('可作分数节距产线块的样本参数（节距中位见上表），映射到 v3 块模板的 density.fractionalPitch 档。');
  if (zkeys.length) reuse.push('抬高跨带层数可作块间直连（第③步）的 z 层预留参考。');
  if ((L.transferInserters||0)>0 || (L.mergeBelts||0)>0) reuse.push('并带/转送拓扑可作共享道设计的对照样本。');
  if (!r.ok) reuse.push('分析器整图拒绝（见上），生成器侧仅借鉴结构、不借鉴其流量口径。');
  if (!reuse.length) reuse.push('标准结构样本：可作 v3 产线块「标准节距」基准对照。');
  for (const u of reuse) lines.push('- '+u);
  lines.push('');
  lines.push(`生成方式：解码（${r.decodeMs} ms）+ 分析复跑（${r.analyzeMs??'—'} ms）；度量由解码后建筑记录直接统计，不依赖预览渲染。复跑口径见项目文档 [蓝图分析器](__ANALYZER_REL__)。`);
  return lines.join('\n')+'\n';
}

function writeDoc(r, skipped, manEntry){
  let outDir;
  if (MODE==='collection') {
    const catDir = path.join(COLL, sanitize(r.category));
    outDir = skipped ? path.join(COLL,'_跳过登记') : (r.subcategory ? path.join(catDir, sanitize(r.subcategory)) : catDir);
  } else {
    outDir = skipped ? path.join(TOP,'_跳过登记') : path.join(TOP, sanitize(r.subcategory || (manEntry?manEntry.detail_author||manEntry.author:'未知作者')));
    // subcategory for top300 records is author folder (rel part[1])
    if (!skipped && r.subcategory) outDir = path.join(TOP, sanitize(r.subcategory));
  }
  fs.mkdirSync(outDir,{recursive:true});
  let base = sanitize(r.name && r.name.trim() ? r.name.trim() : r.fileName);
  let docPath = path.join(outDir, base+'.md');
  let n=2;
  while (fs.existsSync(docPath)) { docPath = path.join(outDir, `${base}-${n}.md`); n++; }
  let text = buildDoc(r, skipped, manEntry);
  const sumRel = path.relative(outDir, path.join(ROOT, MODE==='collection'?'00-总结.md':'01-全站Top300.md')).split(path.sep).join('/');
  text = text.replace('../../00-总结.md', sumRel).replace('../../01-全站Top300.md', sumRel);
  const analyzerRel = path.relative(outDir, path.join(repoRoot,'docs','蓝图分析器.md')).split(path.sep).join('/');
  text = text.replace('__ANALYZER_REL__', analyzerRel);
  fs.writeFileSync(docPath, text);
  return docPath;
}

// ---------- main ----------
fs.mkdirSync(ROOT,{recursive:true});
const index=[];
for (const r of records) {
  const skipped = skipReason(r);
  const manEntry = MODE==='top300' ? (manifestByRel.get(r.rel) || manifest.find(m=>m.env_name && r.name && m.env_name===r.name) || null) : null;
  const docPath = writeDoc(r, skipped, manEntry);
  index.push({rec:r, skipped, docPath, manEntry});
}
const analyzed = index.filter(i=>!i.skipped);
const skippedList = index.filter(i=>i.skipped);
console.log(MODE,'docs',index.length,'analyzed',analyzed.length,'skipped',skippedList.length);

function exLinks(list, fromDir, n=8){
  return list.slice(0,n).map(i=>`[${i.rec.fileName}](${relLink(fromDir, i.docPath)})`).join('、');
}

if (MODE==='collection') {
  const cats = [...new Set(records.map(r=>r.category))];
  function catStats(cat){
    const rs = records.filter(r=>r.category===cat);
    const an = rs.filter(r=>!skipReason(r));
    const fail = {};
    for (const r of an) if(!r.ok) fail[r.code||'?']=(fail[r.code||'?']||0)+1;
    return {total:rs.length, analyzed:an.length, ok:an.filter(r=>r.ok).length, fail};
  }
  const fracStrong = analyzed.filter(i=>(i.rec.layout?.fractionalMachines||0) > 0.3*(i.rec.layout?.machineLikeCount||1) && (i.rec.layout?.machineLikeCount||0)>0);
  const hasElev = analyzed.filter(i=>(i.rec.layout?.elevatedBelts||0)>0);
  const hasMerge = analyzed.filter(i=>(i.rec.layout?.mergeBelts||0)>0);
  const hasTransfer = analyzed.filter(i=>(i.rec.layout?.transferInserters||0)>0);
  const denseFail = analyzed.filter(i=>i.rec.code==='AN_E_DENSE_MERGE_CANDIDATE');
  const mixedFail = analyzed.filter(i=>i.rec.code==='AN_E_MIXED_BELT');
  const S=[];
  S.push('# 参考蓝图分析总结（TTenYX 全流程蓝图包 v9.7）');
  S.push('');
  S.push('> 维护说明：本文档为蓝图知识铺垫的总览与索引，随逐条分析增量更新。');
  S.push('> 数据来源：dsp2b 合集 65b9a8b2fd4cad5497944848 官方 zip（392 条 .txt）逐条解码严格校验后，用本项目 `decodeBlueprint` + `analyzeBlueprint` 复跑提取；布局度量由解码后建筑记录直接统计。复跑管线见 `scripts/blueprint-research/`。');
  S.push('> 逐条文档位于同目录 `TTenYX全流程蓝图包v9.7/` 下，按官方分类分目录；每条含元数据、建筑构成、产量对账、布局度量与对生成器的判语。');
  S.push('');
  S.push('## 1. 范围与排除口径（用户定稿）');
  S.push('');
  S.push(`- 全集 392 条：完成逐条分析 **${analyzed.length} 条**；登记跳过 **${skippedList.length} 条**（建筑超市、仙术、混带，及战斗子类中的防御建筑/飞机/黑雾养殖/X防中继站降落专用；弹药与组件生产子类按普通产线分析。超市文件夹内纯单建筑物品条目除外，如「15地基（可拓展）」已补文）。跳过条目仅建登记页、不作分析。`);
  S.push('- 第二来源「整个论坛他的高复制蓝图集」已按「全站复制榜 Top 300」另行成文，见 [01-全站Top300](01-全站Top300.md)。');
  S.push('');
  S.push('### 跳过登记清单');
  S.push('');
  S.push('| 条目 | 分类 | 跳过原因 | 登记页 |');
  S.push('|---|---|---|---|');
  for (const it of skippedList) {
    const r=it.rec;
    S.push(`| ${esc(r.fileName)} | ${esc(r.category)}${r.subcategory?'/'+esc(r.subcategory):''} | ${it.skipped} | [登记](${relLink(ROOT, it.docPath)}) |`);
  }
  S.push('');
  S.push('## 2. 分类统计');
  S.push('');
  S.push('| 分类 | 总数 | 已分析 | 分析通过 | 工单失败码分布 |');
  S.push('|---|---:|---:|---:|---|');
  for (const c of cats) {
    const st=catStats(c);
    const failStr=Object.entries(st.fail).map(([k,v])=>`${k}×${v}`).join('、')||'—';
    S.push(`| ${esc(c)} | ${st.total} | ${st.analyzed} | ${st.ok} | ${esc(failStr)} |`);
  }
  S.push('');
  S.push('整图拒绝共性原因（分析器口径，非蓝图本身错误）：不支持建筑、0.2 m 密铺合桶、物品标记缺失/冲突、断链（多为拼接半成品的预留接口）。逐条判读见各文档「产量对账」节。');
  S.push('');
  S.push('## 3. 全局结构发现');
  S.push('');
  S.push(`- 分数节距强证据（机器类 >30% 非整数坐标）：${fracStrong.length}/${analyzed.length} 条。例：${exLinks(fracStrong, ROOT)||'（无）'}`);
  S.push(`- 含抬高带（z≠0 跨层布线）：${hasElev.length} 条。`);
  S.push(`- 含并带汇流：${hasMerge.length} 条；含带↔带转送分拣器：${hasTransfer.length} 条。`);
  S.push(`- 因密铺合桶被分析器整图拒绝：${denseFail.length} 条；因混带被拒绝（已转跳过口径者不在此列）：${mixedFail.length} 条。`);
  S.push('');
  const biggest=[...analyzed].sort((a,b)=>((b.rec.stats?.buildings||0)-(a.rec.stats?.buildings||0))).slice(0,10);
  S.push('### 最大体量蓝图（建筑总数 Top 10）');
  S.push('');
  S.push('| 蓝图 | 建筑 | 带 | 分拣器 | 机器 | 分析结论 |');
  S.push('|---|---:|---:|---:|---:|---|');
  for (const i of biggest) {
    const r=i.rec;
    S.push(`| [${esc(r.fileName)}](${relLink(ROOT,i.docPath)}) | ${r.stats?r.stats.buildings:'—'} | ${r.stats?r.stats.belts:'—'} | ${r.stats?r.stats.sorters:'—'} | ${r.stats?r.stats.machines:'—'} | ${r.ok?'通过':'失败 '+r.code} |`);
  }
  S.push('');
  S.push('## 4. 密铺技巧（单独分栏）');
  S.push('');
  S.push('> 本栏只收密铺/紧凑排布证据，与 [密铺技巧与模块清单](../密铺技巧与模块清单.md) 台账互链；台账结论（已落地/已核实未落地/否决）不因本节而改，新增样本证据在此登记。');
  S.push('');
  S.push('### 4.1 分数节距（机器中心非整数坐标）');
  S.push('');
  S.push(`全集已分析样本中 ${fracStrong.length} 条呈强分数节距形态。共性：整行机器中心脱离整数格、节距中位小于该机型标准节距（见逐条文档度量表）；其本质是按建筑碰撞盒真实宽度排布而非占格排布，与本项目已落地的 fractionalPitch 解析式同源。生成器侧建议：v3 产线块模板直接参数化节距（标准/压缩两档），并以 nativePreflight 的 0.2 m 合桶检查兜底。例证：${exLinks(fracStrong, ROOT, 10)}`);
  S.push('');
  S.push('### 4.2 z 分层与抬高跨带');
  S.push('');
  S.push(`含抬高带样本 ${hasElev.length} 条，z 层常见 0.5/1.0/1.5/2.0（半格抬高、逐格坡度受限）。与本项目 3D 直角 A* 的多层抬高布线口径一致；低亚层（0.125）接驳带在本轮样本中未见机器下方穿行形态，与台账既有否决结论一致。`);
  S.push('');
  S.push('### 4.3 并带紧凑汇流与转送分支');
  S.push('');
  S.push(`并带汇流 ${hasMerge.length} 条、转送分拣器 ${hasTransfer.length} 条：同物品多消费者时以「共享带 + 中途转送取料」代替每边一条道，是紧凑连接的主流手法，可作生成器共享道设计的对照样本。`);
  S.push('');
  S.push('### 4.4 同带多抓交错与错位排布');
  S.push('');
  S.push('大量样本中上下两排设备经错位一格（奇偶列错位）与同一带道交错取放；分拣器只与分拣器动态盒互撞决定了同带高密度交错可行的边界。生成器块模板应把「同带相邻分拣器中心距 ≥ 动态盒宽」作为显式约束。');
  S.push('');
  S.push('### 4.5 混带（按定稿跳过，仅登记分布）');
  S.push('');
  S.push('混带条目已按用户口径转入跳过登记（含「混带_无偏移」系列与分析码为混带者）。混带靠间隔/分拣隔离实现多物品同带，是作者体系内的重要省带手段；本项目口径不支持混带，生成器不借鉴其流量模型，仅登记其存在与分布。');
  S.push('');
  S.push('### 4.6 纬带与极地密铺');
  S.push('');
  S.push('极地小太阳、弹射器阵列、多纬度充电桩等样本的节距必须按纬度档位格距（1.256637·cos(lat)）复核；analyzer 固定格距近似下的碰撞结论对这类样本仅供参考，逐条文档已标注。');
  S.push('');
  S.push('## 5. 连接与接口模式');
  S.push('');
  S.push('- 塔供需接口：星际开荒/增产类样本普遍「星际塔（需求）+ 本地带端」混合，离开塔网不可独立运行；生成器当前不生成塔网络，对应产物以带端 stub 接口交付。');
  S.push('- 拼接型半成品：名称含「需外入」「半成品」「可拼接」「模块」的条目常以断链/预留口结尾（AN_E_BROKEN_LINK），其价值在接口对位约定而非闭环产量。');
  S.push('- 同带多取：共享带中途出带、转送分拣器分支为常态，与 v3 工作流第③步「出带可在带中间」定稿互相印证。');
  S.push('');
  S.push('## 6. 对蓝图生成（v3 密铺模块式）的启示');
  S.push('');
  S.push('1. 产线块模板应参数化三要素：**节距档**（标准/分数压缩）、**带道归属**（按需求降序排、2 入 1 出为基线）、**z 层预留**（跨带抬高层）。');
  S.push('2. 块间连接优先用「直连 + 中途出带 + 转送分支」而非绕行；端口评分须计入消费道死段（既有教训）。');
  S.push('3. 密铺模块默认关、预检失败自动回退标准布局的既有策略与样本生态一致（大量样本本身就处于合桶边界）。');
  S.push('4. 生成产物保持单 Area、建议纬度、带端接口 stub 的既有交付约定；塔网络与混带不在生成范围内。');
  S.push('');
  S.push('## 7. 第二来源：全站复制榜 Top 300');
  S.push('');
  S.push('已按定稿口径（全站前 300 条、同跳过口径）另行成文，见 [01-全站Top300](01-全站Top300.md)：含纳入条目逐条文档、已在全集收录条目的对位、超市/仙术/混带跳过登记。');
  S.push('');
  S.push('## 8. 逐条文档索引');
  S.push('');
  for (const c of cats) {
    const items = analyzed.filter(i=>i.rec.category===c);
    if (!items.length) continue;
    S.push(`### ${esc(c)}（${items.length}）`);
    S.push('');
    for (const i of items) {
      const r=i.rec;
      S.push(`- [${esc(r.fileName)}](${relLink(ROOT,i.docPath)})${r.ok?'':'（分析拒绝：'+r.code+'）'}`);
    }
    S.push('');
  }
  fs.writeFileSync(path.join(ROOT,'00-总结.md'), S.join('\n')+'\n');
  console.log('summary written', path.join(ROOT,'00-总结.md'));
} else {
  // top300 mode: stubs for manifest entries not downloaded + 01 summary
  const downloadedIds = new Set(index.map(i=>i.manEntry?.id).filter(Boolean));
  // map downloaded by rel for stub exclusion
  const stubDir = path.join(TOP,'_跳过登记');
  const extraStubs=[];
  for (const m of manifest) {
    if (downloadedIds.has(m.id)) continue;
    // classified in manifest generation stage: re-derive reason from head
    let reason=null;
    const h=m.head||'';
    if (m.class && m.class.includes('已在全集')) reason='已在全集收录（见全集逐条文档，按名称检索）';
    else if (h.includes('仙术') && !h.includes('无仙术')) reason='仙术（按要求避开）';
    else if (h.includes('混带')) reason='混带（按要求避开）';
    else if (h.includes('超市')) reason='建筑超市（按要求避开）';
    else continue; // 纳入但未下载下载失败者不应出现，记录在案
    fs.mkdirSync(stubDir,{recursive:true});
    let base=sanitize(m.env_name||h.split(' ')[0]||m.id);
    let docPath=path.join(stubDir, base+'.md'); let n=2;
    while (fs.existsSync(docPath)) { docPath=path.join(stubDir, `${base}-${n}.md`); n++; }
    const sumRel=path.relative(stubDir, path.join(ROOT,'01-全站Top300.md')).split(path.sep).join('/');
    const text=[`# ${esc(m.env_name||h.split(' ')[0]||m.id)}`,'',
      `> 来源：dsp2b 全站复制榜 Top300 第 ${m.rank} 名（复制量 ${m.detail_copies??m.copies}，作者 ${esc(m.detail_author||m.author||'未知')}）`,'',
      '## 跳过登记（未分析）','',`- 跳过原因：${reason}。`,`- 标题：${esc((h||'').slice(0,160))}`,`- 蓝图 ID：${m.id}（https://www.dsp2b.com/zh-CN/blueprint/${m.id}）`,'',
      `该条仅登记、不作分析；汇总见 [Top300 总结](${sumRel})。`,''].join('\n')+'\n';
    fs.writeFileSync(docPath,text);
    extraStubs.push({m, reason, docPath});
  }
  const S=[];
  S.push('# 全站复制榜 Top 300 分析（第二来源）');
  S.push('');
  S.push('> 来源：dsp2b 全站蓝图按复制量排序（`https://www.dsp2b.com/zh-CN?sort=copy`）前 300 条。');
  S.push('> 口径（用户定稿）：全站前 300、同跳过口径——建筑超市（纯单建筑物品除外，复核见下）、仙术、混带（标题含混带或分析码为混带）跳过；已在 TTenYX 全集收录者只对位不重复成文。');
  S.push(`> 复跑管线：\`scripts/blueprint-research/\`（extract.mjs 提取、generate.mjs 生成）。`);
  S.push('');
  const byAuthor={};
  for (const i of analyzed) { const a=i.manEntry?(i.manEntry.detail_author||i.manEntry.author||'未知'):(i.rec.subcategory||'未知'); (byAuthor[a]=byAuthor[a]||[]).push(i); }
  S.push('## 1. 统计');
  S.push('');
  S.push(`- Top 300 共 300 条：新成文 **${analyzed.length} 条**，跳过登记 **${skippedList.length + extraStubs.length} 条**（其中已在全集收录 ${extraStubs.filter(x=>x.reason.includes('已在全集')).length} 条只对位）。`);
  S.push('- 超市候选 24 条已逐条复核最终产物：无一为纯单建筑物品（多为多品类超市或空产物模块），全部跳过，见 §3 登记。');
  S.push(`- 新成文按作者分布：${Object.entries(byAuthor).sort((a,b)=>b[1].length-a[1].length).map(([k,v])=>`${esc(k)}×${v.length}`).join('、')}`);
  S.push('');
  S.push('## 2. 新成文索引（按作者）');
  S.push('');
  for (const [author, items] of Object.entries(byAuthor).sort((a,b)=>b[1].length-a[1].length)) {
    S.push(`### ${esc(author)}（${items.length}）`);
    S.push('');
    for (const i of items) {
      const r=i.rec; const man=i.manEntry;
      S.push(`- [${esc(r.fileName)}](${relLink(ROOT,i.docPath)})（第 ${man?man.rank:'?'} 名，复制量 ${man?man.detail_copies??man.copies:'?'}）${r.ok?'':'（分析拒绝：'+r.code+'）'}`);
    }
    S.push('');
  }
  S.push('## 3. 跳过登记');
  S.push('');
  const groups={};
  for (const i of skippedList) { (groups[i.skipped]=groups[i.skipped]||[]).push({title:i.rec.fileName, rank:i.manEntry?.rank, copies:i.manEntry?.detail_copies??i.manEntry?.copies, docPath:i.docPath, author:i.manEntry?.detail_author||i.manEntry?.author}); }
  for (const x of extraStubs) { (groups[x.reason]=groups[x.reason]||[]).push({title:x.m.env_name||(x.m.head||'').split(' ')[0], rank:x.m.rank, copies:x.m.detail_copies??x.m.copies, docPath:x.docPath, author:x.m.detail_author||x.m.author}); }
  for (const [reason, items] of Object.entries(groups)) {
    S.push(`### ${esc(reason)}（${items.length}）`);
    S.push('');
    S.push('| 排名 | 条目 | 作者 | 复制量 | 登记页 |');
    S.push('|---:|---|---|---:|---|');
    for (const it of items.sort((a,b)=>(a.rank||9999)-(b.rank||9999))) {
      S.push(`| ${it.rank??'—'} | ${esc(it.title||'')} | ${esc(it.author||'')} | ${it.copies??'—'} | [登记](${relLink(ROOT,it.docPath)}) |`);
    }
    S.push('');
  }
  fs.writeFileSync(path.join(ROOT,'01-全站Top300.md'), S.join('\n')+'\n');
  console.log('top300 summary written, extra stubs', extraStubs.length);
}
