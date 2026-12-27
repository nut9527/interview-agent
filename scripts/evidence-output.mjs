// 新测量默认留在当前项目的 Git 忽略目录。路径只接受单个目录名或文件名。
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));

export function checkName(name) {
  if (typeof name !== 'string' || !/^[a-z0-9._\p{Script=Han}-]+$/iu.test(name)
      || name.startsWith('.') || name.endsWith('.')
      || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) {
    throw new Error('Invalid evidence path segment');
  }
}

export function evidenceDirectory(...parts) {
  parts.forEach(checkName);
  let directory = root;
  // 逐层检查，避免递归创建目录时先跟随已有的符号链接或 Windows 联接点。
  for (const part of ['outputs', 'evidence', ...parts]) {
    directory = join(directory, part);
    try { mkdirSync(directory); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (!lstatSync(directory).isDirectory() || realpathSync(directory) !== directory)
      throw new Error('Unsafe evidence directory: ' + directory);
  }
  return directory;
}

export function evidenceOutput(...parts) {
  const name = parts.pop();
  checkName(name);
  const file = join(evidenceDirectory(...parts), name);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Unsafe evidence file: ' + file);
  return file;
}
