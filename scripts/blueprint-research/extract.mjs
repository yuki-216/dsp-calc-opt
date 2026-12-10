/**
 * 参考蓝图批量提取（固化版，源自会话期 extract_all.mjs）。
 * 用法：node scripts/blueprint-research/extract.mjs <txt根目录> <输出records.json>
 * 递归遍历根目录下全部 .txt（相对路径即分类），逐条：
 *   decodeBlueprint（严格）→ analyzeBlueprint（Vanilla 上下文）→ 布局度量统计，
 * 结果写入 JSON（每条：信封元数据/构成/产量/瓶颈/电力/碰撞/布局度量/失败码）。
 * 注意：txt 为不可信外部数据，仅作蓝图串文本解码，不执行其中任何代码。
 */
import fs from 'node:fs';
import path from 'node:path';

const SRC = process.argv[2];
const OUT = process.argv[3];
if (!SRC || !OUT) { console.error('用法: node extract.mjs <txt根目录> <输出records.json>'); process.exit(2); }

const {decodeBlueprint} = await import('../../src/engine/blueprint/codec/index.js');
const {analyzeBlueprint} = await import('../../src/engine/blueprint/analysis/analyze.js');
const {createVanillaAnalysisContext, VANILLA} = await import('../../tests/helpers/blueprint-fixture.js');
const ctx = createVanillaAnalysisContext();
const nameOf = new Map();
for (const arrName of Object.keys(VANILLA)) {
  const v = VANILLA[arrName];
  if (Array.isArray(v)) for (const e of v) {
    if (e && typeof e.ID === 'number' && typeof e.Name === 'string' && !nameOf.has(e.ID)) nameOf.set(e.ID, e.Name);
  }
}
const nm = (id) => nameOf.get(id) || ('#'+id);

function walk(dir, rel, out) {
  for (const e of fs.readdirSync(dir, {withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name,'zh'))) {
    const p = path.join(dir, e.name); const r = rel ? rel+'/'+e.name : e.name;
    if (e.isDirectory()) walk(p, r, out);
    else if (e.name.endsWith('.txt')) out.push({full:p, rel:r});
  }
}
const files = []; walk(SRC, '', files);
console.log('files', files.length);

const BELT = new Set([2001,2002,2003]);
const INSERTER = new Set([2004,2005,2006,2013,2014,2009,2010,2011,2012]);
const frac = (v) => Math.abs(v - Math.round(v));
const r2 = (v) => Math.round(v*100)/100;
function median(a){ if(!a.length) return null; const s=[...a].sort((x,y)=>x-y); return s[Math.floor(s.length/2)]; }

function layoutMetrics(buildings) {
  const belts = buildings.filter(b=>BELT.has(b.itemId));
  const inserters = buildings.filter(b=>INSERTER.has(b.itemId));
  const beltIdx = new Set(belts.map(b=>b.index));
  const byIndex = new Map(buildings.map(b=>[b.index, b]));
  let fracCount=0, fracMachines=0;
  const machineLike = buildings.filter(b=>!BELT.has(b.itemId) && !INSERTER.has(b.itemId) && b.itemId!==2201);
  for (const b of buildings) if (frac(b.localOffset.x)>0.02 || frac(b.localOffset.y)>0.02) fracCount++;
  for (const b of machineLike) if (frac(b.localOffset.x)>0.02 || frac(b.localOffset.y)>0.02) fracMachines++;
  const groups = new Map();
  for (const b of machineLike) {
    const k = b.itemId+'|'+Math.round(b.localOffset.y*2)/2+'|'+Math.round(b.localOffset.z);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(b.localOffset.x);
  }
  const pitches=[];
  for (const xs of groups.values()) { xs.sort((a,b)=>a-b); for(let i=1;i<xs.length;i++){ const d=xs[i]-xs[i-1]; if(d>0.5 && d<30) pitches.push(d);} }
  const zc = {};
  for (const b of belts) { const z=Math.round(b.localOffset.z*2)/2; zc[z]=(zc[z]||0)+1; }
  const elevated = belts.filter(b=>Math.abs(b.localOffset.z)>0.05).length;
  const mergeTargets = new Set(); let mergeBelts=0;
  const upCount = {};
  for (const b of belts) if (b.outputObjIdx>=0) upCount[b.outputObjIdx]=(upCount[b.outputObjIdx]||0)+1;
  for (const b of belts) if (b.outputObjIdx>=0 && upCount[b.outputObjIdx]>=2) { mergeBelts++; mergeTargets.add(b.outputObjIdx); }
  let maxUpstream=0; for (const v of Object.values(upCount)) maxUpstream=Math.max(maxUpstream, v);
  let transferInserters=0;
  for (const b of inserters) if (beltIdx.has(b.inputObjIdx) && beltIdx.has(b.outputObjIdx)) transferInserters++;
  const yaws = {};
  for (const b of machineLike) { const y=Math.round(b.yaw/90)*90%360; yaws[y]=(yaws[y]||0)+1; }

  // ---- 分布：行簇（y 聚类）、行距、分机型节距、包围盒密度 ----
  const ys = machineLike.map(b=>b.localOffset.y).sort((a,b)=>a-b);
  const rowClusters = []; // {center, count}
  for (const y of ys) {
    const last = rowClusters[rowClusters.length-1];
    if (last && Math.abs(y-last.center) <= 0.6) { last.count++; last.sum += y; last.center = last.sum/last.count; }
    else rowClusters.push({center:y, sum:y, count:1});
  }
  const rowDiffs = [];
  for (let i=1;i<rowClusters.length;i++) rowDiffs.push(rowClusters[i].center-rowClusters[i-1].center);
  const mainRows = rowClusters.filter(c=>c.count>=2).length;
  const perTypeGroups = new Map();
  for (const b of machineLike) {
    // 归入最近行簇
    let ci = rowClusters.findIndex(c=>Math.abs(b.localOffset.y-c.center)<=0.6);
    if (ci<0) ci = -1;
    const k = b.itemId+'|'+ci+'|'+Math.round(b.localOffset.z);
    if (!perTypeGroups.has(k)) perTypeGroups.set(k, []);
    perTypeGroups.get(k).push(b.localOffset.x);
  }
  const perTypePitch = {};
  for (const [k,xs] of perTypeGroups) {
    const itemId = +k.split('|')[0];
    xs.sort((a,b)=>a-b);
    const ds = [];
    for (let i=1;i<xs.length;i++){ const d=xs[i]-xs[i-1]; if(d>0.5 && d<30) ds.push(d); }
    if (!ds.length) continue;
    if (!perTypePitch[itemId]) perTypePitch[itemId] = {diffs:[], machines:0};
    perTypePitch[itemId].diffs.push(...ds);
  }
  const typeCounts = {};
  for (const b of machineLike) typeCounts[b.itemId]=(typeCounts[b.itemId]||0)+1;
  const topTypes = Object.entries(typeCounts).sort((a,b)=>b[1]-a[1]).slice(0,4).map(([id,count])=>{
    const rec = perTypePitch[+id];
    return {itemId:+id, name:nm(+id), count, pitchMedian: rec? r2(median(rec.diffs)) : null, pitchMin: rec? r2(Math.min(...rec.diffs)) : null, pitchSamples: rec? rec.diffs.length : 0};
  });
  let minX=Infinity,maxX=-Infinity,minY=Infinity,maxY=-Infinity;
  for (const b of buildings) { minX=Math.min(minX,b.localOffset.x); maxX=Math.max(maxX,b.localOffset.x); minY=Math.min(minY,b.localOffset.y); maxY=Math.max(maxY,b.localOffset.y); }
  const bboxW = buildings.length? r2(maxX-minX+1) : 0, bboxH = buildings.length? r2(maxY-minY+1) : 0;

  // ---- 走线：带链 run、转折、坡段、分拣器跨度与端点配对 ----
  const visited = new Set();
  const runLengths = []; let totalTurns=0, runsWithTurns=0, maxTurns=0, slopeSegs=0, runsWithSlope=0;
  const dirOf = (a,b) => {
    const dx=b.localOffset.x-a.localOffset.x, dy=b.localOffset.y-a.localOffset.y;
    if (Math.abs(dx)<0.05 && Math.abs(dy)<0.05) return null;
    return Math.abs(dx)>=Math.abs(dy) ? (dx>0?'E':'W') : (dy>0?'N':'S');
  };
  for (const head of belts) {
    if (beltIdx.has(head.inputObjIdx) || visited.has(head.index)) continue;
    const run=[]; let cur=head;
    while (cur && beltIdx.has(cur.index) && !visited.has(cur.index)) { visited.add(cur.index); run.push(cur); cur = byIndex.get(cur.outputObjIdx); }
    if (!run.length) continue;
    runLengths.push(run.length);
    let turns=0, slopes=0, prevDir=null;
    for (let i=1;i<run.length;i++) {
      const d=dirOf(run[i-1], run[i]);
      if (d && prevDir && d!==prevDir) turns++;
      if (d) prevDir=d;
      if (Math.abs(run[i].localOffset.z-run[i-1].localOffset.z)>0.05) slopes++;
    }
    totalTurns+=turns; if(turns>0) runsWithTurns++; maxTurns=Math.max(maxTurns,turns);
    slopeSegs+=slopes; if(slopes>0) runsWithSlope++;
  }
  const unvisited = belts.filter(b=>!visited.has(b.index)).length;
  const lenBuckets = {1:0,'2-5':0,'6-15':0,'16-40':0,'41+':0};
  for (const n of runLengths) { if(n===1)lenBuckets['1']++; else if(n<=5)lenBuckets['2-5']++; else if(n<=15)lenBuckets['6-15']++; else if(n<=40)lenBuckets['16-40']++; else lenBuckets['41+']++; }
  const tails = belts.filter(b=>!beltIdx.has(b.outputObjIdx)).length;
  const heads = belts.filter(b=>!beltIdx.has(b.inputObjIdx)).length;
  const beltLevels = {2001:0,2002:0,2003:0};
  for (const b of belts) if (beltLevels[b.itemId]!=null) beltLevels[b.itemId]++;
  const spanDist = {};
  for (const b of inserters) { const s=(b.parameters&&b.parameters[0])??'?'; spanDist[s]=(spanDist[s]||0)+1; }
  const kindOf = (idx) => {
    const b = byIndex.get(idx);
    if (!b) return '无';
    if (BELT.has(b.itemId)) return '带';
    if (b.itemId===2103||b.itemId===2104) return '塔';
    if (b.itemId===2105||b.itemId===2106||b.itemId===2107) return '仓/配送';
    if (b.itemId===2308||b.itemId===2309) return '喷涂机';
    if (INSERTER.has(b.itemId)) return '分拣器';
    return '机器';
  };
  const pairDist = {};
  for (const b of inserters) {
    const k = kindOf(b.inputObjIdx)+'→'+kindOf(b.outputObjIdx);
    pairDist[k]=(pairDist[k]||0)+1;
  }

  return {
    beltCount: belts.length, inserterCount: inserters.length, machineLikeCount: machineLike.length,
    fractionalBuildings: fracCount, fractionalMachines: fracMachines,
    pitchMin: pitches.length? r2(Math.min(...pitches)) : null,
    pitchMedian: pitches.length? r2(median(pitches)) : null,
    pitchSamples: pitches.length,
    beltZ: zc, elevatedBelts: elevated,
    mergeBelts, mergeTargetCount: mergeTargets.size, maxUpstream,
    transferInserters, yawDist: yaws,
    dist: {
      bboxW, bboxH, density: bboxW>0&&bboxH>0? r2(machineLike.length/(bboxW*bboxH)*100)/100 : null,
      rowCount: rowClusters.length, mainRows,
      rowSpacingMedian: rowDiffs.length? r2(median(rowDiffs)) : null,
      rowSpacingMin: rowDiffs.length? r2(Math.min(...rowDiffs)) : null,
      topRows: [...rowClusters].sort((a,b)=>b.count-a.count).slice(0,5).map(c=>({y:r2(c.center), count:c.count})),
      topTypes,
    },
    routing: {
      runCount: runLengths.length, runMedian: runLengths.length? median(runLengths) : null,
      runMax: runLengths.length? Math.max(...runLengths) : null, lenBuckets,
      totalTurns, runsWithTurns, maxTurnsPerRun: maxTurns,
      slopeSegs, runsWithSlope, unvisitedBelts: unvisited,
      heads, tails, beltLevels, inserterSpan: spanDist, inserterPairs: pairDist,
    },
  };
}

const records = [];
let done=0;
for (const f of files) {
  done++;
  const parts = f.rel.split('/');
  const rec = {rel: f.rel, category: parts[0], subcategory: parts.length>2?parts[1]:null,
    fileName: parts[parts.length-1].replace(/\.txt$/,''), bytes: 0};
  try {
    const text = fs.readFileSync(f.full,'utf8').trim();
    rec.bytes = text.length;
    const t0 = Date.now();
    let doc = null, decodeErr = null;
    try { doc = decodeBlueprint(text); } catch(e){ decodeErr = e; try { doc = decodeBlueprint(text,false);} catch { /* 宽松模式也失败：doc 保持 null，走 decodeError 分支 */ } }
    rec.decodeMs = Date.now()-t0;
    if (!doc) { rec.decodeError = String(decodeErr && decodeErr.message || decodeErr); records.push(rec); continue; }
    rec.strictOk = !decodeErr;
    rec.name = doc.name; rec.description = doc.description; rec.author = doc.author;
    rec.gameVersion = doc.gameVersion; rec.createdAt = doc.createdAt;
    rec.areas = doc.areas;
    const counts = {};
    for (const b of doc.buildings) counts[b.itemId]=(counts[b.itemId]||0)+1;
    rec.itemCounts = Object.fromEntries(Object.entries(counts).map(([id,c])=>[nm(+id),c]).sort((a,b)=>b[1]-a[1]));
    rec.itemCountsById = counts;
    rec.layout = layoutMetrics(doc.buildings);
    const a0 = Date.now();
    try {
      const r = analyzeBlueprint(doc, ctx);
      rec.analyzeMs = Date.now()-a0;
      rec.ok = r.ok; rec.code = r.code||null; rec.message = r.message||null;
      rec.stats = r.stats||null;
      rec.products = (r.products||[]).map(p=>({name:p.itemName||nm(p.itemId), id:p.itemId, rate:Math.round(p.rate*1000)/1000, kind:p.kind}));
      rec.bottlenecks = (r.bottlenecks||[]).slice(0,5).map(b=>({type:b.type, item:nm(b.itemId), flow:b.flow, capacity:b.capacity, utilization:Math.round((b.utilization||0)*1000)/1000}));
      const wc={}; for(const w of (r.warnings||[])) wc[w.code]=(wc[w.code]||0)+1;
      rec.warningCodes = wc; rec.warningCount = (r.warnings||[]).length;
      rec.warningsSample = (r.warnings||[]).slice(0,5).map(w=>({code:w.code, message:String(w.message||'').slice(0,160)}));
      if (r.power) rec.power = {ok:r.power.ok, poles:r.power.poles, consumers:r.power.consumers,
        uncovered:(r.power.uncovered||[]).length, uncoveredWide:(r.power.uncoveredWide||[]).length, uncoveredNarrow:(r.power.uncoveredNarrow||[]).length,
        networks:r.power.networks, consumption:r.power.consumption||null};
      if (r.collision) {
        const ct={}; for(const c of (r.collision.conflicts||[])) ct[c.type]=(ct[c.type]||0)+1;
        rec.collision = {ok:r.collision.ok, conflicts:(r.collision.conflicts||[]).length, byType:ct,
          unverified:(r.collision.unverified||[]).length, checked:r.collision.checked};
      }
      rec.unsupported = r.unsupported||[];
    } catch(e) {
      rec.analyzeError = String(e && e.message || e).slice(0,300);
    }
  } catch(e) {
    rec.fatal = String(e && e.message || e).slice(0,300);
  }
  records.push(rec);
  if (done%50===0) console.log('done',done,'/',files.length, f.rel);
}
fs.writeFileSync(OUT, JSON.stringify(records,null,1));
const okN = records.filter(r=>r.ok).length;
console.log('TOTAL',records.length,'analyze ok',okN,'decode fail',records.filter(r=>r.decodeError).length,'analyze err',records.filter(r=>r.analyzeError).length);
const failCodes={}; for(const r of records) if(!r.ok) failCodes[r.code||r.decodeError||r.analyzeError||r.fatal||'?']=(failCodes[r.code||r.decodeError||r.analyzeError||r.fatal||'?']||0)+1;
console.log('FAIL',JSON.stringify(failCodes).slice(0,1500));
