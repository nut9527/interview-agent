import { randomUUID } from 'node:crypto';
import { lstat, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const root = fileURLToPath(new URL('../', import.meta.url));
const usage = 'node scripts/global-library.mjs scan|sync|status|retry';
const filename = 'status.json';

async function readStatus(folder) {
  const path = join(folder, filename);
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > 65536) throw new Error('全局索引状态文件无效');
  const data = JSON.parse(await readFile(path, 'utf8'));
  if (!Number.isFinite(Date.parse(data.updatedAt)) || Date.now() - Date.parse(data.updatedAt) > 90000) {
    throw new Error('全局资料库的状态已过期，请检查后端和全局资料同步进程。');
  }
  return data;
}

// 后端只处理三个固定动作，不能通过指令提供目录、正文、账号或任意文件名。
export async function command(action, folder = join(root, '.runtime', 'global-library')) {
  if (!['scan', 'sync', 'retry', 'status'].includes(action)) throw new Error(usage);
  if (await realpath(folder) !== folder) throw new Error('全局资料库控制目录不能是符号链接。');
  const state = await readStatus(folder);
  if (action === 'status') return state;
  if (state.mode === 'starting') throw new Error('全局资料库还在初始化，请稍后重试。');
  const target = join(folder, 'request');
  const info = await lstat(target).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (info && (!info.isFile() || info.size >= 100)) throw new Error('全局资料库请求文件无效。');
  const pending = info ? await readFile(target, 'utf8') : '';
  if (pending && pending.trim() !== state.request) throw new Error('上次操作尚未完成，请稍后查看 status。');
  const id = randomUUID();
  const request = action + ' ' + id;
  const temporary = join(folder, id + '.tmp');
  await writeFile(temporary, request, { flag: 'wx' });
  try {
    await rename(temporary, target);
  } catch (error) {
    await unlink(temporary);
    throw error;
  }
  const until = Date.now() + 120000;
  while (Date.now() < until) {
    await sleep(500);
    const result = await readStatus(folder);
    if (result.request === request) return result;
    if (result.updatedAt !== state.updatedAt && result.lastFailure?.startsWith('sync:')) {
      throw new Error('同步未完成，后端将重试。请检查 status 和后端日志。');
    }
  }
  throw new Error('请求已发送，同步仍在后台进行，请用 status 查看进度。');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--help') console.log(usage);
  else {
    try {
      if (process.argv.length !== 3) throw new Error(usage);
      const { request, ...state } = await command(process.argv[2]);
      console.log(JSON.stringify(state, null, 2));
    } catch (error) {
      console.error(error.code === 'ENOENT' ? '未发现运行中的全局资料库，请先启动已启用全局资料库的后端。' : error.message);
      process.exitCode = 1;
    }
  }
}
