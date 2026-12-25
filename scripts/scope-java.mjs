// 离线探针只从项目内的构建结果加载测试入口与 Jackson，不继承应用凭据。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { delimiter, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root=realpathSync(fileURLToPath(new URL('../',import.meta.url)));
export function runScope(input,folder,{aliases=false}={}) {
  assert(/^(?:scope|offline)-study(?:-[a-z0-9]+)*$/.test(folder));
  const build=join(root,'backend','target',folder);
  assert.equal(realpathSync(build),build);
  const read=f=>readFileSync(f,'utf8').replaceAll('\r\n','\n');
  const name='cn.edu.whu.zhizhida.interview.InterviewScopeAudit';
  const testDir=join(build,'test-classes');
  assert(existsSync(join(testDir,...name.split('.'))+'.class'),'Run the scope-study Maven tests first');
  const dir=join(build,'surefire-reports');
  const report=readdirSync(dir).sort().find(f=>/^TEST-.+\.xml$/.test(f));
  assert(report,'No Maven test report');
  const paths=read(join(dir,report)).match(/name="java\.class\.path" value="([^"]+)"/)?.[1];
  assert(paths,'No Java test classpath');
  const jars=paths.split(delimiter).map(p=>resolve(p.replaceAll('&amp;','&'))).filter(path=>
    /\/(tools\/jackson\/core\/jackson-(?:core|databind)|com\/fasterxml\/jackson\/core\/jackson-annotations)\/[^/]+\/[^/]+\.jar$/
      .test(path.replaceAll('\\','/')));
  assert(jars.length===3 && jars.every(p=>realpathSync(p).startsWith(root+sep)),'Missing local Jackson dependencies');
  const java=spawnSync('java',['-XX:-UsePerfData','-Djava.io.tmpdir='+build,'-cp',
    [testDir,join(build,'classes'),...jars].join(delimiter),name,...(aliases?['--aliases']:[])],{
    cwd:root,encoding:'utf8',input:JSON.stringify(input),timeout:30000,windowsHide:true,
    env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,TEMP:build,TMP:build},
  });
  if (java.error) throw java.error;
  assert.equal(java.status,0,java.stderr);
  return JSON.parse(java.stdout);
}
