import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { delimiter, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { families, sha } from './cases.mjs';

export const dir = fileURLToPath(new URL('../../docs/evidence/claim-study/', import.meta.url));
const rerun = process.env.CLAIM_STUDY_REPLAY;
if (rerun) assert.match(rerun,/^[a-zA-Z0-9_-]{1,32}$/);
export const ledgerPath = dir+(rerun ? 'replay-'+rerun : 'calls')+'.jsonl';
export const load = name => JSON.parse(readFileSync(dir+name+'.json','utf8'));
export const save = (name, data) => writeFileSync(dir+name+'.json',JSON.stringify(data,null,2)+'\n',{flag:'wx'});
const build = resolve('backend/target/claim-study');
function execute(cmd,args,input) {
  const result = spawnSync(cmd,args, {input, encoding:'utf8',timeout:60000,maxBuffer:4e6,
    windowsHide:true, env:{ ...process.env,TEMP:build,TMP:build }});
  assert.equal(result.status,0,result.stderr || result.error?.code);
  return result.stdout;
}
export function compile() {
  const jars = readFileSync(build+'/classpath.txt','utf8').trim().split(delimiter);
  assert(jars.every(p=>p.endsWith('.jar') && resolve(p).startsWith(resolve('.m2/repository')+sep) && !/["\r\n]/.test(p)));
  const cp = [build,build+'/classes',...jars].join(delimiter).replaceAll('\\','/');
  writeFileSync(build+'/bridge.args','-classpath "'+cp+'"\n');
  execute('javac',['-J-Djava.io.tmpdir='+build,'-proc:none','-encoding','UTF-8','@'+build+'/bridge.args','-d',build,
    'scripts/claim-study/ClaimStudy.java']);
}
export function bridge(topics, policy = 'V2') {
  assert(['V2', 'V3', 'V3_FOCUS'].includes(policy));
  return JSON.parse(execute('java',['-Djava.io.tmpdir='+build,'@'+build+'/bridge.args',
    'cn.edu.whu.zhizhida.interview.execution.ClaimStudy',policy],JSON.stringify(topics)));
}
export function freeze() {
  compile();
  const topics = families();
  const data = bridge(topics);
  const inputs = topics.flatMap(t=>t.claims);
  assert.equal(data.rows.length,162);
  for (const [i,r] of data.rows.entries()) {
    const c = JSON.parse(r.body);
    assert.equal(r.key, inputs[i].key);
    assert.equal(c.claim,inputs[i].claim);
    assert.equal(c.sources.length,2);
    assert(!Object.hasOwn(c,'truth'));
    assert(c.sources.every(s=>s.quote===s.excerpt));
  }
  return {policy:data.policy,system:data.system,topicsSha256:sha(JSON.stringify(topics)),responsesSha256:sha(JSON.stringify(data.rows))};
}
