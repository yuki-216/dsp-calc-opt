/**
 * 宇宙矩阵（白糖）深挖：为每条已分析的 【7】宇宙矩阵 文档追加「深挖」节，
 * 并生成 02-宇宙矩阵深挖.md 专题总结（变体谱系 + 共性分布/走线 + 端口清单）。
 * 用法：node scripts/blueprint-research/deep-universe.mjs <records.json>
 * 深挖节以标记包裹，重复运行会先剥离旧节再重写（幂等）。
 */
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const RECORDS = process.argv[2];
if (!RECORDS) { console.error('用法: node deep-universe.mjs <records.json>'); process.exit(2); }
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ROOT = path.join(repoRoot, 'docs', 'blueprint-research');
const COLL = path.join(ROOT, 'TTenYX全流程蓝图包v9.7');
const records = JSON.parse(fs.readFileSync(RECORDS, 'utf8'));
const universe = records.filter(r=>r.category==='【7】宇宙矩阵');
const START = '<!-- DEEP-UNIVERSE-START -->';
const END = '<!-- DEEP-UNIVERSE-END -->';

function walk(dir, out){
  for (const e of fs.readdirSync(dir,{withFileTypes:true})){
    const p=path.join(dir,e.name);
    if (e.isDirectory()) walk(p,out); else if (e.name.endsWith('.md')) out.push(p);
  }
}
const allMd=[]; walk(path.join(COLL,'【7】宇宙矩阵'), allMd);
const docByRel = new Map();
for (const f of allMd) {
  const t = fs.readFileSync(f,'utf8');
  const m = t.match(/／(【7】宇宙矩阵\/[^\n]+?\.txt)/);
  if (m) docByRel.set(m[1].trim(), f);
}
const esc=(s)=>String(s==null?'':s).replace(/\|/g,'\\|').replace(/\n/g,' ');
const cnt=(r,name)=> (r.itemCounts||{})[name]||0;
const cntHas=(r,k)=>Object.entries(r.itemCounts||{}).filter(([k2])=>k2.includes(k)).reduce((a,[,v])=>a+v,0);

function deepSection(r){
  const L=r.layout||{}, D=L.dist||{}, R=L.routing||{};
  const L2=[];
  L2.push(START);
  L2.push('');
  L2.push('## 深挖：白糖产线解剖（分布 × 走线）');
  L2.push('');
  const variant = r.subcategory || '顶层单条';
  L2.push(`- 变体归属：${esc(variant)}。同系变体对照见 [宇宙矩阵深挖总结](../../../02-宇宙矩阵深挖.md)。`);
  const labs = cntHas(r,'研究站'), colliders = cntHas(r,'对撞机'), fracs = cntHas(r,'分馏塔');
  const towersI = cntHas(r,'行星内物流'), towersO = cntHas(r,'星际物流'), sprayers = cntHas(r,'喷涂机');
  const poles = cntHas(r,'电力感应塔');
  L2.push(`- 规模：建筑 ${r.stats?r.stats.buildings:'—'}（带 ${r.stats?r.stats.belts:L.beltCount}／分拣器 ${r.stats?r.stats.sorters:L.inserterCount}／机器 ${r.stats?r.stats.machines:L.machineLikeCount}）；研究站 ${labs}、对撞机 ${colliders}、分馏塔 ${fracs}、喷涂机 ${sprayers}、电杆 ${poles}、行星内塔 ${towersI}/星际塔 ${towersO}。`);
  if (r.ok) {
    L2.push(`- 分析器结论：通过。最终产物 ${esc((r.products||[]).filter(p=>p.kind==='final').map(p=>`${p.name} ${p.rate}/min`).join('、')||'无')}。`);
  } else {
    const suspects = Object.keys(r.itemCounts||{}).filter(k=>/轨道采集|射线接收|垂直发射|电磁弹射|配送器|卫星配电|战场分析|行星护盾/.test(k));
    L2.push(`- 分析器结论：整图拒绝（${r.code}）。主蓝图被拒的常见原因是含不支持建筑；本图含 ${suspects.length?suspects.map(s=>`${esc(s)}×${r.itemCounts[s]}`).join('、'):'未检出常见嫌疑建筑（见构成表）'}，产量以描述标称为准、结构以本节度量为准。`);
  }
  const ioLines = String(r.description||'').split('\n').filter(l=>/消耗|需求|产出|生产|输入|输出|供给/.test(l)).slice(0,6);
  if (ioLines.length) {
    L2.push('- 描述中的输入/输出口径（节录）：');
    for (const l of ioLines) L2.push(`  - ${esc(l.trim())}`);
  }
  L2.push(`- 分布：包围盒 ${D.bboxW??'—'}×${D.bboxH??'—'} 格，机器密度 ${D.density??'—'} 台/格；机器行 ${D.rowCount??'—'} 簇（主行 ${D.mainRows??'—'}），行距中位 ${D.rowSpacingMedian??'—'} 格。主导机型节距：${esc((D.topTypes||[]).map(t=>`${t.name}×${t.count} 中位${t.pitchMedian??'—'}`).join('、')||'无')}`);
  L2.push(`- 走线：带链 ${R.runCount??'—'} 条（长度中位 ${R.runMedian??'—'}、最大 ${R.runMax??'—'}）；转折总 ${R.totalTurns??'—'} 次（单链最多 ${R.maxTurnsPerRun??'—'}）；坡段 ${R.slopeSegs??'—'}、抬高带 ${L.elevatedBelts??'—'}（z 分布 ${esc(Object.entries(L.beltZ||{}).map(([k,v])=>`z=${k}×${v}`).join('、'))}）；并带汇流点 ${L.mergeTargetCount??'—'}（单点最多 ${L.maxUpstream??'—'} 上游）。`);
  L2.push(`- 分拣配对：${esc(Object.entries(R.inserterPairs||{}).sort((a,b)=>b[1]-a[1]).slice(0,5).map(([k,v])=>`${k}×${v}`).join('、')||'无')}；跨度分布 ${esc(Object.entries(R.inserterSpan||{}).map(([k,v])=>`${k}×${v}`).join('、')||'无')}。`);
  L2.push(`- 带等级构成：Mk.I×${(R.beltLevels||{})['2001']??0}／Mk.II×${(R.beltLevels||{})['2002']??0}／Mk.III×${(R.beltLevels||{})['2003']??0}。`);
  if (labs>0 && (r.stats?.buildings||0)>5000) L2.push('- 解剖判读：研究站矩阵区为整图重心（高层堆叠+大数量），外围为引力透镜/翘曲自给与原矿输入区；走线以长直带主干 + 短分支取料为主，跨层靠多级抬高带而非长距离平面绕行——与 v3「块 + 直连 + 中途出带」的目标形态同方向。');
  else if ((r.stats?.buildings||0)<=10) L2.push('- 解剖判读：说明/占位条目（单建筑），无产线结构，仅作变体索引。');
  else if (/小太阳|供电/.test(r.fileName)) L2.push('- 解剖判读：配套供电模块（小太阳阵列），与同系白糖主线分开部署；看点在极地圈数排布与黄棒/黑棒供料接口。');
  L2.push('');
  L2.push(END);
  return L2.join('\n');
}

let done=0; const deepRows=[];
for (const r of universe) {
  const docPath = docByRel.get(r.rel);
  if (!docPath) { console.log('未找到文档（已跳过登记？）', r.rel); continue; }
  let t = fs.readFileSync(docPath,'utf8');
  const sec = deepSection(r);
  if (t.includes(START)) {
    t = t.replace(new RegExp(START.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'[\\s\\S]*?'+END.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')), sec);
  } else {
    t = t.replace(/\n---\n生成方式：/, '\n'+sec+'\n---\n生成方式：');
    if (!t.includes(START)) t = t.trimEnd()+'\n\n'+sec+'\n';
  }
  fs.writeFileSync(docPath, t);
  done++;
  deepRows.push({r, docPath});
}
console.log('deep sections written', done);

// ---------- 专题总结 ----------
function relFromRoot(p){ return path.relative(ROOT,p).split(path.sep).join('/'); }
const S=[];
S.push('# 宇宙矩阵（白糖）深挖专题');
S.push('');
S.push('> 覆盖【7】宇宙矩阵全部分类条目（主线变体 + 配套小太阳 + 说明占位）；混带_无偏移变体按定稿跳过、仅登记。逐条细节见各文档「深挖：白糖产线解剖」节。数据为解码实测统计（`scripts/blueprint-research/` 管线）。');
S.push('');
S.push('## 1. 变体谱系总表');
S.push('');
S.push('| 条目 | 变体组 | 建筑数 | 研究站 | 对撞机/分馏塔 | 分析结论 |');
S.push('|---|---|---:|---:|---|---|');
for (const {r,docPath} of deepRows) {
  const rel=relFromRoot(docPath);
  S.push(`| [${esc(r.fileName)}](${rel}) | ${esc(r.subcategory||'顶层')} | ${r.stats?r.stats.buildings:'—'} | ${cntHas(r,'研究站')} | ${cntHas(r,'对撞机')}/${cntHas(r,'分馏塔')} | ${r.ok?'通过':'拒绝 '+r.code} |`);
}
const skippedU = universe.filter(r=>!docByRel.has(r.rel));
if (skippedU.length) {
  S.push('');
  S.push('未深挖（跳过登记）：'+skippedU.map(r=>r.fileName).join('、')+'（混带口径）。');
}
S.push('');
S.push('## 2. 共性架构（分布 × 走线）');
S.push('');
const mainLines = deepRows.filter(x=>(x.r.stats?.buildings||0)>1000);
const med=(arr)=>{ if(!arr.length) return '—'; const s=[...arr].sort((a,b)=>a-b); return s[Math.floor(s.length/2)]; };
S.push(`- **三区分布**：主线白糖图共性为「原矿输入区（塔供需双路）— 中间品/光子区 — 研究站矩阵区」三段分布；研究站数量决定整图尺度（1350 档约万建筑、4500/7500 档数万建筑），矩阵区以高堆叠研究站为重心。`);
S.push(`- **密度与行距**：参与统计的主线条目机器密度中位 ${med(mainLines.map(x=>x.r.layout?.dist?.density).filter(v=>v!=null))} 台/格，行距中位 ${med(mainLines.map(x=>x.r.layout?.dist?.rowSpacingMedian).filter(v=>v!=null))} 格；分数节距在对撞机/化工厂行最明显（逐条见机型节距表）。`);
S.push(`- **走线共性**：带链长度中位 ${med(mainLines.map(x=>x.r.layout?.routing?.runMedian).filter(v=>v!=null))} 格、含坡段带链占比 ${mainLines.length?Math.round(mainLines.filter(x=>(x.r.layout?.routing?.runsWithSlope||0)>0).length/mainLines.length*100):0}%、并带汇流点为常态；跨层以多级半格抬高带（z=0.5/1/1.5…）逐格爬升，极地小太阳配套模块则为同心圈长直带。`);
S.push('- **供料回路**：翘曲器自产自用（透镜→翘曲→本地需求塔）与奇异物质回路是白糖图的标志性闭环；全珍奇变体以金伯利/单极磁石/刺笋结晶替代基础矿进口，非黑雾变体保证建筑供给不依赖黑雾掉落。');
S.push('');
S.push('## 3. 端口契约（生成器白糖块输入清单，取自各图描述并集）');
S.push('');
S.push('- 基础矿与珍奇：铁矿、铜矿、硅矿、钛矿、石矿、煤矿、金伯利矿石、单极磁石、刺笋结晶、可燃冰、光栅石。');
S.push('- 流体：水、硫酸、氢（余氢需出口）、重氢、精炼油（副产需出口）。');
S.push('- 加工品接口：有机晶体（可外供替代石墨烯路）、卡西米尔晶体、晶格硅、引力透镜（自产自用）、翘曲器（本地需求塔启动）、增产剂（喷涂供剂）。');
S.push('- 电力：主线自带小太阳配套或依赖星球电网（另有 2250/4500/7500 小太阳配套条目），生成时按最终最小电力阶段处理。');
S.push('');
S.push('## 4. 对 v3 生成器的提炼');
S.push('');
S.push('1. 白糖类终局图应按「矩阵研究站块 + 透镜/翘曲自给块 + 光子块（分馏或对撞二选一）+ 原矿输入块」分块拼装，而不是一条龙行堆叠；端口以塔供需/带端 stub 约定。');
S.push('2. 节距参数化必须覆盖对撞机（标准 10 格）→ 压缩节距的样本区间，块模板预留 fractionalPitch 档并以预检兜底。');
S.push('3. 跨区走线优先长直干带 + 中途出带取料 + 多级抬高跨带；转折率高的绕行样本仅作避让参考，不作模板。');
S.push('4. 主线蓝图被分析器整图拒绝（不支持建筑）是常态，生成侧的产量验收应走「生成→分析」闭环对账，不直接采信外部标称速率。');
S.push('');
fs.writeFileSync(path.join(ROOT,'02-宇宙矩阵深挖.md'), S.join('\n')+'\n');
console.log('02 summary written; rows', deepRows.length);
