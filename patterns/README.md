# Contract Pattern Library

Small, audited, **copy-paste** building blocks for XChain contracts - the
idioms the [templates](../README.md) use, factored out so you can drop them into
your own contract.

XChain contracts are a single self-contained JavaScript blob with **no imports
and no npm at runtime**, so these aren't a package you depend on - they're
vetted source you paste in. Each file is a set of top-level helper functions
that take `xchain` as their first argument (the same shape as the templates'
own `settle` / `vestedAmount` helpers).

## How to use

Paste the helpers you need **above** your `module.exports` (top-level function
declarations are hoisted, so your methods can call them), then call them inside
your methods:

```javascript
// --- pasted from access-control.js + state-machine.js ---
function requireUninitialized(xchain, key) {
    xchain.require(xchain.state.get(key) === null, 'already initialized');
}
function onlyOwner(xchain) {
    xchain.require(xchain.getSourceAddress() === xchain.state.get('owner'), 'caller is not the owner');
}
function requireStatus(xchain, expected) {
    var current = xchain.state.get('status');
    xchain.require(current === expected, 'invalid state: expected ' + expected + ', got ' + current);
}
function setStatus(xchain, next) { xchain.state.set('status', next); }

module.exports = {
    initialize: function (xchain) {
        requireUninitialized(xchain, 'owner');   // FIRST: EXECUTE can call initialize again
        xchain.state.set('owner', xchain.getInputParam(0));
        xchain.state.set('status', 'OPEN');
    },
    close: function (xchain) {
        onlyOwner(xchain);
        requireStatus(xchain, 'OPEN');
        setStatus(xchain, 'CLOSED');
    }
};
```

Paste only the helpers you actually call - every byte counts against the 64 KB
code ceiling.

**Always guard `initialize`.** `initialize` is an ordinary exported method, and
EXECUTE dispatches any exported method, so an unguarded `initialize` lets anyone
call it again, name themselves owner and then pass `onlyOwner` (for example to
withdraw custody). Make `requireUninitialized(xchain, key)` its first line, where
`key` is a state key `initialize` always sets and no method ever deletes, such as
`'owner'`. A second call then reverts with `already initialized` and changes
nothing. Every template in this repo carries the same guard.

## The patterns

| File | Helpers | Use it for |
|---|---|---|
| [access-control.js](./access-control.js) | `requireUninitialized` · `onlyOwner` · `isOwner` · `onlyRole` | run `initialize` once, then gate methods to the owner or a named role |
| [pausable.js](./pausable.js) | `whenNotPaused` · `isPaused` · `setPaused` | an owner-controlled circuit breaker |
| [safe-transfer.js](./safe-transfer.js) | `heldBalance` · `requireHeld` · `depositedSince` · `floorToDecimals` · `tickDecimals` | size transfers from real holdings, never caller input, and floor them onto the tick's grid (`requireHeld` needs `isAtLeastExact` pasted too) |
| [validation.js](./validation.js) | `requireAddress` · `requirePositive` · `isAtLeastExact` · `exceedsExactly` · `isPositiveExact` · `requirePlainDecimal` · `requireEnum` · `requireIntInRange` | validate method inputs up front; compare amounts exactly |
| [state-machine.js](./state-machine.js) | `requireStatus` · `requireStatusIn` · `setStatus` | an explicit `status` lifecycle with guarded transitions |

`xchain.math.gt` / `gte` / `lt` / `lte` / `eq` / `compare` treat two values within
`max(1e-12 × larger magnitude, 1e-15)` as equal. That is fine for a positivity check
against `'0'`, but a custody, cap or payment guard must use `isAtLeastExact`: a
tolerant `gte(held, total)` arms a contract that holds a few base units less than
it has promised to pay.

Every helper here passes `xchain-lint` clean (no banned APIs, no float math, ES2020).
Run the linter on your finished contract before deploying:

```bash
node ../xchain-vm/bin/lint.js my-contract.js
```

## Coming from OpenZeppelin

If you know OpenZeppelin, find the building block by the name you already use.
These are **OZ-equivalents**, not the OZ contracts: XChain contracts are a single
import-free JS blob, so you paste the helper, you do not depend on a package. For
several OZ contracts the answer is "you don't need it" - a native protocol action
or the deferred-emission model already covers it. A machine-readable version of
this table lives in [oz-aliases.json](./oz-aliases.json), kept row-for-row in
step with the table by `oz-aliases.test.js` and intended for docs and
Solidity-to-XChain on-ramp tooling.

| OpenZeppelin | XChain equivalent | Where |
|---|---|---|
| `Ownable` | `onlyOwner` / `isOwner` | [access-control.js](./access-control.js) |
| `Ownable2Step` | `onlyOwner` to offer, `onlyRole` on a `pendingOwner` state key to accept (no native two-step helper) | [access-control.js](./access-control.js) |
| `AccessControl` | `onlyRole` | [access-control.js](./access-control.js) |
| `Initializable` | `requireUninitialized` as the first line of `initialize` | [access-control.js](./access-control.js) |
| `Pausable` | `whenNotPaused` / `isPaused` / `setPaused` (or token-wide `SLEEP`) | [pausable.js](./pausable.js) |
| `SafeERC20` | `heldBalance` / `requireHeld` / `depositedSince` | [safe-transfer.js](./safe-transfer.js) (+ `isAtLeastExact` from [validation.js](./validation.js)) |
| `Address` | `requireAddress` (presence only; no format validation) | [validation.js](./validation.js) |
| `Enumerable` / `EnumerableSet` | `requireEnum` (compose keys in the flat state store; no set type) | [validation.js](./validation.js) |
| `ReentrancyGuard` | **not needed** - deferred emissions (see below) | - |
| `SafeMath` | **not needed** - built-in `xchain.math.*` bignumber, floats rejected at deploy | - |
| `ERC20` | **not a contract** - native `ISSUE` + `SEND` | protocol action |
| `ERC721` | **not a contract** - `ISSUE` with `DECIMALS=0`, `LOCK_MAX_SUPPLY=1` | protocol action |
| `ERC2981` (royalties) | **controller-bound token** - `ISSUE` v6 binds a guard | protocol action |

For the full concept map (`msg.sender`, `msg.value`, `mapping`, `modifier`, and
worked side-by-side examples), see **Solidity to XChain** in
`xchain-documentation/developer-guide/solidity-to-xchain.md`.

## You do NOT need a reentrancy guard

If you're coming from Solidity, you'll reach for a `nonReentrant` modifier.
**XChain doesn't need one - reentrancy is impossible by construction.**

- Token emissions (`emit.send`, `emit.mint`, …) are **deferred**: they're queued
  during your method and applied **after** it returns. A contract cannot observe
  the effect of its own emission mid-execution, and `getBalance()` reflects state
  as of the start of execution. Normalize the returned `balance` with
  `xchain.math.add(balance, "0")` before using it because the raw balance can use
  exponent notation such as `"5e-7"`.
- Cross-contract calls (`emit.execute`) are also **deferred, not inline**: the
  callee runs after your method finishes, in the order you emitted, within the
  same atomic scope - it sees your already-committed state and there is no return
  value. There is no synchronous re-entry to exploit.

The discipline that replaces a reentrancy guard is simply **commit state before
emitting** - set your terminal status / delete the per-caller record first, then
emit. The `state-machine` and `safe-transfer` patterns encode exactly that
ordering. If any emitted action later fails validation, the whole execution
(state changes *and* emissions) is rolled back atomically.

## Writing a controller `guard`: bulk moves are invoked once per tick

If your contract is a token controller (bound via `ISSUE` v6, see
`xchain-documentation/protocol/controller-bound-tokens.md`), remember that bulk
distribution actions invoke your `guard` **once per controlled tick, on the
sender's aggregate outbound move**, never once per recipient. That is a
deliberate protocol property (bounded VM work, no recipient-side griefing of a
whole drop).

The recipient slot differs by action, and the difference is what decides whether
recipient-side policy is enforceable at all:

- `AIRDROP` and `DIVIDEND` fan out to many holders, so `to` is **empty**: `from`
  is the distributor and `amount` is the total leaving the sender.
- A `SWEEP` has exactly ONE destination, so `to` is the sweep **destination**
  (`from` is the sweep source, `amount` is the balance moving for that tick).
  The synthetic `SWEEP_OWNERSHIP` invocation carries the same `from` and `to`
  with an empty `amount`. A guard therefore CAN gate where a sweep sends a
  controlled balance or hands over a deed. This is still one invocation per
  tick, not per recipient: a sweep simply has a single recipient.

Do not write per-recipient allowlist logic into the `AIRDROP` / `DIVIDEND`
branch of a guard; it will never see individual recipients. Receive-side policy
for those belongs in **transfer restrictions** instead: enforce holder
eligibility in the `transfer` guard on the token's subsequent `SEND`s and
listings (an unapproved holder's dropped balance is inert), or deny the
aggregate to force individually guarded `SEND`s. Accounts that want to refuse
unsolicited direct sends use an inbound `ADDRESS` `transfer` binding, which
likewise does not gate bulk drops.

## License

[MIT](../LICENSE.md), fork freely, including into closed-source contracts.
