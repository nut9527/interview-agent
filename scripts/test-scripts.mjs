// 与 CI 共用同一份测试清单。前端业务测试由 frontend/package.json 单独调度。
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
function tests(directory, recursive = false) {
  const files = readdirSync(join(root, directory), { recursive, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.mjs'))
    .map(entry => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .sort();
  if (!files.length) throw new Error('No tests found in ' + directory);
  return files;
}

const files = [...tests('scripts', true), ...tests('frontend/scripts'), ...tests('services/mcp-reference')];
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--list') {
  console.log(files.join('\n'));
} else {
  if (args.length) throw new Error('Usage: node scripts/test-scripts.mjs [--list]');
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--test', ...files],
    { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
