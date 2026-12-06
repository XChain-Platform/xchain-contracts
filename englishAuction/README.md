# English Auction

> **NOT FOR VALUE:** This release is affected by finding 21336. Any account can
> make a stray bid-token deposit that the next successful `bid()` counts toward
> that bidder's bid, because the contract sees only its aggregate balance. A fix
> requires the VM to expose deposit provenance.

An ascending-bid auction. A seller locks an item; bidders compete, each new bid
must beat the last, and the moment a bid is topped its owner is refunded -
immediately, in the same transaction that topped it. After a deadline, anyone
can settle: the item goes to the winner and the winning bid goes to the seller.

This is the custody model applied to a *contest* instead of a single hand-off -
read `escrow` first if you haven't; this template reuses its funding pattern and
its deadline-anchored-at-fund idiom, and adds the crowdsale template's
delta-accounting trick to safely track a repeatedly-refilled balance.

## The custody model (the one thing to understand first)

XChain has **no `msg.value`**. Tokens enter a contract only via a separate
**`DEPOSIT`**; logic runs via **`EXECUTE`**. Fund the item and place bids the
same way, both in one transaction, with **`BATCH`**:

```
BATCH( DEPOSIT(auction, ITEM_TICK, 10), EXECUTE(auction, "fund") )
BATCH( DEPOSIT(auction, BID_TICK, 80),  EXECUTE(auction, "bid")  )
```

The contract **never trusts a caller-supplied amount**. Because every out-bid
deposit is refunded within the same execution that supersedes it, the
contract's `bidTick` balance right after each successful bid is exactly the
current high bid - so a new bid's size is read as *the growth in that balance
since the last bid* (`held - highBid`), not a separately-passed parameter. A
stray DEPOSIT that arrives between bids sits on top of that balance until the
next successful bid absorbs it (see "A rejected bid's DEPOSIT is not rolled
back" below).

The two commands still settle independently: a `BATCH` is **not** atomic, so an
`EXECUTE` that fails does not undo the `DEPOSIT` before it. See "A rejected bid's
DEPOSIT is not rolled back" under [Attacks we
considered](#attacks-we-considered).

## Lifecycle

| Method | Who | Effect |
|---|---|---|
| `initialize(seller, itemTick, itemAmount, bidTick, minBid, deadlineBlocks)` | deployer | Sets immutable terms; status → `INIT`. |
| `fund()` | seller (BATCHed after DEPOSIT) | Verifies the contract holds ≥ `itemAmount` of `itemTick`; anchors the bidding deadline from **this** block; status → `ACTIVE`. |
| `bid()` | anyone except the current leader (BATCHed after DEPOSIT) | Must be at least `minBid` and strictly exceed the current high bid; refunds the previous leader in the same call. |
| `settle()` | anyone, after the deadline | `itemAmount` → high bidder, winning bid → seller, any item held above `itemAmount` → seller (status → `SOLD`); or the whole held item balance → seller if nobody bid (status → `UNSOLD`). |
| `cancel()` | seller, only before any bid | Returns the contract's **held** item balance (at least `itemAmount` on a live auction, including any surplus `fund()` accepted) to the seller; status → `CANCELLED`. Reachable from `INIT` too, so a seller whose `fund()` was rejected can reclaim the deposit. Terminal either way. |
| `info()` | anyone (read-only) | `{ status, highBid, highBidder, minBid, deadline }`. |

## Using it (SDK)

```js
// Deploy with terms: 10 units of ITEM, min bid 50 TEST, 144-block window
await sdk.contracts.deploy({
  source: englishAuctionSource,
  params: [seller, 'ITEM', '10', 'TEST', '50', '144']
});

// Seller funds the item
await sdk.batch()
  .deposit({ contractActionIndex: auctionIndex, tick: 'ITEM', quantity: 10 })
  .execute({ contractActionIndex: auctionIndex, method: 'fund' })
  .build();

// Bidder places a bid
await sdk.batch()
  .deposit({ contractActionIndex: auctionIndex, tick: 'TEST', quantity: 80 })
  .execute({ contractActionIndex: auctionIndex, method: 'bid' })
  .build();

// After the deadline, anyone settles
await sdk.contracts.execute({ contractActionIndex: auctionIndex, method: 'settle' });
```

## Attacks we considered

- **Caller lies about the deposit.** `fund()` and `bid()` both read the
  contract's own balance via `getBalance`, never a caller-supplied amount.
- **Unpayable bidder or seller.** Deploy rejects a contract-derived seller and
  `bid()` rejects a contract caller. Such addresses contain `:` and cannot be a
  SEND destination, so storing one would make refunds or settlement revert.
- **Bid that doesn't actually beat the leader.** `bid()` requires the deposit
  delta to be at least `minBid` and strictly greater than the current
  `highBid`.
- **Front-run/underbid griefing.** Every bid that gets superseded is refunded
  in the *same* execution that supersedes it - a bidder is never at risk of
  their funds sitting locked behind a later, unrelated bid.
- **Settling early.** `settle()` requires the deadline to have passed.
- **Double-settle / replay.** `settle()` requires `status === ACTIVE` and sets
  a terminal status (`SOLD`/`UNSOLD`) before emitting; the state write commits
  atomically with the emission, so a second `settle()` reverts.
- **Cancelling after a bid landed.** `cancel()` requires `highBidder` to be
  unset; once someone has bid, the seller can no longer unilaterally withdraw
  the item - it must go through `settle()`.
- **Unauthorized fund/cancel.** Both require `getSourceAddress() === seller`.
- **Delayed funding shrinking the bidding window.** Same pattern as `escrow`
  and `vesting`: the deadline is anchored in `fund()`, not `initialize()`, so
  every auction gets its full window from the block the item actually lands in
  custody.
- **Reentrancy.** Emissions are deferred and applied by the indexer after the
  method returns, inside one atomic scope - there is no mid-method callback
  into this contract.
- **Rounding / float drift.** All amount comparisons use `xchain.math`
  bignumber ops; the SDK's syntax validator rejects float literals outright.
- **A rejected bid's DEPOSIT is not rolled back.** BATCH sub-actions are not
  all-or-nothing, so when `bid()` reverts - auction not `ACTIVE`, past the
  deadline, below `minBid`, not exceeding the current high bid, or a self-raise
  by the current leader - the DEPOSIT batched ahead of it has already settled
  and stays in the contract's `bidTick` custody. It is **not recoverable by its
  sender**, and no method returns it: `settle()` pays the seller exactly the
  stored `highBid`, and `cancel()` returns only the item. Where it ends up:
  - **A later bid succeeds.** The delta-accounting credits the stray to the
    *next* successful bidder as part of their bid. It travels with that bid, so
    it goes back to that bidder if they are outbid, and reaches the seller only
    if that bid wins.
  - **No later bid succeeds.** The stray is stuck in the contract for good. That
    covers a DEPOSIT sent after the deadline or once the auction is `SOLD`,
    `UNSOLD` or `CANCELLED`, a stray followed by an `UNSOLD` settle or by the
    seller's `cancel()`, and any `bidTick` deposited after the last successful
    bid.
  - **A bid made before `fund()`.** It reverts as not `ACTIVE`, but its DEPOSIT
    is absorbed by the first successful bid once the seller funds; it is lost
    only if the seller cancels instead.

  Same footgun the `cardDispenser` and `dutchAuction` templates document. Before
  batching a DEPOSIT behind `bid()`, read `info()` and check that the status is
  `ACTIVE`, the current block is below `deadline`, your amount is at least
  `minBid` and above `highBid`, and you are not the current `highBidder`.

## Known limitations (by design, for a teaching baseline)

- **A leader cannot raise their own bid.** `bid()` rejects a bid from the
  current `highBidder`. This is deliberate: the delta-accounting only ever
  measures balance growth *since the last bid*, not a running total per
  bidder, so a self-raise would refund-then-replace the leader's existing
  stake with just the marginal top-up, silently shrinking their real bid. If
  you need self-raises, track a per-bidder cumulative stake in state instead
  of relying on the shared-balance delta. **The cost of that choice:** a leader
  who tries anyway loses the top-up, because the self-raise reverts while its
  batched DEPOSIT does not (see "A rejected bid's DEPOSIT is not rolled back"
  above). Raise from a fresh address, or fork this template with per-bidder
  stakes before running an auction where that mistake is likely.
- **Single item tick, single bid tick.** Only the configured `itemTick` and
  `bidTick` are handled; tokens of any other tick sent to the contract address
  are not recoverable by this template.
- **No reserve price beyond `minBid`.** There is no "no sale unless X" floor
  distinct from the minimum bid - if you need one, treat `minBid` as the
  reserve. It is inclusive: a bid exactly equal to `minBid` is accepted and
  can win the item at that price.
- **No bid increment schedule.** Any bid that clears `minBid` and exceeds the
  current high bid is accepted, however small the margin.
- **`minBid` must be a plain fixed-notation decimal.** `initialize()` rejects
  spellings such as `"1e3"`, `"0x10"` or `"Infinity"`, because `minBid` is
  stored and echoed by `info()` exactly as written.
- **An `itemAmount` off the item tick's decimal grid is rejected at `fund()`,
  not at deploy.** The item tick's decimals are unreadable while the contract
  holds none of it, so the constructor can only check that `itemAmount` is a
  plainly spelled positive decimal; the grid check runs at `fund()`, the first
  point the ledger can answer and the last before bidding opens. The check
  compares values, not spellings, so an `itemAmount` written with trailing
  zeros (`"10.00000000"` on a zero-decimal item) is on the grid. Rejecting is
  deliberate rather than silently flooring: the ledger re-quantises every
  emitted amount at write time, so an off-grid `itemAmount` would deliver less
  than advertised - nothing at all on a 0-decimal tick - while the winner paid
  in full. **The cost of that choice:** the item deposit has already settled by
  the time `fund()` rejects, and a `BATCH` is not atomic, so batching does *not*
  roll it back - the item sits in the contract whether the seller deposited in
  the same `BATCH` or in a standalone transaction. The recovery is `cancel()`,
  which is reachable from the pre-funded state and returns the contract's held
  item balance to the seller. The same applies to the "insufficient item
  deposit" rejection. Note `cancel()` is terminal: a seller who was merely short
  and would rather retry should deposit the remainder and call `fund()` again.

**Deployer raw WITHDRAW.** A raw `WITHDRAW` lets the address that broadcast
`DEPLOY` move custody without running this contract. This template omits
`meta.ownerWithdraw`, so `OWNER_WITHDRAW_OPT_IN` refuses that path only when the
rule was active at the deploy block. An earlier deployment still trusts its
deployer with the item and live bids.

## Tests

`english_auction.test.js` runs the real template through the VM (Node 22 /
isolated-vm):

```
cd xchain-vm && npx mocha --timeout 0 ../xchain-contracts/englishAuction/english_auction.test.js
```

## License

MIT - fork it, ship it, change it. (The XChain *platform* is AGPL-3.0; these
*templates* are deliberately permissive so you can build proprietary contracts
on top.)
