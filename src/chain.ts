import { createPublicClient, createWalletClient, custom, defineChain, http, type Address, type Hex } from 'viem';
import {
  giwaSepoliaAutoRouteDeployment,
  giwaSepoliaSealed,
} from '@ammora-protocol/sdk';

export const RPC = 'https://sepolia-rpc.giwa.io';
export const EXPLORER = 'https://sepolia-explorer.giwa.io';
export const giwaSepolia = defineChain({
  id: 91342,
  name: 'GIWA Sepolia',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
  blockExplorers: { default: { name: 'GIWA Explorer', url: EXPLORER } },
  testnet: true,
});

// One deployment generation only: auto-route V4 (concentrated graduation).
export const dep = giwaSepoliaAutoRouteDeployment.contracts;
export const FACTORY = dep.launch.factory as Address;
export const REGISTRY = dep.launch.configRegistry as Address;
export const FEE_POLICY = dep.launch.feePolicy as Address;
export const WETH = dep.tokens.wrappedNative as Address;
// The SDK's reviewed fee-sharing (DFS) factory for GIWA Sepolia. The auto-route
// slot lists a different feeSharing factory that DFSFactoryClient refuses as
// unreviewed, so Rata uses the reviewed catalog entry and says so in the README.
export const DFS_FACTORY = giwaSepoliaSealed.contracts.feeSharing.factory as Address;
// Qualified concentrated template observed in the official guide. Config 6 is
// quarantined and never used.
export const TEMPLATE_CONFIG_ID = 50n; // enabled, concentrated, migrationBaseThreshold 0, 0.05 WETH threshold
export const ZERO = '0x0000000000000000000000000000000000000000' as Address;

// Public RPC discipline: no batching, bounded retries with delay, and callers
// cache only successful results.
export const publicClient = createPublicClient({
  chain: giwaSepolia,
  transport: http(RPC, { batch: false, retryCount: 3, retryDelay: 700, timeout: 30000 }),
});

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

declare global {
  interface Window { ethereum?: any }
}

export async function connectWallet(): Promise<{ account: Address; wallet: any }> {
  if (!window.ethereum) throw new Error('No browser wallet found. Install MetaMask or Rabby, then reload.');
  const accounts: string[] = await window.ethereum.request({ method: 'eth_requestAccounts' });
  if (!accounts?.length) throw new Error('Wallet returned no account.');
  try {
    await window.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x164ce' }] });
  } catch (e: any) {
    if (e?.code === 4902) {
      await window.ethereum.request({
        method: 'wallet_addEthereumChain',
        params: [{ chainId: '0x164ce', chainName: 'GIWA Sepolia', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: [RPC], blockExplorerUrls: [EXPLORER] }],
      });
    } else throw e;
  }
  const wallet = createWalletClient({ chain: giwaSepolia, transport: custom(window.ethereum) });
  return { account: accounts[0] as Address, wallet };
}

/** Simulate with eth_call from the signer, then send and wait for the receipt. */
export async function simulateAndSend(
  wallet: any,
  account: Address,
  tx: { to: Address; data: Hex; value?: bigint },
): Promise<{ hash: Hex; receipt: any }> {
  const value = tx.value ?? 0n;
  for (let attempt = 0; ; attempt++) { // simulate first; public RPC lag after approvals can revert stale reads
    try { await publicClient.call({ account, to: tx.to, data: tx.data, value }); break; }
    catch (e) { if (attempt >= 3) throw e; await sleep(2000); }
  }
  const hash: Hex = await wallet.sendTransaction({ account, chain: giwaSepolia, to: tx.to, data: tx.data, value });
  const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 120000 });
  if (receipt.status !== 'success') throw new Error(`Transaction reverted: ${hash}`);
  return { hash, receipt };
}

export const short = (a?: string) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '');
export const txUrl = (h: string) => `${EXPLORER}/tx/${h}`;
export const addrUrl = (a: string) => `${EXPLORER}/address/${a}`;
