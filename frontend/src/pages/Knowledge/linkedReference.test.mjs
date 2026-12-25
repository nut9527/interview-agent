import assert from 'node:assert/strict';
import test from 'node:test';
import { resetAccountScope } from '../../api/accountScope.ts';
import { linkedReferenceId, loadLinkedReference } from './linkedReference.ts';

const first = 'global-' + 'a'.repeat(64);
const second = 'global-' + 'b'.repeat(64);
const draft = { title: '共享示例', sourceName: '文档.md', content: '仅预览', warnings: [] };

test('global reading links accept one opaque ID and never interpret a path or a private document ID', () => {
  const parse = query => linkedReferenceId(new URLSearchParams(query));
  assert.equal(parse('?document=private'), null);
  assert.equal(parse('?reference=' + first), first);
  for (const value of ['', 'private', '../private', first.toUpperCase(), first.slice(0, -1), first + 'f', first + '&reference=' + second]) {
    assert.equal(parse('?reference=' + value), '');
  }
});

test('a linked draft is read without importing, and changing references cancels late results', async () => {
  const stale = Promise.withResolvers();
  const results = [];
  let signal;
  const read = (id, currentSignal) => {
    if (id === first) { signal = currentSignal; return stale.promise; }
    assert.equal(id, second);
    return Promise.resolve(draft);
  };
  const close = loadLinkedReference(first, read, result => results.push(result));
  close();
  assert.equal(signal.aborted, true);
  loadLinkedReference(second, read, result => results.push(result));
  stale.resolve({ ...draft, content: '上一条正文' });
  await Promise.resolve();
  assert.deepEqual(results, [{ draft }]);
});

test('failure can be retried and switching accounts suppresses stale success and failure', async () => {
  const results = [];
  const update = value => results.push(value);
  loadLinkedReference(first, async () => { throw new Error('暂不可用'); }, update);
  await Promise.resolve();
  loadLinkedReference(first, async () => draft, update);
  await Promise.resolve();
  assert.deepEqual(results, [{ error: '暂不可用' }, { draft }]);
  loadLinkedReference(first, async () => draft, update);
  loadLinkedReference(first, async () => { throw new Error('旧账号错误'); }, update);
  resetAccountScope();
  await Promise.resolve();
  assert.equal(results.length, 2);
});
