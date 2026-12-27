import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export const model = 'deepseek-flash';
export const cap = 480000;
export const limit = 120;
const families = ['inspection', 'temperature', 'roster'];
const variants = ['original', 'paraphrase', 'reversed', 'insufficient'];
const halves = [0, 1].map(n => families.flatMap(family =>
  variants.slice(n * 2, n * 2 + 2).map(variant => family + '-' + variant)));
const memory = ['clarified', 'corrected', 'other-project', 'unlinked'];
const fresh = [0,1].map(n => ['x1','x2','x3'].flatMap(family =>
  variants.slice(n * 2, n * 2 + 2).map(variant => family + '-' + variant)));
const unseen = ['m1','m2','m3','m4'];
// 复测比较两个均开启功能的实现。旧题只用于回归，不混入留出集。
export const retest = {
  old1: { study: 'A', arm: 'tuned', cases: fresh[0], baseline: true },
  old2: { study: 'A', arm: 'tuned', cases: fresh[1], baseline: true },
  oldMemory: { study: 'B', arm: 'paired', cases: unseen, baseline: true },
  dev1: { study: 'A', arm: 'tuned', cases: halves[0] },
  dev2: { study: 'A', arm: 'tuned', cases: halves[1] },
  new1: { study: 'A', arm: 'tuned', cases: fresh[0] },
  new2: { study: 'A', arm: 'tuned', cases: fresh[1] },
  devMemory: { study: 'B', arm: 'paired', cases: memory },
  newMemory: { study: 'B', arm: 'paired', cases: unseen },
};
// 每个分支的两版输入一致。先基线后候选，再交换次序，避免把全部候选放在最后。
export const batches = {
  base1: { study: 'A', arm: 'base', cases: halves[0] },
  tuned1: { study: 'A', arm: 'tuned', cases: halves[0] },
  tuned2: { study: 'A', arm: 'tuned', cases: halves[1] },
  base2: { study: 'A', arm: 'base', cases: halves[1] },
  rotation: { study: 'B', arm: 'rotation', cases: memory },
  paired: { study: 'B', arm: 'paired', cases: memory },
  off: { study: 'B', arm: 'off', cases: memory },
};

export function reserve({ spent, count }, bytes, maxOutput) {
  assert([spent, count, bytes, maxOutput].every(n => Number.isSafeInteger(n) && n >= 0));
  const held = bytes + 512 + maxOutput;
  assert(bytes > 0 && bytes <= 160000 && maxOutput > 0 && maxOutput <= 3000);
  assert(count < limit && spent + held <= cap, 'P0 study budget exhausted');
  return held;
}

export function settle(call) {
  const { input, output, total, maxOutput, bytes } = call;
  assert([input, output, total].every(n => Number.isSafeInteger(n) && n >= 0));
  assert(input > 0 && total === input + output && output <= maxOutput && total <= bytes + 512 + maxOutput);
  return total;
}
