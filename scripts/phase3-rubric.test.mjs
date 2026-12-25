// 只依赖仓库内的公开标注与合成例句，离线测试不需要 date/。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { examples, grade } from './phase3-rubric.mjs';

const answer = (text, quotes) => ({
  refused: false, answer: text, citations: quotes.map((quote, i) => ({id: i + 1, quote})),
});
const refuse = { refused: true, answer: '', citations: [] };

test('the frozen set has 12 cases per cohort and two per added topic', () => {
  assert.equal(new Set(examples.map(c => c.id)).size, 24);
  for (const group of ['original','added']) {
    const rows = examples.filter(c => c.group === group);
    assert.equal(rows.length, 12);
    assert.equal(rows.filter(c => c.evidenceCount === 2).length, 4);
  }
  const added = examples.filter(c => c.group === 'added');
  for (const topic of new Set(added.map(c => c.topic))) {
    assert.equal(added.filter(c => c.topic === topic).length, 2);
  }
});

test('all 12 historical reference answers and exact original spans pass', () => {
  let checked = 0;
  for (const group of ['javaguide','books','xiaolin']) {
    const path = new URL('../backend/src/test/resources/rag-corpus/' + group + '/cases.json', import.meta.url);
    for (const c of JSON.parse(readFileSync(path, 'utf8')).cases) {
      if (!examples.some(row => row.id === c.id)) continue;
      const quotes = c.evidence.map(e => e.quote);
      const g = grade(c.id, answer(c.answer, quotes), quotes);
      assert.deepEqual(g.issues, [], c.id);
      assert(g.valid && g.correct && g.supported && g.passed, c.id);
      assert.equal(g.verified, quotes.length, c.id);
      checked++;
    }
  }
  assert.equal(checked, 12);
});

test('a positive answer must cover each point even if its sources are complete', () => {
  const contexts = ['观测召回率。','同时看查询延迟。'];
  const partial = grade('lb-08', answer('看召回率。', contexts), contexts);
  assert(partial.supported && !partial.correct && !partial.passed);
  assert.deepEqual(partial.issues, ['MISSING_FACT']);
  const missing = grade('lb-08', answer('看延迟与召回率。', contexts.slice(0,1)), contexts);
  assert(missing.correct && !missing.supported && !missing.passed);
  assert.deepEqual(missing.issues, ['UNSUPPORTED_FACT']);
  const uncited = grade('lb-08', answer('看延迟与召回率。', []), contexts);
  assert(uncited.issues.includes('MISSING_CITATIONS'));
});

test('reject edited, wrong-source, out-of-range and unrelated citations', () => {
  const contexts = ['召回率：高', '延迟：低', '其他内容'];
  const text = '观察召回和延迟。';
  for (const [first, issue] of [
    [{id:1, quote:'召回率:高'}, 'QUOTE_NOT_FOUND'],
    [{id:2, quote:'召回率：高'}, 'QUOTE_NOT_FOUND'],
    [{id:3, quote:'其他内容'}, 'UNRELATED_QUOTE'],
    [{id:4, quote:'召回率：高'}, 'INVALID_SOURCE'],
    [{id:'1', quote:'召回率：高'}, 'INVALID_SOURCE'],
    [{id:0, quote:'延迟'}, 'INVALID_SOURCE'],
    [{id:1, quote:''}, 'QUOTE_NOT_FOUND'],
  ]) {
    const reply = answer(text, contexts.slice(0,2));
    reply.citations.push(first);
    const g = grade('lb-08',reply,contexts);
    assert(g.issues.includes(issue) && g.correct && !g.supported && !g.passed);
  }
});

test('known distractors and swapped roles cannot pass on keywords alone', () => {
  for (const [id, wrong] of [
    ['xl-22', 'Expires 优先于 Cache-Control'],
    ['xl-14', '定期删除抽查 5 个键，近似 LRU 取 20 个值。'],
    ['BOOK-03', '数据库访问用 JmsTemplate，JMS 用 JdbcTemplate。'],
    ['BOOK-15', '访问 /metrics 而非 /threaddump。'],
    ['JG-36', '是精确执行计数，不是预估。'],
    ['la-10', '堆对象用 jstack，线程栈用 jmap。'],
    ['lb-27', '高峰用漏桶，严格限速用令牌桶。'],
    ['lb-11', '浏览器发起连接。text/event-stream 是双向通信，并非单向。'],
  ]) {
    const g = grade(id, answer(wrong, []), []);
    assert(g.issues.includes('CONTRADICTION') && !g.correct && !g.passed, id);
  }
  const sse = ['浏览器发起 SSE 连接。', '媒体类型 text/event-stream，只有单向推送。'];
  assert(grade('lb-11', answer('由浏览器发起，text/event-stream 是单向的，不能双向发送。', sse), sse).passed);
});

test('distinguish valid abstention, false abstention, unsupported answers and model failures', () => {
  const abstention = grade('negative', refuse, [], true);
  assert(abstention.passed && abstention.refused && abstention.correct && !abstention.supported);
  assert.deepEqual(grade('xl-22', refuse, []).issues, ['FALSE_REFUSAL']);
  assert.deepEqual(grade('negative', {...refuse, answer:'我推测…'}, [], true).issues, ['REFUSAL_WITH_CONTENT']);
  const unsupported = grade('negative', answer('任意结论', ['相似词条']), ['相似词条'], true);
  assert(unsupported.issues.includes('FAILED_TO_REFUSE') && !unsupported.passed);
  for (const malformed of [null, {}, {refused:'false'}, {refused:true}, {refused:true,answer:0,citations:[]}]) {
    const invalid = grade('negative', malformed, [], true);
    assert(!invalid.valid && !invalid.refused && !invalid.passed);
  }
  assert.throws(() => grade('unregistered', refuse, []));
});
