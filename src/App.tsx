import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  erc20Abi, formatEther, formatUnits, isAddress, parseEther, parseUnits,
  encodeFunctionData, type Address, type Hex,
} from 'viem';
import {
  AmmoraV4LaunchCurveClient, DFSClient, DFSFactoryClient,
  ammoraLaunchFactoryV4Abi, assertAmmoraV4Config,
  buildRegisterConfigAndCreateAmmoraV4Launch, feeVaultAbi,
  getAmmoraV4ConfigAtBlock,
} from '@ammora-protocol/sdk';
import {
  DFS_FACTORY, FACTORY, FEE_POLICY, REGISTRY, TEMPLATE_CONFIG_ID, WETH, ZERO,
  addrUrl, connectWallet, publicClient, short, simulateAndSend, sleep, txUrl,
} from './chain';

type Launch = { token: Address; curve: Address; configId: string; creator: Address; block: string; name?: string; symbol?: string; decimals?: number };
type Member = { address: string; weight: string };
type LogLine = { text: string; hash?: string; ok?: boolean };

const DEMO = {
  // Filled from the verified end-to-end testnet run (see README). Empty until then.
  token: '0x018a6460c46D54E1bc6438FDB4B43d65871f27F5', curve: '0xba13050bF58aAe012598C2A22cDe95bf0e758abd', vault: '0x1927814A2B326F706995214005639cf60546425B', configId: '185',
};

function load<T>(k: string, d: T): T { try { const v = localStorage.getItem('rata:' + k); return v ? JSON.parse(v) : d; } catch { return d; } }
function save(k: string, v: unknown) { try { localStorage.setItem('rata:' + k, JSON.stringify(v)); } catch { /* cache only */ } }

export default function App() {
  const [account, setAccount] = useState<Address | ''>('');
  const walletRef = useRef<any>(null);
  const [block, setBlock] = useState('');
  const [launches, setLaunches] = useState<Launch[]>(() => load('launches', []));
  const [discovering, setDiscovering] = useState(false);
  const [selected, setSelected] = useState<Launch | null>(null);
  const [log, setLog] = useState<LogLine[]>([]);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  const [members, setMembers] = useState<Member[]>(() => load('members', [{ address: '', weight: '50' }, { address: '', weight: '30' }, { address: '', weight: '20' }]));
  const [tokenName, setTokenName] = useState('Team Token');
  const [tokenSymbol, setTokenSymbol] = useState('TEAM');
  const [vault, setVault] = useState<string>(() => load('vault', DEMO.vault));
  const [myLaunch, setMyLaunch] = useState<Launch | null>(() => load('myLaunch', { token: DEMO.token as Address, curve: DEMO.curve as Address, configId: DEMO.configId, creator: '0x21697fa4f96632448687Efc5c3b304e2adCD2B5D' as Address, block: '43594566', name: 'Rata Team', symbol: 'RATA', decimals: 9 }));

  const [curveState, setCurveState] = useState<any>(null);
  const [progressBps, setProgressBps] = useState<number | null>(null);
  const [side, setSide] = useState<'buy' | 'sell'>('buy');
  const [amount, setAmount] = useState('0.005');
  const [quote, setQuote] = useState<any>(null);
  const [balances, setBalances] = useState<{ eth: string; weth: string; token: string }>({ eth: '', weth: '', token: '' });
  const [claimable, setClaimable] = useState<{ weth: bigint; token: bigint } | null>(null);
  const [vaultState, setVaultState] = useState<any>(null);
  const [depositAmount, setDepositAmount] = useState('');

  const say = (text: string, hash?: string, ok = true) => setLog((l) => [{ text, hash, ok }, ...l].slice(0, 30));
  const fail = (e: any) => { const m = e?.shortMessage || e?.message || String(e); setError(m); say(m, undefined, false); };
  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label); setError('');
    try { await fn(); } catch (e) { fail(e); } finally { setBusy(''); }
  };
  const needWallet = () => { if (!account || !walletRef.current) throw new Error('Connect your wallet first.'); };

  const totalWeight = useMemo(() => members.reduce((s, m) => s + (Number(m.weight) || 0), 0), [members]);

  const discover = useCallback(async () => {
    setDiscovering(true);
    try {
      const head = await publicClient.getBlockNumber();
      setBlock(head.toString());
      const ev: any = (ammoraLaunchFactoryV4Abi as unknown as any[]).find((x) => x.name === 'LaunchCreated');
      let found: Launch[] = [];
      // Factory events in 10,000-block chunks: larger spans are rejected by the public RPC.
      for (let i = 0; i < 6; i++) {
        const to = head - BigInt(i) * 10000n;
        const part: any[] = await publicClient.getLogs({ address: FACTORY, event: ev, fromBlock: to - 9999n, toBlock: to });
        found = part.map((l) => ({ token: l.args.token, curve: l.args.curve, configId: l.args.configId.toString(), creator: l.args.creator, block: l.blockNumber.toString() })).concat(found);
        if (found.length >= 24) break;
        await sleep(300);
      }
      found = found.slice(-24).reverse();
      // Token metadata for the newest few, sequentially to respect the RPC.
      for (const l of found.slice(0, 12)) {
        try {
          l.name = await publicClient.readContract({ address: l.token, abi: erc20Abi, functionName: 'name' });
          l.symbol = await publicClient.readContract({ address: l.token, abi: erc20Abi, functionName: 'symbol' });
          l.decimals = await publicClient.readContract({ address: l.token, abi: erc20Abi, functionName: 'decimals' });
        } catch { /* keep address-only row */ }
        await sleep(150);
      }
      if (found.length) { setLaunches(found); save('launches', found); }
    } catch (e) { fail(e); } finally { setDiscovering(false); }
  }, []);

  useEffect(() => { discover(); }, [discover]);
  useEffect(() => { if (myLaunch && !selected) setSelected(myLaunch); }, [myLaunch, selected]);

  const refreshCurve = useCallback(async (l: Launch) => {
    const head = await publicClient.getBlockNumber();
    setBlock(head.toString());
    const curve = new AmmoraV4LaunchCurveClient(publicClient as any, l.curve, { launchFactory: FACTORY, feePolicy: FEE_POLICY });
    const st: any = await curve.getStateAtBlock(head);
    setCurveState(st);
    try { setProgressBps((await curve.getMigrationProgressAtBlock(head)).progressBps); } catch { setProgressBps(null); }
    if (account) {
      const [eth, weth, tok] = await Promise.all([
        publicClient.getBalance({ address: account }),
        publicClient.readContract({ address: WETH, abi: erc20Abi, functionName: 'balanceOf', args: [account] }),
        publicClient.readContract({ address: l.token, abi: erc20Abi, functionName: 'balanceOf', args: [account] }),
      ]);
      setBalances({ eth: formatEther(eth), weth: formatEther(weth), token: formatUnits(tok, l.decimals ?? 9) });
      const [cw, ct] = await Promise.all([
        publicClient.readContract({ address: st.feeVault, abi: feeVaultAbi as any, functionName: 'claimable', args: [WETH, account] }),
        publicClient.readContract({ address: st.feeVault, abi: feeVaultAbi as any, functionName: 'claimable', args: [l.token, account] }),
      ]);
      setClaimable({ weth: cw as bigint, token: ct as bigint });
    }
    return { head, st };
  }, [account]);

  useEffect(() => { if (selected) refreshCurve(selected).catch(fail); setQuote(null); }, [selected, account]); // eslint-disable-line

  const refreshVault = useCallback(async (v: string) => {
    if (!isAddress(v)) return;
    const st = await new DFSClient(publicClient as any, v as Address).getState();
    setVaultState(st);
  }, []);
  useEffect(() => { if (vault) refreshVault(vault).catch(() => {}); }, [vault, refreshVault]);

  const connect = () => run('Connecting wallet', async () => {
    const { account: a, wallet } = await connectWallet();
    walletRef.current = wallet; setAccount(a);
    setMembers((ms) => { const next = ms.map((m, i) => (i === 0 && !m.address ? { ...m, address: a } : m)); save('members', next); return next; });
    say(`Wallet connected: ${a}`);
  });

  const createVault = () => run('Creating split vault', async () => {
    needWallet();
    const recips = members.filter((m) => m.address.trim());
    if (recips.length < 2 || recips.length > 5) throw new Error('A team needs 2 to 5 members.');
    for (const m of recips) {
      if (!isAddress(m.address.trim())) throw new Error(`Not a valid address: ${m.address}`);
      if (!(Number(m.weight) > 0)) throw new Error('Every weight must be a positive number.');
    }
    if (new Set(recips.map((m) => m.address.toLowerCase())).size !== recips.length) throw new Error('Member addresses must be distinct.');
    const salt = ('0x' + Array.from(crypto.getRandomValues(new Uint8Array(32))).map((b) => b.toString(16).padStart(2, '0')).join('')) as Hex;
    const plan = await new DFSFactoryClient(publicClient as any, DFS_FACTORY).planCreateVault({
      owner: account as Address, token: WETH, base: ZERO,
      recipients: recips.map((m) => ({ recipient: m.address.trim() as Address, share: BigInt(Math.round(Number(m.weight))) })),
      userSalt: salt,
    });
    if (!plan.ready) throw new Error('Vault preflight not ready: ' + plan.issues.join('; '));
    if (plan.existingVault !== ZERO) { setVault(plan.existingVault); save('vault', plan.existingVault); say(`This exact split already exists as vault ${plan.existingVault}`); return; }
    say(`Split preview ready. Predicted vault ${plan.predictedVault}. Simulating, then your wallet signs.`);
    const { hash } = await simulateAndSend(walletRef.current, account as Address, plan.transaction);
    setVault(plan.predictedVault); save('vault', plan.predictedVault); save('members', members);
    say(`Split vault created and weights locked: ${plan.predictedVault}`, hash);
    await refreshVault(plan.predictedVault);
  });

  const launchToken = () => run('Registering Config and launching token', async () => {
    needWallet();
    if (!tokenName.trim() || !tokenSymbol.trim()) throw new Error('Give the token a name and symbol.');
    const head = await publicClient.getBlockNumber();
    const tpl: any = await getAmmoraV4ConfigAtBlock(publicClient as any, REGISTRY, TEMPLATE_CONFIG_ID, head);
    if (!tpl.enabled || tpl.config.migrationMode !== 0 || tpl.config.migrationBaseThreshold !== 0n) {
      throw new Error('Template Config 50 no longer passes the graduation readiness checks. Launch stopped.');
    }
    // Your own immutable Config, derived from the qualified template. Creator and
    // Partner fees both accrue to the launching wallet, which then deposits them
    // into the team split vault in one click. That deposit is manual, not automatic.
    const config = {
      ...tpl.config,
      partnerRecipient: account as Address,
      leftoverReceiver: account as Address,
      liquidityDistribution: { ...tpl.config.liquidityDistribution, partner: account as Address },
    };
    assertAmmoraV4Config(config, tpl.segments);
    const built = buildRegisterConfigAndCreateAmmoraV4Launch(config, tpl.segments, {
      name: tokenName.trim(), symbol: tokenSymbol.trim().toUpperCase(),
      metadataURI: 'https://leira-ai.github.io/rata/', creatorMetadataURI: '',
      tokenDecimals: config.tokenDecimals, callback: ZERO, callbackData: '0x',
    });
    say('Config and launch calldata built by Ammora SDK 0.4.2. Simulating, then your wallet signs.');
    const { hash, receipt } = await simulateAndSend(walletRef.current, account as Address, { to: FACTORY, data: built.data, value: built.value });
    const ev: any = (ammoraLaunchFactoryV4Abi as unknown as any[]).find((x) => x.name === 'LaunchCreated');
    const { decodeEventLog } = await import('viem');
    let created: Launch | null = null;
    for (const lg of receipt.logs) {
      try {
        const d: any = decodeEventLog({ abi: [ev], data: lg.data, topics: lg.topics });
        if (d.eventName === 'LaunchCreated') created = { token: d.args.token, curve: d.args.curve, configId: d.args.configId.toString(), creator: d.args.creator, block: receipt.blockNumber.toString(), name: tokenName.trim(), symbol: tokenSymbol.trim().toUpperCase(), decimals: config.tokenDecimals };
      } catch { /* other logs */ }
    }
    if (!created) throw new Error('Launch receipt had no LaunchCreated event. Check the explorer link.');
    setMyLaunch(created); save('myLaunch', created); setSelected(created);
    say(`Token ${created.symbol} launched on curve ${created.curve} with Config ${created.configId}`, hash);
  });

  const getQuote = () => run('Quoting at a fresh block', async () => {
    if (!selected) throw new Error('Pick a launch first.');
    const head = await publicClient.getBlockNumber();
    const curve = new AmmoraV4LaunchCurveClient(publicClient as any, selected.curve, { launchFactory: FACTORY, feePolicy: FEE_POLICY });
    const amountIn = side === 'buy' ? parseEther(amount || '0') : parseUnits(amount || '0', selected.decimals ?? 9);
    if (amountIn <= 0n) throw new Error('Enter an amount above zero.');
    const q = await curve.quoteExactInputAtBlock(amountIn, side === 'sell', head);
    setQuote({ ...q, amountIn, side, block: head.toString() });
    setBlock(head.toString());
  });

  const trade = () => run(side === 'buy' ? 'Buying on the curve' : 'Selling on the curve', async () => {
    needWallet();
    if (!selected) throw new Error('Pick a launch first.');
    const curve = new AmmoraV4LaunchCurveClient(publicClient as any, selected.curve, { launchFactory: FACTORY, feePolicy: FEE_POLICY });
    const amountIn = side === 'buy' ? parseEther(amount || '0') : parseUnits(amount || '0', selected.decimals ?? 9);
    if (amountIn <= 0n) throw new Error('Enter an amount above zero.');
    // Fresh plan right before signing; approval is exactly what the planner asks for.
    const plan = await curve.planSwapExactInput({
      includedAmountIn: amountIn, baseForQuote: side === 'sell', allowPartialFill: false,
      slippageBps: 100, recipient: account as Address,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 1800),
    });
    const req = plan.approvalRequirement;
    const allowance = await publicClient.readContract({ address: req.token, abi: erc20Abi, functionName: 'allowance', args: [account as Address, req.spender] });
    if (allowance < req.amount) {
      say(`Approving exactly ${req.amount.toString()} raw units to curve ${short(req.spender)}`);
      const data = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [req.spender, req.amount] });
      const a = await simulateAndSend(walletRef.current, account as Address, { to: req.token, data });
      say('Exact approval confirmed', a.hash);
    }
    say(`Swap simulated. Minimum out ${plan.quote.minimumAmountOut.toString()} raw units.`);
    const { hash } = await simulateAndSend(walletRef.current, account as Address, plan.transaction);
    say(`${side === 'buy' ? 'Buy' : 'Sell'} confirmed on curve ${short(selected.curve)}`, hash);
    await refreshCurve(selected);
  });

  const wrap = () => run('Wrapping ETH to WETH', async () => {
    needWallet();
    const value = parseEther(amount || '0');
    if (value <= 0n) throw new Error('Enter the ETH amount to wrap in the amount box.');
    const data = encodeFunctionData({ abi: [{ type: 'function', name: 'deposit', stateMutability: 'payable', inputs: [], outputs: [] }] as any, functionName: 'deposit' });
    const { hash } = await simulateAndSend(walletRef.current, account as Address, { to: WETH, data, value });
    say(`Wrapped ${amount} ETH into WETH`, hash);
    if (selected) await refreshCurve(selected);
  });

  const claimFees = (asset: 'weth' | 'token') => run('Claiming trading fees', async () => {
    needWallet();
    if (!selected || !curveState) throw new Error('Pick a launch and load its curve first.');
    const feeToken = asset === 'weth' ? WETH : selected.token;
    const due = asset === 'weth' ? claimable?.weth : claimable?.token;
    if (!due || due === 0n) throw new Error('Nothing claimable for this wallet in that asset yet. Trade first, then claim.');
    const data = encodeFunctionData({ abi: feeVaultAbi as any, functionName: 'claimFor', args: [feeToken, account as Address, account as Address] });
    const { hash } = await simulateAndSend(walletRef.current, account as Address, { to: curveState.feeVault, data });
    say(`Claimed ${due.toString()} raw units of ${asset === 'weth' ? 'WETH' : selected.symbol} fees`, hash);
    if (asset === 'weth') setDepositAmount(formatEther(due));
    await refreshCurve(selected);
  });

  const depositToVault = () => run('Depositing fees into the split vault', async () => {
    needWallet();
    if (!isAddress(vault)) throw new Error('Create the split vault first (step 1), or paste its address.');
    const value = parseEther(depositAmount || '0');
    if (value <= 0n) throw new Error('Enter the WETH amount to deposit. One click, by you: this step is manual by design.');
    const dfs = new DFSClient(publicClient as any, vault as Address);
    const plan: any = await dfs.planCappedDirectFundingWithApproval(value);
    for (const req of plan.approvalRequirements ?? []) {
      const allowance = await publicClient.readContract({ address: req.token, abi: erc20Abi, functionName: 'allowance', args: [account as Address, req.spender] });
      if (allowance < req.amount) {
        const data = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [req.spender, req.amount] });
        const a = await simulateAndSend(walletRef.current, account as Address, { to: req.token, data });
        say('Exact vault approval confirmed', a.hash);
      }
    }
    const { hash } = await simulateAndSend(walletRef.current, account as Address, plan.transaction);
    say(`Deposited ${depositAmount} WETH into the split vault. Members can now claim their locked shares.`, hash);
    await refreshVault(vault);
  });

  const claimShare = (index: number) => run('Claiming member share', async () => {
    needWallet();
    if (!isAddress(vault)) throw new Error('No split vault selected.');
    const dfs = new DFSClient(publicClient as any, vault as Address);
    const preview = await dfs.getClaimPreview(index);
    if (preview.grossAmount === 0n) throw new Error('Nothing claimable for this member index yet.');
    const tx = dfs.planClaim(index, account as Address);
    const { hash } = await simulateAndSend(walletRef.current, account as Address, tx);
    say(`Member ${index} claimed ${preview.grossAmount.toString()} raw WETH units`, hash);
    await refreshVault(vault);
  });

  const statusName = ['Uninitialized', 'Active', 'Ready to migrate', 'Migrated'];

  return (
    <div className="page">
      <header className="top">
        <div className="brand"><span className="pie" /> Rata</div>
        <div className="topmeta">
          <span>GIWA Sepolia · chain 91342{block ? ` · block ${Number(block).toLocaleString('en-US')}` : ''}</span>
          <button className="btn ghost" onClick={connect} disabled={!!busy}>{account ? short(account) : 'Connect wallet'}</button>
        </div>
      </header>

      <section className="hero">
        <p className="kicker">Launchpad for team tokens · Ammora SDK 0.4.2</p>
        <h1>Lock the split before the token exists.</h1>
        <p className="lede">Two to five teammates set their trading-fee weights on-chain, launch a token on an Ammora bonding curve, and each member claims their own share. No treasurer, no spreadsheet, no renegotiating after the fees arrive.</p>
        <div className="steps">
          {['Set weights, lock the split vault', 'Register your Config, launch the token', 'Anyone buys and sells on the curve', 'Claim fees, deposit in one click', 'Each member claims their share'].map((s, i) => (
            <div className="step" key={s}><b>{i + 1}</b><span>{s}</span></div>
          ))}
        </div>
        <p className="honest">Honest limit: moving claimed fees into the split vault is one manual click by the fee claimer. The weights and each member's claim right are what is locked on-chain. Testnet only, no real funds.</p>
      </section>

      {error && <div className="error" role="alert">{error}</div>}
      {busy && <div className="busy">{busy}…</div>}

      <main className="grid">
        <section className="card span2">
          <h2>1 · Your team split</h2>
          <p className="sub">Weights are relative. 50 / 30 / 20 means 50%, 30%, 20% of every WETH deposit. Once the vault is created, recipients and weights cannot be changed.</p>
          {members.map((m, i) => (
            <div className="member" key={i}>
              <span className="idx">#{i}</span>
              <input placeholder={i === 0 ? 'Member wallet (you)' : 'Member wallet 0x…'} value={m.address}
                onChange={(e) => setMembers(members.map((x, j) => j === i ? { ...x, address: e.target.value } : x))} />
              <input className="weight" inputMode="numeric" value={m.weight}
                onChange={(e) => setMembers(members.map((x, j) => j === i ? { ...x, weight: e.target.value } : x))} />
              <span className="pct">{totalWeight ? Math.round((Number(m.weight) || 0) / totalWeight * 100) : 0}%</span>
              {members.length > 2 && <button className="btn tiny ghost" onClick={() => setMembers(members.filter((_, j) => j !== i))}>Remove</button>}
            </div>
          ))}
          <div className="row">
            {members.length < 5 && <button className="btn ghost" onClick={() => setMembers([...members, { address: '', weight: '10' }])}>Add member</button>}
            <button className="btn primary" onClick={createVault} disabled={!!busy}>Create split vault</button>
          </div>
          <label className="field">Split vault address
            <input placeholder="Created in this step, or paste an existing vault" value={vault}
              onChange={(e) => { setVault(e.target.value); save('vault', e.target.value); }} />
          </label>
          {vaultState && (
            <div className="vaultbox">
              <p>Vault holds WETH · total funded <b>{formatEther(vaultState.totalFunded)}</b> · total claimed <b>{formatEther(vaultState.totalClaimed)}</b> · <a href={addrUrl(vault)} target="_blank" rel="noreferrer">explorer</a></p>
              {vaultState.recipients.map((r: any) => (
                <div className="member" key={r.index}>
                  <span className="idx">#{r.index}</span>
                  <span className="mono">{short(r.recipient)}</span>
                  <span>weight {r.share.toString()}</span>
                  <span>claimable <b>{formatEther(r.claimable)} WETH</b></span>
                  <button className="btn tiny" disabled={!!busy} onClick={() => claimShare(r.index)}>Claim my share</button>
                </div>
              ))}
              <p className="sub">Claiming pays the member at that index. Connect that member's wallet to claim.</p>
            </div>
          )}
        </section>

        <section className="card">
          <h2>2 · Launch the team token</h2>
          <p className="sub">Registers your own immutable Ammora Config (derived from qualified template Config 50, concentrated graduation) and creates the token and curve in one transaction.</p>
          <label className="field">Token name<input value={tokenName} onChange={(e) => setTokenName(e.target.value)} /></label>
          <label className="field">Symbol<input value={tokenSymbol} onChange={(e) => setTokenSymbol(e.target.value)} /></label>
          <button className="btn primary" onClick={launchToken} disabled={!!busy}>Register Config and launch</button>
          {myLaunch && <p className="sub">Your launch: <b>{myLaunch.symbol}</b> · token <a href={addrUrl(myLaunch.token)} target="_blank" rel="noreferrer">{short(myLaunch.token)}</a> · curve <a href={addrUrl(myLaunch.curve)} target="_blank" rel="noreferrer">{short(myLaunch.curve)}</a> · Config {myLaunch.configId}</p>}
        </section>

        <section className="card">
          <h2>3 · Trade the curve</h2>
          {selected ? (
            <>
              <p className="sub"><b>{selected.symbol || 'Token'}</b> {selected.name} · Config {selected.configId} · curve <a href={addrUrl(selected.curve)} target="_blank" rel="noreferrer">{short(selected.curve)}</a>
                {curveState && <> · status <b>{statusName[curveState.status] ?? curveState.status}</b> · fee {curveState.currentFeeBps / 100}% · quote reserve {formatEther(curveState.quoteReserve)} WETH{progressBps !== null && <> · graduation {progressBps / 100}%</>}</>}
              </p>
              <div className="row">
                <button className={`btn ${side === 'buy' ? 'primary' : 'ghost'}`} onClick={() => setSide('buy')}>Buy with WETH</button>
                <button className={`btn ${side === 'sell' ? 'primary' : 'ghost'}`} onClick={() => setSide('sell')}>Sell token</button>
              </div>
              <label className="field">Amount ({side === 'buy' ? 'WETH' : selected.symbol || 'token'})
                <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
              </label>
              {account && <p className="sub">Your balances: {balances.eth} ETH (gas) · {balances.weth} WETH · {balances.token} {selected.symbol}</p>}
              <div className="row">
                <button className="btn ghost" onClick={getQuote} disabled={!!busy}>Quote</button>
                <button className="btn ghost" onClick={wrap} disabled={!!busy}>Wrap ETH</button>
                <button className="btn primary" onClick={trade} disabled={!!busy}>{side === 'buy' ? 'Buy' : 'Sell'}</button>
              </div>
              {quote && <p className="sub">Quote at block {Number(quote.block).toLocaleString('en-US')}: out <b>{quote.side === 'buy' ? formatUnits(quote.amountOut, selected.decimals ?? 9) + ' ' + (selected.symbol || '') : formatEther(quote.amountOut) + ' WETH'}</b> · fee {quote.fee.toString()} raw · unfilled {quote.amountLeft.toString()} raw. Re-planned fresh before signing, 1% slippage floor, exact approval only.</p>}
            </>
          ) : <p className="sub">Launch your token above, or pick a live launch below.</p>}
        </section>

        <section className="card">
          <h2>4 · Fees into the split</h2>
          <p className="sub">Creator and Partner fees accrue in the Ammora FeeVault to the launching wallet. Claim them, then deposit into the team vault in one click. That deposit is manual, not automatic.</p>
          {claimable && selected && <p className="sub">Claimable by {short(account)}: <b>{formatEther(claimable.weth)} WETH</b> · <b>{formatUnits(claimable.token, selected.decimals ?? 9)} {selected.symbol}</b></p>}
          <div className="row">
            <button className="btn" onClick={() => claimFees('weth')} disabled={!!busy}>Claim WETH fees</button>
            <button className="btn ghost" onClick={() => claimFees('token')} disabled={!!busy}>Claim token fees</button>
          </div>
          <label className="field">Deposit to split vault (WETH)
            <input inputMode="decimal" value={depositAmount} onChange={(e) => setDepositAmount(e.target.value)} placeholder="0.0001" />
          </label>
          <button className="btn primary" onClick={depositToVault} disabled={!!busy}>Deposit into split vault</button>
          <p className="sub">Then each member claims their locked share in step 1.</p>
        </section>

        <section className="card span2">
          <h2>Live launches on GIWA Sepolia</h2>
          <p className="sub">Discovered directly from LaunchFactory events in 10,000-block chunks. No indexer, no sample data. {discovering ? 'Reading chain…' : ''}</p>
          <div className="launches">
            {launches.map((l) => (
              <button key={l.curve} className={`launch ${selected?.curve === l.curve ? 'active' : ''}`} onClick={() => setSelected(l)}>
                <b>{l.symbol || short(l.token)}</b><span>{l.name || 'Token'}</span>
                <span>Config {l.configId} · block {Number(l.block).toLocaleString('en-US')}</span>
                <span className="mono">curve {short(l.curve)}</span>
              </button>
            ))}
            {!launches.length && <p className="sub">No launches read yet. The public RPC is slow; give it a few seconds.</p>}
          </div>
          <button className="btn ghost" onClick={discover} disabled={discovering}>Refresh from chain</button>
        </section>

        <section className="card span2">
          <h2>Receipts</h2>
          {log.length === 0 && <p className="sub">Every simulation, approval and confirmed transaction will appear here with its explorer link.</p>}
          {log.map((l, i) => (
            <p key={i} className={l.ok ? 'logline' : 'logline bad'}>{l.text}{l.hash && <> · <a href={txUrl(l.hash)} target="_blank" rel="noreferrer">tx {short(l.hash)}</a></>}</p>
          ))}
        </section>
      </main>

      <footer>
        <p>Rata · GIWA Sepolia testnet (chain 91342) · Ammora SDK 0.4.2, auto-route V4 generation · LaunchFactory <a href={addrUrl(FACTORY)} target="_blank" rel="noreferrer">{short(FACTORY)}</a> · ConfigRegistry <a href={addrUrl(REGISTRY)} target="_blank" rel="noreferrer">{short(REGISTRY)}</a> · Split vault factory <a href={addrUrl(DFS_FACTORY)} target="_blank" rel="noreferrer">{short(DFS_FACTORY)}</a></p>
        <p>Every transaction is simulated before your wallet signs. Approvals are exact amounts from the SDK planner. Depositing claimed fees into the split vault is one manual click, not automatic.</p>
      </footer>
    </div>
  );
}
