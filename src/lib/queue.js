const PREFIX = 'q:';

export const hasQueue = (env) => !!env.INTENT_QUEUE;
export const queueKey = (chainId, intentHash) => `${PREFIX}${chainId}:${intentHash}`;

export async function enqueue(env, key, payload) {
  if (!hasQueue(env)) return false;
  await env.INTENT_QUEUE.put(key, JSON.stringify(payload), { expirationTtl: 86400 });
  return true;
}

export async function drain(env, limit = 32) {
  if (!hasQueue(env)) return [];
  const list = await env.INTENT_QUEUE.list({ prefix: PREFIX, limit });
  const out = [];
  for (const k of list.keys) {
    const raw = await env.INTENT_QUEUE.get(k.name);
    if (raw == null) continue;
    try {
      out.push({ key: k.name, value: JSON.parse(raw) });
    } catch {
      await env.INTENT_QUEUE.delete(k.name);
    }
  }
  return out;
}

export async function drop(env, key) {
  if (hasQueue(env)) await env.INTENT_QUEUE.delete(key);
}
