// End-to-end testnet proof for Rata with dedicated burner wallets.
// Keys live in a mode-600 file OUTSIDE the repo and are never printed.
// Usage: node scripts/e2e.mjs [init|run]
import { readFileSync, writeFileSync, existsSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import {
  createPublicClient, createWalletClient, defineChain, http, erc20Abi,
  encodeFunctionData, decodeEventLog, formatEther, formatUnits, parseEther,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  AmmoraV4LaunchCurveClient, DFSClient, DFSFactoryClient,
  ammoraLaunchFactoryV4Abi, assertAmmoraV4Config,
  buildRegisterConfigAndCreateAmmoraV4Launch, feeVaultAbi,
  getAmmoraV4ConfigAtBlock, giwaSepoliaAutoRouteDeployment, giwaSepoliaSealed,
} from '@ammora-protocol/sdk';

process.on('unhandledRejection', (e) => { console.error('E2E_ERROR', e?.shortMessage || e?.message || e); process.exit(1); });
const KEY_FILE = process.env.RATA_BURNERS || `${homedir()}/workspace/ammora-build/rata-burners.json`;
const RPC = 'https://sepolia-rpc.giwa.io';
const chain = defineChain({ id: 91342, name: 'GIWA Sepolia', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { batch: false, retryCount: 3, retryDelay: 700, timeout: 30000 }) });
const dep = giwaSepoliaAutoRouteDeployment.contracts;
const FACTORY = dep.launch.factory, REGISTRY = dep.launch.configRegistry, FEE_POLICY = dep.launch.feePolicy;
const WETH = dep.tokens.wrappedNative;
const DFS_FACTORY = giwaSepoliaSealed.contracts.feeSharing.factory;
const ZERO = '0x0000000000000000000000000000000000000000';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const proof = { chainId: 91342, steps: [] };
const record = (step, data) => { proof.steps.push({ step, ...data }); console.log(step, JSON.stringify(data)); };

if (!existsSync(KEY_FILE)) {
  const keys = [generatePrivateKey(), generatePrivateKey(), generatePrivateKey()];
  writeFileSync(KEY_FILE, JSON.stringify({ keys }, null, 2), { mode: 0o600 });
  chmodSync(KEY_FILE, 0o600);
  console.log('burner key file created (mode 600, outside repo)');
}
const { keys } = JSON.parse(readFileSync(KEY_FILE, 'utf8'));
const accounts = keys.map((k) => privateKeyToAccount(k));
console.log('burners:', accounts.map((a) => a.address).join(' '));
if (process.argv[2] === 'init') process.exit(0);

const wallets = accounts.map((account) => createWalletClient({ account, chain, transport: http(RPC, { batch: false, retryCount: 3, retryDelay: 700, timeout: 30000 }) }));
async function send(i, tx) {
  const value = tx.value ?? 0n;
  for (let attempt = 0; ; attempt++) { // simulate first; RPC lag after approvals can revert stale reads
    try { await pub.call({ account: accounts[i].address, to: tx.to, data: tx.data, value }); break; }
    catch (e) { if (attempt >= 4) throw e; await sleep(2500); }
  }
  const hash = await wallets[i].sendTransaction({ to: tx.to, data: tx.data, value });
  const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 120000 });
  if (receipt.status !== 'success') throw new Error(`reverted ${hash}`);
  await sleep(400);
  return { hash, receipt };
}
async function approveExact(i, token, spender, amount) {
  const allowance = await pub.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [accounts[i].address, spender] });
  if (allowance >= amount) return null;
  const data = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] });
  return (await send(i, { to: token, data })).hash;
}

const [creator] = accounts;
for (let i = 0; i < 3; i++) {
  const bal = await pub.getBalance({ address: accounts[i].address });
  record('balance', { burner: i, address: accounts[i].address, eth: formatEther(bal) });
  if (bal === 0n) throw new Error(`burner ${i} unfunded`);
}

const RESUME = process.env.RATA_RESUME ? JSON.parse(process.env.RATA_RESUME) : null;
// 1. Split vault 50/30/20 for WETH fees, locked before the token exists.
let vault, token, curveAddr, configId;
if (RESUME) { ({ vault, token, curve: curveAddr, configId } = RESUME); configId = BigInt(configId); record('resume', RESUME); }
const salt = '0x' + Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
if (process.env.RATA_VAULT) { vault = process.env.RATA_VAULT; record('reuseSplitVault', { vault }); }
if (!RESUME && !process.env.RATA_VAULT) { const vaultPlan = await new DFSFactoryClient(pub, DFS_FACTORY).planCreateVault({
  owner: creator.address, token: WETH, base: ZERO,
  recipients: [
    { recipient: accounts[0].address, share: 50n },
    { recipient: accounts[1].address, share: 30n },
    { recipient: accounts[2].address, share: 20n },
  ],
  userSalt: salt,
});
if (!vaultPlan.ready) throw new Error('vault preflight: ' + vaultPlan.issues.join('; '));
const vaultTx = await send(0, vaultPlan.transaction);
vault = vaultPlan.predictedVault;
record('createSplitVault', { vault, weights: [50, 30, 20], hash: vaultTx.hash }); }
if (!RESUME) {

// 2. Own Config from qualified template 50 + launch token in one tx.
const head = await pub.getBlockNumber();
const tpl = await getAmmoraV4ConfigAtBlock(pub, REGISTRY, 50n, head);
if (!tpl.enabled || tpl.config.migrationMode !== 0 || tpl.config.migrationBaseThreshold !== 0n) throw new Error('template 50 readiness failed');
const config = { ...tpl.config, partnerRecipient: creator.address, leftoverReceiver: creator.address, liquidityDistribution: { ...tpl.config.liquidityDistribution, partner: creator.address } };
assertAmmoraV4Config(config, tpl.segments);
const built = buildRegisterConfigAndCreateAmmoraV4Launch(config, tpl.segments, {
  name: 'Rata Team', symbol: 'RATA', metadataURI: 'https://leira-ai.github.io/rata/',
  creatorMetadataURI: '', tokenDecimals: config.tokenDecimals, callback: ZERO, callbackData: '0x',
});
const launchTx = await send(0, { to: FACTORY, data: built.data, value: built.value });
const ev = ammoraLaunchFactoryV4Abi.find((x) => x.name === 'LaunchCreated');
let created = null;
for (const lg of launchTx.receipt.logs) {
  try { const d = decodeEventLog({ abi: [ev], data: lg.data, topics: lg.topics }); if (d.eventName === 'LaunchCreated') created = d.args; } catch { /* other logs */ }
}
if (!created) throw new Error('no LaunchCreated in receipt');
({ token, curve: curveAddr, configId } = created);
record('launch', { token, curve: curveAddr, configId: configId.toString(), hash: launchTx.hash });

// 3. Wrap, buy, sell on the curve (burner 0 as trader).
const wrapData = encodeFunctionData({ abi: [{ type: 'function', name: 'deposit', stateMutability: 'payable', inputs: [], outputs: [] }], functionName: 'deposit' });
const wrapTx = await send(0, { to: WETH, data: wrapData, value: parseEther('0.02') });
record('wrap', { eth: '0.02', hash: wrapTx.hash }); }

const curve = new AmmoraV4LaunchCurveClient(pub, curveAddr, { launchFactory: FACTORY, feePolicy: FEE_POLICY });
async function trade(baseForQuote, amountIn, label) {
  const plan = await curve.planSwapExactInput({
    includedAmountIn: amountIn, baseForQuote, allowPartialFill: false, slippageBps: 100,
    recipient: creator.address, deadline: BigInt(Math.floor(Date.now() / 1000) + 1800),
  });
  const approvalHash = await approveExact(0, plan.approvalRequirement.token, plan.approvalRequirement.spender, plan.approvalRequirement.amount);
  const tx = await send(0, plan.transaction);
  record(label, { amountIn: amountIn.toString(), quoteOut: plan.quote.amountOut.toString(), fee: plan.quote.fee.toString(), approvalHash, hash: tx.hash });
  return plan;
}
let sellAmount;
if (process.env.RATA_SKIP_BUY) {
  const bal = await pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [creator.address] });
  sellAmount = bal / 4n; record('skipBuyAlreadyDone', { tokenBalance: bal.toString(), sellAmount: sellAmount.toString() });
} else {
  const buyPlan = await trade(false, parseEther('0.01'), 'buy'); // below template graduation threshold 0.05 WETH
  sellAmount = buyPlan.quote.amountOut / 4n;
}
await trade(true, sellAmount, 'sell');

// 4. Claim Creator+Partner WETH fees from the FeeVault.
const state = await curve.getStateAtBlock(await pub.getBlockNumber());
const claimableWeth = await pub.readContract({ address: state.feeVault, abi: feeVaultAbi, functionName: 'claimable', args: [WETH, creator.address] });
const claimableToken = await pub.readContract({ address: state.feeVault, abi: feeVaultAbi, functionName: 'claimable', args: [token, creator.address] });
record('feeClaimable', { feeVault: state.feeVault, wethRaw: claimableWeth.toString(), weth: formatEther(claimableWeth), tokenRaw: claimableToken.toString() });
if (claimableWeth === 0n) throw new Error('no WETH fees claimable after trades');
const claimData = encodeFunctionData({ abi: feeVaultAbi, functionName: 'claimFor', args: [WETH, creator.address, creator.address] });
const claimTx = await send(0, { to: state.feeVault, data: claimData });
record('claimFees', { amountRaw: claimableWeth.toString(), hash: claimTx.hash });

// 5. One-click manual deposit of the claimed fees into the split vault.
const dfs = new DFSClient(pub, vault);
const fundPlan = await dfs.planCappedDirectFundingWithApproval(claimableWeth);
for (const req of fundPlan.approvalRequirements ?? []) {
  const h = await approveExact(0, req.token, req.spender, req.amount);
  if (h) record('vaultApproval', { amount: req.amount.toString(), hash: h });
}
const fundTx = await send(0, fundPlan.transaction);
record('depositVault', { amountRaw: claimableWeth.toString(), hash: fundTx.hash });

// 6. Each member claims their own locked share.
const vaultState = await dfs.getState();
record('vaultState', {
  totalFunded: vaultState.totalFunded.toString(),
  recipients: vaultState.recipients.map((r) => ({ index: r.index, recipient: r.recipient, share: r.share.toString(), claimable: r.claimable.toString() })),
});
for (let i = 0; i < 3; i++) {
  const preview = await dfs.getClaimPreview(i);
  const before = await pub.readContract({ address: WETH, abi: erc20Abi, functionName: 'balanceOf', args: [accounts[i].address] });
  const tx = await send(i, dfs.planClaim(i, accounts[i].address));
  const after = await pub.readContract({ address: WETH, abi: erc20Abi, functionName: 'balanceOf', args: [accounts[i].address] });
  record('memberClaim', { index: i, member: accounts[i].address, previewRaw: preview.grossAmount.toString(), receivedRaw: (after - before).toString(), hash: tx.hash });
}
const finalState = await dfs.getState();
record('vaultFinal', { totalFunded: finalState.totalFunded.toString(), totalClaimed: finalState.totalClaimed.toString(), liveLiability: finalState.liveLiability.toString() });
proof.token = token; proof.curve = curveAddr; proof.vault = vault; proof.configId = configId.toString();
proof.creator = creator.address;
writeFileSync(new URL('./proof.json', import.meta.url), JSON.stringify(proof, null, 2));
console.log('PROOF_WRITTEN scripts/proof.json');
