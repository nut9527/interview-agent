// 四轮来源报告只共用读取和输出。只有显式指定本次会话及 --archive 才写入本机。
import assert from 'node:assert/strict';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { evidenceOutput } from '../../evidence-output.mjs';

const root = fileURLToPath(new URL('../../..', import.meta.url));
export const load = file => JSON.parse(readFileSync(file, 'utf8'));
export const readReport = name => load(join(root, 'docs/evidence', name + '.json'));

export function readSession(tag) {
  assert(/^source-check-[\w-]{6}$/.test(tag));
  const work = join(root, '.runtime', tag);
  assert.equal(realpathSync(work), join(realpathSync(root), '.runtime', tag));
  return {
    session: load(join(work, 'session.json')),
    out: name => load(join(work, 'out', name + '.json')),
  };
}

export function runSourceReport(url, name, { collect, summarize, checkBase }) {
  if (!process.argv[1] || url !== pathToFileURL(process.argv[1]).href) return;
  const [tag, option] = process.argv.slice(2);
  if (tag && option === '--check-base' && checkBase) return checkBase(tag);
  const data = tag ? collect(tag) : readReport(name);
  const result = summarize(data);
  if (tag && option === '--archive') {
    writeFileSync(evidenceOutput(tag, name + '.json'), JSON.stringify(data) + '\n', { flag: 'wx' });
  }
  console.log(JSON.stringify(result, null, 2));
}
