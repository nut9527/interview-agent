// 只允许主对照三个固定分区。补判沿用原题集和原顺序，只抽取未判卡。
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { archived, evaluate, qualityHome } from './eval/interview/behavior/behavior-review.mjs';
import { cases } from './behavior-cases.mjs';
import { readStudyFile } from './study-fixtures.mjs';

export function sources(study) {
  const match=/^blind-(dev|heldout|new)(-missing)?$/.exec(study);
  assert(match,'Use blind-dev, blind-heldout or blind-new with optional -missing');
  if (match[2]) return [];
  const range={dev:'1-10',heldout:'11-20',new:'21-30'}[match[1]];
  const modes=match[1]==='new'?['pairs']:['pairs','repeat','dialogues'];
  return modes.flatMap(mode=>['base','tuned'].map(version=>[version,mode,range,1].join('-')));
}

export function verifySources(study) {
  const expected=sources(study);
  const path=join(qualityHome,study,'plan.json');
  const {model,batches,parent}=JSON.parse(readStudyFile(path));
  assert.equal(model,'deepseek-flash');
  assert.deepEqual(batches,expected);
  assert.equal(parent,study.endsWith('-missing')?study.slice(0,-8):undefined);
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [mode,study,...other]=process.argv.slice(2);
  assert(!other.length && ['--real','--audit'].includes(mode));
  const batches=sources(study);
  if (study.endsWith('-missing')) verifySources(study.slice(0,-8));
  const fixtures=study.startsWith('blind-new')?(await import('./quality-holdout.mjs')).cases:cases;
  if (mode==='--real') await evaluate(study,batches,qualityHome,fixtures);
  else {
    verifySources(study);
    console.log(archived(study,qualityHome,fixtures).summary);
  }
}
