# Rata

**Lock the split before the token exists.**

Rata is a launchpad for team tokens on GIWA Sepolia (chain 91342), built with the
Ammora SDK 0.4.2. Two to five teammates set their trading-fee weights on-chain,
launch a token on an Ammora bonding curve, and each member claims their own share
of the fees. No treasurer, no spreadsheet, no renegotiating after the fees arrive.

Live: https://leira-ai.github.io/rata/

## The flow

1. **Set weights, lock the split vault.** A DFS fee-sharing vault is created with
   2 to 5 recipients and relative weights (for example 50 / 30 / 20). Recipients
   and weights are immutable after creation.
2. **Register your Config, launch the token.** Rata registers the team's own
   immutable Ammora V4 Config, derived from template Config 50 (enabled,
   concentrated graduation, `migrationBaseThreshold = 0`, 0.05 WETH graduation
   threshold), and creates the token and curve in one transaction.
3. **Anyone buys and sells on the curve.** Quotes and plans are read fresh from
   chain; approvals are the exact amounts the SDK planner asks for; every
   transaction is simulated with `eth_call` before the wallet signs.
4. **Claim fees, deposit in one click.** Creator and Partner fees accrue in the
   Ammora FeeVault to the launching wallet. The claimer claims them and deposits
   the WETH into the split vault.
5. **Each member claims their share.** Every recipient claims their own index
   from their own wallet, in exact proportion to the locked weights.

## Honest limits

- Depositing claimed fees into the split vault is **one manual click by the fee
  claimer, not automatic**. What is locked on-chain is the weights and each
  member's claim right. Setting the vault as a fee recipient alone does not move
  fees into it.
- Creator and Partner fees both accrue to the launching wallet in Rata's Config,
  so one claim collects both, then the split distributes them to the team.
- The split vault distributes one asset (WETH). Token-denominated fees can be
  claimed separately but are not split by this vault.
- Testnet only. No real funds. The public GIWA RPC is rate limited, so reads are
  chunked (10,000-block event windows), retried with delay, and only successful
  results are cached. The Ammora Data API is not used; discovery reads
  LaunchFactory events directly.
- Graduation and post-graduation pool trading are not in this MVP. The curve
  status and graduation progress are shown from chain state.
- Small curves can be filled by third parties quickly. Rata's first test launch
  (template Config 10, 0.0005 WETH threshold) was filled to ReadyToMigrate by a
  third party 19 blocks after launch, which is why the template is now Config 50
  with a 0.05 WETH threshold.

## Contracts (GIWA Sepolia, auto-route V4 generation)

| Component | Address |
| --- | --- |
| LaunchFactory V4 | `0x35353a2Dab7426EcCAe6f5FB267702a542ab68fA` |
| ConfigRegistry | `0x6d043014972b87406C4757a5f2d655A24e0b0aF9` |
| FeePolicy | `0x17B44C14F640fD429740FA3220f47a567c62725C` |
| FeeVault (read from curve state) | `0x414Be4a093fDFd7292dCa95C4D6fdD3905Ee6800` |
| Split vault factory (DFS, SDK reviewed catalog) | `0x2b4b0f2a09a70a4ad7c6a1bbfcde43d20872ed97` |
| WETH | `0x4200000000000000000000000000000000000006` |

Note on the split factory: the auto-route deployment slot lists a different
feeSharing factory (`0xb6131d1f86321c3de61f0e92fe136fa82e078927`) that
`DFSFactoryClient` refuses as unreviewed, so Rata uses the SDK's reviewed
catalog entry above. Config 6 in the registry is quarantined by the official
guide and is never used.

## Verified end-to-end run (11 Dec 2026, burner wallets, testnet)

Full machine-readable proof: [`scripts/proof.json`](scripts/proof.json).
Explorer: https://sepolia-explorer.giwa.io

- Split vault `0x1927814A2B326F706995214005639cf60546425B`, weights 50/30/20,
  tx `0xc4644600b7c920bea561b2d991f7dab3d2e241af246a7c1919ee4b7d57deea09`
- Token RATA `0x018a6460c46D54E1bc6438FDB4B43d65871f27F5`, curve
  `0xba13050bF58aAe012598C2A22cDe95bf0e758abd`, Config 185,
  tx `0xf069481cf2208a3ab325396115d94a8a654455ab7e03e6752374807ba92ab284`
- Buy 0.01 WETH, fee 0.0001 WETH,
  tx `0xc84c34c5cf868531a26e8c16bdede1a6702e03f884d9a74640fbff3c0329b628`
- Sell a quarter of the position,
  tx `0x820489d4f720b39ef5fa0a694ebe906e9681e896a0b1a33df4499ca0768c6049`
- Claim Creator+Partner WETH fees: 650126582278482 raw units,
  tx `0x523e6022a21fd5a7b69840cac9e17a6fc4731f406b938e2fdb6ae77de84a6217`
- Deposit the claimed fees into the split vault (one manual click),
  tx `0x97d2bc763ef1a81dd39395571e71658c3bb45b1be18ee553e3512b806044425c`
- Member claims matched the locked weights exactly:
  325063291139240 (50%), 195037974683544 (30%), 130025316455696 (20%) raw WETH
  units, leaving 2 raw units of rounding dust in the vault.

Third-party trades on the same curve also contributed fees during the run; the
amounts above are the actual on-chain amounts, not a controlled simulation.

## Run it

```bash
npm install
npm run dev     # local development
npm run build   # production build into dist/
```

Node 24, React + Vite + TypeScript, `viem`, and `@ammora-protocol/sdk` pinned to
exactly `0.4.2`. No backend, no keys in the frontend: the visitor's wallet signs
everything.

Reproduce the proof with your own burner wallets (keys are generated into a
mode-600 file outside the repo and never printed):

```bash
node scripts/e2e.mjs init   # prints burner addresses to fund with testnet ETH
node scripts/e2e.mjs run    # vault, launch, wrap, buy, sell, claim, deposit, member claims
```

## Architecture

- `src/chain.ts`: chain, deployment addresses from the SDK catalog, public
  client with RPC discipline, wallet connect, simulate-then-send.
- `src/App.tsx`: the five-step flow, live launch discovery from factory events,
  curve state and quotes at fresh blocks, fee claim and split deposit, member
  claims, and a receipts log with explorer links.
- `scripts/e2e.mjs`: the burner-wallet end-to-end proof above.
