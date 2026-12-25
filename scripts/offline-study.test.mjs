import assert from 'node:assert/strict';
import test from 'node:test';
import { study } from './offline-study.mjs';

const {modelCalls,branches:b,sizes} = study('--archive');

test('every eligible legacy hit is kept and unmatched samples remain in the denominator', () => {
  assert.equal(modelCalls,0);
  assert.equal(b.records,238);
  assert.equal(b.probes,5*b.records);
  const {old,answer,context:c} = b.history;
  assert.deepEqual([old.correct,answer.correct,c.correct,c.labeled],[56,99,106,120]);
  assert.deepEqual([c.oldMissed,c.recovered,c.unresolved.length],[64,50,14]);
  assert.equal(c.correctAccepted,c.labeled);
  assert.equal(c.wrongRejected,c.correct);
  assert.equal(c.sufficientHidden,0);
  assert.equal(c.secondRestored,c.secondHidden);
  assert.deepEqual([c.requiredHidden,c.required],[48,54]);
  assert.equal(b.priorWrongRequired.context.correct,5);
  assert.equal(b.questionAdded.length,7);
  for (const {context} of Object.values(b.byGroup)) {
    assert.deepEqual([...context.lost,...context.wrong,...context.falseSelections],[]);
    assert.equal(context.correctAccepted,context.labeled);
  }
});

test('negative cases and the first unseen run are preserved separately from regressions', () => {
  const g = b.byGroup.guard;
  assert.deepEqual([g.old.correct,b.guardFirst.correct,g.context.correct],[5,10,12]);
  assert.deepEqual([g.old.falseSelections.length,b.guardFirst.falseSelections,g.context.falseSelections],
    [3,['branch-5-1'],[]]);
  assert.equal(g.context.noRule,16);
  assert.equal(b.byGroup.radio.context.correct,2);
  assert.equal(b.byGroup.transfer.context.correct,14);
  assert.deepEqual(b.steps.map(s=>s.context.correct),[89,100,105,106,105]);
});

test('the same two leading messages and cross-round prefixes survive FINAL compaction', () => {
  const current = sizes.CONTEXTUAL, previous = sizes.SCOPED_PREFIX;
  assert.deepEqual([current.sameSystem,current.sameUser],[6,6]);
  for (const unit of ['utf8','utf16']) {
    assert.deepEqual(current[unit].priorRoundPrefix,previous[unit].priorRoundPrefix);
    for (const key of ['tail','final','repairTail','repair','incrementAfterRetryPrefix'])
      assert(current[unit][key] < previous[unit][key]);
    assert.equal(current[unit].retryPrefix,current[unit].final-6);
  }
});
