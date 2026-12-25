import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { MAX_REPLAY_BYTES, parseBranchReplayArchive } from '../frontend/src/pages/Interview/branchReplayArchive.ts';
import { parseEnv } from './dev.mjs';
import { reviewMessages, validateCandidate, validateVerdict } from './evidence-review-agent.mjs';
import { createReviewProvider } from './evidence-review-provider.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const digest = (input) => createHash('sha256').update(input).digest('hex');
const json = (value) => JSON.stringify(value, null, 2) + '\n';

function inside(base, path) {
  const local = relative(base, path);
  if (!local || isAbsolute(local) || local === '..' || local.startsWith('..' + sep))
    throw new Error('请使用当前项目内的路径。');
  return path;
}

async function projectFile(name) {
  const base = await realpath(root);
  return inside(base, await realpath(inside(base, resolve(base, name))));
}

async function newOutput() {
  const base = await realpath(root);
  let parent = base;
  for (const name of ['outputs', 'evidence-review']) {
    const path = join(parent, name);
    await mkdir(path).catch((err) => {
      if (err.code !== 'EEXIST') throw err;
    });
    parent = inside(base, await realpath(path));
  }
  const dir = join(parent, randomUUID());
  await mkdir(dir);
  return dir;
}

export function replayClaimOptions(args) {
  const { values } = parseArgs({
    args,
    options: {
      archive: { type: 'string' },
      branch: { type: 'string' },
      turn: { type: 'string' },
      claim: { type: 'string' },
      provider: { type: 'string' },
    },
  });
  if (
    !values.archive ||
    !['A', 'B'].includes(values.branch) ||
    !/^[1-9]\d*$/.test(values.turn ?? '') ||
    !Number.isSafeInteger(Number(values.turn)) ||
    !values.claim?.trim() ||
    (values.provider !== undefined && values.provider !== 'deepseek')
  )
    throw new Error(
      'Usage: --archive <project.json> --branch A|B --turn <round> --claim <exact excerpt> [--provider deepseek]',
    );
  return { ...values, turn: Number(values.turn) };
}

function locateClaim(result, claim) {
  const matches = [];
  const delimiter = /[，,：:。！？!?；;\n]/u;
  const leftQualifier =
    /如果|即使|除非|只要|只有|假如|假设|若|当|前提|条件是|在.+(?:时|下|前|后)|并非|并不|尚未|没有|未|不|无|仅在|\b(?:if|unless|when|without|not|never|only)\b/i;
  for (const field of ['feedback', 'reason', 'gap']) {
    const content = result[field];
    if (!content) continue;
    for (let start = content.indexOf(claim); start >= 0; start = content.indexOf(claim, start + 1)) {
      const end = start + claim.length;
      const left = content.slice(0, start).replace(/[^\S\n]+$/u, '');
      const right = content.slice(end).replace(/^[^\S\n]+/u, '');
      if (left && !delimiter.test(left.at(-1))) continue;
      if (right && !delimiter.test(right[0]) && !delimiter.test(claim.at(-1))) continue;
      const prefix = left.split(/[。！？!?\n]/u).at(-1);
      if (prefix && leftQualifier.test(prefix)) continue;
      matches.push({ field, start, end });
    }
  }
  if (matches.length > 1) throw new Error('这段评价出现多次，请选择能唯一定位的完整原句。');
  if (!matches.length) throw new Error('请逐字选择完整原句或标点分隔的完整分句，并保留前置条件和否定词。');
  return matches[0];
}

// A positional replay citation may repeat elsewhere in the source. Give the reviewer a uniquely
// identifiable, versioned excerpt in that case; preserve its absolute offset in the local manifest.
function sourceWindow(text, { start, end, quote }) {
  const previous = start === 0 ? -1 : text.lastIndexOf(quote, start - 1);
  const next = text.indexOf(quote, start + 1);
  let lo = Math.max(0, start - 240, previous + 1);
  let hi = Math.min(text.length, end + 240, next < 0 ? text.length : next + quote.length - 1);
  if (lo < start && /[\uDC00-\uDFFF]/.test(text[lo])) lo++;
  if (hi > end && hi < text.length && /[\uDC00-\uDFFF]/.test(text[hi])) hi--;
  return { base: lo, text: text.slice(lo, hi) };
}

export async function selectReplayClaim(value, { branch, turn, claim }) {
  const archive = await parseBranchReplayArchive(value);
  const path = archive.branches.find((b) => b.id === branch);
  const selected = path?.turns[turn - archive.shared.forkTurn];
  if (!selected || selected.status !== 'SUCCEEDED') throw new Error('所选分支的该轮没有可复核的成功轮次记录。');
  if (typeof claim !== 'string' || !/[\p{L}\p{N}]/u.test(claim)) throw new Error('请选择非空评价原文。');
  const location = locateClaim(selected.result, claim);
  if (!selected.result.citations.length) throw new Error('所选轮次没有持久化引文。');
  const provenance = {
    caseId: archive.caseId,
    origin: archive.origin,
    contextSha256: archive.contextSha256,
    branch,
    turn,
    runId: selected.runId ?? null,
    ...location,
    locations: [],
  };
  const available = new Map(
    [...archive.shared.materials, ...(archive.shared.historyReferences ?? [])].map((s) => [s.id, s]),
  );
  const materialIds = new Set(archive.shared.materials.map((source) => source.id));
  available.set('answer', { id: 'answer', version: 'sha256-' + digest(selected.answer), text: selected.answer });
  const seen = new Set(),
    sources = [],
    citations = [];
  for (const ref of selected.result.citations) {
    const signature = JSON.stringify([ref.sourceId, ref.start, ref.end]);
    if (seen.has(signature)) continue;
    seen.add(signature);
    const source = available.get(ref.sourceId);
    const excerpt = sourceWindow(source.text, ref);
    const kind = ref.sourceId === 'answer' ? 'answer' : materialIds.has(ref.sourceId) ? 'material' : 'history';
    const id = kind + '-' + (sources.length + 1);
    const version = 'sha256-' + digest(JSON.stringify([source.id, source.version, source.text]));
    sources.push({ id, version, text: excerpt.text });
    citations.push({ sourceId: id, quote: ref.quote });
    provenance.locations.push({
      id,
      sourceId: ref.sourceId,
      version: source.version,
      start: ref.start,
      end: ref.end,
      excerptStart: excerpt.base,
    });
  }
  const id = 'replay-' + digest(JSON.stringify([provenance, claim])).slice(0, 32);
  const candidate = validateCandidate({
    id,
    dimension: '面试评价（归档未标注维度）',
    claim,
    trigger: 'USER_SELECTED',
    sources,
    citations,
  });
  return { provenance, candidate };
}

/** The injected transport exists for local integration tests. Normal invocations use the official provider. */
export async function reviewReplayClaim(options, { transport, settings } = {}) {
  const path = await projectFile(options.archive);
  const info = await stat(path);
  if (!info.isFile() || info.size > MAX_REPLAY_BYTES) throw new Error('回放须为不超过 1 MiB 的 JSON 文件。');
  const raw = await readFile(path);
  let value;
  try {
    value = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('回放文件不是有效 JSON。');
  }
  const { provenance, candidate } = await selectReplayClaim(value, options);
  provenance.archiveSha256 = digest(raw);
  const messages = reviewMessages(candidate);
  if (options.provider === undefined)
    return { mode: 'PREVIEW', provenance, candidate: JSON.parse(messages[1].content) };
  if (options.provider !== 'deepseek') throw new Error('Unsupported review provider.');
  const configuration = settings ?? parseEnv(await readFile(await projectFile('.env'), 'utf8'));
  const directory = await newOutput();
  const journal = await open(join(directory, 'usage.jsonl'), 'wx');
  let verdict = null,
    failure = null;
  try {
    const provider = createReviewProvider({
      settings: configuration,
      maxRequests: 1,
      transport,
      record: async (row) => {
        await journal.writeFile(JSON.stringify(row) + '\n');
        await journal.sync();
      },
    });
    await writeFile(
      join(directory, 'candidate.json'),
      json({ provenance, candidate, model: configuration.DEEPSEEK_MODEL || 'deepseek-flash' }),
      { flag: 'wx' },
    );
    try {
      const rawVerdict = await provider.complete(messages, candidate.id);
      try {
        verdict = validateVerdict(candidate, rawVerdict);
      } catch {
        failure = 'INVALID_VERDICT';
      }
    } catch (error) {
      failure = /^[A-Z_]{1,60}$/.test(error.code ?? '') ? error.code : 'PROVIDER_UNAVAILABLE';
    }
    await writeFile(
      join(directory, 'verdict.json'),
      json({ id: candidate.id, origin: provenance.origin, verdict, failure }),
      { flag: 'wx' },
    );
  } finally {
    await journal.close();
  }
  return { mode: 'DEEPSEEK', origin: provenance.origin, directory, verdict, failure };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await reviewReplayClaim(replayClaimOptions(process.argv.slice(2)));
    console.log(json(result));
    if (result.failure) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
