# Dutch Auction

A descending-price auction. A seller locks an item at a starting price that
falls linearly, block by block, to a floor - then holds there. There's no
bidding: the *first* buyer willing to pay the price in effect at their
transaction's block gets the item, at that price, right then.

Same custody model as `escrow`/`englishAuction`, but simpler in one respect:
because only ever one purchase can succeed, there are no losing bids to
refund - the entire sale settles in a single `buy()` call. It borrows the
vesting template's linear-curve-anchored-at-fund idiom, just running the curve
downward instead of up.

## The custody model (the one thing to understand first)

XChain has **no `msg.value`**. Tokens enter a contract only via a separate
**`DEPOSIT`**; logic runs via **`EXECUTE`**. Fund the item and attempt a
purchase the same way, both in one transaction, with **`BATCH`**. The two
commands still settle independently: a `BATCH` is **not** atomic, so an `EXECUTE`
that fails does not undo the `DEPOSIT` before it.

```
BATCH( DEPOSIT(auction, ITEM_TICK, 10),        EXECUTE(auction, "fund") )
BATCH( DEPOSIT(auction, BID_TICK, quotedPrice), EXECUTE(auction, "buy")  )
```

`buy()` **never trusts a caller-supplied amount**: it reads the contract's
actual `bidTick` balance and compares it to the asking price *in effect at the
block the transaction lands*. If the deposit exceeds that price (a quote can
go stale between when you read it and when your transaction confirms - the
price only ever moves in the buyer's favor while waiting), the excess is
refunded in the same call. If the deposit falls short, `buy()` refunds the
whole held `bidTick` balance to the caller in the same call, sells nothing and
returns `'underpaid'` (the auction stays `ACTIVE`). It does not revert, because a
revert would leave the deposit in custody for a later caller to collect - see
Attacks we considered.

## Lifecycle

| Method | Who | Effect |
|---|---|---|
| `initialize(seller, itemTick, itemAmount, bidTick, startPrice, endPrice, durationBlocks)` | deployer | Sets immutable terms (`startPrice > endPrice > 0`); status → `INIT`. |
| `fund()` | seller (BATCHed after DEPOSIT) | Verifies the contract holds ≥ `itemAmount` of `itemTick`; starts the price clock from **this** block; status → `ACTIVE`. |
| `buy()` | anyone (BATCHed after DEPOSIT) | Must deposit ≥ the current asking price; item → buyer, price → seller, any excess → buyer, any item held above `itemAmount` → seller, all in one call; status → `SOLD`. A short deposit is refunded to the caller instead, the call returns `'underpaid'` and status stays `ACTIVE`. |
| `cancel()` | seller, only before any purchase | Returns the contract's **held** item balance (at least `itemAmount` on a live auction, including any surplus `fund()` accepted) to the seller; status → `CANCELLED`. Reachable from `INIT` too, so a seller whose `fund()` was rejected can reclaim the deposit. Terminal either way. |
| `info()` | anyone (read-only) | `{ status, currentPrice, startPrice, endPrice }`. |

**Price spelling:** `startPrice` and `endPrice` must be plain fixed-notation
decimals (digits, at most one decimal point with digits on both sides; no
exponent, sign or radix prefix). `initialize()` rejects anything else at deploy,
because `buy()` floors `endPrice` onto the bid tick's decimal grid with string
surgery that presupposes fixed notation. Off-grid is still fine: `100.123456789`
deploys and is floored at sale time.

**Price curve:** `startPrice` at elapsed = 0, falling linearly to `endPrice` at
`durationBlocks` elapsed, then pinned at `endPrice` forever after. Time is
measured in blocks via `getBlockHeight()` (no wall-clock), same as `vesting`.

## Using it (SDK)

```js
// Deploy: 10 units of ITEM, price falls 1000 -> 100 TEST over 100 blocks
await sdk.contracts.deploy({
  source: dutchAuctionSource,
  params: [seller, 'ITEM', '10', 'TEST', '1000', '100', '100']
});

// Seller funds the item
await sdk.batch()
  .deposit({ contractActionIndex: auctionIndex, tick: 'ITEM', quantity: 10 })
  .execute({ contractActionIndex: auctionIndex, method: 'fund' })
  .build();

// Buyer reads info() for the current price, then buys at (at least) that price
await sdk.batch()
  .deposit({ contractActionIndex: auctionIndex, tick: 'TEST', quantity: currentPrice })
  .execute({ contractActionIndex: auctionIndex, method: 'buy' })
  .build();
```

## Attacks we considered

- **Unpayable seller.** Deploy rejects a contract-derived seller. Such an
  address contains `:` and cannot be a SEND destination, so storing one would
  make every `buy()` and `cancel()` revert and strand buyer deposits.
- **Caller lies about the deposit.** `buy()` reads the contract's own balance
  via `getBalance`, never a caller-supplied amount, and computes the required
  price itself from the block height - a caller cannot claim a lower price
  than the one actually in effect.
- **Stale-quote overcharge.** The price only ever *falls* while a transaction
  is in flight, so a buyer who read the price and submitted promptly can only
  ever end up *overpaying relative to a fresher, lower price* - and `buy()`
  refunds any amount above the price actually charged. It can never charge
  more than the quote the buyer paid against.
- **Double-sale.** `buy()` requires `status === ACTIVE` and sets `SOLD` before
  emitting; the state write commits atomically with the emissions, so a second
  `buy()` on an already-sold auction reverts - there is no reentrancy window
  (emissions are deferred and applied by the indexer after the method
  returns).
- **Claiming a stranded underpayment for free.** When a short payment made
  `buy()` revert, the non-atomic `BATCH` kept the deposit in custody, and
  because the price only falls, any caller could later `buy()` with nothing
  deposited once the price reached it: they took the item plus the difference,
  and the seller was paid out of the first buyer's deposit. `buy()` now refunds
  a short payment to its caller in the same call and returns `'underpaid'`, so
  an underpaying `BATCH` leaves nothing behind.
- **Rounding gifting free value.** The asking price is floored onto `bidTick`'s
  decimal grid (`floorToDecimals`) before it's used as both the required
  minimum and the emitted amounts, so the indexer's own half-up
  re-normalization (its bcmath is half-up, not banker's/half-even) can never
  round the seller's payout - or the required
  minimum - up past what was actually deposited. A price the grid floors all the
  way to `0` (a sub-grid `endPrice`, which the constructor cannot reject because
  `bidTick`'s decimals are unreadable at deploy) is refused outright: `buy()`
  requires the floored price to be positive, so the auction reverts with `price
  is below one unit of the bid tick` rather than settling for a zero payment.
- **Unauthorized fund/cancel.** Both require `getSourceAddress() === seller`.
- **Delayed funding shrinking the price schedule.** Same pattern as `vesting`
  and `englishAuction`: the price clock is anchored in `fund()`, not
  `initialize()`, so every auction runs its full advertised curve from the
  block the item actually lands in custody.
- **Rounding / float drift.** All amount comparisons use `xchain.math`
  bignumber ops; the SDK's syntax validator rejects float literals outright.

## Known limitations (by design, for a teaching baseline)

- **A `buy()` that reverts strands its deposit.** An underpayment is refunded,
  but `buy()` still reverts when the auction is not `ACTIVE` (before `fund()`,
  after a sale or after `cancel()`, including a buyer who loses a same-block
  race to another) or when the price floors below one unit of the bid tick,
  and the non-atomic `BATCH` keeps that deposit. `bidTick` sent by a plain
  `DEPOSIT` with no `buy()` stays too. While the auction is `ACTIVE`, the next
  `buy()` caller receives any such stray (refunded with an underpayment, or as
  part of their payment and excess), so a zero-deposit `buy()` can collect it at
  once; after a sale or `cancel()` it is lost for good (`cancel()` only ever
  returns the *item*). Always deposit at least the price you read from `info()`
  in the same transaction as `buy()`.
- **Single item tick, single bid tick.** Only the configured `itemTick` and
  `bidTick` are handled; tokens of any other tick sent to the contract address
  are not recoverable by this template.
- **No reserve beyond `endPrice`.** The price never falls below `endPrice` and
  never expires into an unsellable state - it's a genuine floor, not a
  "cancel if unsold by X" deadline. Use `cancel()` if the seller wants out.
- **An `itemAmount` off the item tick's decimal grid is rejected at `fund()`,
  not at deploy.** The item tick's decimals are unreadable while the contract
  holds none of it, so the constructor can only check that `itemAmount` is a
  plainly spelled positive decimal; the grid check runs at `fund()`, the first
  point the ledger can answer and the last before the price clock starts. The
  check compares values, not spellings, so an `itemAmount` written with
  trailing zeros (`"10.00000000"` on a zero-decimal item) is on the grid. It is
  the item-leg counterpart of the price-leg floor in `buy()`, and it rejects
  rather than flooring: the ledger re-quantises every emitted amount at write
  time, so an off-grid `itemAmount` would deliver less than advertised -
  nothing at all on a 0-decimal tick - while the buyer paid in full. **The cost
  of that choice:** the item deposit has already settled by the time `fund()`
  rejects, and a `BATCH` is not atomic, so batching does *not* roll it back -
  the item sits in the contract whether the seller deposited in the same `BATCH`
  or in a standalone transaction. The recovery is `cancel()`, which is reachable
  from the pre-funded state and returns the contract's held item balance to the
  seller. The same applies to the "insufficient item deposit" rejection. Note
  `cancel()` is terminal: a seller who was merely short and would rather retry
  should deposit the remainder and call `fund()` again.

**Deployer raw WITHDRAW.** A raw `WITHDRAW` lets the address that broadcast
`DEPLOY` move custody without running this contract. This template omits
`meta.ownerWithdraw`, so `OWNER_WITHDRAW_OPT_IN` refuses that path only when the
rule was active at the deploy block. An earlier deployment still trusts its
deployer with the item and payments.

## Tests

`dutch_auction.test.js` runs the real template through the VM (Node 22 /
isolated-vm):

```
cd xchain-vm && npx mocha --timeout 0 ../xchain-contracts/dutchAuction/dutch_auction.test.js
```

## License

MIT - fork it, ship it, change it. (The XChain *platform* is AGPL-3.0; these
*templates* are deliberately permissive so you can build proprietary contracts
on top.)
