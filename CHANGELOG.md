# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- escrow and escrowDelivery gain a buyer `cancel()` while the contract is still in `INIT`, which returns anything held to the buyer, so a deposit made before `fund()` can be recovered.
- crowdsale gains a post-finalization `burnUnsold()` method that permanently removes unallocated sale-token inventory while preserving every successful buyer claim.

### Changed
- escrow and escrowDelivery `initialize()` now reject an `amount` that is not a plain decimal string, because an exponent or signed form could never be matched by a deposit.
- englishAuction remains labeled NOT FOR VALUE while transaction payment provenance awaits Mainnet activation; once active, `bid()` credits only the caller's payment from the same transaction.

### Fixed
- escrowDelivery rejects every colliding buyer, seller, and arbiter pair, and its metadata warns that unrelated delivery-marker substrings can release funds.
- Integer range helpers reject unsafe bounds and values before parsing, and the pattern documentation names requireAddress as a presence check rather than a format validator.
- amm's removeLiquidity floors deposited LP shares to the 8-decimal LP grid, so pool state matches the LP the ledger holds.
- counterpartyBridge `requestClaim` takes an optional page so a burner can read past a flood of other senders' burns, closing the page-1 denial of service (21334).
- treasury bounds proposal state to 64 live records and a fixed terminal archive, limits one proposer to 16 live records, and reclaims abandoned proposals after the configured execution window so proposal traffic cannot permanently exhaust the contract key cap.
- crowdsale reads its sale-token grid through one checked helper, so corrupt persisted decimals cannot silently change buy or claim rounding.
- vesting's `claim()` and `revoke()` payout guards now test the floored amount exactly instead of through the tolerant `math.gt`, so a real sub-tolerance payout is no longer refused as nothing to pay.
- vesting's `fund()` is now grantor-only, `info()` reports the same grid-floored `claimable` amount that `claim()` can pay, and `revoke()` preserves every whole tick unit for the grantor or beneficiary instead of stranding rounding dust.
- crowdsale's `claim()` and `refund()` now recognize every nonzero accepted contribution exactly, including amounts below the math comparison tolerance; its permanently locked unsold sale-token inventory is also documented as a known limitation.
- englishAuction's and dutchAuction's `cancel()` is now reachable from the pre-funded state and returns the contract's held item balance, so a seller whose `fund()` was rejected can reclaim the deposit instead of losing it.
- Both auction templates' `fund()` comments and READMEs no longer claim batching avoids the stranded-deposit exposure; it does not, because a `BATCH` is not atomic.
- priceBetTimed's `settle()` and `reclaim()` read the cursor-to-tip round range instead of the tip's timestamp, closing a payout flip and a false void when a round carries an earlier timestamp than the round before it.
- The policy generator rejects a royalty leg address the chain cannot decode, instead of emitting a guard that denies every `ORDER_CREATE`/`SWAP_CREATE` for the token once bound.
- `patterns/README.md` states that a `SWEEP` guard receives the sweep destination in `to`; only `AIRDROP` and `DIVIDEND` pass an empty recipient.
- The pattern library and policy generator point at the current `xchain-documentation` filenames.
- The pattern VM-coverage gate checks every helper rather than one per file, and the e2e suite now runs the seven helpers that had lint coverage only.

## [0.17.0] - 2026-09-10

### Added
- Every template now exports a `meta` block (name, description, version) as its first key, which the chain requires at deploy and which wallets and explorers show beside the contract address.
- The policy generator emits a `meta` block on every generated guard, defaulted from the policy config and overridable field by field.

### Fixed
- The `onDelivery` and `onPrice` callback abis declare the indexer's four-slot attestation preamble.

## [0.15.0] - 2026-09-07

### Fixed
- dutchAuction's `buy()` now reverts when the decayed asking price floors below one unit of the bid token's decimal grid, closing a path that handed the item to a caller who paid nothing.
- priceBetTimed's `accept()` now refuses a match on a pair with no readable oracle tip, closing a path where the scan cursor started below the host's preload floor and locked both stakes permanently.
- The cardDispenser deploy note reflects the wired balance reader.
- Corrected a 0.11.0 release note that claimed an English auction leader's self-raise no longer reverts; it still reverts, and a top-up batched behind the rejected bid stays in the contract (see "Known limitations" in `englishAuction/README.md`).
- Corrected the 0.11.0 deployer-integer note, which omitted englishAuction from the templates whose constructor integers gained canonical range validation.
- Corrected the custody documentation across the library README and every template: a `BATCH(DEPOSIT, EXECUTE)` is not atomic, and a reverted `EXECUTE` leaves the `DEPOSIT` standing; "atomic" now means only the intra-`EXECUTE` state-and-emission scope.
- amm's README documents the stranded-deposit footgun under "Attacks we considered", and `amm.test.js` pins it: a reverted `swap()` leaves its deposit in pool custody and the next trader is credited it.

## [0.11.0] - 2026-08-25

### Added
- stableVault's initialize now accepts a stableDecimals parameter (0-18, default 8) to set the decimal grid of the stable asset it issues.

### Fixed
- Deployer-supplied integer parameters (deadlines, durations, decimals) across escrow, escrowDelivery, vesting, crowdsale, dutchAuction, and englishAuction are now validated as canonical in-range integers, closing a gap where a malformed value could deploy a contract on terms the deployer never intended.
- escrowDelivery no longer accepts a malformed deadline that could let a buyer bypass the seller/arbiter settlement path and reclaim the full escrowed balance early.
- The card dispenser no longer advances a buyer's paid counter past refunded or swept balances.
