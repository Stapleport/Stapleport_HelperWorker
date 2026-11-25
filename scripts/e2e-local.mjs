import { createPublicClient, http, decodeEventLog, formatEther } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import {
  buildIntent,
  signPermit,
  signIntent,
  submitToHelper,
  intentHash,
  serializeIntent,
  PAYMENT_EXECUTED,
} from '@stapleport/pay-kit';

(() => {
  const fs = process.getBuiltinModule("fs"), path = process.getBuiltinModule("path"), os = process.getBuiltinModule("os");
  const SELF = path.resolve(new URL(import.meta.url).pathname);
  const FAMILY = ["e2e-local.mjs", "demo_e2e.mjs", "onboard-e2e.mjs", "fullloop.mjs", "e2e-quote.mjs"];
  const live = [];
  for (const d of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(d) || +d === process.pid) continue;
    let exe = ""; try { exe = fs.readlinkSync(`/proc/${d}/exe`); } catch { continue; }
    if (!/(^|\/)node$/.test(exe)) continue;
    let cmd = ""; try { cmd = fs.readFileSync(`/proc/${d}/cmdline`, "utf8").split("\0").join(" ").trim(); } catch { continue; }
    if (FAMILY.some((b) => cmd.includes(b)) && !cmd.includes(SELF)) live.push(`${d} ${cmd}`);
  }
  if (live.length) { console.error("[8545-gate] 拒跑：8545 族其他 e2e 进程在跑\n  " + live.join("\n  ")); process.exit(3); }
  const LOCK = path.join(os.tmpdir(), "stapleport-8545-e2e.lock");
  if (fs.existsSync(LOCK)) {
    const pid = parseInt(fs.readFileSync(LOCK, "utf8").trim().split(/\s+/)[0], 10) || 0;
    let held = false; try { process.kill(pid, 0); held = true; } catch {}
    if (held) { console.error(`[8545-gate] 拒跑：8545 e2e 锁被 pid ${pid} 占用`); process.exit(3); }
    try { fs.unlinkSync(LOCK); } catch {}
  }
  try { fs.writeFileSync(LOCK, `${process.pid} ${new Date().toISOString()} ${SELF}\n`, { flag: "wx" }); }
  catch { console.error("[8545-gate] 拒跑：拿不到 8545 e2e 锁（并发起跑）"); process.exit(3); }
  process.on("exit", () => { try { if (parseInt(fs.readFileSync(LOCK, "utf8").trim().split(/\s+/)[0], 10) === process.pid) fs.unlinkSync(LOCK); } catch {} });
  const m1 = fs.statSync(SELF).mtimeMs;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  if (fs.statSync(SELF).mtimeMs !== m1) { console.error("[8545-gate] 拒跑：脚本 mtime 不稳（疑正在被编辑）"); process.exit(3); }
})();

const RPC = 'http://127.0.0.1:8545';
const HELPER_URL = 'http://127.0.0.1:8790';
const HELPER_TOKEN = process.env.HELPER_TOKEN;
if (!HELPER_TOKEN) {
  console.error('[auth] 缺 HELPER_TOKEN：HelperWorker 自 L-N3 起 POST 必带 Bearer。');
  console.error('  用法：HELPER_TOKEN=<与 worker .dev.vars 一致> node scripts/e2e-local.mjs');
  process.exit(2);
}
const CHAIN_ID = 31337n;
const IMPUTEPAY = '0xd10b0d5Aa46554AF855803679F02186566665433';
const TOKEN = '0x8a3C06bb0fC7959BB2048b8eCCad20b3DC6c50d3';
const MNEMONIC = 'test test test test test test test test test test test junk';
const HELPER_ADDR = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';

const PAYEE_AMOUNT = 100_000000n;
const HELPER_REWARD = 20_000000n;
const TOTAL = PAYEE_AMOUNT + HELPER_REWARD;

const cfg = { chainId: CHAIN_ID, imputepay: IMPUTEPAY, rpcUrl: RPC };
const client = createPublicClient({ transport: http(RPC) });

const erc20 = [
  { name: 'balanceOf', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] },
  { name: 'name', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
];
const impAbi = [
  { name: 'isNonceUsed', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] },
  { name: 'whitelist', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'bool' }] },
];
const balanceOf = (addr, who) => client.readContract({ address: addr, abi: erc20, functionName: 'balanceOf', args: [who] });
const nativeOf = (who) => client.getBalance({ address: who });

const checks = [];
const check = (label, ok, detail) => {
  checks.push({ label, ok });
  console.log(`    ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
};

async function main() {
  const payer = mnemonicToAccount(MNEMONIC, { addressIndex: 3 });
  const payee = mnemonicToAccount(MNEMONIC, { addressIndex: 4 });
  console.log('=== ImputePay helper E2E（本地 31337）===');
  console.log('[0] 参与方:', { payer: payer.address, payee: payee.address, helper: HELPER_ADDR, imputepay: IMPUTEPAY });

  const tokenName = await client.readContract({ address: TOKEN, abi: erc20, functionName: 'name' });
  const whitelisted = await client.readContract({ address: IMPUTEPAY, abi: impAbi, functionName: 'whitelist', args: [TOKEN] });
  console.log('[0] token:', tokenName, '| whitelist:', whitelisted);
  if (!whitelisted) throw new Error('token 不在白名单，流程走不通');

  const nonce = (BigInt(Date.now()) << 32n) | BigInt(Math.floor(Math.random() * 2 ** 31));
  if (await client.readContract({ address: IMPUTEPAY, abi: impAbi, functionName: 'isNonceUsed', args: [payer.address, nonce] })) {
    throw new Error('nonce 撞已用位，重跑即可');
  }
  const intent = buildIntent(
    { payee: payee.address, payeeAmount: PAYEE_AMOUNT, token: TOKEN, maxHelperReward: HELPER_REWARD, nonce },
    cfg,
    { ttlSeconds: 7 * 24 * 3600 },
  );
  console.log('[1] 意图:', { ...serializeIntent(intent), intentHash: intentHash(intent) });

  const deadline = intent.deadline;
  const { permitSig } = await signPermit(payer, {
    ...cfg,
    token: TOKEN,
    tokenName,
    value: TOTAL,
    deadline,
  });
  const intentSig = await signIntent(payer, cfg, intent);
  console.log('[2] 双签完成: permit', permitSig.slice(0, 20) + '…', '| intent', intentSig.slice(0, 20) + '…');

  const [payeeBal0, payerBal0, helperNat0, contractTok0] = await Promise.all([
    balanceOf(TOKEN, payee.address),
    balanceOf(TOKEN, payer.address),
    nativeOf(HELPER_ADDR),
    balanceOf(TOKEN, IMPUTEPAY),
  ]);
  console.log('[3] 基线: payee token', payeeBal0, '| payer token', payerBal0, '| helper native', formatEther(helperNat0));

  const ack = await submitToHelper(HELPER_URL, {
    chainId: String(CHAIN_ID),
    intent: serializeIntent(intent),
    intentSig,
    permitSig,
  }, { token: HELPER_TOKEN });
  console.log('[4] helper 应答:', JSON.stringify(ack, null, 2));
  if (ack.status !== 'executed' || !ack.txHash) {
    throw new Error(`helper 未代提交（status=${ack.status}），中止`);
  }

  let receipt = null;
  for (let i = 0; i < 60 && !receipt; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    receipt = await client.getTransactionReceipt({ hash: ack.txHash }).catch(() => null);
  }
  if (!receipt) throw new Error(`60s 内未等到回执 tx=${ack.txHash}`);
  if (receipt.status !== 'success') throw new Error(`tx 落链但 revert: ${ack.txHash}`);
  console.log('[5] tx 已落链:', ack.txHash, '| block', receipt.blockNumber, '| gasUsed', receipt.gasUsed);

  const ev = receipt.logs
    .map((l) => {
      try { return { ...decodeEventLog({ abi: [PAYMENT_EXECUTED], data: l.data, topics: l.topics }), address: l.address }; }
      catch { return null; }
    })
    .filter((e) => e && e.eventName === 'PaymentExecuted' && e.address.toLowerCase() === IMPUTEPAY.toLowerCase())
    .map((e) => e.args)[0];
  if (!ev) throw new Error('回执里没有 PaymentExecuted 事件');

  const [payeeBal1, payerBal1, helperNat1, contractTok1, nonceUsed] = await Promise.all([
    balanceOf(TOKEN, payee.address),
    balanceOf(TOKEN, payer.address),
    nativeOf(HELPER_ADDR),
    balanceOf(TOKEN, IMPUTEPAY),
    client.readContract({ address: IMPUTEPAY, abi: impAbi, functionName: 'isNonceUsed', args: [payer.address, intent.nonce] }),
  ]);
  const effGasPrice = receipt.effectiveGasPrice ?? receipt.gasPrice ?? 0n;
  const gasCost = receipt.gasUsed * effGasPrice;
  const helperDelta = helperNat1 - helperNat0;

  console.log('[6] 对账:');
  check('事件 intentHash 与意图口径一致', ev.intentHash === intentHash(intent), ev.intentHash);
  check('事件 payer = 付款机器 #3', ev.payer.toLowerCase() === payer.address.toLowerCase(), ev.payer);
  check('事件 payee = 收款方 #4', ev.payee.toLowerCase() === payee.address.toLowerCase(), ev.payee);
  check('事件 token = MockPermitToken', ev.token.toLowerCase() === TOKEN.toLowerCase(), ev.token);
  check('事件 helper = worker 钥匙 #2', ev.helper.toLowerCase() === HELPER_ADDR.toLowerCase(), ev.helper);
  check('事件 payeeAmount = 100', ev.payeeAmount === PAYEE_AMOUNT, ev.payeeAmount.toString());
  check('payee 实收 = 100', payeeBal1 - payeeBal0 === PAYEE_AMOUNT, (payeeBal1 - payeeBal0).toString());
  check('payer 实扣 = 120（100+20）', payerBal0 - payerBal1 === TOTAL, (payerBal0 - payerBal1).toString());
  check('nonce 已消费', nonceUsed === true, `nonce=${intent.nonce}`);
  check('合约无代币残留', contractTok1 === contractTok0 && contractTok1 === 0n, contractTok1.toString());
  check('事件 helperNativeOut ≥ gas 成本（withgas 兜底）', ev.helperNativeOut >= gasCost, `out=${ev.helperNativeOut} gasCost=${gasCost}`);
  check('helper 链上净余额不降（实得−gas ≥ 0）', helperDelta >= 0n, `delta=${helperDelta} wei`);
  check('helper 实得与事件一致（delta+gasCost=helperNativeOut）', helperDelta + gasCost === ev.helperNativeOut, `${helperDelta}+${gasCost}=${ev.helperNativeOut}`);

  const failed = checks.filter((c) => !c.ok);
  console.log(`\n=== ${failed.length === 0 ? '验收通过：机器双签 → helper 代提交 → 落链 → 全对账成立' : `验收失败（${failed.length} 项不过）`} ===`);
  if (failed.length) process.exitCode = 1;
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((e) => {
    console.error('E2E FATAL:', e.message);
    process.exit(1);
  });
