import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { workload, regressionQueries } from '../../scripts/mcp-reference-cases.mjs';

test('all original MCP sources, titles, summaries and terms are preserved in the public catalog', async () => {
  const location = new URL('../../backend/src/main/resources/reference-library/catalog.json', import.meta.url);
  const catalog = JSON.parse(await readFile(location, 'utf8'));
  assert.equal(new Set(workload.map(q => q.expectedUrl)).size, 31);
  const original = workload.map(({ expectedUrl }) => {
    const matches = catalog.filter(entry => entry.url === expectedUrl);
    assert.equal(matches.length, 1, expectedUrl);
    const { referenceTitle: title, url, summary, terms } = matches[0];
    return { title, url, summary, terms };
  }).sort((a, b) => a.url < b.url ? -1 : 1);
  // 对迁移前的 31 条目录记录按 URL 排序后计算，新导入条目不应改变这个指纹。
  const sha256 = createHash('sha256').update(JSON.stringify(original)).digest('hex');
  assert.equal(sha256, '272dba3abdae4aeb2e4a2c2493cb4e98cd6fc03b8f74c241ff7dc993f2a83d4a');
  for (const { expectedUrl } of regressionQueries) assert.ok(original.some(row => row.url === expectedUrl));
});
