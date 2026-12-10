# Escrow

A buyer locks tokens for a seller. The funds release to the seller, or refund to
the buyer, only on an authorized instruction - with an arbiter to settle disputes
and a deadline so the buyer can never be locked out forever.

This is the simplest real-money contract in the library and the best place to
learn XChain's custody model. Read it before the crowdsale and AMM templates.

## The custody model (the one thing to understand first)

XChain has **no `msg.value`** - a contract call does not carry tokens. Instead:

- A contract is an address (`C:<CHAIN>:<index>`) that holds balances like a wallet.
- Tokens enter a contract through a separate **`DEPOSIT`** action to that address.
- Logic runs through an **`EXECUTE`** action.

To fund and act in one transaction, submit both in a single **`BATCH`**:

```
BATCH( DEPOSIT(escrow, TICK, 200), EXECUTE(escrow, "fund") )
```

Batched sub-actions apply in order, and the deposit is persisted before the
`EXECUTE` runs - so `fund()` sees the deposited balance. They still settle
independently: a `BATCH` is **not** atomic, so an `EXECUTE` that fails does not
undo the `DEPOSIT` before it, and the deposit stays in the contract's custody.
The contract **never
trusts a caller-supplied amount**; it reads its own balance with
`xchain.getBalance(xchain.getContractAddress(), tick)`. That single habit is what
makes custody contracts safe on XChain. The read can come back in exponent
notation (`"5e-7"` below 0.000001, `"1e+21"` at 1e21), and an emitted amount must
be a plain decimal, so the template passes it through `xchain.math.add(held, '0')`
before sending it; a raw read forwarded as a quantity would strand dust custody.

## Lifecycle

| Method | Who | Effect |
|---|---|---|
| `initialize(buyer, seller, arbiter, tick, amount, deadlineBlocks)` | deployer | Sets immutable terms. Roles must be distinct alphanumeric payout addresses, `tick` must fit the token-action wire format, and `amount` must be a plain decimal; status → `INIT`. Runs once: a later call reverts with `already initialized`. |
| `fund()` | anyone (usually buyer, BATCHed after DEPOSIT) | Verifies the contract holds ≥ `amount` of `tick`; anchors the reclaim deadline (`deadlineBlocks` from **this** block); status → `FUNDED`. |
| `release()` | buyer **or** arbiter | Sends the held balance to the seller; status → `RELEASED`. |
| `refund()` | seller **or** arbiter | Sends the held balance to the buyer; status → `REFUNDED`. |
| `timeout()` | buyer | After the deadline, buyer reclaims; status → `REFUNDED`. |
| `cancel()` | buyer | While still `INIT`, returns the held balance to the buyer (reverts if nothing is held); status → `CANCELLED`. |
| `status()` | anyone (read-only) | Returns the current status string. |

Settlement sends the contract's **entire** balance of the escrowed tick, so no
dust is ever stranded.

## Using it (SDK)

```js
// Deploy with terms
const deploy = sdk.contracts.encode(escrowSource); // hex for the DEPLOY payload
// ... submit DEPLOY|0|<deploy>|<gasLimit>|buyer|seller|arbiter|TEST|200|144

// Fund in one BATCH
await sdk.batch()
  .deposit({ contractActionIndex: escrowIndex, tick: 'TEST', quantity: 200 })
  .execute({ contractActionIndex: escrowIndex, method: 'fund' })
  .build();

// Later: release (buyer) - or refund (seller) - or timeout (buyer, after deadline)
await sdk.contracts.execute({ contractActionIndex: escrowIndex, method: 'release' });
```

## Attacks we considered

- **Caller lies about the deposit.** `fund()` ignores any amount in the call and
  reads the on-chain balance via `getBalance(self, tick)`. An underfunded escrow
  cannot be armed. The custody check is exact, not tolerance-based, so a deposit
  even one base unit short of `amount` is rejected.
- **Unauthorized settlement.** `release`/`refund`/`timeout` check
  `getSourceAddress()` against the stored roles. A stranger - or the wrong party
  (seller calling `release`, buyer calling `refund`) - is rejected.
- **Unpayable constructor terms.** `initialize(...)` accepts only alphanumeric
  buyer, seller, and arbiter addresses that a `SEND` can pay. It also rejects a
  non-string or overlong tick and either action delimiter (`|` or `;`) before
  custody can enter an escrow whose settlement would always fail.
- **Double payout / replay.** Every settlement path requires `status === FUNDED`
  and sets a terminal status (`RELEASED`/`REFUNDED`) in the same execution. The
  state write commits atomically with the emitted `SEND`, so a second EXECUTE sees
  the terminal status and reverts. The status guard also blocks `fund()` from
  re-arming a settled escrow.
- **Settle before funding.** All settlement requires `FUNDED`; a fresh `INIT`
  escrow cannot pay out.
- **Buyer locked out by a stalling seller/arbiter.** `timeout()` lets the buyer
  reclaim after `deadlineBlocks`. Before the deadline it reverts.
- **Delayed funding arms an instantly-reclaimable escrow.** The reclaim clock
  starts in `fund()`, when custody is actually taken - not at deploy. If it were
  deploy-anchored, a contract deployed during negotiation and funded later would
  hand the seller a shrunken (or already-expired) protection window, letting the
  buyer `timeout()`-reclaim a just-funded escrow and bypass the seller/arbiter
  settlement path. Same clock-starts-at-funding pattern as the vesting template.
- **A deadline that is not the one the deployer wrote.** `initialize(...)`
  requires `deadlineBlocks` to be a canonical base-10 integer string in
  `[1, 1000000]` blocks. That is a shape check, not a value parse: a radix-less
  `parseInt` silently re-measures `'1e9'` as `1` and `'0x10'` as `16`, so a
  seller reading a ~19,000-year protection window off the DEPLOY action would
  have got a 1-block one, letting the buyer `fund()`, take delivery, and reclaim
  the whole balance via `timeout()` at the next block.
- **A deposit stuck before funding.** `cancel()` lets the buyer take back whatever
  the contract holds while the escrow is still `INIT`, so an underfunded or
  mistaken `DEPOSIT` is never stranded. It is buyer-only, needs a non-zero
  balance, and is closed once `fund()` arms the escrow.
- **A non-decimal amount.** `initialize(...)` rejects `Infinity`, `NaN`,
  exponents, signs and radix prefixes in `amount`, so `fund()` can always be met.
- **Reentrancy.** Emissions are deferred and processed by the indexer after the
  method returns, inside one atomic scope - there is no mid-method callback into
  this contract, and the terminal status is already written.
- **Rounding / float drift.** All amount comparisons use `xchain.math` bignumber
  ops; there are no float literals (the SDK validator confirms this).

## Known limitations (by design, for a teaching baseline)

- **Single tick.** The escrow handles exactly the configured tick. Tokens of any
  *other* tick sent to the contract address are **not recoverable** by this
  template - only ever deposit the configured tick.
- **Overfunding goes to the payee.** Because settlement sweeps the full held
  balance, depositing more than `amount` simply pays the extra to whoever the
  escrow settles to. Deposit the exact amount.
- **Arbiter is trusted.** A malicious arbiter can release or refund against one
  party's wishes. Choose a mutually-trusted arbiter, or fork this to require a
  buyer+seller co-signature for non-dispute settlement.

**Deployer raw WITHDRAW.** A raw `WITHDRAW` lets the address that broadcast
`DEPLOY` move custody without running this contract. This template omits
`meta.ownerWithdraw`, so `OWNER_WITHDRAW_OPT_IN` refuses that path only when the
rule was active at the deploy block. An earlier deployment still trusts its
deployer with all escrowed funds.

## Tests

`escrow.test.js` runs the real template through the VM (Node 22 / isolated-vm):

```
cd xchain-vm && npx mocha --timeout 0 ../xchain-contracts/escrow/escrow.test.js
```

## License

MIT - fork it, ship it, change it. (The XChain *platform* is AGPL-3.0; these
*templates* are deliberately permissive so you can build proprietary contracts on
top.)
