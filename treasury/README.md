# Treasury

A poll-governed community treasury with a timelock and a guardian veto. Anyone
can deposit. Contract-controlled exits require a proposal that a binding `VOTE`
poll approved and a waiting period every holder can see coming. Deployments made
before `OWNER_WITHDRAW_OPT_IN` still trust the deployer as described below.

## Why this template exists

In July 2026 an attacker spent $4.4M buying BONK, submitted a proposal to send
themselves $20M from the BonkDAO treasury, and passed it in a vote where 7 of
18,000+ eligible wallets participated. Nothing was hacked: the governance system
executed exactly as parameterized, and the transfer fired the moment the vote
closed. The failure was structural: quorum was cheap relative to the prize,
nobody saw the proposal, and there was no delay between "passed" and "paid".

This template is the safe-by-default counter-design. It stacks four defenses:

1. **Proposal gate.** Only holders of the governance token (at least
   `minProposeBalance` of it) can put a spend proposal in the queue.
2. **Poll binding (guardian mode).** A poll must be explicitly bound to its
   proposal by the guardian before it finalizes. A hostile look-alike poll can
   never arm anything.
3. **Timelock.** An armed proposal waits `timelockBlocks` before it can
   execute. The pending transfer (recipient, tick, amount) is public contract
   state for the whole window.
4. **Guardian veto.** The guardian can kill a proposal at any point before
   execution.

## Why the guardian exists (read before choosing `open` mode)

The `VOTE` finalization callback tells a contract *that* a poll passed, but the
protocol now also tells it *which token voted*: the poll's `TICK` arrives as a
callback argument and on the `xchain.getPollResult` snapshot. `arm()` and
`executeProposal()` both pin it to `govTick`, so a worthless token the attacker
minted and fully controls, pointed at this treasury via `CALLBACK_CONTRACT`,
cannot arm anything in either mode.

What no protocol surface reports is whether the poll's *gates* were real, and
that is what is left for a human to check.

The protocol makes a binding poll set `QUORUM` and `MIN_VOTERS`, but their
size is the poll creator's choice and `arm()` sees only met/not-met flags.
Nothing on-chain says which option index the poll's own text called "approve"
either, so a poll over the *governance* token can still be shaped to pass on
almost no turnout.

- **`guardian` mode (recommended):** a poll can only arm the proposal it was
  bound to via `approvePoll()`, and only the guardian can bind. The guardian
  verifies the poll off-chain before binding: real `QUORUM` and `MIN_VOTERS`,
  option 0 is the approval option, the question says what it claims to say.
  Fail-closed: an unbound poll is inert no matter how it voted.
- **`open` mode:** any passing governance-token poll that names a live proposal
  arms it. The timelock plus veto window is the only barrier between a
  low-turnout poll and the funds. Choose this only with an actively watching
  guardian and holders who will see the pending transfer in time. "Watch and
  react" is exactly what failed at BonkDAO; prefer `guardian` mode.

The guardian should be a multi-party address in production. It can censor
proposals (refuse to bind, veto) but the guardian role itself cannot move funds.
The separate raw deployer `WITHDRAW` path is described under known limitations.

## Lifecycle

| Method | Who | Effect |
|---|---|---|
| `initialize(guardian, govTick, timelockBlocks, executeWindowBlocks, minProposeBalance, mode)` | deployer | Sets immutable config. `mode` is `"guardian"` or `"open"`. Runs once: a later call reverts with `already initialized`. |
| `propose(recipient, tick, amount, memo)` | any `govTick` holder with ≥ `minProposeBalance` | Records proposal N; status `PROPOSED`. Returns the id. A proposal must arm within `executeWindowBlocks`. Reverts unless `recipient` is 14 to 90 letters and digits, `tick` is 1 to 250 characters with no `\|` or `;`, `amount` is at most 64 characters, and `memo` is at most 250 characters with no `\|` or `;`. |
| `approvePoll(proposalId, pollIndex)` | guardian (guardian mode only) | Binds the verified poll to the proposal. |
| `arm(...)` | the poll finalization callback only | Set as the binding poll's `CALLBACK_METHOD`. Verifies the result and starts the timelock; status `ARMED`. |
| `veto(proposalId)` | guardian | Kills a `PROPOSED` or `ARMED` proposal; status `VETOED`. |
| `cancel(proposalId)` | proposer | Withdraws a not-yet-armed proposal; status `CANCELLED`. |
| `executeProposal(proposalId)` | anyone | After the timelock, inside the execution window: re-verifies the poll via `getPollResult`, then sends exactly (recipient, tick, amount); status `EXECUTED`. |
| `info()` | anyone (read-only) | Config and proposal count. |
| `proposalInfo(proposalId)` | anyone (read-only) | A live proposal record or one of the 16 most recent compact terminal summaries; reports `EXPIRED` when a live proposal's applicable window passed. |

Proposal state is bounded. At most 64 proposals can be live at once, and one
address can hold at most 16 of those slots. A `PROPOSED` record that has not
armed after `executeWindowBlocks` is expired; an `ARMED` record expires after
its timelock and execution window. The next `propose()` removes expired
records before checking either cap. The live index stores only each id,
proposer, creation height, armed height and bounded amount, so admission and
expiry never read full proposal records. `cancel`, `veto`, and successful execution
remove the full record immediately and rotate a compact outcome into a
16-entry archive stored under one state key. The immutable action history is
the source for older or full terminal proposal details. Compact summaries keep
the status, proposer, heights, paid amount, and voted amount.

`propose(...)` requires `amount` to be a **plain fixed-notation decimal**
(digits, at most one decimal point with digits on both sides). It is a
notation check, not a grid check: `executeProposal` floors the payout onto
the tick's decimal grid, and that flooring is exact string surgery which
assumes fixed notation. Fed `'1.23456789e2'` it returns `1.23456789` for a
value of `123.456789`, so a poll-approved transfer would pay 1% of its
mandate while `rec.paid` recorded the underpayment, leaving the audit trail
agreeing with the wrong number. The check sits at `propose` rather than at
execute so a rejected term can never strand an armed proposal.

`initialize(...)` requires `timelockBlocks` and `executeWindowBlocks` to be
canonical base-10 integers in `[1, 1000000]` blocks. That is a shape check,
not a value parse: a radix-less `parseInt` silently re-measures `'1e3'` as
`1` and `'0x10'` as `16`, so a deployer who asked for a 1000-block timelock
would have armed a 1-block one, defense #3 would collapse, and the pending
transfer every holder is meant to see coming would be executable almost
immediately.

Every `proposalId` argument, including the poll's `CALLBACK_PARAMS =
[proposalId]`, must be the canonical decimal id exactly as `propose()` returned
it (for example `"10"`). Any other spelling (`"1e1"`, `"010"`, `"10.0"`, `"+10"`)
reverts with `unknown proposal` instead of resolving to some other proposal, so
a guardian's `approvePoll` and a poll's visible id always bind the proposal they
name.

`approvePoll`'s `pollIndex` follows the same rule: it must be the poll's
canonical decimal index (for example `"501"`). `arm()` matches the bound index
exactly against the one the poll callback carries, so any other spelling
(`"0501"`, `"5.01e2"`, `"+501"`) reverts at bind time, while the guardian can
still correct it, instead of binding a poll that could never arm.

Funding needs no method call: `DEPOSIT` any tick to the contract address at any
time.

## Creating the governance poll

The proposer (or anyone) creates a binding `VOTE` v0 poll that follows these
conventions, then (guardian mode) asks the guardian to bind it:

- `TICK` = the governance token, spelled exactly as `govTick` was at deploy.
  `arm()` compares the two as strings and reverts on any other electorate.
- `OPTIONS`: the approval option **first**. `arm()` rejects any winner other
  than option 0, so multi-option and "reject" polls cannot move funds. The
  protocol breaks an exact weight tie toward the lowest option index, so a
  tied poll reports option 0 as its winner and **arms**; `executeProposal()`
  then refuses to pay unless option 0 strictly outweighs every other option.
  Only a strict plurality is enforced: a community that wants more must
  express it through the poll's `QUORUM` and option design.
- Set `QUORUM` and `MIN_VOTERS`. The protocol requires both on a binding poll
  (`QUORUM` > 0, `MIN_VOTERS` >= 1, under `VOTE_BINDING_MINIMUMS`) but leaves
  their size to the poll creator, and the callback carries only met/not-met
  flags, so `arm()` cannot tell a real gate from a token-sized one (`QUORUM`
  0.000001, `MIN_VOTERS` 1). A poll created before that requirement activated
  can carry no gates at all, which also reads as met. The guardian checks the
  sizes before binding. Size the quorum so that buying it costs more than the
  treasury holds.
- `WEIGHT_MODE`: prefer `time_weighted`. It weights by holdings over a window,
  so tokens bought the day of the vote count for little; this directly defeats
  the buy-then-vote pattern.
- `CALLBACK_CONTRACT` = this contract's deploy action index,
  `CALLBACK_METHOD` = `"arm"`, `CALLBACK_PARAMS` = `[proposalId]` and nothing
  else, `CALLBACK_ON` = `"pass"` (the default), and a `GAS_ESCROW` that covers
  `arm()`'s execution. `arm()` pins the callback's argument count, so a spare
  param reverts rather than shifting the id it reads.

## Attacks we considered

- **The BonkDAO raid (buy tokens, pass your own spend).** In guardian mode the
  hostile poll never binds. In open mode it arms, but the transfer sits in
  public state for `timelockBlocks` while the guardian (or a holder alerting
  the guardian) vetoes. The poll conventions above (real quorum,
  `time_weighted`) raise the cost of even getting that far.
- **Spoofed poll on a junk token.** `arm()` pins the poll's `TICK` to `govTick`
  and `executeProposal()` re-checks it against the on-chain poll snapshot, so a
  poll over any other token is inert in both modes. Guardian mode adds the
  binding step on top.
- **Calling `arm()` directly.** The injected callback's `SOURCE` is the
  contract's own address, which no user action and no other contract's
  `emit.execute` can present (an emitted sub-action's source is the *emitting*
  contract). `arm()` requires exactly that identity, and this contract never
  calls itself.
- **Pointing a poll at `veto`/`approvePoll` instead.** Those methods check the
  caller against the stored guardian address; the callback identity (the
  contract's own address) fails that check.
- **Double execution.** `executeProposal` writes the terminal `EXECUTED` status
  in the same atomic scope as the `SEND` (emissions are deferred and applied
  with the state writes), so a second call sees the terminal status and
  reverts.
- **Executing a stale mandate.** An armed proposal that outlives
  `executeWindowBlocks` can never execute (reads as `EXPIRED`). Yesterday's
  vote cannot fire years later.
- **Reorg games at the finalize boundary.** `executeProposal` re-verifies the
  poll through `xchain.getPollResult`, which only exposes polls finalized in a
  strictly earlier block; the timelock guarantees execution is past that
  horizon, so the payout cross-checks the on-chain frozen tally, not just the
  armed state.
- **Queue spam.** `propose` requires `minProposeBalance` of the governance
  token, and the contract's own callback identity is explicitly barred from
  proposing. One address can occupy no more than 16 of the 64 live slots, and
  an abandoned unarmed proposal releases its slot after
  `executeWindowBlocks`, so the contract's state-key budget stays bounded.
  The caps are per address, not per stake: `propose` reads the governance
  balance only at the moment it runs, so one holder can move the same balance
  between addresses and fill all 64 slots until those unarmed proposals go
  stale, and every other holder is refused meanwhile; the same holder can
  retake the slots once they go stale, every `executeWindowBlocks`. From template
  version 1.9.0, stored record size does not affect this scan. Earlier versions
  allowed an oversized `tick` or `amount` to push later `propose()` calls past
  their gas ceiling, including the expiry scan; the guardian must veto each such
  record to recover. Funds are not at risk, since arming and execution are unaffected. The guardian's `veto` frees one
  slot per call; a fork that needs Sybil resistance should tie each live slot
  to its own locked or bonded balance.

## Known limitations (by design, for a teaching baseline)

- **The deployer can raw-WITHDRAW custody where owner WITHDRAW is allowed.**
  A raw `WITHDRAW` moves contract custody to the address that broadcast `DEPLOY`
  without running this code. This template omits `meta.ownerWithdraw`, so
  `OWNER_WITHDRAW_OPT_IN` refuses that path only when the rule was active at the
  deploy block. An earlier deployment still lets its deployer empty the treasury
  without a proposal, poll, timelock or veto. Compare the deploy block with the
  activation for that network before depositing.
- **The poll's gates are not verifiable on-chain.** Repeated because it is the
  big one: `QUORUM` and `MIN_VOTERS` must be set on a binding poll, but a
  token-sized gate reports as met exactly like a real one, and the option
  labels are not on-chain text this contract can read, so a
  poll can satisfy every check `arm()` can make and still be a low-turnout
  raid. Verifying that is the guardian's job, which is why `guardian` is the
  recommended mode. (The *electorate* half of this limitation is now closed:
  the protocol delivers the poll's `TICK`, and `arm()` pins it to `govTick`.)
- **The recipient check is shape-only.** `propose()` cannot verify a checksum
  or network, so a well-formed but invalid address still arms and then fails
  at execution until the proposal expires or is vetoed. A recipient can also
  refuse a payout that carries no memo (an address that requires one), or by
  a tick allow or block list or a transfer controller. A memo-less proposal is
  sent memo-less, never under an invented memo, so a payout to an exchange or
  custodian must carry the memo that recipient needs. Guardians should check
  the recipient and memo before calling `approvePoll`.
- **One transfer per proposal.** No batching, no streaming; deploy the vesting
  template from a proposal's recipient address if you need scheduled release.
- **The guardian can censor.** It cannot steal, but it can refuse to bind or
  veto everything. That is the intended trade for surviving voter apathy;
  communities that reject it should run `open` mode with a large timelock and
  real monitoring.
- **No quorum introspection.** The contract sees only met/not-met flags, never
  the gate sizes, so a token-sized gate reads "met". Poll hygiene is the
  guardian's job (guardian mode) or the community's (open mode).
- **A tied poll still arms.** The finalization callback carries only the
  winning option's index, not per-option weights, so `arm()` cannot see a tie;
  `executeProposal()` catches it from the poll snapshot and never pays out.
  Until then the proposal reads `ARMED` for the whole timelock: the guardian
  can veto it, and otherwise it expires with the execution window.

## Tests

`treasury.test.js` runs the real template through the VM (Node 22 /
isolated-vm):

```
cd xchain-vm && npx mocha --timeout 0 ../xchain-contracts/treasury/treasury.test.js
```

## License

MIT. Fork it, ship it, change it. (The XChain *platform* is AGPL-3.0; these
*templates* are deliberately permissive so you can build proprietary contracts
on top.)
