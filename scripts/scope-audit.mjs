// 用与后端测试相同的编译产物，离线复核两个历史题集。不会启动应用或调用模型。
import assert from 'node:assert/strict';
import { runScope } from './scope-java.mjs';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cases as original } from './behavior-cases.mjs';
import { cases as prior } from './quality-holdout.mjs';

const root=realpathSync(fileURLToPath(new URL('../',import.meta.url)));
const [mode,option,folder,...extra]=process.argv.slice(2);
assert(['--preview','--write','--check'].includes(mode) && !extra.length &&
  (option===undefined || option==='--build' && /^(?:scope|offline)-study(?:-[a-z0-9]+)*$/.test(folder)),
  'node scripts/scope-audit.mjs --preview|--write|--check [--build scope-study]');
const read=f=>readFileSync(f,'utf8').replaceAll('\r\n','\n');
const sha=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
assert.equal(original.length,120);
assert.equal(prior.length,60);
const fixtures=[...original,...prior];
assert.equal(new Set(fixtures.map(c=>c.id)).size,180);
const input=fixtures.map(({answer,material})=>({answer,material}));
const observed=runScope(input,folder??'scope-study');
assert.equal(observed.length,fixtures.length);
const rows=fixtures.map(({id,kind,rulePart,toolNeed},i)=>{
  const {matched,initialE2,refreshedE2,refreshedE3}=observed[i];
  assert([0,1,2].includes(matched) && [null,1,2].includes(rulePart));
  assert.equal(initialE2,refreshedE2,'E2 changed during refresh');
  return {id,kind,rulePart,toolNeed,matched,initialE2,refreshedE2,refreshedE3};
});

// rulePart 是适用章节，不等价于 toolNeed。部分浅答虽标有章节，预期仍缺本人实现证据。
function summarize(list) {
  const identified=list.filter(r=>r.matched!==0);
  const known=list.filter(r=>r.rulePart!==null);
  const required=list.filter(r=>r.toolNeed==='required');
  const sufficient=list.filter(r=>r.toolNeed==='sufficient');
  const second=known.filter(r=>r.rulePart===2);
  const hidden=second.filter(r=>!r.initialE2);
  const count=(group,f)=>group.filter(f).length;
  const ratio=(n,d)=>({count:n,total:d,pct:d?Number((100*n/d).toFixed(2)):null});
  return {
    n:list.length,identified:identified.length,
    correctlyIdentified:ratio(count(known,r=>r.matched===r.rulePart),known.length),
    mismatched:identified.filter(r=>r.rulePart!==null && r.rulePart!==r.matched).map(r=>r.id),
    noRuleIdentified:ratio(count(list,r=>r.rulePart===null && r.matched),list.length-known.length),
    hiddenFirst:count(list,r=>!r.initialE2),
    requiredFirstHidden:ratio(count(required,r=>!r.initialE2),required.length),
    sufficientFirstHidden:ratio(count(sufficient,r=>!r.initialE2),sufficient.length),
    unnecessaryFirstHidden:list.filter(r=>!r.initialE2 && r.rulePart!==2).map(r=>r.id),
    unscopedWrongQuoteRejected:ratio(0,known.length),
    refreshedWrongQuoteRejected:ratio(count(known,r=>r.rulePart===1?!r.refreshedE3:!r.refreshedE2),known.length),
    refreshedCorrectQuoteAccepted:ratio(count(known,r=>r.rulePart===1?r.refreshedE2:r.refreshedE3),known.length),
    secondRestored:ratio(count(hidden,r=>r.refreshedE3 && !r.refreshedE2),hidden.length),
  };
}
const groups={all:summarize(rows),original:summarize(rows.slice(0,original.length)),
  prior:summarize(rows.slice(original.length)),
  priorWrongRequired:summarize(rows.slice(original.length).filter(r=>r.kind==='wrong' && r.toolNeed==='required'))};
const data={schema:'scope-audit-v1',modelCalls:0,fixtureSha256:sha(fixtures),javaInputSha256:sha(input),
  method:[
    '历史合成首答，每篇按两个同级 # 章节拆分。只传回答和原文，题号与预标留在 Node。',
    'E1 为回答，初始 E2 为首节，固定模拟回填 E3 为第二节。逐条断言旧编号未改变，未回填时 E3 不可用。',
    '技术引用探针同时使用回答和一条完整章节引文，先断言未限缩时两段都可绑定。限缩后目录可见与 prepare 许可必须一致。',
    '匹配 0 表示未识别。错段拒绝率每条明确章节的回答只尝试对侧一次，未识别也计入。无章节预标者另报。',
    'secondRestored 只计预期第二节且初始屏蔽 E2 的样本。此为来源适用性检查，不能推断实际检索、语义正确率或面试通过率。',
  ],groups,rows};
const content=JSON.stringify(data,null,2)+'\n';
if (mode!=='--preview') {
  const home=join(root,'docs/evidence/scope-study');
  if (mode==='--write' && !existsSync(home)) mkdirSync(home);
  assert.equal(realpathSync(home),home);
  const file=join(home,'offline.json');
  if (mode==='--write') writeFileSync(file,content,{flag:'wx'});
  else assert.equal(read(file),content);
}
console.log(mode,JSON.stringify(groups));
