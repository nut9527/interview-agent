// 使用当前一轮的隔离检索库。close 仅向创建者递交结束标记。
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { PROJECT_ROOT as root, capture, findExecutable } from '../../dev.mjs';
import { readBaseline, pinnedVersion } from './source-check-baseline.mjs';

const [tag, action, ...extra] = process.argv.slice(2);
assert(/^source-check-[A-Za-z0-9_-]{6}$/.test(tag) && !extra.length);
assert(['pool','before','after','quotes-before','quotes-after','close','repeat-before','repeat-after'].includes(action));
const repeat = action.startsWith('repeat-');
const version = repeat ? action.slice(7) : action;
const work = join(root, '.runtime', tag);
assert.equal(await realpath(work), join(await realpath(root), '.runtime', tag));
const session = JSON.parse(await readFile(join(work,'session.json'), 'utf8'));
assert(!repeat || session.recovery || session.support);
assert(!session.recovery || action!=='quotes-before','Previous 151 questions use the verified MCP archive');
const {runId, container} = session;
assert(/^[0-9a-f-]{36}$/.test(runId) && /^[0-9a-f]{64}$/.test(container));
if (action === 'close') {
  await writeFile(join(work,'close-session'),runId,{flag:'wx'});
} else if (action.startsWith('quotes-')) await verifyQuotes(action.slice(7));
else await run();

// 只在本机重放同一批候选。使用当次 Docker 编译前保存的源码副本，不读取后续改动。
async function verifyQuotes(version) {
  const folder = join(work,'quotes-'+randomUUID());
  await mkdir(folder);
  const hashes = JSON.parse(await readFile(join(work,'out',version+'-hashes.json'),'utf8'));
  const probe = session.support?'SourceSupport':'SourceQuotes';
  const replay = 'scripts/'+probe+'.java';
  assert.equal(createHash('sha256').update(await readFile(join(root,replay))).digest('hex'), hashes[replay]);
  const files = Object.keys(hashes).filter(file=>/^[a-zA-Z]+\.java$/.test(file));
  assert(files.includes('SourcePool.java') && files.includes('PublicReferenceSearch.java'));
  const candidates = (await readdir(work)).filter(name=>/^measure-[0-9a-f-]{36}$/.test(name));
  const sources = [];
  for (const file of files) {
    let src;
    for (const dir of [...candidates,'before']) {
      const path = join(work,dir,file);
      const data = await readFile(path).catch(e=>{if(e.code!=='ENOENT')throw e;});
      if (data && createHash('sha256').update(data).digest('hex')===hashes[file]) {
        src=path;
        break;
      }
    }
    assert(src,'Missing frozen source '+file);
    sources.push(src);
  }
  const libs = (await readFile(join(work,'backend.txt'),'utf8')).trim().split(delimiter);
  const cp = [folder,join(work,'backend','classes'),join(work,'backend','test-classes'),...libs].join(delimiter);
  const args = join(folder,'args');
  await writeFile(args,'-cp "'+cp.replaceAll('\\','/')+'"\n');
  const env = { ...process.env, TEMP:folder,TMP:folder,TMPDIR:folder,
    JAVA_TOOL_OPTIONS:'-XX:-UsePerfData -Djava.io.tmpdir="'+folder+'" -Duser.home="'+folder+'"' };
  for (const [cmd, ...params] of [
    ['javac','-proc:none','-encoding','UTF-8','@'+args,'-d',folder,...sources,join(root,replay)],
    ['java','@'+args,'cn.edu.whu.zhizhida.knowledge.'+probe,join(work,'out'),version],
  ]) {
    const result = await capture(findExecutable(cmd),params,{env,timeout:120000});
    assert.equal(result.code,0,cmd+' failed: '+result.output.slice(-1000));
    if(cmd==='java') console.log('Verified '+version+' references');
  }
}

async function run() {
  if (repeat) {
    const groups=JSON.parse(await readFile(join(work,'out',version+'-hybrid.json'),'utf8'));
    if (!groups.some(g=>g.phase!=='warm' && g.rows.some(q=>q.route==='bm25f'))) {
      console.log('[source-check]',version,'no fallback to repeat');
      return;
    }
  }
  const docker = findExecutable('docker');
  const env = { ...process.env, TMP: work, TEMP: work, TMPDIR: work };
  const command = async args => {
    const r = await capture(docker,args,{env, timeout:295000});
    if (r.code === 124) throw new Error('stage timeout');
    if (r.code) throw new Error(r.output.slice(-3000));
    return r.output.trim();
  };
  const info = await command(['inspect','--type','container','--format',
    '{{.Name}} {{index .Config.Labels "zhizhida.global.budget"}} {{.State.Running}}',container]);
  assert.equal(info, '/zhizhida-global-budget-'+runId+'-backend '+runId+' true');
  const id = 'measure-' + randomUUID();
  const folder = join(work, id);
  await mkdir(folder);
  const source = join(root,'backend','src','main','java','cn','edu','whu','zhizhida','knowledge');
  const pin=pinnedVersion(session,version);
  const current = pin===null;
  const base = current ? source : join(work,version==='after'?'after':'before');
  const files = (await readdir(base)).filter(n => /^Public\w+\.java$/.test(n)).sort();
  files.push('KnowledgeText.java','HybridKnowledgeSearch.java','KnowledgeRetrievalSettings.java');
  const probe = action === 'pool' ? 'SourcePool' : 'SourceCheck';
  const inputs = {};
  const probes = action === 'pool' ? ['SourcePool.java'] : ['SourcePool.java','SourceCheck.java'];
  for (const file of [...files, ...probes]) {
    const dir = current && file==='KnowledgeText.java' ? join(source,'domain') : base;
    const path = join(probes.includes(file)?join(root,'scripts'):dir, file);
    assert.equal(await realpath(path), path);
    await copyFile(path,join(folder,file));
    inputs[file] = createHash('sha256').update(await readFile(join(folder,file))).digest('hex');
  }
  assert(inputs['PublicReferenceSearch.java']);
  if (!current) for (const {file,sha} of readBaseline(pin)) assert.equal(inputs[file],sha);
  if (repeat) {
    const initial=JSON.parse(await readFile(join(work,'out',version+'-hashes.json'),'utf8'));
    for (const file of files) assert.equal(inputs[file],initial[file],'Production source changed '+file);
  }
  const args = await readFile(join(work,'backend.args'),'utf8');
  assert(args.includes('/tmp/measure:'));
  await writeFile(join(folder,'run.args'), args.replace('/tmp/measure:', '/tmp/'+id+':'));
  const exec = async (name,...args) => {
    for (let attempt=1;attempt<=2;attempt++) {
      console.log('[source-check]', name, attempt);
      const heartbeat = setInterval(()=>console.log('[source-check]',name,'running'),30000);
      try {
        const result=await command(['exec',container,'timeout','-k','3','288',...args]);
        if (result) console.log(result.slice(-950));
        return;
      } catch (e) {
        if (attempt===2 || !/命令超时|stage timeout/.test(e.message)) throw e;
      } finally { clearInterval(heartbeat); }
    }
  };
  await exec('compile '+action, 'javac','-proc:none','-encoding','UTF-8','@/work/backend.args',
    '-d','/tmp/'+id, ...Object.keys(inputs).map(n=>'/work/'+id+'/'+n));
  const extraArgs = [];
  if (session.support || (session.recovery && action!=='pool')) {
    const modes=session.support?['development']:['independent'];
    if(session.precision) modes.push('development2');
    if(session.support && action!=='pool') modes.push('blind');
    for(const key of modes) {
      const n=key==='blind'?(session.precision?3:2):key==='development2'?2:1;
      const name='answerability-holdout'+(n===1?'':'-v'+n)+'.json';
      const held=JSON.parse(await readFile(new URL(name,import.meta.url),'utf8'));
      assert.equal(held.schemaVersion,'answerability-holdout-v'+n);
      assert.equal(held.cases.length,n===1?36:48);
      assert.equal(held.cases.filter(q=>!q.expected.length).length,n===1?24:32);
      if(action!=='pool') {
        const docs=JSON.parse(await readFile(join(work,'out','documents.json'),'utf8'));
        assert.equal(createHash('sha256').update(docs.map(d=>d.hash).sort().join('\n')).digest('hex'),
          held.corpusSha256,'Independent fixture does not describe this corpus');
      }
      inputs[name]=createHash('sha256').update(JSON.stringify(held.cases)).digest('hex');
      assert.equal(inputs[name],[
        '69ee4730e80daad82f7d9fd7fb8f07a6a6b6b4370632b6658732d6c04c869f89',
        'a42a6aaf5b7e70ab40cf09452e3265d94799371f23bccb61546a6c0dd8ec6acc',
        'c75f6bba26e62fac63a992dadc0069ad5ec8bf2345846301b6c671a410b63d10',
      ][n-1]);
      const cases=held.cases.map(({id,question,expected,anchor})=>({id,question,expected,anchor}));
      await writeFile(join(folder,key+'.json'),JSON.stringify(cases),{flag:'wx'});
      extraArgs.push('-D'+key+'=/work/'+id+'/'+key+'.json');
    }
  }
  const java = ['java',...extraArgs,'-XX:-UsePerfData','-XX:ActiveProcessorCount=4','-Duser.home=/tmp',
    '-Dfile.encoding=UTF-8','-Xmx2400m','@/work/'+id+'/run.args','cn.edu.whu.zhizhida.knowledge.'+probe];
  if (action==='pool') await exec('capture stable pool', ...java);
  else if (repeat) await exec(action,...java,version,'repeat');
  else {
    const modes = (session.support || session.recovery) && action==='before' ? ['hybrid','bm25f'] : ['hybrid','bm25f','lock'];
    for (const phase of modes) await exec(action+' '+phase,...java,action,phase);
  }
  if (session.recovery && action==='after') {
    const out = join(work,'out');
    const pool = JSON.parse(await readFile(join(out,'pool.json'),'utf8'));
    const current = JSON.parse(await readFile(join(out,'after-hybrid-hits.json'),'utf8'));
    assert.equal(Object.keys(current).length,151);
    for (const row of pool.cases) {
      assert(Array.isArray(current[row.id]));
      row.hybrid = current[row.id];
      row.old = {};
    }
    await writeFile(join(out,'after-pool.json'),JSON.stringify(pool));
  }
  for (const name of ['scripts/eval/retrieval/source-check.mjs',session.support && action!=='pool'?'scripts/SourceSupport.java':'scripts/SourceQuotes.java',
      'services/mcp-reference/catalog.mjs','services/mcp-reference/server.mjs']) {
    inputs[name] = createHash('sha256').update(await readFile(join(root,name))).digest('hex');
  }
  await writeFile(join(work,'out',action+'-hashes.json'),JSON.stringify(inputs));
}
