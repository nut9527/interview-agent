// 复核用的批次输入以相对路径和原始 UTF-8 文本保存在 fixtures.json.gz。
// README 引用的文件及新批次仍用普通文件。归档只在内存解压，不覆盖磁盘。
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const root = fileURLToPath(new URL('../docs/evidence/', import.meta.url));
const studies = new Set(['behavior-study', 'cache-study', 'cache-recovery', 'quality-study']);
const loaded = new Map();

function fixtures(home) {
  const study = relative(root, home);
  assert(studies.has(study));
  if (!loaded.has(study)) {
    const file = join(home, 'fixtures.json.gz');
    const batches = new Map();
    if (existsSync(file)) {
      assert.equal(realpathSync(file), join(realpathSync(root), study, 'fixtures.json.gz'));
      const data = gunzipSync(readFileSync(file), { maxOutputLength: 16 * 1024 * 1024 });
      for (const [key, text] of Object.entries(JSON.parse(data.toString('utf8')))) {
        assert(/^(base|tuned|candidate|blind)-[a-z0-9-]+\/[a-z]+\.jsonl?$/.test(key));
        assert.equal(typeof text, 'string');
        const [batch, name] = key.split('/');
        if (!batches.has(batch)) batches.set(batch, new Map());
        batches.get(batch).set(name, text);
      }
    }
    loaded.set(study, batches);
  }
  return loaded.get(study);
}

export function packedBatch(home, name) {
  return fixtures(home).has(name);
}

export function studyBatches(home) {
  const names = new Set(fixtures(home).keys());
  for (const d of readdirSync(home, { withFileTypes: true })) {
    if (d.isDirectory() && (/^(base|candidate|tuned|blind)-/.test(d.name)
        || existsSync(join(home, d.name, 'plan.json')))) names.add(d.name);
  }
  return [...names].sort();
}

function packedText(file) {
  const [study, batch, name, extra] = relative(root, file).split(sep);
  if (!studies.has(study) || !name || extra) return undefined;
  return fixtures(join(root, study)).get(batch)?.get(name);
}

export function hasStudyFile(file) {
  return existsSync(file) || packedText(file) !== undefined;
}

export function readStudyFile(path) {
  const file = path instanceof URL ? fileURLToPath(path) : resolve(path);
  const text = packedText(file);
  if (text !== undefined) {
    assert(!existsSync(file), 'Duplicate archived input: ' + file);
    return text;
  }
  const home = dirname(dirname(file));
  if (studies.has(relative(root, home))) {
    assert.equal(realpathSync(file), join(realpathSync(home), relative(home, file)));
  }
  return readFileSync(file, 'utf8');
}
