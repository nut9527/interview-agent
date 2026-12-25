import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hash } from './agent-quality-review.mjs';

export const fixtureSha256 = '04a28fb52fe65887a8a65bd828b903ca9aef072d13dae1f21f6a2d1170aa34eb';

const plans = new Map([
  ['project-followup-v1', { directory: 'project-followup', fixtureSha256,
    planSha256: '075fd8991ef5eed054cf9a58309c3fcb7dbd5ab2800e9abecc3753925c7e7c00' }],
  ['project-followup-v2', { directory: 'project-followup-v2',
    fixtureSha256: 'd8a14f90fc06f462ab570ad14c1ca803a3ce4f4e1044030e0b3a101d61ebd836',
    planSha256: 'a887795181eb3d35eb097cc7e6f70c508f8b41ad680b33d32b0d0b18792ef50d' }],
  ['project-followup-v3', { directory: 'project-followup-v3',
    fixtureSha256: '2afdd92e84a36e27472a533056c47616c261fae06cdad5b1fd3ce28d5dec2829',
    planSha256: '86284977bfaf8d5d8ebe3fd6adb84d16232a09f9ad39013488186858ef18d67d' }],
  ['project-followup-v4', { directory: 'project-followup-v4',
    fixtureSha256: '04b5f6e1f6881c46300cadf1724083e94610a192adda86efb6a4968de00209a7',
    planSha256: 'db92b6708683d06aa696b217939c7584865a1817aad24336e862dce53b789783' }],
  ['project-followup-v5', { directory: 'project-followup-v5',
    fixtureSha256: '460d5cf36abc6d3c53eb7a69897e8b73fb3a02400278342b84041d45a428d0c8',
    planSha256: '0c47ce40f945fa0bc84b84b89d29cdb5f6275430ee172d5bea86508e245dd410' }],
  ['project-followup-v6', { directory: 'project-followup-v6',
    fixtureSha256: '14131af6e680e9559e41c1cd00f0cc2913e8894a5fda61fc0436ae5ca1d3b890',
    planSha256: 'ece5e7dc5f7cf47f20767a5322da23fc556164cf18cba797341f060671fec79b' }],
]);

export const projectFixtureSha256 = version => plans.get(version).fixtureSha256;

export function projectPlan(before, version = 'project-followup-v1') {
  const frozen = (path, sha) => {
    const raw = readFileSync(new URL('../' + path, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
    assert.equal(hash(raw), sha, 'Changed frozen input: ' + path);
    return JSON.parse(raw);
  };
  assert(plans.has(version), 'Unregistered experiment');
  const { directory, planSha256 } = plans.get(version);
  const protocol = frozen('docs/evidence/' + directory + '/protocol.json', planSha256);
  assert.equal(protocol.version, version);
  const fixtures = frozen('backend/src/test/resources/' + version + '.json', projectFixtureSha256(version));
  const cases = fixtures.map(f => ({ id: f.id, family: f.family, partition: f.partition,
    fixtureSha256: hash(f), sourceSha256: hash(f.material) }));
  if (version === 'project-followup-v6') {
    const groups = Object.values(Object.groupBy(fixtures, f => f.family));
    assert.equal(groups.length, 4);
    assert.equal(new Set(fixtures.map(f => f.id)).size, 12);
    for (const group of groups) {
      assert.deepEqual(group.map(f => f.expectedRelation).sort(), ['CONTRADICTED', 'INSUFFICIENT', 'SUPPORTED']);
      for (const field of ['title', 'resume', 'material', 'question'])
        assert.equal(new Set(group.map(f => f[field])).size, 1, 'Paired inputs differ: ' + field);
      assert.equal(new Set(group.map(f => f.answer)).size, 3);
    }
  } else assert.equal(cases.length, 8);
  assert(cases.every(c => c.partition === 'validation'));
  return { version: protocol.version, planSha256, cases, rubric: protocol.rubric, before };
}
