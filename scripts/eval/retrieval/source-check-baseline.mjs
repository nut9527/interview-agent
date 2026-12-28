// 旧版锁定到 Git 对象本身，不依赖当前分支。部分克隆缺对象时失败，禁止自动联网补取。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { PROJECT_ROOT as root, findExecutable } from '../../dev.mjs';

const pinned = {
  'PublicReferenceSearch.java': ['272b37205e4e4819a436e918945c418f78a4af50','30d27107696a2aa40a4b2ec433928b78f82569cd808594dacdf20d8c1dc241c7'],
  'KnowledgeText.java': ['9aeeac2bd44cf2db8bd29f771371cc2f874da233','75b036153bb8aaaa3a55fe164a69bd50157ed0f6ab1890665de5fcc06d4de16c'],
  'PublicQueries.java': ['3fde9eb43c6cf4c1531f21095142ff28efef3eb9','16f4265c013ede899672c869df1ee9221b871c42f54ab6e139cc45f12d9633b0'],
  'PublicRagServer.java': ['5d06f0088dd5d0f3bd6a4df4a7e11494b702b710','34458e8c961ab8a1f2bca3287427902385f3ab8768381a346597401c7e4b1154'],
};

export function readBaseline(recovery = false) {
  if (recovery) {
    // 每轮固定上轮生产 Java 源文件，历史回放不得读到正在调优的代码。
    const name=recovery===true?'recovery':recovery;
    const [size,digest]={
      recovery:[9,'67b811ff2f302a24c290df6b8847013c2b7f8410c9efc8a968a7f5116f4741ae'],
      support:[10,'1f75434fe07101ab24f52db796147816a51b3242deaa79c0eec54341666184a5'],
      precision:[11,'8ba2cdbec4b62987767d625a5b5ee4e0ab9038cad53812a47df42390b42bfc60'],
    }[name];
    const zip = readFileSync(new URL('source-'+name+'-baseline.json.gz',import.meta.url));
    assert.equal(createHash('sha256').update(zip).digest('hex'),digest);
    const values = JSON.parse(gunzipSync(zip,{maxOutputLength:256*1024}));
    assert.equal(Object.keys(values).length,size);
    return Object.entries(values).map(([file,source])=>{
      assert(/^[a-zA-Z]+\.java$/.test(file));
      return {file,source,sha:createHash('sha256').update(source).digest('hex')};
    });
  }
  const git = findExecutable('git');
  const original = Object.entries(pinned).map(([file,[blob,sha]])=>{
    const source = execFileSync(git,['--no-optional-locks','cat-file','blob',blob],{
      cwd:root, windowsHide:true, timeout:30000, maxBuffer:1024*1024,
      env:{...process.env,GIT_NO_LAZY_FETCH:'1',GIT_ALLOW_PROTOCOL:'',GIT_NO_REPLACE_OBJECTS:'1',GIT_TERMINAL_PROMPT:'0'},
    });
    assert.equal(createHash('sha256').update(source).digest('hex'),sha,'Wrong baseline '+file);
    return {file, source, sha};
  });
  // 首轮两版都使用候选补位上线前的混合检索。当前生产类不应渗入历史复跑。
  return original.concat(readBaseline(true).filter(f =>
    ['HybridKnowledgeSearch.java','KnowledgeRetrievalSettings.java'].includes(f.file)));
}

export function pinnedVersion({support,recovery,precision},version) {
  if (precision) return version==='after'?null:'precision';
  if (support) return version==='after'?'precision':'support';
  if (recovery) return version==='after'?'support':true;
  return version==='after';
}
