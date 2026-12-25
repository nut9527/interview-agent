// 公共目录与索引均由后端维护。本模块只负责只读查询。
const path = '/internal/public-rag/search';
const maxResponseBytes = 24 * 1024;

function validReference(value) {
  if (!value || Object.keys(value).length !== 3 || ![value.title, value.url, value.summary]
    .every(field => typeof field === 'string' && field.trim())) return false;
  if (/^\/knowledge\?reference=global-[0-9a-f]{64}$/.test(value.url)) return true;
  const url = new URL(value.url);
  return url.protocol === 'https:' && !url.username && !url.password;
}

async function readReferences(response, topK) {
  if (!response.ok || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel();
    throw new Error('Public search failed');
  }
  const parts = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxResponseBytes) throw new Error('Public search response too large');
    parts.push(chunk);
  }
  const { mode, references } = JSON.parse(Buffer.concat(parts).toString('utf8'));
  if (!['hybrid', 'bm25f'].includes(mode) || !Array.isArray(references) || references.length > topK
    || !references.every(validReference) || JSON.stringify(references).length > 6000) {
    throw new Error('Invalid public search response');
  }
  return { mode, references };
}

// 仅管理员可配置本机或 Compose 内网的固定公共接口。请求不带调用方凭据、账号或文档范围。
export function publicRagSearch(endpoint = process.env.PUBLIC_RAG_URL ?? 'http://127.0.0.1:18094' + path) {
  const url = new URL(endpoint);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]', 'backend'].includes(url.hostname)
    || !url.port || endpoint !== url.origin + path) {
    throw new Error('Invalid PUBLIC_RAG_URL');
  }
  return async (query, topK) => {
    const response = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query, topK }),
      redirect: 'error', signal: AbortSignal.timeout(2500),
    });
    return readReferences(response, topK);
  };
}
