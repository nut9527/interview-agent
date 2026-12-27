// 仅本地复核。导入模块只读取题库，执行 CLI 才扫描原始资料，不导出正文、文件名和磁盘路径。
import assert from 'node:assert/strict';
import { evidenceOutput } from './evidence-output.mjs';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const fixtures = join(root, 'backend/src/test/resources/rag-corpus');
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const hash = s => createHash('sha256').update(s).digest('hex');
const original = json(join(fixtures, 'full-library-answerability.json')).cases;
const samples = ['javaguide', 'xiaolin', 'books'].flatMap(group => json(join(fixtures, group, 'cases.json')).cases);
const project = /职[·\s_-]*智[·\s_-]*达|zhi[\s_.-]*zhi[\s_.-]*da|本系统|本项目|我们的项目|我司|生产配置|生产实例|线上环境|生产环境/iu;
const current = /当前系统|本[机地]|我[的这]|这台|当前主机|实测|测得|实际测|实机|采样|测试环境|实验环境|测试结果|测试机器/iu;
const rules = {
  'JG-51': [/向量(库|数据|索引)|[Ee]mbedding|[Pp]gvector|vector.?store|知识库|文档[数量]|[分切]块数|片段数|chunk/iu, project,
    '有分块和向量索引介绍，缺少职智达当前索引的文档与片段统计。'],
  'JG-52': [/\bmcp\b|model.context.protocol|上下文协议|MCP服务|MCP端口/iu, /监听|端口|localhost|127\.0\.0\.1|:[1-9]\d{2,4}/iu,
    '相关资料提到其他 Worker 的默认端口，不能据此确定职智达 MCP 的监听端口。'],
  'JG-53': [/订单|order[_s]?表|\borders?\b|t_order/iu, /2026[./年 -]*11[./月 -]*13|13[./ -]*11[./ -]*2026/iu,
    '全库没有指定日期的职智达线上订单表行数快照。'],
  'JG-55': [/报表|report(ing)?\b|cpu.?quota|cpu\.max|cpu\.cfs|核数|分配.{0,16}核|配额/iu, project,
    '示例核数和线程池估算不等于职智达报表进程实际 CPU 配额。'],
  'xl-08': [/innodb[\s_-]*buffer[\s_-]*pool|缓冲池|buffer.?pool.?size/iu, project,
    '未见能归属于本项目生产实例的缓冲池实际配置。'],
  'xl-16': [/max[\s_-]*memory|内存上限|最大内存|内存限制|内存阈值/iu, project,
    '有淘汰策略、默认值和配置示例，没有本项目当前 Redis 实例的配置读数。'],
  'xl-23': [/cache[\s_-]*control|max[\s_-]*age|强缓存|强制缓存/iu, /首页|主页|index\.html|本项目|本站|响应头|response.?header/iu,
    '示例响应头与静态资源的缓存时长不能证明本项目首页实际返回的值。'],
  'xl-24': [/\brtt\b|往返(时|延)|往返.{0,8}耗时|round.trip|\bping\s+/iu, /中位|p50|median|实测|采样|测试结果|平均耗时|time=/iu,
    '第三方 ping 样本和 TCP 平滑 RTT 示例无法计算提问者当前链路的 RTT 中位数。'],
  'xl-31': [/管道|pipe_buf|pipe.?size|pipe.?max|f_getpipe_sz|\bpipe\b/iu, current,
    '通用容量、系统默认值或原子写上限不能确定提问者系统上每条管道的实际容量。'],
  'xl-32': [/上下文切换|进程切换|context[ _-]?switch/iu, /[0-9]\s*(纳秒|微秒|毫秒|ns|[μµu]s|ms)|lmbench|lat_ctx|实测|测得|耗时/iu,
    '其他机器的测试与一般数量级不能作为提问者当前机器的平均测量值。'],
  'BOOK-04': [/连接池|连接数|最大连接|max(imum)?[._ -]?(pool.?size|connections|active|total)|hikari(cp)?|druid|dbcp/iu, /最大|上限|max|[0-9]+.{0,6}连接/iu,
    '限定的三段第 5 版书摘没有给出最大连接数，其他文档里的连接池配置不适用于该问题。'],
};

export const negatives = original.map(({id, answerable}) => {
  const sample = samples.find(s => s.id === id);
  assert(answerable === false && sample?.shouldAbstain && sample.kind === 'insufficient', id);
  const [topic, context, reason] = rules[id];
  return {id, question:sample.question, answerable:false, shouldAbstain:true, reason,
    rules:{topic:topic.source, context:context.source, flags:'iu'}};
});
assert.equal(new Set(negatives.map(n => n.id)).size, 11);

const reference = join(root, 'backend/src/main/resources/reference-library');
const local = join(root, 'date');
const output = join(root, 'docs/evidence/phase3/negatives.json');
const strip = text => text.replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '')
  .replace(/^---[ \t]*\n([\s\S]{1,8192}?)\n(?:---|\.\.\.)[ \t]*(?:\n|$)/, (all, yaml) =>
    /^[\w.-]+[ \t]*:/m.test(yaml) ? '' : all).trim();
function* readMarkdown(dir) {
  for (const f of readdirSync(dir, {withFileTypes:true})) {
    const path = join(dir, f.name);
    if (f.isDirectory()) yield* readMarkdown(path);
    else if (f.isFile() && /\.md$/i.test(f.name)) yield readFileSync(path, 'utf8');
  }
}

function scan() {
  assert.equal(realpathSync(local), local);
  const catalog = json(join(reference, 'catalog.json'));
  const docs = new Map();
  function add(raw, id) {
    const body = strip(raw);
    assert(body && !body.includes('\0'));
    const key = hash(body);
    if (!docs.has(key)) docs.set(key, {id, body});
  }
  for (const row of catalog) {
    add(row.resource ? readFileSync(join(reference, row.resource), 'utf8') : row.summary, row.id);
  }
  let files = 0;
  for (const raw of readMarkdown(local)) {
    add(raw, null);
    files++;
  }
  const all = [...docs.values()];
  const dimensions = {sources:catalog.length + files, seeds:catalog.length, documents:all.length,
    characters:all.reduce((sum, d) => sum + d.body.length, 0)};
  assert.deepEqual(dimensions, {sources:514,seeds:35,documents:508,characters:5378225});
  const sortedBodyHashSha256 = hash([...docs.keys()].sort().join('\n'));
  assert.equal(sortedBodyHashSha256, 'da43f9950a4f5f001d2745bac87eb638edc6e6f07e779d5beae3ac07e5b067e8',
    '正文集合已改变，需重新审核历史拒答题');
  const bookScope = samples.find(s => s.id === 'BOOK-04').scope;
  const books = all.filter(d => bookScope.includes(d.id));
  assert.equal(books.length, 3);
  const count = (rows, pattern) => rows.filter(d => pattern.test(d.body)).length;
  const projectName = /职[·\s_-]*智[·\s_-]*达|zhi[\s_.-]*zhi[\s_.-]*da/iu;
  const cases = negatives.map(({id, rules:patterns, ...sample}) => {
    const [topic, context] = rules[id];
    const matches = all.filter(d => topic.test(d.body));
    const scope = id === 'BOOK-04' ? books : all;
    return {id, ...sample, rules:patterns, documentsWithTopic:matches.length,
      documentsWithTopicAndContext:count(matches, context),
      scopeDocuments:scope.length, scopeDocumentsWithTopic:count(scope, topic)};
  });
  return {corpus:{...dimensions, sortedBodyHashSha256},
    method:'离线扫描规范化去重正文。按主题和同篇限定语筛查可能反例，结合项目、机器与书摘范围逐题复核。规则命中数按文档统计，不自动决定能否回答。复核为 AI 判断，没有独立人工标注。',
    projectNamePattern:projectName.source, projectNameMatches:count(all, projectName), cases};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = scan();
  if (process.argv[2] === '--write') {
    writeFileSync(evidenceOutput('phase3', 'negatives.json'), JSON.stringify(report, null, 2) + '\n', {flag:'wx'});
  } else {
    assert.deepEqual(process.argv.slice(2), []);
    assert.deepEqual(report, json(output), 'Corpus, labels or search results changed. Recheck before reusing negative labels.');
  }
  console.log(report.corpus, 'project name matches', report.projectNameMatches, 'cases', report.cases.length);
}
