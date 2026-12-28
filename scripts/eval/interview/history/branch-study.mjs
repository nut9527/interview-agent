// 离线分支与长历史实验共用输入、证据计数和归档格式。各批独立核对源码和历史分母。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { evidenceOutput } from '../../../evidence-output.mjs';

export const read = path => readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
export const sha = text => createHash('sha256').update(text).digest('hex');
export const count = (rows, fn) => rows.filter(fn).length;
export const ids = (rows, fn) => rows.filter(fn).map(r => r.id);

export function groupedSamples(sources) {
  return Object.entries(sources).flatMap(([group, items]) =>
    items.map(c => ({ ...c, group, expected: c.expected ?? c.rulePart ?? 0 })));
}

// 顺序属于 Java 输入指纹。原文、对调顺序、仅交换两节正文。
export function variants({ answer, material, question }) {
  const [a,b,...extra] = material.split(/(?=^# )/m).map(s => s.trimEnd());
  assert(a && b && !extra.length);
  const i = a.indexOf('\n'), j = b.indexOf('\n');
  assert(i > 2 && j > 2);
  const reversed = b + '\n\n' + a;
  const swapped = a.slice(0,i) + b.slice(j) + '\n\n' + b.slice(0,j) + a.slice(i);
  return [{answer,material,question}, {answer,material:reversed,question}, {answer,material:swapped,question}];
}

export function evidenceCounts(rows, labeled, field) {
  const required = rows.filter(r => r.toolNeed === 'required');
  const sufficient = rows.filter(r => r.toolNeed === 'sufficient');
  return {
    correctAccepted: count(labeled, r => r.expected === 1 ? r[field].refreshedE2 : r[field].refreshedE3),
    wrongRejected: count(labeled, r => r.expected === 1 ? !r[field].refreshedE3 : !r[field].refreshedE2),
    required: required.length, requiredHidden: count(required, r => !r[field].initialE2),
    sufficient: sufficient.length, sufficientHidden: count(sufficient, r => !r[field].initialE2),
  };
}

export function checkArtifacts(mode, home, { branches, final, summary }) {
  const files = {
    'branches.jsonl': branches.map(r => JSON.stringify(r)).join('\n') + '\n',
    'final.json': JSON.stringify(final, null, 2) + '\n',
    'summary.json': JSON.stringify(summary, null, 2) + '\n',
  };
  assert.equal(realpathSync(home), home);
  for (const [name, value] of Object.entries(files)) {
    if (mode === '--write') writeFileSync(evidenceOutput(basename(home), name), value, { flag: 'wx' });
    else if (mode !== '--preview') assert.equal(sha(read(join(home, name))), sha(value), name);
  }
}
