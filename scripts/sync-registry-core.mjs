import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));

const TRIM = {
  Test_usdt: ['name', 'version', 'balanceOf', 'decimals', 'symbol', 'allowance', 'nonces'],
  SwapRouter: ['getAmountsOut', 'WETH'],
  IImputePay: [
    'execute',
    'executeBatch',
    'fee_bps',
    'whitelist',
    'isNonceUsed',
    'intentDigest',
    'DOMAIN_SEPARATOR',
    'INTENT_TYPEHASH',
    'pay_config',
  ],
};

const NAMES = ['pay_hub', 'IImputePay', 'Test_usdt', 'SwapRouter'];

const LOCAL_STEADY_CHAINS = [31338, 31339, 31340, 31341];
const CHAIN_DISPLAY_NAMES = {
  '31338': '外链主链31338',
  '31339': 'SP主链31339',
  '31340': '外链测试链31340',
  '31341': 'SP测试链31341',
};
const displayName = (chainId, fallback) => CHAIN_DISPLAY_NAMES[String(chainId)] ?? fallback;

export function allJsonPath() {
  return (
    process.env.HARDHAT_ALL_JSON ??
    join(here, '..', '..', '..', 'Stapleport_hardhat', 'deployments', 'all.json')
  );
}

export function syncRegistry({ quiet = false } = {}) {
  const all = JSON.parse(readFileSync(allJsonPath(), 'utf8'));
  const chains = Object.keys(all).filter((k) => /^\d+$/.test(k));
  if (!chains.length) throw new Error('all.json 里没有任何数字 chainId 的链');

  const out = { contracts: {}, chains: {} };
  for (const contract of NAMES) {
    const src = chains.map((c) => all[c]?.[contract]).find(Boolean);
    if (!src) throw new Error(`all.json 的任何链上都找不到 ${contract}`);
    const abi = TRIM[contract]
      ? src.abi.filter((i) => i.type !== 'function' || TRIM[contract].includes(i.name))
      : src.abi;
    out.contracts[contract] = { abi };
  }
  for (const chainId of chains) {
    if (!LOCAL_STEADY_CHAINS.map(String).includes(String(chainId))) {
      if (!quiet) console.warn(`跳过链 ${chainId}：不在 LOCAL_STEADY_CHAINS 白名单（本地链面收窄）`);
      continue;
    }
    const addresses = Object.fromEntries(
      NAMES.map((n) => [n, all[chainId]?.[n]?.address]).filter(([, a]) => a),
    );
    if (!addresses.pay_hub) {
      if (!quiet) console.warn(`跳过链 ${chainId}：没有 pay_hub 地址`);
      continue;
    }
    const net = Object.values(all[chainId]).find(
      (e) => e && typeof e === 'object' && e.network?.url,
    )?.network;
    if (!net) {
      if (!quiet) console.warn(`跳过链 ${chainId}：部署记录缺 network 元数据`);
      continue;
    }
    out.chains[chainId] = {
      meta: { name: displayName(chainId, net.name), rpc: net.url, explorer: net.explorer ?? null },
      ...addresses,
    };
  }

  const dest = join(here, '..', 'registry.json');
  writeFileSync(dest, JSON.stringify(out, null, 2) + '\n');
  if (!quiet) {
    console.log(`registry.json → ${dest}`);
    console.log(`chains: ${Object.keys(out.chains).join(', ')}`);
  }
  return dest;
}
