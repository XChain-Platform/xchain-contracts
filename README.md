<!-- SPDX-License-Identifier: MIT -->
<!-- Copyright (c) 2026 Dankest, LLC -->

# XChain Contract Template Library

<p align="center">
  <img src="https://img.shields.io/badge/version-0.17.0-blue" alt="Version">
  <img src="https://img.shields.io/badge/tests-456%2B%20passing-brightgreen" alt="Tests">
  <img src="https://img.shields.io/badge/node-%3E%3D22-green" alt="Node">
  <img src="https://img.shields.io/badge/license-MIT-blue" alt="License">
</p>

<p align="center">
  <img src="https://img.shields.io/badge/coverage-unit%20%7C%20e2e%20%7C%20lint%20gate-brightgreen" alt="Coverage">
</p>

Audited, copy-pasteable smart-contract templates for the [XChain
Platform](https://xchain.io): worked examples of the **contracts-as-orchestration**
model. Each template is a real contract you can fork, paired with a walkthrough and
an explicit *"attacks we considered"* section, and verified by running the actual
template through the XChain VM.

The goal is to seed the mental model: an XChain contract is a deterministic
JavaScript program that custodies tokens and emits protocol actions. These
templates show how to do that **safely**.

## Documentation

Component overview is available in the [xchain-documentation](https://github.com/XChain-Platform/xchain-documentation/tree/master/components/contracts) repository:

| Document | Description |
|---|---|
| [README](https://github.com/XChain-Platform/xchain-documentation/blob/master/components/contracts/README.md) | Scope, license posture (MIT vs. platform AGPL), how the library relates to the VM and SDK |

## Quick start

**scaffold → customize → lint → deploy.**

```bash
# 1. Scaffold a template (or print available names with `list`)
npx xchain-contracts list
npx xchain-contracts scaffold escrow my-escrow.js

# 2. ...edit my-escrow.js...

# 3. Lint it: a conservative preflight over the deploy-time rules (needs Node 22 / isolated-vm)
npx xchain-contracts lint my-escrow.js

# 4. Deploy via the SDK (which lints again before spending a transaction)
#    sdk.deploy({ CODE: fs.readFileSync('my-escrow.js','utf8'), GAS_LIMIT: '200000' }, encoder)
```

Prefer to stay in JS? The SDK embeds every pattern and a subset of the
templates, the ones `sdk.listTemplates()` names (the rest are CLI-only):
`sdk.scaffold('escrow')` returns the source, `sdk.validateContract(source)` runs
the advisory linter (no Node-22 requirement), and `sdk.deploy(..., { lint })`
blocks a guaranteed-to-fail deploy. See the [developer guide](https://docs.xchain.io).

Reusable building blocks (access control, pausable, safe-transfer, input
validation, state machines) live in [`patterns/`](./patterns/README.md); paste
the helpers you need into your contract.

### No code at all: the policy generator

Most people who reach for a contract actually want a *token with rules*
(royalties, transfer restrictions, a pause switch) and never want to write
contract code. Describe the policy in a small JSON file and generate a
deploy-ready **controller guard** contract, no code written:

```bash
# describe the policy (see lib/policy.example.json), then:
npx xchain-contracts policy my-policy.json my-guard.js
# → writes my-guard.js and prints the ISSUE v6 bind steps
```

The config supports `pausable`, `freeze` (denylist), `allowlist`, a `royalty`
proceeds split, a `maxTakeBps` cap, an optional `meta` (contract identity, generated
from the config when you leave it out), and a `permissions` manifest, over any of the
`transfer`/`trade`/`burn`/`mint`/`stake`/`ownership`/`all` action classes. A controller guard
is a contract the indexer runs *before* a gated native action settles; a token
binds to it with ISSUE v6 (SDK: `sdk.controller.bindToken`). The generated source
is built to pass the deploy linter clean. See
[`lib/policy_gen.js`](./lib/policy_gen.js).

**`allowlist` direction.** `allowlistDirection` picks which end of a move the
allowlist is checked on: `"from"` (the default, and what every guard generated
before this key enforced), `"to"`, or `"both"`. The default is the compatible
setting, not the safe one: under `"from"` an allowlisted holder can move the
token to any address, and because the guard then blocks that address as a
*sender*, the balance is stranded there. A holder-restricted (security-token
shaped) policy wants `"both"`. The resolved direction is emitted into the
generated header, the `policy` descriptor and the generator's `features`, so a
reader can see which one is in force.

No setting is a complete holder restriction. Actions that carry no recipient
(burns, and the escrow-creating order/swap/dispenser/airdrop/dividend actions)
pass an empty `to` and are exempt, and matched trade settlement invokes no guard
at all, so a matched buyer can still end up holding the token.

**`royalty` scope.** The proceeds split is returned for `ORDER_CREATE` and
`SWAP_CREATE` only: the indexer records the legs when the order or swap is listed
and applies them when it matches. `DISPENSER_CREATE` is in the same `trade`
class, so the guard runs when a holder opens a dispenser, but the dispenser path
honours only a revert; the legs are discarded and dispenser sales pay no split.
A holder can therefore sell a royalty-bearing token through a dispenser
royalty-free. From the `DISPENSER_REFILL` flag day the guard also runs,
veto-only in the same way, on every refill that adds escrow, so it can deny a
refill of a dispenser opened before the bind; below that flag day such a
dispenser runs the guard at no point.
A cross-chain `ORDER_CREATE` or `SWAP_CREATE` (proceeds on another chain) of a
royalty-bearing token is denied while the network's `CROSS_CHAIN_ROYALTY`
protocol change is inactive; once it is active, every leg `to` must also be
payable on the proceeds chain (re-encodable to its address format), or the
listing is denied. The generator cannot check this, because the proceeds chain
is chosen per listing.
The generated header and the printed bind hints repeat this whenever a
`royalty` is configured.

## The templates

| Template | Contract | Guide | Tests | What it teaches |
|---|---|---|---|---|
| **Escrow** | [escrow.js](./escrow/escrow.js) | [README](./escrow/README.md) | [tests](./escrow/escrow.test.js) | The custody baseline: DEPOSIT funding verified on-chain, conditional release/refund, an arbiter, and a deadline so funds can't be locked forever. The buyer can `cancel()` while still in `INIT` to recover an early deposit, and `amount` must be a plain decimal. |
| **Vesting** | [vesting.js](./vesting/vesting.js) | [README](./vesting/README.md) | [tests](./vesting/vesting.test.js) | Linear release with a cliff, partial-claim accounting, and optional revocation. |
| **Crowdsale** | [crowdsale.js](./crowdsale/crowdsale.js) | [README](./crowdsale/README.md) | [tests](./crowdsale/crowdsale.test.js) | A capped raise with a soft cap, deadline, and refunds, plus a **contract that issues its own token**: it pre-mints the full sale supply into its own custody at deploy, locks further minting, and sends each buyer's allocation on claim. |
| **AMM** | [amm.js](./amm/amm.js) | [README](./amm/README.md) | [tests](./amm/amm.test.js) | A constant-product market maker. LP positions are **real, tradeable ticks**; 0.3% fee; slippage protection; the `k`-invariant is fuzz-tested. |
| **Treasury** | [treasury.js](./treasury/treasury.js) | [README](./treasury/README.md) | [tests](./treasury/treasury.test.js) | A poll-governed treasury hardened against low-turnout governance raids: binding `VOTE` polls, a timelock between "passed" and "paid", and a guardian veto. |
| **Card dispenser** | [cardDispenser.js](./cardDispenser/cardDispenser.js) | [README](./cardDispenser/README.md) | [tests](./cardDispenser/card_dispenser.test.js) | A random card-pack dispenser backed by the contract's own token inventory (no mint): stock-weighted rarity, deterministic on-chain randomness and its limits. |
| **Price bet** | [priceBet.js](./priceBet/priceBet.js) | [README](./priceBet/README.md) | [tests](./priceBet/priceBet.test.js) | A two-party binary option settled by the PRICE oracle at an agreed round: round-anchored determinism, permissionless settlement, liveness escape hatches. |
| **Price bet (timed)** | [priceBetTimed.js](./priceBetTimed/priceBetTimed.js) | [README](./priceBetTimed/README.md) | [tests](./priceBetTimed/price_bet_timed.test.js) | The timestamp variant: the first oracle round at/after a settle time decides, with a gas-capped, cursor-persisted round scan. |
| **Stable vault** | [stableVault.js](./stableVault/stableVault.js) | [README](./stableVault/README.md) | [tests](./stableVault/stableVault.test.js) | A mini-MakerDAO: over-collateralized vaults that mint the contract's own stable token, oracle staleness gating, and permissionless liquidation. |
| **URL oracle** | [urlOracle.js](./urlOracle/urlOracle.js) | [README](./urlOracle/README.md) | [tests](./urlOracle/url_oracle.test.js) | Reading off-chain HTTP data without breaking determinism: the ATTEST request/callback round-trip. |
| **Escrow (delivery)** | [escrowDelivery.js](./escrowDelivery/escrowDelivery.js) | [README](./escrowDelivery/README.md) | [tests](./escrowDelivery/escrowDelivery.test.js) | Escrow that settles itself: fix a carrier tracking URL and marker string at deploy, and a delivery attestation pays the seller with nobody having to call `release()`. The buyer can `cancel()` while still in `INIT` to recover an early deposit, and `amount` must be a plain decimal. |
| **English auction** | [englishAuction.js](./englishAuction/englishAuction.js) | [README](./englishAuction/README.md) | [tests](./englishAuction/english_auction.test.js) | An ascending-bid auction: each new bid refunds the one it topped in the same transaction, and after the deadline anyone can settle. Custody applied to a contest rather than a single hand-off. |
| **Dutch auction** | [dutchAuction.js](./dutchAuction/dutchAuction.js) | [README](./dutchAuction/README.md) | [tests](./dutchAuction/dutch_auction.test.js) | A descending-price auction: the price falls linearly per block to a floor, and the first buyer to pay the price in effect at their block takes the item. One purchase, no losing bids to refund. |
| **Counterparty bridge** | [counterpartyBridge.js](./counterpartyBridge/counterpartyBridge.js) | [README](./counterpartyBridge/README.md) | [tests](./counterpartyBridge/counterparty_bridge.test.js) | A burn-to-mint bridge for a single Counterparty asset: an off-chain attestation (the same pattern as `urlOracle`) confirms an irreversible burn to a well-known unspendable address before minting, so a holder cannot claim the migrated tokens and still sell the original asset. |

Start with **escrow**: it explains the custody model the others build on.

### Every template names itself

Each template above exports a `meta` block as the first key of `module.exports`, carrying the
human name in the **Template** column, a one-sentence honest version of the **What it teaches**
column, and a semver `version` string that each template sets for itself (read the current one
from that template's own `meta.version`):

```js
meta: { name: 'Dutch Auction', description: 'Descending-price auction: ...', version: '<semver>' }
```

This is not advisory metadata like `abi`. The indexer reads it off the deployed export and
**refuses a `DEPLOY` that carries no `name` and `description`**, and it is what a wallet history
row and an explorer contract page show beside the contract address (`Dutch Auction v<semver> ·
C:DOGE:2154`). A fork keeps the block and rewrites it for the contract it has become; the address
stays the identity, since names are not unique. Editing a template means bumping its
`meta.version`: see [`CONTRIBUTING.md`](./CONTRIBUTING.md).

## What these are (and are not)

These templates do **not** reimplement native protocol actions. XChain already has
native `ORDER`/`SWAP` (an orderbook DEX), `DISPENSER`, `DIVIDEND`, and `ISSUE`; use
those directly. Templates exist for what native actions *can't* do: custody with
custom release rules, multi-step state machines, and (in the showcase tier) the
cross-chain, oracle, and attestation primitives.

The AMM is the clearest example of the distinction: there is no native AMM (only an
orderbook, which has thin long-tail liquidity), so an AMM-as-a-contract is both
genuinely useful and the best proof that the VM's custody model is real.

## The custody model (read before forking)

XChain has **no `msg.value`**, so a contract call carries no tokens. Instead:

- A contract is an address (`C:<CHAIN>:<index>`) that holds balances like a wallet.
- Tokens enter via a separate **`DEPOSIT`** action to that address.
- Logic runs via an **`EXECUTE`** action.
- To fund and act in one transaction, submit both in one **`BATCH`**:

  ```
  BATCH( DEPOSIT(contract, TICK, amount), EXECUTE(contract, "method", ...args) )
  ```

The two commands still settle independently: a `BATCH` is **not** atomic, so an
`EXECUTE` that fails does not undo the `DEPOSIT` before it. The deposit stays in
the contract's custody, and there is **no generic way for its sender to pull it
back**. What happens to it depends on the template:

- Where a template attributes tokens by balance delta (`amm`, `crowdsale`,
  `stableVault`, `cardDispenser`, the auctions), it is folded into the next
  caller's credited amount.
- `escrow` and `escrowDelivery` verify an absolute balance. While the escrow is
  still `INIT`, the buyer can `cancel()` to take back everything the contract
  holds of the configured tick. Once funded, the deposit sits untracked until
  settlement sweeps the contract's whole balance of that tick to whoever the
  escrow pays; a deposit made after settlement stays in custody for good.
- `vesting` also verifies an absolute balance, but it never sweeps. While the
  grant is still `INIT`, the grantor can `cancel()` to take back everything the
  contract holds of the configured tick. Once `fund()` has run, it pays exact
  floored amounts that sum to `total`, so any surplus above `total` and any later
  deposit stay in custody for good, as does any other tick at any time. Deposit
  exactly `total`.

Each template's own README names its case. Size the call to clear before
batching the deposit behind it. ("Atomic" in these templates means the
intra-`EXECUTE` scope, where a method's state writes and its deferred emissions
commit or roll back together.)

A raw `WITHDRAW` can also move a contract's custody to the address that
broadcast `DEPLOY` without running template code. Templates that omit
`meta.ownerWithdraw` refuse that path only when `OWNER_WITHDRAW_OPT_IN` was
active at their deploy block. Earlier deployments still trust their deployer,
and this path overrides every release rule above, including balances described
as staying in custody. Each custody template README states the impact.

A safe contract **never trusts a caller-supplied amount**: it reads its own balance
with `xchain.math.add(xchain.getBalance(xchain.getContractAddress(), tick), "0")`.
The add normalizes exponent notation such as `"5e-7"` to plain decimal text.
Every template here follows that rule; [escrow's README](./escrow/README.md)
explains it in full.

## Linting

`xchain-contracts lint` runs each contract through the VM's full deploy-time
validation: V8 syntax, the `code-size` cap (65,536 bytes of UTF-8 source, the
64 KiB deploy ceiling), and every deploy-blocking rule in `CONSENSUS_RULES`
(`xchain-vm/src/lint-core.js`, the authoritative list): `invalid-type`,
`nesting-depth` (delimiter nesting above 64, or syntax depth above 200 across
nested expressions and statements), `unsupported-syntax` (the acorn
metering pass), `reserved-identifier`,
`banned-math` (`Math.*` outside the deterministic subset), `banned-literal`
(`BigInt`/`RegExp` literals), `banned-async` (`async`/`await`, `Promise`),
`banned-generator` (`function*`, `yield`), `banned-wasm` (any `WebAssembly`
reference), `banned-rest` (rest parameters and the other unmetered rest
positions) and `banned-with` (the `with` statement, which rebinds free
identifiers at runtime). It adds the logic-level advisories (crossCallable integrity,
unbounded loops, unchecked `state.get`, …). A clean
result is a conservative preflight, **not** exact deploy parity: the rule set is a
superset of the live deploy gate (future and mainnet-gated rules are enforced
immediately, and a malformed `crossCallable` is a linter error the chain itself
accepts), so the linter can still refuse a contract a given chain, network and
block would deploy. It delegates to `xchain-vm`'s linter, so it needs **Node 22**
/ `isolated-vm`.

```bash
npm run lint                                  # lint every template + pattern
npx xchain-contracts lint my-escrow.js        # lint one file
npx xchain-contracts lint my-escrow.js --json # machine-readable
# exit 0 = clean · 1 = errors · warnings print to stderr
```

This is the CI gate for the library. Authors who want the advisory rules without a
Node-22 install can run `sdk.validateContract(source)` from the SDK (everything
except the V8 step).

## Running the tests

Each template's tests load the real contract and run it through the XChain VM
(`xchain-vm`, which requires **Node 22** / `isolated-vm`), checked out alongside
this repo:

```bash
npm test                          # all templates + the pattern lint-gate
npx mocha --timeout 0 patterns/patterns.test.js   # pattern lint-gate only (runs on any Node)
```

## Prerequisite

Value-holding contracts require the VM gateway's `getBalance` / `getTokenInfo` to
return real data, wired in `xchain-indexer`. Without it a contract cannot read its
own holdings to verify deposits.

## License

[MIT](./LICENSE.md), fork freely, including into closed-source products. (The XChain
*platform* is licensed AGPL-3.0; these *templates* are intentionally permissive so
you can build proprietary contracts on top of them.)
