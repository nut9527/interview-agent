import { createHash } from 'node:crypto';
import { replayProvider } from './generate-branch-replay.mjs';

const endpoint = 'https://api.deepseek.com/chat/completions';
const maxOutputTokens = 1600;
const timeoutMs = 35000;

function failure(code, message) {
  return Object.assign(new Error(message), {code});
}

function requestBody(model, messages) {
  if (!Array.isArray(messages) || !messages.length || messages.length > 64)
    throw new Error('Invalid evidence review messages.');
  const text = messages.map((message) => {
    if (
      !message ||
      !['system', 'user', 'assistant'].includes(message.role) ||
      typeof message.content !== 'string' ||
      !message.content.trim() ||
      message.content.length > 160000
    )
      throw new Error('Evidence review requires text messages.');
    return { role: message.role, content: message.content };
  });
  const body = JSON.stringify({
    model,
    messages: text,
    stream: false,
    temperature: 0,
    thinking: { type: 'disabled' },
    max_tokens: maxOutputTokens,
  });
  if (Buffer.byteLength(body) > 160000) throw new Error('Evidence review input exceeds its byte limit.');
  return body;
}

async function boundedJson(response) {
  const parts = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 1048576) throw new Error('Oversized model response.');
    parts.push(chunk);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

function usageCounts(usage) {
  const keys = ['prompt_tokens', 'completion_tokens', 'total_tokens'];
  if (
    !keys.every((key) => Number.isSafeInteger(usage?.[key]) && usage[key] >= 0) ||
    usage.prompt_tokens + usage.completion_tokens !== usage.total_tokens ||
    usage.completion_tokens > maxOutputTokens
  )
    return null;
  return {
    promptTokens: usage.prompt_tokens,
    completionTokens: usage.completion_tokens,
    totalTokens: usage.total_tokens,
  };
}

/**
 * record must persist and flush each row before resolving. A new provider instance represents a
 * new explicitly authorized batch. The caller owns its output directory and its persisted ledger.
 */
export function createReviewProvider({ settings, record, maxRequests, transport = globalThis.fetch }) {
  const { key, model } = replayProvider(settings);
  if (
    !Number.isSafeInteger(maxRequests) ||
    maxRequests < 1 ||
    typeof record !== 'function' ||
    typeof transport !== 'function'
  )
    throw new Error('Invalid evidence review provider configuration.');
  const used = new Set();
  let stopped = false;
  let queue = Promise.resolve();

  async function persist(row) {
    try {
      await record(row);
    } catch {
      stopped = true;
      throw failure('JOURNAL_UNAVAILABLE', 'Evidence review usage journal unavailable. Further requests stopped.');
    }
  }

  async function attempt(body, requestId) {
    if (stopped) throw failure('PROVIDER_STOPPED','Evidence review provider stopped. Check the usage journal.');
    if (used.has(requestId)) throw new Error('Duplicate evidence review request ID.');
    if (used.size >= maxRequests) throw new Error('Evidence review request limit reached.');
    used.add(requestId);
    await persist({
      kind: 'RESERVED',
      requestId,
      model,
      requestBytes: Buffer.byteLength(body),
      maxOutputTokens,
      requestSha256: createHash('sha256').update(body).digest('hex'),
    });
    const start = performance.now();
    let payload, httpStatus;
    let reason = 'TRANSPORT';
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const response = await transport(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: {
          Authorization: 'Bearer ' + key,
          'Content-Type': 'application/json',
          'X-Client-Request-Id': requestId,
        },
        signal,
        body,
      });
      httpStatus = response.status;
      if (httpStatus >= 200 && httpStatus < 300) {
        reason = 'INVALID_RESPONSE';
        payload = await boundedJson(response);
        reason = 'INVALID_USAGE';
      } else {
        reason = 'HTTP';
        await response.body?.cancel();
      }
    } catch (error) {
      if (signal.aborted || error?.name === 'TimeoutError') reason = 'TIMEOUT';
    }
    const durationMs = Math.round(performance.now() - start);
    const counts = usageCounts(payload?.usage);
    if (!counts) {
      stopped = true;
      await persist({ kind: 'UNKNOWN', requestId, reason, httpStatus: httpStatus ?? null, durationMs });
      throw failure(reason,'DeepSeek usage unknown. Further evidence review requests stopped.');
    }
    await persist({ kind: 'REPORTED', requestId, httpStatus, durationMs, ...counts });
    const choice = payload.choices?.[0];
    if (
      typeof choice?.message?.content !== 'string' ||
      !choice.message.content.trim() ||
      choice.message.tool_calls?.length ||
      (choice.finish_reason && choice.finish_reason !== 'stop')
    )
      throw failure(choice?.finish_reason === 'length' ? 'TRUNCATED_REVIEW' : 'NO_COMPLETE_REVIEW',
        'DeepSeek did not return a complete text review. Reported usage was retained.');
    return choice.message.content;
  }

  return {
    async complete(messages, requestId) {
      if (typeof requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(requestId))
        throw new Error('Invalid evidence review request ID.');
      const body = requestBody(model, messages);
      // Settle each request before admitting the next, including when a caller schedules several together.
      const pending = queue.then(() => attempt(body, requestId));
      queue = pending.catch(() => {});
      return pending;
    },
  };
}
