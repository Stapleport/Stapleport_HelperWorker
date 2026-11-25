import { listChains, chainNames } from './config.js';
import { normalizeIntent, recoverPayer, intentHashOf, stringifyIntent } from './lib/verify.js';
import { settleSingle, settleBatch, groupByToken, SettleError, helperAccount } from './lib/execute.js';
import { safeEqual, parseBearer } from '@stapleport/worker-kit';
import * as queue from './lib/queue.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};
const json = (data, status = 200, extraHeaders = {}) =>
  new Response(JSON.stringify(data, (_, v) => (typeof v === 'bigint' ? v.toString() : v), null, 2) + '\n', {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...CORS, ...extraHeaders },
  });

const account = (env) => (env.HELPER_PRIVATE_KEY ? helperAccount(env.HELPER_PRIVATE_KEY) : null);

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_RATE_LIMIT_PER_MIN = 60;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_KEYS = 10_000;
const rlBuckets = new Map();
let warnedNoToken = false;

function warnIfTokenMissing(env) {
  if (!env.HELPER_TOKEN && !warnedNoToken) {
    warnedNoToken = true;
    console.warn('[config] HELPER_TOKEN 未配置：所有 POST 将 503 拒绝；请 `wrangler secret put HELPER_TOKEN` 后重新部署');
  }
}

function clientIp(request) {
  return (
    request.headers.get('cf-connecting-ip') ||
    (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() ||
    'unknown'
  );
}

function checkRateLimit(env, request) {
  const limit = Number(env.RATE_LIMIT_PER_MIN || DEFAULT_RATE_LIMIT_PER_MIN);
  const now = Date.now();
  if (rlBuckets.size > RATE_MAX_KEYS) {
    for (const [k, v] of rlBuckets) if (v.resetAt <= now) rlBuckets.delete(k);
    if (rlBuckets.size > RATE_MAX_KEYS) {
      let n = 0;
      for (const k of rlBuckets.keys()) {
        rlBuckets.delete(k);
        if (++n >= RATE_MAX_KEYS / 2) break;
      }
    }
  }
  const ip = clientIp(request);
  let b = rlBuckets.get(ip);
  if (!b || b.resetAt <= now) {
    b = { count: 0, resetAt: now + RATE_WINDOW_MS };
    rlBuckets.set(ip, b);
  }
  b.count++;
  if (b.count > limit) {
    const retryAfter = Math.max(1, Math.ceil((b.resetAt - now) / 1000));
    return json({ error: 'rate_limited', message: `请求过于频繁（上限 ${limit}/分钟）` }, 429, {
      'retry-after': String(retryAfter),
    });
  }
  return null;
}

function checkAuth(env, request) {
  return safeEqual(parseBearer(request) ?? '', env.HELPER_TOKEN);
}

const opts = (env) => ({
  minOutBps: BigInt(env.MIN_OUT_BPS || 9500),
  bufferX10: BigInt(env.GAS_BUFFER_X10 || 12),
  dryRun: (env.DRY_RUN || 'false') === 'true',
});

const pickChain = (env, chainId) => {
  const cfg = listChains(env).find((c) => c.idStr === String(chainId));
  if (!cfg) throw new SettleError('shape', `未配置链 ${chainId}（已配置：${chainNames(listChains(env))}）`);
  return cfg;
};

async function handleSingle(env, body) {
  const acc = account(env);
  if (!acc) return json({ error: 'helper_not_configured', message: '本 Worker 未配置 HELPER_PRIVATE_KEY' }, 503);
  const cfg = pickChain(env, body.chainId);
  const norm = normalizeIntent(body.intent, { chainId: cfg.chainId });
  if (norm.error) throw new SettleError('shape', norm.error);
  const intent = norm.intent;
  let payer;
  try {
    payer = await recoverPayer(cfg, intent, body.intentSig);
  } catch {
    throw new SettleError('verify', '意图签名验证失败');
  }
  const h = intentHashOf(cfg, intent);
  try {
    const r = await settleSingle({
      cfg,
      account: acc,
      payer,
      intent,
      intentSig: body.intentSig,
      permitSig: body.permitSig || '0x',
      ...opts(env),
    });
    return json({ status: r.dryRun ? 'dry-run' : 'executed', intentHash: h, payer, ...r });
  } catch (e) {
    if (e.kind === 'profit' && (await queue.enqueue(env, queue.queueKey(cfg.idStr, h), {
      type: 'single',
      chainId: cfg.idStr,
      intent: stringifyIntent(intent),
      intentSig: body.intentSig,
      permitSig: body.permitSig || '0x',
      payer,
      intentHash: h,
      attempts: 0,
      queuedAt: Date.now(),
    }))) {
      return json({ status: 'queued', intentHash: h, reason: e.message }, 202);
    }
    throw e;
  }
}

async function handleBatch(env, body) {
  const acc = account(env);
  if (!acc) return json({ error: 'helper_not_configured', message: '本 Worker 未配置 HELPER_PRIVATE_KEY' }, 503);
  const cfg = pickChain(env, body.chainId);
  const rawItems = body.items;
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new SettleError('shape', 'items 必须是非空数组');
  }
  const o = opts(env);
  const items = [];
  for (let i = 0; i < rawItems.length; i++) {
    const it = rawItems[i] || {};
    const norm = normalizeIntent(it.intent, { chainId: cfg.chainId });
    if (norm.error) throw new SettleError('shape', `items[${i}] ${norm.error}`);
    let payer;
    try {
      payer = await recoverPayer(cfg, norm.intent, it.intentSig);
    } catch {
      throw new SettleError('verify', `items[${i}] 意图签名验证失败`);
    }
    items.push({
      intent: norm.intent,
      intentSig: it.intentSig,
      permitSig: it.permitSig || '0x',
      payer,
    });
  }
  const hashes = items.map((it) => intentHashOf(cfg, it.intent));
  try {
    const r = await settleBatch({ cfg, account: acc, items, ...o });
    return json({ status: r.dryRun ? 'dry-run' : 'executed', intentHashes: hashes, ...r });
  } catch (e) {
    if (e.kind === 'profit') {
      const ok = await Promise.all(
        groupByToken(items, Number(env.MAX_BATCH || 10)).map(async (g) =>
          queue.enqueue(env, queue.queueKey(cfg.idStr, intentHashOf(cfg, g.items[0].intent)), {
            type: 'batch',
            chainId: cfg.idStr,
            items: g.items.map((it) => ({
              intent: stringifyIntent(it.intent),
              intentSig: it.intentSig,
              permitSig: it.permitSig,
              payer: it.payer,
            })),
            intentHashes: g.items.map((it) => intentHashOf(cfg, it.intent)),
            attempts: 0,
            queuedAt: Date.now(),
          }),
        ),
      );
      if (ok.some(Boolean)) return json({ status: 'queued', intentHashes: hashes, reason: e.message }, 202);
    }
    throw e;
  }
}

async function drainQueue(env) {
  if (!queue.hasQueue(env)) return;
  const acc = account(env);
  if (!acc) return;
  const o = opts(env);
  const entries = await queue.drain(env, 32);
  const results = [];
  for (const { key, value } of entries) {
    const cfg = listChains(env).find((c) => c.idStr === String(value.chainId));
    if (!cfg) {
      await queue.drop(env, key);
      results.push({ key, status: 'dropped', reason: `链 ${value.chainId} 已不在配置里` });
      continue;
    }
    const norm = (raw) => {
      const n = normalizeIntent(raw);
      return n.intent ?? null;
    };
    try {
      if (value.type === 'batch') {
        const items = value.items
          .map((it) => ({ ...it, intent: norm(it.intent) }))
          .filter((it) => it.intent);
        if (!items.length) throw new SettleError('shape', '队列条目无法解析');
        await settleBatch({ cfg, account: acc, items, ...o });
      } else {
        const intent = norm(value.intent);
        if (!intent) throw new SettleError('shape', '队列条目无法解析');
        await settleSingle({
          cfg,
          account: acc,
          payer: value.payer,
          intent,
          intentSig: value.intentSig,
          permitSig: value.permitSig || '0x',
          ...o,
        });
      }
      await queue.drop(env, key);
      results.push({ key, status: 'executed' });
    } catch (e) {
      const maxAttempts = Number(env.QUEUE_MAX_ATTEMPTS || 5);
      if (e.kind === 'profit' && (value.attempts ?? 0) < maxAttempts) {
        await queue.enqueue(env, key, { ...value, attempts: (value.attempts ?? 0) + 1 });
        results.push({ key, status: 'requeued', attempts: (value.attempts ?? 0) + 1 });
      } else {
        await queue.drop(env, key);
        results.push({ key, status: 'dropped', reason: e.message });
      }
    }
  }
  if (results.length) console.log('[queue]', JSON.stringify(results));
}

let lastRun = null;

export async function runTick(env) {
  await drainQueue(env);
  lastRun = { at: Date.now(), executed: true };
  return lastRun;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/internal/tick') {
      const expected = env.INTERNAL_TICK_TOKEN ?? '';
      if (!expected || request.headers.get('x-internal-token') !== expected) {
        return json({ error: 'unauthorized' }, 401);
      }
      if (request.method === 'GET') return json({ ok: true, last_run: lastRun });
      if (request.method !== 'POST') return json({ error: 'not found' }, 404);
      const summary = await runTick(env).catch((e) => {
        console.error('[helper] tick 异常', e);
        return { executed: false, error: 'tick_failed' };
      });
      return json({ ok: true, ...summary });
    }

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    if (url.pathname === '/healthz' && request.method === 'GET') {
      const acc = account(env);
      return json({
        ok: true,
        helper: acc?.address ?? null,
        dryRun: (env.DRY_RUN || 'false') === 'true',
        chains: listChains(env).map((c) => ({ chainId: c.idStr, name: c.meta.name, imputepay: c.imputepay })),
      });
    }

    if (request.method !== 'POST') {
      return json({ error: 'not found', endpoints: ['GET /healthz', 'POST /intents', 'POST /intents/batch'] }, 404);
    }
    if (!env.HELPER_TOKEN) {
      warnIfTokenMissing(env);
      return json({ error: 'helper_token_required', message: 'HELPER_TOKEN 未配置：服务拒绝收单' }, 503);
    }
    if (!checkAuth(env, request)) return json({ error: 'unauthorized' }, 401);
    const limited = checkRateLimit(env, request);
    if (limited) return limited;

    const maxBody = Number(env.MAX_BODY_BYTES || DEFAULT_MAX_BODY_BYTES);
    if (Number(request.headers.get('content-length') || 0) > maxBody) {
      return json({ error: 'payload_too_large', message: `请求体超过 ${maxBody} 字节上限` }, 413);
    }
    let text;
    try {
      text = await request.text();
    } catch {
      return json({ error: 'shape', message: '读取请求体失败' }, 400);
    }
    if (new TextEncoder().encode(text).byteLength > maxBody) {
      return json({ error: 'payload_too_large', message: `请求体超过 ${maxBody} 字节上限` }, 413);
    }
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      return json({ error: 'shape', message: '请求体不是合法 JSON' }, 400);
    }
    try {
      if (url.pathname === '/intents') return await handleSingle(env, body);
      if (url.pathname === '/intents/batch') return await handleBatch(env, body);
      return json({ error: 'not found' }, 404);
    } catch (e) {
      const statusMap = {
        shape: 400,
        verify: 422,
        expired: 422,
        nonce: 409,
        whitelist: 422,
        simulate: 422,
        profit: 422,
        send: 502,
      };
      if (e instanceof SettleError) return json({ error: e.kind, message: e.message }, statusMap[e.kind] ?? 500);
      return json({ error: 'internal', message: e.message.slice(0, 300) }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runTick(env).catch((e) => console.error('[helper] tick 异常', e)));
  },
};
