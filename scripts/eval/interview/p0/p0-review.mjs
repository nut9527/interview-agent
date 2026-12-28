// node scripts/eval/interview/p0/p0-review.mjs --serve [--codex]
// 只绑定本机。浏览器拿到单轮视图，锁定前不发送原判、其他分支或未来轮次。
import assert from 'node:assert/strict';
import { closeSync, existsSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { evidenceOutput } from '../../../evidence-output.mjs';
import { selectCards } from './p0-review-core.mjs';
import { change, codexReview, emptyReview, report, validate, view } from './p0-review-state.mjs';

const pages = new Map([
  ['/', ['p0-review.html', 'text/html']],
  ['/review.css', ['p0-review.css','text/css']],
  ['/review.mjs', ['p0-review-client.mjs','text/javascript']]
]);

export function localStore(selection, resolveFile = () => evidenceOutput('p0-prefix','blind-review.json')) {
  function load() {
    const file = resolveFile();
    if (!existsSync(file)) return emptyReview(selection);
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    assert(stored.reviewer === 'human' && stored.human === true && !stored.priorExposure, '评审来源不符');
    return validate(selection, stored);
  }

  function update(request) {
    const file = resolveFile();
    // 同一目录独占写入，防止两个页面或进程互相覆盖。校验或落盘失败时旧进度可用。
    const tmp = file + '.writing';
    const fd = openSync(tmp, 'wx', 0o600);
    let renamed = false;
    try {
      let state;
      try {
        state = change(selection, load(), request);
        writeFileSync(fd, JSON.stringify(state) + '\n');
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, file);
      renamed = true;
      return state;
    } finally {
      if (!renamed) unlinkSync(tmp);
    }
  }
  return { load, update };
}

export function makeServer(selection, store) {
  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy',
      "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const reply = (code, data) => {
      res.writeHead(code, { 'Content-Type':'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    };
    const host = '127.0.0.1:' + req.socket.localPort;
    const origin = 'http://' + host;
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin))
      return reply(403, { error:'仅限本机同源访问' });
    try {
      if (req.method === 'GET' && pages.has(req.url)) {
        const [name, type] = pages.get(req.url);
        const bytes = readFileSync(new URL(name, import.meta.url));
        res.writeHead(200, { 'Content-Type':type + '; charset=utf-8' });
        return res.end(bytes);
      }
      if (req.url !== '/review' || req.method !== 'POST' || req.headers.origin !== origin ||
          req.headers['content-type'] !== 'application/json') return reply(403, { error:'无效请求' });
      const parts = [];
      let size = 0;
      for await (const part of req) {
        size += part.length;
        if (size > 32768) return reply(413, { error:'内容过长' });
        parts.push(part);
      }
      const data = JSON.parse(Buffer.concat(parts).toString('utf8'));
      if (data.action === 'report') return reply(200, report(selection, store.load()));
      if (data.action === 'view') {
        const state = store.load();
        if (!data.id) return reply(200, view(selection, state, ...state.cursor));
        return reply(200, view(selection, state, data.id, data.pos));
      }
      assert(store.update, '只读评审');
      const state = store.update(data);
      return reply(200, view(selection, state, ...state.cursor));
    } catch (error) {
      // 原始断言和文件错误可能包含归档内容或路径，避免将这些信息返回盲审页面。
      const reason = error.code === 'ERR_ASSERTION' && !error.generatedMessage
        ? error.message.split('\n')[0] : '进度或请求异常，请核对本地文件后重试';
      reply(400, { error:reason });
    }
  });
}

// 仅导出已锁定的只读结果，复用浏览器里的筛选与原轮查看。评语只能进入 JSON 文本。
export function exportPage(selection, state) {
  const summary = report(selection, state);
  const views = Object.fromEntries(summary.rows.map(({ id,pos }) =>
    [id + pos, view(selection,state,id,pos)]));
  const content = JSON.stringify({ summary, views }).replaceAll('<', '\\u003c');
  const read = file => readFileSync(new URL(file,import.meta.url), 'utf8');
  const policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'";
  return read('p0-review.html')
    .replace('<link rel="stylesheet" href="/review.css">', () =>
      '<meta http-equiv="Content-Security-Policy" content="' + policy + '"><style>' + read('p0-review.css') + '</style>')
    .replace('<script type="module" src="/review.mjs"></script>', () =>
      '<script id="offline" type="application/json">' + content + '</script><script type="module">' +
        read('p0-review-client.mjs') + '</script>');
}

function main([mode, source, ...extra]) {
  assert(!extra.length && ['--serve','--report','--export'].includes(mode) && (!source || source === '--codex'),
    '用法：node scripts/eval/interview/p0/p0-review.mjs --serve|--report|--export [--codex]');
  const selection = selectCards();
  const store = source ? { load:() => codexReview(selection) } : localStore(selection);
  const state = store.load();
  if (mode === '--export') {
    const page = exportPage(selection,state);
    const path = evidenceOutput('p0-prefix', 'round-review-' + state.reviewer.toLowerCase() + '.html');
    writeFileSync(path, page, { flag:'wx' });
    console.log(path);
    return;
  }
  if (mode === '--report') {
    console.log(JSON.stringify(report(selection, state), null, 2));
    return;
  }
  const server = makeServer(selection, store);
  server.listen(0, '127.0.0.1', () => {
    console.log(source ? 'Codex 复核 · 只读' : '本地盲审 · outputs/evidence/p0-prefix/blind-review.json');
    console.log('http://127.0.0.1:' + server.address().port + '/');
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
