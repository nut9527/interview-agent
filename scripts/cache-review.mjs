// 缓存实验与原行为实验使用相同的匿名卡片、评审提示和计分规则，账本分开保存。
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { archived, cacheHome, recoveryHome, evaluate } from './eval/interview/behavior/behavior-review.mjs';
import { readStudyFile } from './study-fixtures.mjs';

// 批次名在两轮对照中相同。一次运行只允许从一个目录读取样本、盲评和补判。
export function cacheArgs(args) {
  const recovery=args.at(-1)==='--recovery';
  const rest=recovery?args.slice(0,-1):args;
  assert(!rest.includes('--recovery'),'Use --recovery once as the final argument');
  return {args:rest,recovery};
}

// 首次对照的两版混排。HYBRID 只评新增的三批，复算时复用原对照组的评分。
export function sources(study,batches=[]) {
  assert(/^blind-[a-z0-9-]{1,40}$/.test(study));
  if (study.endsWith('-missing')) {
    assert(!batches.length && !study.endsWith('-missing-missing'));
    return [];
  }
  const formal=/^blind-(hybrid-)?(dev|heldout)$/.exec(study);
  if (!formal) {
    assert(!study.startsWith('blind-hybrid-'),'Use blind-hybrid-dev or blind-hybrid-heldout');
    assert(batches.length,'Provide explicit pilot batches');
    return batches;
  }
  const range=formal[2]==='dev'?'1-10':'11-20';
  const expected=['pairs','repeat','dialogues'].flatMap(mode=>formal[1]
    ? [['tuned',mode,range,2].join('-')]
    : ['base','tuned'].map(v=>[v,mode,range,1].join('-')));
  if (batches.length) assert.deepEqual(batches,expected);
  return expected;
}

export function verifySources(study,base=cacheHome) {
  assert([cacheHome,recoveryHome].includes(base) && /^blind-[a-z0-9-]{1,40}$/.test(study));
  const path=join(base,study,'plan.json');
  const {model,batches,parent}=JSON.parse(readStudyFile(path));
  assert.equal(model,'deepseek-flash');
  assert.deepEqual(batches,sources(study,batches));
  assert.equal(parent,study.endsWith('-missing')?study.slice(0,-8):undefined);
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const {args:[mode,study,...batches],recovery}=cacheArgs(process.argv.slice(2));
  const base=recovery?recoveryHome:cacheHome;
  assert(/^blind-[a-z0-9-]{1,40}$/.test(study));
  if (study.startsWith('blind-hybrid-')) assert(recovery,'Use --recovery for the HYBRID follow-up');
  if (study.endsWith('-missing')) verifySources(study.slice(0,-8),base);
  if (mode==='--real') await evaluate(study,sources(study,batches),base);
  else if (mode==='--audit') {
    assert(!batches.length);
    verifySources(study,base);
    console.log(archived(study,base).summary);
  } else throw new Error('Use --audit blind-name or --real blind-name [pilot batches ...] [--recovery]');
}
