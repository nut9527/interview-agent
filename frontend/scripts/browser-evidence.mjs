import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evidenceOutput } from '../../scripts/evidence-output.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const base = resolve(root, 'outputs/evidence');

// EVIDENCE_DIR 仍以项目根目录为基准，浏览器复跑只能选择本地归档的子目录。
export function browserEvidenceOutput(directory = process.env.EVIDENCE_DIR) {
  const subdir = relative(base, resolve(root, directory || base));
  if (isAbsolute(subdir) || subdir === '..' || subdir.startsWith('..' + sep))
    throw new Error('EVIDENCE_DIR must stay within outputs/evidence');
  const parts = subdir ? subdir.split(sep) : [];
  return name => evidenceOutput(...parts, name);
}
