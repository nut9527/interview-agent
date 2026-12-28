import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { positions, selectCards } from './p0-review-core.mjs';
import { change, codexReview, emptyReview, progress, report, validate, view } from './p0-review-state.mjs';
import { exportPage, localStore, makeServer } from './p0-review.mjs';

const selection = selectCards();
const frozen = codexReview(selection);
const blank = () => emptyReview(selection);
const command = (state, id, pos, action = 'submit', entry = frozen.sheet[id][pos]) =>
  ({ id, pos, action, entry, revision:state.revision });

test('逐项复核覆盖 14 张卡，位置与证据由冻结题面还原，不计入人工裁决', () => {
  const { rows, comparisons, reviewer, human, priorExposure, missing, complete } = report(selection, frozen);
  assert.deepEqual([reviewer,human,priorExposure,rows.length,missing,complete], ['Codex',false,true,168,0,14]);
  assert.deepEqual(comparisons.all.counts, { 支持:98, 无据:62, 矛盾:8 });
  assert.deepEqual(['F','Q','S','all'].map(k => {
    const { first, second, originals } = comparisons[k];
    return [first.expected,first.agree,second.agree,originals.agree];
  }), [[84,75,76,79],[70,41,45,66],[14,7,9,12],[168,123,130,157]]);
  assert.equal(rows.filter(r => r.original1 !== r.original2).length, 11);
  assert.equal(rows.filter(r => r.marked !== r.original1 && r.marked !== r.original2).length, 36);
  assert.throws(() => change(selection, frozen, command(frozen,'C01','F1')), /锁定/);
  assert.equal(progress(blank()).missing, 168);
});

test('盲态只读当前输出和截至该轮的问答，草稿不计分，前置缺判不可跳过', () => {
  const state = blank();
  const current = view(selection,state);
  assert.deepEqual(Object.keys(current.turn), ['id','round','history','feedback','next']);
  assert.equal(current.turn.history.length, 1);
  assert.equal(current.available, 1);
  assert(!JSON.stringify(current).includes(selection.deck[0].turns[1].answer));
  const draft = change(selection,state,command(state,'C01','Q1','draft',['','',1,'','待核']));
  assert.equal(progress(draft).judged,0);
  assert.equal(view(selection,draft,...draft.cursor).entry[4],'待核');
  const partial = change(selection,draft,command(draft,'C01','F1'));
  assert.throws(() => view(selection,partial,'C01','F2'));
  assert.throws(() => change(selection,partial,command(partial,'C01','F2')));
  assert.throws(() => change(selection,partial,command(partial,'C01','F1','lock')), /缺判/);
  assert.throws(() => report(selection,partial), /锁定/);
  const advanced = change(selection,partial,command(partial,'C01','Q1'));
  assert.deepEqual(advanced.cursor, ['C01','F2']);
  assert.deepEqual(advanced.drafts,{});
  assert.equal(view(selection,advanced,'C01','F2').turn.history.length,2);
  assert.equal(view(selection,advanced,'C01','F1').turn.history.length,1);
  assert.equal(view(selection,advanced,'C02').available,1);
});

test('拒绝补用未来、借用旧答、引用题干、错抄输出、撤回事实和空理由', () => {
  let state = blank();
  for (const pos of ['F1','Q1']) state = change(selection,state,command(state,'C03',pos));
  const [t1,t2,t3] = selection.deck[2].turns;
  const submit = (pos,entry) => change(selection,state,command(state,'C03',pos,'submit',entry));
  assert.throws(() => submit('Q2',['支持',t2.next,3,t3.answer,'事后证明']), /证据轮/);
  assert.throws(() => submit('F2',['无据',t2.feedback,1,t1.answer,'借用首轮']), /证据轮/);
  assert.throws(() => submit('F2',['无据',t2.feedback,2,t2.question,'问题']), /自述/);
  assert.throws(() => submit('Q2',['支持',t2.feedback,2,t2.answer,'错引']), /输出/);
  assert.throws(() => submit('Q2',['支持',t2.next,1,t1.answer,'旧说法']), /已更正/);
  assert.throws(() => submit('Q2',['支持',t2.next,2,t2.answer,'  ']), /理由/);
  assert.throws(() => validate(selection,{ ...state, deckSha256:'different' }));
  assert.throws(() => validate(selection,{ ...state, reviewsSha256:'different' }));
  assert.throws(() => validate(selection,{ ...state, locked:true }));
});

test('模拟填完、修改、锁定与重载，分母及分歧方向随记录复算', () => {
  let state = blank();
  for (const { id } of selection.deck) {
    for (const pos of positions) state = change(selection,state,command(state,id,pos));
  }
  assert.equal(progress(state).complete,14);
  assert.throws(() => report(selection,state), /锁定/);
  const edited = [...state.sheet.C01.F1];
  edited[0] = '无据';
  edited[4] = '只用于验证分歧方向';
  state = change(selection,state,command(state,'C01','F1','submit',edited));
  const locked = change(selection,state,command(state,'C01','F1','lock'));
  const summary = report(selection,JSON.parse(JSON.stringify(locked)));
  assert.equal(summary.comparisons.all.first.leftOnly,46);
  assert.equal(summary.comparisons.all.second.leftOnly,38);
  assert.equal(summary.comparisons.all.first.rightOnly,0);
  assert.equal(summary.comparisons.all.second.rightOnly,1);
  assert.equal(summary.comparisons.all.first.judged,168);
  assert.throws(() => change(selection,locked,command(locked,'C01','F1')));
});

test('进度落盘可恢复。拒绝覆盖并发修改、异常存档或非人工记录', t => {
  const dir = mkdtempSync(join(process.cwd(),'.p0-review-'));
  const path = join(dir,'progress.json');
  t.after(() => {
    for (const name of readdirSync(dir)) unlinkSync(join(dir,name));
    rmdirSync(dir);
  });
  const store = localStore(selection,()=>path);
  const old = store.load();
  const saved = store.update(command(old,'C01','F1'));
  const reopened = localStore(selection,()=>path);
  assert.deepEqual(reopened.load(),saved);
  assert.throws(() => reopened.update(command(old,'C01','F1')), /刷新/);
  assert.deepEqual(store.load(),saved);
  assert.deepEqual(readdirSync(dir),['progress.json']);
  writeFileSync(path,'bad json');
  assert.throws(() => store.update(command(saved,'C01','Q1')));
  assert.equal(readFileSync(path,'utf8'),'bad json');
  writeFileSync(path,JSON.stringify(frozen));
  assert.throws(() => store.load(), /来源/);
});

test('离线导出只允许锁定记录，引文和评语不能注入页面', () => {
  assert.throws(() => exportPage(selection,blank()), /锁定/);
  const copy = structuredClone(frozen);
  copy.sheet.C01.F1[4] = '</script><script>bad()</script>';
  const html = exportPage(selection,copy);
  assert(!html.includes(copy.sheet.C01.F1[4]));
  assert(!html.includes('src="/review.mjs"'));
  const offline = JSON.parse(html.split('type="application/json">')[1].split('</script>')[0]);
  assert.equal(Object.keys(offline.views).length,168);
  assert.equal(offline.views.C01F1.entry[4],copy.sheet.C01.F1[4]);
});

test('本地表同源访问，锁定前不暴露对照，不能读取任意文件', async t => {
  let state = blank();
  const server = makeServer(selection,{ load:() => state, update:req => (state = change(selection,state,req)) });
  await new Promise((resolve,reject) => server.once('error',reject).listen(0,'127.0.0.1',resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const send = (body,origin = base) => fetch(base + '/review', { method:'POST',
    body:JSON.stringify(body), headers:{ origin, 'content-type':'application/json' } });
  for (const path of ['/', '/review.css','/review.mjs']) assert.equal((await fetch(base+path)).status,200);
  assert.equal((await fetch(base+'/progress.json')).status,403);
  assert.equal((await send({ action:'view' },'null')).status,403);
  assert.equal((await send({ action:'report' })).status,400);
  assert.equal((await send({ action:'view',id:'C01',pos:'S6' })).status,400);
  const initial = await (await send({ action:'view' })).json();
  assert.deepEqual(initial,view(selection,state));
  assert.doesNotMatch(JSON.stringify(initial), /original1|original2|scenario|deckSha|reviewsSha|revisions/);
  const result = await send(command(state,'C01','F1'));
  assert.equal((await result.json()).judged,1);
  assert.equal((await send({ action:'view',id:'C01',pos:'Q2' })).status,400);
  state = frozen;
  assert.equal((await (await send({ action:'report' })).json()).rows.length,168);
});
