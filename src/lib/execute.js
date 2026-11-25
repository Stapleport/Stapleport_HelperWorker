import { createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import registry from '../../registry.json' with { type: 'json' };
import { evaluateProfit, minOutFromQuote, gasWithHeadroom } from './precheck.js';

const ABIS = {
  IImputePay: registry.contracts.IImputePay.abi,
  Router: registry.contracts.SwapRouter.abi,
};

export class SettleError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = 'SettleError';
    this.kind = kind;
  }
}

export const helperAccount = (pk) => privateKeyToAccount(pk);

const clients = (cfg, account) => {
  const transport = http(cfg.rpc);
  return {
    publicClient: createPublicClient({ transport }),
    walletClient: account
      ? createWalletClient({ account, transport })
      : null,
  };
};

async function swapRoute(publicClient, cfg) {
  const key = `stapleport-route-${cfg.idStr}`;
  const hit = globalThis[key];
  if (hit && Date.now() - hit.at < 300_000) return hit.v;
  const router = (
    await publicClient.readContract({
      address: cfg.imputepay,
      abi: ABIS.IImputePay,
      functionName: 'pay_config',
    })
  )[1];
  const wnative = await publicClient.readContract({
    address: router,
    abi: ABIS.Router,
    functionName: 'WETH',
  });
  const v = { router, wnative };
  globalThis[key] = { at: Date.now(), v };
  return v;
}

const feeCache = new Map();
async function feeBpsOf(publicClient, imputepay, chainKey) {
  const hit = feeCache.get(chainKey);
  if (hit && Date.now() - hit.at < 300_000) return hit.bps;
  let bps = 0n;
  try {
    bps = BigInt(
      await publicClient.readContract({
        address: imputepay,
        abi: [
          {
            name: 'fee_bps',
            type: 'function',
            stateMutability: 'view',
            inputs: [],
            outputs: [{ type: 'uint16' }],
          },
        ],
        functionName: 'fee_bps',
      }),
    );
  } catch {
    bps = 0n;
  }
  feeCache.set(chainKey, { at: Date.now(), bps });
  return bps;
}

export async function quoteNativeOut(publicClient, route, token, amountIn) {
  const amounts = await publicClient.readContract({
    address: route.router,
    abi: ABIS.Router,
    functionName: 'getAmountsOut',
    args: [amountIn, [token, route.wnative]],
  });
  return amounts[amounts.length - 1];
}

async function preflight(publicClient, cfg, { intent, payer }) {
  if (BigInt(intent.deadline) * 1000n <= BigInt(Date.now())) {
    throw new SettleError('expired', `意图已过 deadline（${intent.deadline}）`);
  }
  const ok = await publicClient.readContract({
    address: cfg.imputepay,
    abi: ABIS.IImputePay,
    functionName: 'whitelist',
    args: [intent.token],
  });
  if (!ok) throw new SettleError('whitelist', '代币不在合约白名单');
  const used = await publicClient.readContract({
    address: cfg.imputepay,
    abi: ABIS.IImputePay,
    functionName: 'isNonceUsed',
    args: [payer, intent.nonce],
  });
  if (used) throw new SettleError('nonce', '该 nonce 已被消费');
}

async function simulate(publicClient, cfg, account, functionName, args) {
  try {
    const { request } = await publicClient.simulateContract({
      address: cfg.imputepay,
      abi: ABIS.IImputePay,
      functionName,
      args,
      account: account.address,
    });
    return request;
  } catch (e) {
    throw new SettleError('simulate', `合约模拟失败：${e.message.slice(0, 200)}`);
  }
}

const gasVerdict = async (publicClient, request, route, token, totalReward, bufferX10) => {
  let gas;
  try {
    gas = await publicClient.estimateContractGas({ ...request });
  } catch (e) {
    throw new SettleError('simulate', `gas 预估失败：${e.message.slice(0, 200)}`);
  }
  const gasPrice = await publicClient.getGasPrice();
  const quote = await quoteNativeOut(publicClient, route, token, totalReward);
  return {
    gas,
    gasPrice,
    quote,
    verdict: evaluateProfit({ expectedNative: quote, gasUnits: gas, gasPrice, bufferX10 }),
  };
};

export async function settleSingle({
  cfg,
  account,
  payer,
  intent,
  intentSig,
  permitSig = '0x',
  minOutBps = 9500n,
  bufferX10 = 12n,
  dryRun = false,
}) {
  const { publicClient, walletClient } = clients(cfg, account);
  await preflight(publicClient, cfg, { intent, payer });
  const request = await simulate(publicClient, cfg, account, 'execute', [
    { intent, intentSig, permitSig, minNativeOut: 0n },
  ]);
  const route = await swapRoute(publicClient, cfg);
  const bps = await feeBpsOf(publicClient, cfg.imputepay, cfg.idStr ?? String(cfg.chainId));
  const netShare = (intent.maxHelperReward * (10000n - bps)) / 10000n;
  const { gas, gasPrice, quote, verdict } = await gasVerdict(
    publicClient,
    request,
    route,
    intent.token,
    netShare,
    bufferX10,
  );
  if (!verdict.ok) {
    throw new SettleError(
      'profit',
      `收益不足：奖励折算 ${verdict.expected} 低于门槛 ${verdict.threshold}（gas ${verdict.gasCost} × ${bufferX10}/10）`,
    );
  }
  const minNativeOut = minOutFromQuote(quote, minOutBps);
  if (dryRun) return { dryRun: true, gas, gasPrice, quote, minNativeOut, verdict };
  try {
    const txHash = await walletClient.writeContract({
      address: cfg.imputepay,
      abi: ABIS.IImputePay,
      functionName: 'execute',
      args: [{ intent, intentSig, permitSig, minNativeOut }],
      gas: gasWithHeadroom(gas),
      account,
    });
    return { txHash, gas, quote, minNativeOut, verdict };
  } catch (e) {
    throw new SettleError('send', `广播失败：${e.message.slice(0, 200)}`);
  }
}

export async function settleBatch({
  cfg,
  account,
  items,
  minOutBps = 9500n,
  bufferX10 = 12n,
  dryRun = false,
}) {
  if (!items?.length) throw new SettleError('shape', 'batch 至少 1 笔');
  const token = items[0].intent.token;
  if (items.some((it) => it.intent.token.toLowerCase() !== token.toLowerCase())) {
    throw new SettleError('shape', '批量内代币不一致');
  }
  const { publicClient, walletClient } = clients(cfg, account);
  for (const it of items) {
    await preflight(publicClient, cfg, { intent: it.intent, payer: it.payer });
  }
  const request = await simulate(
    publicClient,
    cfg,
    account,
    'executeBatch',
    [
      items.map((it) => ({
        intent: it.intent,
        intentSig: it.intentSig,
        permitSig: it.permitSig ?? '0x',
        minNativeOut: 0n,
      })),
    ],
  );
  const route = await swapRoute(publicClient, cfg);
  const bps = await feeBpsOf(publicClient, cfg.imputepay, cfg.idStr ?? String(cfg.chainId));
  const netShares = items.map((it) => (it.intent.maxHelperReward * (10000n - bps)) / 10000n);
  const totalNet = netShares.reduce((a, b) => a + b, 0n);
  const { gas, gasPrice, quote: totalQuote, verdict } = await gasVerdict(
    publicClient,
    request,
    route,
    token,
    totalNet,
    bufferX10,
  );
  if (!verdict.ok) {
    throw new SettleError(
      'profit',
      `批量收益不足：合计折算 ${verdict.expected} 低于门槛 ${verdict.threshold}（gas ${verdict.gasCost} × ${bufferX10}/10）`,
    );
  }
  const minNativeOuts = items.map((_, i) =>
    minOutFromQuote((totalQuote * netShares[i]) / totalNet, minOutBps),
  );
  if (dryRun) return { dryRun: true, gas, gasPrice, totalQuote, minNativeOuts, verdict };
  try {
    const txHash = await walletClient.writeContract({
      address: cfg.imputepay,
      abi: ABIS.IImputePay,
      functionName: 'executeBatch',
      args: [
        items.map((it, i) => ({
          intent: it.intent,
          intentSig: it.intentSig,
          permitSig: it.permitSig ?? '0x',
          minNativeOut: minNativeOuts[i],
        })),
      ],
      gas: gasWithHeadroom(gas),
      account,
    });
    return { txHash, gas, totalQuote, minNativeOuts, verdict };
  } catch (e) {
    throw new SettleError('send', `广播失败：${e.message.slice(0, 200)}`);
  }
}

export function groupByToken(items, maxBatch = 10) {
  const groups = new Map();
  for (const it of items) {
    const k = it.intent.token.toLowerCase();
    if (!groups.has(k)) groups.set(k, { token: it.intent.token, list: [] });
    groups.get(k).list.push(it);
  }
  const out = [];
  for (const { token, list } of groups.values()) {
    for (let i = 0; i < list.length; i += maxBatch) {
      out.push({ token, items: list.slice(i, i + maxBatch) });
    }
  }
  return out;
}
