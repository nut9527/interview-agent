// 仅从正式缓存对照批次重算业务质量。独立的试跑、既往人工判断都不参与。
import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PROJECT_ROOT } from './dev.mjs';
import { cacheHome, recoveryHome } from './eval/interview/behavior/behavior-review.mjs';
import { collect, summarizeStudy } from './eval/interview/behavior/behavior-report.mjs';
import { cacheArgs, verifySources } from './cache-review.mjs';
import { packedBatch } from './study-fixtures.mjs';

function hybridRows(stage,base) {
  const original=collect(stage,base);
  const added=collect(stage,base,'blind-hybrid-'+stage);
  assert(original.every(r=>r.batch.startsWith(r.version+'-') && r.batch.endsWith('-1')));
  assert(added.every(r=>r.version==='tuned' && r.batch.startsWith('tuned-') && r.batch.endsWith('-2')));
  return [...original.filter(r=>r.version==='base'),...added];
}

export function quality(stages=['dev','heldout'],{recovery=false,hybrid=false}={}) {
  const base=recovery||hybrid?recoveryHome:cacheHome;
  for (const stage of stages) {
    assert(['dev','heldout'].includes(stage));
    for(const prefix of hybrid?['blind-','blind-hybrid-']:['blind-']) {
      const study=prefix+stage;
      verifySources(study,base);
      if (packedBatch(base,study+'-missing') || existsSync(join(base,study+'-missing'))) verifySources(study+'-missing',base);
    }
  }
  return summarizeStudy(stages,base,hybrid?hybridRows:collect);
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const {args,recovery}=cacheArgs(process.argv.slice(2));
  const hybrid=args.at(-1)==='--hybrid';
  if (hybrid) args.pop();
  const [mode]=args;
  assert(args.length===1 && !(hybrid && recovery) && ['--dev','--write','--check'].includes(mode));
  const base=recovery||hybrid?recoveryHome:cacheHome;
  assert.equal(realpathSync(base),join(realpathSync(PROJECT_ROOT),'docs/evidence',
    base===recoveryHome?'cache-recovery':'cache-study'));
  const {summary,results}=quality(mode==='--dev'?['dev']:undefined,{recovery,hybrid});
  const prefix=hybrid?'hybrid-':'';
  const overview=join(base,prefix+'quality.json'), ratings=join(base,prefix+'ratings.jsonl');
  if (mode==='--write') {
    assert(!existsSync(overview) && !existsSync(ratings),'Do not overwrite archived results');
    writeFileSync(ratings,results,{flag:'wx'});
    writeFileSync(overview,JSON.stringify(summary,null,2)+'\n',{flag:'wx'});
  } else if (mode==='--check') {
    assert.deepEqual(summary,JSON.parse(readFileSync(overview,'utf8')));
    assert.equal(results,readFileSync(ratings,'utf8').replaceAll('\r\n','\n'));
  }
  for (const split of ['dev','heldout','all']) {
    if (mode==='--dev' && split!=='dev') continue;
    for (const [version,s] of Object.entries(summary[split].versions)) {
      const pending=s.first.pending+s.second.pending+s.repeat.extra.pending+s.dialogues.turns.pending;
      console.log(split,version,'first',s.first.n,'submitted',s.first.committed,'pass',s.first.allPass,
        'triples',s.repeat.allPassHistogram[3]??0,'completed',s.dialogues.completed,'pending',pending);
    }
  }
}
