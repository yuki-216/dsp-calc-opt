/**
 * 把合并后的统计文件拆成按恒星数分档的独立文件，供前端按需加载。
 *
 * 背景：整份统计约 3 MB（indent=2 美化），而前端每个页面实际只需要当前
 * ore_quantity_star_num 对应的一档。原实现首屏无条件 fetch 整份文件，
 * 比全部首屏 JS 加起来还大。
 *
 * 产出（都在 public/stats/ 下）：
 *   - index.json     : {"32": {"seed_count": 2711, "star_count": 32}, ...}  概览，约 1 KB
 *   - 32.json ~ 64.json : 单档完整数据（stars_stats / summary_avg / summary_m2）
 *
 * 数据本身不重新计算，只是从后端已合并的 stats.json 搬运并做紧凑化（去缩进）。
 * backend/data/seed_stats/stats.json 仍是权威存储，本脚本只生成公开发布副本。
 *
 * 运行: node scripts/split_stats_json.cjs [源文件] [输出目录]
 *   npm run split:stats                          # 默认取后端权威数据
 *   node scripts/split_stats_json.cjs path/to/stats.json public/stats
 */
const fs = require('fs');
const path = require('path');

const srcFile = process.argv[2] || path.join(__dirname, '../backend/data/seed_stats/stats.json');
const outDir = process.argv[3] || path.join(__dirname, '../public/stats');

function kb(bytes) {
    return (bytes / 1024).toFixed(1) + ' KB';
}

if (!fs.existsSync(srcFile)) {
    console.error(`源文件不存在: ${srcFile}`);
    process.exit(1);
}

let raw = fs.readFileSync(srcFile, 'utf8');
if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
const data = JSON.parse(raw);

const starNums = Object.keys(data).sort((a, b) => Number(a) - Number(b));
if (starNums.length === 0) {
    console.error('源文件里没有任何 star_num 档位');
    process.exit(1);
}

fs.mkdirSync(outDir, {recursive: true});

const index = {};
let totalBytes = 0;

for (const starNum of starNums) {
    const entry = data[starNum];
    // 紧凑化：去掉 indent=2 的空白，体积约降到 57%
    const compact = JSON.stringify(entry);
    const outFile = path.join(outDir, `${starNum}.json`);
    fs.writeFileSync(outFile, compact);
    totalBytes += compact.length;

    index[starNum] = {
        seed_count: entry.seed_count || 0,
        // 天体位数量，概览面板用于判断该档是否有数据
        star_count: Array.isArray(entry.stars_stats) ? entry.stars_stats.length : 0,
    };

    console.log(`${String(starNum).padStart(3)}.json  ${kb(compact.length).padStart(9)}  seed_count=${entry.seed_count}`);
}

const indexPath = path.join(outDir, 'index.json');
const indexText = JSON.stringify(index);
fs.writeFileSync(indexPath, indexText);

console.log('\n' + '-'.repeat(48));
console.log(`共 ${starNums.length} 档，数据合计 ${kb(totalBytes)}`);
console.log(`index.json ${kb(indexText.length)}`);
console.log(`\n输出目录: ${path.relative(process.cwd(), outDir) || '.'}`);
console.log('拆分完成，前端会自动按档加载。');
