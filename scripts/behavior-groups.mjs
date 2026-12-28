// 只读本地归档或实验导出的目标 ID。受控试验不生成对照组或真实模型质量结论。
import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { firstAnswerGroups, followUpGroups, verifyControlledRun } from './eval/interview/behavior/behavior-stats.mjs';

const args = process.argv.slice(2);
if (!args.length) {
  const { cases } = await import('./behavior-cases.mjs');
  const { collect } = await import('./eval/interview/behavior/behavior-report.mjs');
  const archived = Object.fromEntries(['dev', 'heldout'].map(split =>
    [split, firstAnswerGroups(collect(split), cases.filter(c => c.split === split))]));
  console.log(JSON.stringify({ kind: 'archived', ...archived }, null, 2));
} else {
  assert(args.length === 2 && ['--controlled', '--paired', '--verify-controlled'].includes(args[0]),
    'Usage: node scripts/behavior-groups.mjs [--controlled|--paired|--verify-controlled result.json]');
  const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
  const path = realpathSync(args[1]);
  const local = relative(root, path);
  assert(!isAbsolute(local) && !local.startsWith('..' + sep) && local.endsWith('.json'),
    'Expected a JSON export in this project');
  const run = JSON.parse(readFileSync(path, 'utf8'));
  if (args[0] === '--verify-controlled') {
    const archive = new URL('../docs/evidence/fact-planning-controlled.json', import.meta.url);
    console.log(JSON.stringify(verifyControlledRun(run, JSON.parse(readFileSync(archive, 'utf8'))), null, 2));
  } else {
    assert.equal(run.kind, args[0].slice(2));
    console.log(JSON.stringify(followUpGroups(run), null, 2));
  }
}
