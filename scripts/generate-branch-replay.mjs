import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyBackend } from './verify-backend.mjs';
import { assertRedisReachable, parseEnv } from './dev.mjs';
import { budgetProxy } from './closeout-budget.mjs';
import { parseBranchReplayArchive, replayContextSha256 } from '../frontend/src/pages/Interview/branchReplayArchive.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const fixtures = ['branchReplayExample.json', 'branchReplayParaphrase.json'];
const names = ['branchReplayMock.json', 'branchReplayParaphraseMock.json'];
const modelNames = ['branchReplayModel.json', 'branchReplayParaphraseModel.json'];
const endpoint = 'https://api.deepseek.com';
const limits = { requests: 24, requestBytes: 160000, outputTokensPerCall: 3000 };

export function replayOptions(args) {
  const { values } = parseArgs({
    args,
    options: {
      provider: { type: 'string', default: 'mock' },
      case: { type: 'string' },
      answers: { type: 'string' },
      'record-candidates': { type: 'boolean', default: false },
    },
  });
  if (!['mock', 'deepseek'].includes(values.provider)) throw new Error('Use --provider mock or deepseek.');
  if (values.provider === 'deepseek' && !values.case) throw new Error('Choose one frozen case with --case.');
  if (values['record-candidates'] && (values.provider !== 'deepseek' || values.answers))
    throw new Error('Candidate capture is available for frozen synthetic DeepSeek cases only.');
  return values;
}

export function replayProvider(settings) {
  if ((settings.DEEPSEEK_BASE_URL || endpoint).replace(/\/+$/, '') !== endpoint)
    throw new Error('Replay requires the official DeepSeek endpoint.');
  const key = settings.DEEPSEEK_API_KEY || settings.AI_API_KEY;
  if (!key?.trim()) throw new Error('Missing model credentials in the project .env.');
  const model = settings.DEEPSEEK_MODEL || 'deepseek-flash';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$/.test(model)) throw new Error('Invalid model name.');
  return { key, model };
}

export function replayRedis(env) {
  const host = env.REDIS_RATE_HOST,
    port = Number(env.REDIS_RATE_PORT);
  if (
    !['127.0.0.1', 'localhost', '::1'].includes(host) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !env.APP_REDIS_NAMESPACE?.trim()
  )
    throw new Error('Set REDIS_RATE_HOST, REDIS_RATE_PORT and APP_REDIS_NAMESPACE for an isolated local replay Redis.');
  return { host, port };
}

// No credentials, prompts, tool contents or upstream error bodies are written to the usage journal.
export function replayRequestGate(model, record, recordCandidate, maxRequests = limits.requests) {
  const seen = new Set();
  let busy = false,
    stopped = false;
  return {
    async exchange(id, body, send) {
      if (busy || stopped || seen.size >= maxRequests || seen.has(id) || !/^[a-zA-Z0-9_-]{1,160}$/.test(id || ''))
        throw new Error('Replay request limit, duplicate ID or inactive gate.');
      if (body.length > limits.requestBytes) throw new Error('Request exceeds replay byte limit.');
      const request = JSON.parse(body.toString('utf8'));
      if (
        request.model !== model ||
        !Number.isSafeInteger(request.max_tokens) ||
        request.max_tokens < 1 ||
        request.max_tokens > limits.outputTokensPerCall ||
        request.thinking?.type !== 'disabled' ||
        (request.stream !== undefined && request.stream !== false) ||
        request.n !== undefined ||
        request.max_completion_tokens !== undefined ||
        !Array.isArray(request.messages) ||
        !request.messages.length
      )
        throw new Error('Replay request differs from the bounded model configuration.');
      busy = true;
      seen.add(id);
      try {
        await record({
          kind: 'RESERVED',
          attemptId: id,
          requestSha256: createHash('sha256').update(body).digest('hex'),
          requestBytes: body.length,
          maxOutputTokens: request.max_tokens,
        });
        let response;
        try {
          response = await send(body, id);
        } catch (error) {
          stopped = true;
            // fetch 在 cause 上报告网络错误，原生 HTTPS 请求通常直接返回 code。
            const code = error?.cause?.code ?? error?.code;
          await record({ kind: 'UNKNOWN', attemptId: id, reason: 'TRANSPORT',
            ...(typeof code === 'string' && /^[A-Z0-9_]{1,48}$/.test(code) ? { transportCode: code } : {}) });
          throw error;
        }
        let payload;
        if (response.status >= 200 && response.status < 300) {
          try {
            payload = JSON.parse(response.body.toString('utf8'));
          } catch {
            /* Missing provider usage. */
          }
        }
        const usage = payload?.usage;
        const reported =
          ['prompt_tokens', 'completion_tokens', 'total_tokens'].every(
            (k) => Number.isSafeInteger(usage?.[k]) && usage[k] >= 0,
          ) &&
          usage.total_tokens === usage.prompt_tokens + usage.completion_tokens &&
          usage.completion_tokens <= request.max_tokens;
        const counts = {};
        if (reported)
          for (const k of [
            'prompt_tokens',
            'completion_tokens',
            'total_tokens',
            'prompt_cache_hit_tokens',
            'prompt_cache_miss_tokens',
          ])
            if (Number.isSafeInteger(usage[k]) && usage[k] >= 0) counts[k] = usage[k];
        await record({
          kind: reported ? 'REPORTED' : 'UNKNOWN',
          attemptId: id,
          httpStatus: response.status,
          ...counts,
        });
        if (!reported) stopped = true;
        if (recordCandidate && Array.isArray(payload?.choices)) {
          const choices = payload.choices.map((choice) => ({
            finishReason: typeof choice?.finish_reason === 'string' ? choice.finish_reason : null,
            content: typeof choice?.message?.content === 'string' ? choice.message.content : null,
            toolCalls: Array.isArray(choice?.message?.tool_calls)
              ? choice.message.tool_calls.map((call) => ({
                  id: typeof call?.id === 'string' ? call.id : null,
                  name: typeof call?.function?.name === 'string' ? call.function.name : null,
                  arguments: typeof call?.function?.arguments === 'string' ? call.function.arguments : null,
                }))
              : [],
          }));
          await recordCandidate({ attemptId: id, choices });
        }
        return response;
      } catch (error) {
        // A failed journal or unknown charge must not silently authorize another outgoing request.
        stopped = true;
        throw error;
      } finally {
        busy = false;
      }
    },
  };
}

export async function startPaidReplay(output, settings, captureCandidates, maxRequests = limits.requests) {
  const { key, model } = replayProvider(settings);
  const journal = await open(join(output, 'usage.jsonl'), 'wx');
  const record = async (row) => {
    await journal.writeFile(JSON.stringify({ at: new Date().toISOString(), ...row }) + '\n');
    await journal.sync();
  };
  let proxy, candidates;
  try {
    if (captureCandidates) candidates = await open(join(output, 'candidates.jsonl'), 'wx');
    await record({ kind: 'LIMITS', model, endpoint: endpoint + '/chat/completions', ...limits, requests: maxRequests });
    const token = randomUUID();
    const gate = replayRequestGate(
      model,
      record,
      candidates &&
        (async (row) => {
          await candidates.writeFile(JSON.stringify(row) + '\n');
          await candidates.sync();
        }),
      maxRequests,
    );
    proxy = await budgetProxy(gate, token, async (body) => {
      const res = await fetch(endpoint + '/chat/completions', {
        method: 'POST',
        redirect: 'error',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Connection: 'close' },
        body,
        signal: AbortSignal.timeout(35000),
      });
      const parts = [];
      let bytes = 0;
      for await (const chunk of res.body) {
        bytes += chunk.length;
        if (bytes > 1048576) throw new Error('Provider response exceeds byte limit.');
        parts.push(chunk);
      }
      return { status: res.status, body: Buffer.concat(parts) };
    });
    Object.assign(process.env, {
      DEEPSEEK_API_KEY: token,
      AI_API_KEY: token,
      DEEPSEEK_BASE_URL: proxy.url,
      DEEPSEEK_MODEL: model,
      DEEPSEEK_THINKING: 'disabled',
      BRANCH_REPLAY_EVIDENCE_DIRECTORY: output,
      BRANCH_REPLAY_RECORD_CANDIDATES: String(captureCandidates),
    });
    return async () => {
      try {
        await proxy.close();
      } finally {
        await Promise.all([journal.close(), candidates?.close()]);
      }
    };
  } catch (error) {
    await proxy?.close();
    await Promise.all([journal.close(), candidates?.close()]);
    throw error;
  }
}

export function answersOverride(input) {
  if (
    !input ||
    Object.keys(input).join() !== 'B' ||
    !Array.isArray(input.B) ||
    input.B.length !== 2 ||
    !input.B.every((text) => typeof text === 'string' && text.trim() && text.length <= 8000)
  )
    throw new Error('Expected {"B":["first answer","second answer"]}, each 1–8000 characters.');
  return input.B.map((text) => text.trim());
}

async function generate(args) {
  const options = replayOptions(args);
  const paid = options.provider === 'deepseek';
  let overrides;
  if (options.answers) {
    const input = await realpath(resolve(options.answers));
    const local = relative(root, input);
    if (local.startsWith('..') || isAbsolute(local)) throw new Error('Answers must be inside the project.');
    const contents = await readFile(input, 'utf8');
    overrides = answersOverride(JSON.parse(contents.replace(/^\uFEFF/, '')));
  }
  const cases = [],
    filenames = [];
  for (const [index, name] of fixtures.entries()) {
    const contents = await readFile(join(root, 'frontend/src/pages/Interview', name), 'utf8');
    const source = await parseBranchReplayArchive(JSON.parse(contents));
    if (options.case && options.case !== source.caseId) continue;
    if (options.case && index !== 0 && overrides)
      throw new Error('Custom answers apply only to the first frozen case.');
    filenames.push(paid ? modelNames[index] : names[index]);
    const shared = source.shared;
    if (
      shared.forkTurn !== 1 ||
      shared.history.length ||
      shared.historyReferences?.length ||
      shared.materials.length !== 1
    )
      throw new Error('Frozen question-bank fixture requires the first turn, one material and empty prior history.');
    cases.push({
      caseId: source.caseId,
      title: source.title,
      role: shared.role,
      question: shared.question,
      material: shared.materials[0],
      branches: source.branches.map((branch) => ({
        id: branch.id,
        answers: index === 0 && overrides && branch.id === 'B' ? overrides : branch.turns.map((turn) => turn.answer),
      })),
    });
  }
  if (!cases.length) throw new Error('Unknown case. Choose order-idempotency or order-paraphrase.');
  const settings = paid ? parseEnv(await readFile(join(root, '.env'), 'utf8')) : undefined;
  if (paid) {
    replayProvider(settings);
    const redis = replayRedis(process.env);
    await assertRedisReachable(redis.host, redis.port);
  }
  const output = join(root, 'outputs/branch-replay', randomUUID());
  await mkdir(dirname(output), { recursive: true });
  const runtime = join(root, '.runtime');
  await mkdir(runtime, { recursive: true });
  const dir = await mkdtemp(join(runtime, 'branch-replay-'));
  let stopPaid;
  try {
    await writeFile(join(dir, 'inputs.json'), JSON.stringify(cases), { flag: 'wx' });
    if (paid) {
      await mkdir(output);
      console.log('DeepSeek evidence: ' + output);
      stopPaid = await startPaidReplay(output, settings, options['record-candidates']);
    }
    process.env.BRANCH_REPLAY_PROVIDER = options.provider;
    process.env.RUN_REAL_AGENT_EVAL = String(paid);
    process.env.BRANCH_REPLAY_DIRECTORY = dir;
    const maven = [
      '-ntp',
      '-Dmaven.repo.local=' + join(root, '.m2/repository'),
      '-Djacoco.skip=true',
      '-Dzhizhida.build.directory=' + join(dir, 'build'),
      '-Dit.test=BranchReplayGenerationIT',
    ];
    const stages = paid
      ? [['test-compile'], ['failsafe:integration-test', 'failsafe:verify']]
      : [['test-compile', 'failsafe:integration-test', 'failsafe:verify']];
    await verifyBackend(['--offline'], maven, stages);
    const stage = join(dir, 'archives');
    await mkdir(stage);
    const results = JSON.parse(await readFile(join(dir, 'runs.json'), 'utf8'));
    if (results.length !== cases.length) throw new Error('Incomplete generation batch.');
    for (const [index, raw] of results.entries()) {
      raw.contextSha256 = await replayContextSha256(raw.shared);
      for (const branch of raw.branches) branch.contextSha256 = raw.contextSha256;
      if (raw.caseId !== cases[index].caseId || raw.origin !== (paid ? 'MODEL_RUN' : 'MOCK_RUN'))
        throw new Error('Replay case or execution provider does not match the requested run.');
      await parseBranchReplayArchive(raw);
      await writeFile(join(stage, filenames[index]), JSON.stringify(raw, null, 2) + '\n', { flag: 'wx' });
    }
    if (paid) {
      // Publish the validated file atomically beside the durable journal and progress events.
      await rename(join(stage, filenames[0]), join(output, filenames[0]));
      await rm(join(output, cases[0].caseId + '.partial.json'), { force: true });
    } else await rename(stage, output);
    console.log('Replay archives: ' + output);
  } finally {
    await stopPaid?.();
    if (dirname(await realpath(dir)) !== (await realpath(runtime))) throw new Error('Unsafe cleanup path');
    await rm(dir, { recursive: true, maxRetries: 3, retryDelay: 250 });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  generate(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
