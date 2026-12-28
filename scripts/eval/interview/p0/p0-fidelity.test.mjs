import test from 'node:test';
import assert from 'node:assert/strict';
import { archive, audit, cardsFor, report, reviewsFor } from '../../../p0-fidelity.mjs';

test('两版的六轮轨迹、工具请求和模型用量均可逐条复算', () => {
  for (const study of ['A','B','feedback','lookup','scope','scope']) {
    const data = archive(study);
    const result = report(data, reviewsFor(study));
    assert.equal(data.rows.length, {A:24,B:16,feedback:3,lookup:6,scope:6}[study]);
    assert.equal(result.agreement.cards, cardsFor(data).length);
    for (const version of Object.keys(audit(data))) {
      const r = result[version];
      assert.equal(r.tokens, r.input + r.output);
      assert.equal(r.reviewers.length, 2);
      for (const reviewer of r.reviewers) {
        assert(reviewer.feedback <= r.feedback);
        assert(reviewer.credit.length >= r.credit.length);
      }
    }
  }
  const a = report(archive('A'),reviewsFor('A'));
  assert.equal(a.old.finished,12);
  assert.equal(a.new.finished,12);
  assert.deepEqual([a.old.summary,a.new.summary],[6,1]);
  assert.deepEqual([a.old.feedback,a.new.feedback],[13,14]);
  assert.deepEqual([a.old.faithful,a.new.faithful],[3,4]);
  assert.deepEqual(a.paired,{gained:['a04','a05','a10'],lost:['a01','a07']});
  assert.equal(archive('feedback').plans.faithFeedback.source,archive('lookup').plans.faithLookup.source);
  assert.equal(archive('A').plans.faithnewA1.source, archive('B').plans.faithnewB1.source);
});

test('漏掉失败或完整一组、更换实验版本、回答、总结或调用用量时拒绝复算', () => {
  for (const edit of [
    d => d.rows.pop(),
    d => d.plans.faithnewA2.source = d.plans.faitholdA1.source,
    d => d.plans.faithnewA3.driver = 'a'.repeat(64),
    d => d.rows[12].answer += '附加信息',
    d => d.rows[0].rounds[1].question += '其他问题',
    d => d.rows[0].rounds.at(-1).summary = '',
    d => d.rows[0].calls[0].total++,
    d => d.rows[0].calls[0].cached++,
    d => d.rows[12].answerSources.fill(false),
    d => d.rows[12].rounds[0].feedback += '未评审内容',
  ]) {
    const data = archive('A');
    edit(data);
    assert.throws(() => report(data, reviewsFor('A')));
  }
});

test('匿名卡片不含策略与预标，重复内容只评分一次', () => {
  for (const study of ['A','B','feedback','lookup']) {
    const data = archive(study);
    const cards = cardsFor(data);
    assert.deepEqual(cardsFor({rows:[...data.rows.reverse(),...data.rows]}), cards);
    for (const card of cards) {
      if (study === 'A' || study === 'feedback') {
        assert.deepEqual(Object.keys(card), ['card','turns']);
        for (const turn of card.turns) assert.deepEqual(Object.keys(turn),
          ['question','answer','feedback','next',...(turn.summary ? ['summary'] : [])]);
      } else assert.deepEqual(Object.keys(card), ['card','question','answer','history','feedback','next']);
    }
  }
});

test('评审漏卡、重复、无效轮号及冲突结论均不可参与统计', () => {
  for (const edit of [
    labels => labels.pop(),
    labels => labels[1].pop(),
    labels => labels[0][1] = labels[0][0],
    labels => labels[1][0].feedback = [7],
    labels => labels[0][0].note = ' ',
    labels => labels[1][0].stale = [1],
  ]) {
    const labels = reviewsFor('A');
    edit(labels);
    assert.throws(() => report(archive('A'),labels));
  }
  const labels = reviewsFor('B');
  Object.assign(labels[1][0],{unsupported:true,effective:true});
  assert.throws(() => report(archive('B'),labels));
});

test('主动查明细、获得成对证据与追问有效分开统计，反例不能冒充正例', () => {
  const b = report(archive('B'),reviewsFor('B'));
  assert.deepEqual([b.old.requested,b.new.requested],[0,0]);
  assert.deepEqual([b.old.effective,b.new.effective],[8,5]);
  assert.equal(b.new.effectiveWithPair,0);
  const scope = report(archive('scope'), reviewsFor('scope'));
  assert.deepEqual([scope.reference.requested, scope.scope.requested, scope.scope.paired,
    scope.scope.receipts, scope.scope.requestedNegative],[0,3,3,3,0]);
  const a = report(archive('feedback'),reviewsFor('feedback'));
  assert.deepEqual([a.reference.feedback,a.feedback.feedback,a.feedback.faithful],[6,0,2]);
  for (const edit of [
    r => r[0].answer += '篡改',
    r => r[0].lookupHint = false,
    r => r[1].stale = true,
    r => r[4].targetPair = true,
    r => r[4].retrieved = 2,
    r => Object.assign(r[1],{asked:false,received:2}),
    r => Object.assign(r[1],{relation:'DISPUTED',retrieved:1}),
  ]) {
    const data = archive('lookup');
    edit(data.rows);
    assert.throws(() => audit(data));
  }
});
