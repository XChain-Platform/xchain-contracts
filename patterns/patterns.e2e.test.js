// SPDX-License-Identifier: MIT
//
// XChain Platform: Contract Pattern Library
// patterns.e2e.test.js: proves the pattern HELPERS actually run in the VM
// (patterns.test.js only lint/compile-checks them).
//
// Builds a small "vault" contract by concatenating EVERY REAL pattern source
// file (discovered, not listed, so a new pattern cannot ship without compiling
// in the isolate) and exercises onlyOwner / whenNotPaused / requireStatus+setStatus
// / requireAddress / requirePositive / heldBalance through the xchain-vm E2E
// harness (isolated-vm / Node 22).
//
//   cd xchain-vm && npx mocha --timeout 0 ../xchain-contracts/patterns/patterns.e2e.test.js

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const registerValidatorSuites = require('./patterns_e2e/validator_suites');
const registerNonFiniteAmounts = require('./patterns_e2e/non_finite_amounts');

const VM_DIR = path.join(__dirname, '..', '..', 'xchain-vm');
let XChainVM, E2EHarness, assertSuccess, assertReverted, assertEmittedActions,
    assertBalance, assertContractBalance, assertContractState;
try {
    XChainVM = require(path.join(VM_DIR, 'src', 'index.js'));
    ({ E2EHarness } = require(path.join(VM_DIR, 'test', 'e2e', 'helpers', 'harness.js')));
    ({ assertSuccess, assertReverted, assertEmittedActions,
       assertBalance, assertContractBalance, assertContractState }
       = require(path.join(VM_DIR, 'test', 'e2e', 'helpers', 'assertions.js')));
} catch (e) { XChainVM = null; console.log('Skipping pattern e2e: xchain-vm harness not available (need adjacent xchain-vm install on Node 22)'); }

// Concatenate the actual pattern helpers, then a contract that uses them.
// Discovered by the SAME predicate patterns.test.js and bin/xchain-contracts.js
// listAvailable() use, never enumerated: a literal roster here would let a sixth
// patterns/*.js be listed, scaffolded and linted while never once compiling
// inside the isolate, with every gate green. Sorted for a deterministic blob;
// the pattern files are all top-level function declarations, so concatenation
// order does not affect resolution. test/gate-wiring.test.js asserts, VM-free,
// that those names stay unique and that every helper is actually called below.
const PATTERN_FILES = fs.readdirSync(__dirname)
    .filter(f => f.endsWith('.js') && !f.endsWith('.test.js'))
    .sort();
assert.ok(PATTERN_FILES.length > 0,
    'no pattern sources discovered in patterns/; the vault would be composed from an ' +
    'empty helper blob and every assertion below would prove nothing');
const HELPERS = PATTERN_FILES
    .map(f => fs.readFileSync(path.join(__dirname, f), 'utf8'))
    .join('\n');

const VAULT = HELPERS + '\n' + `
module.exports = {
    initialize: function (xchain) {
        requireUninitialized(xchain, 'owner');
        var owner = xchain.getInputParam(0);
        var tick  = xchain.getInputParam(1);
        requireAddress(xchain, owner, 'owner required');
        requireAddress(xchain, tick, 'tick required');
        xchain.state.set('owner', owner);
        xchain.state.set('tick', tick);
        xchain.state.set('paused', 'false');
        setStatus(xchain, 'OPEN');
    },
    pause:   function (xchain) { onlyOwner(xchain); setPaused(xchain, true);  },
    unpause: function (xchain) { onlyOwner(xchain); setPaused(xchain, false); },
    // Owner sweeps the full held balance to a recipient, once, while OPEN + not paused.
    withdraw: function (xchain) {
        onlyOwner(xchain);
        whenNotPaused(xchain);
        requireStatus(xchain, 'OPEN');
        var to = xchain.getInputParam(0);
        requireAddress(xchain, to, 'recipient required');
        var tick   = xchain.state.get('tick');
        var amount = heldBalance(xchain, tick);
        requirePositive(xchain, amount, 'nothing to withdraw');
        setStatus(xchain, 'CLOSED');   // commit BEFORE emit
        xchain.emit.send({ destination: to, tick: tick, quantity: amount });
    }
};`;

const OWNER = 'owner', STRANGER = 'stranger', RECIPIENT = 'recipient';
const ADDR = 'C:BTC:1', TICK = 'TEST';

const run = (h, method, params, caller) => h.execute({ contractAddress: ADDR, method, params, caller });

let h;

async function deployVault() {
    h = new E2EHarness(XChainVM);
    h.seedBalance(OWNER, 'XCHAIN', '1000000');
    h.seedBalance(STRANGER, 'XCHAIN', '1000000');
    h.seedBalance(OWNER, TICK, '500');
    await h.deploy({ code: VAULT, deployer: OWNER, contractAddress: ADDR, params: [OWNER, TICK] });
}

async function fund(amount) {
    h.deposit(OWNER, ADDR, TICK, amount || '500');
}

// EXECUTE dispatches initialize like any method, so a stranger's replay naming
// themselves owner must revert, leave every state key as it was, and leave custody
// with the real owner.
async function replayedInitialize() {
    await deployVault();
    await fund('500');
    const before = JSON.stringify(h.ledger.getContractState(ADDR));
    assertReverted(await run(h, 'initialize', [STRANGER, TICK], STRANGER), 'already initialized');
    assert.strictEqual(JSON.stringify(h.ledger.getContractState(ADDR)), before, 'a refused initialize must leave state untouched');
    assertContractState(h.ledger, ADDR, 'owner', OWNER);
    assertReverted(await run(h, 'withdraw', [STRANGER], STRANGER), 'not the owner');
    assertContractBalance(h.ledger, ADDR, TICK, '500');
    assertSuccess(await run(h, 'withdraw', [RECIPIENT], OWNER));
    assertBalance(h.ledger, RECIPIENT, TICK, '500');
}

(XChainVM ? describe : describe.skip)('Patterns: composed vault (helpers execute)', function () {
    this.timeout(0);

    it('happy path: owner withdraws the held balance (safe-transfer + state-machine)', async function () {
        await deployVault();
        await fund('500');
        const r = await run(h, 'withdraw', [RECIPIENT], OWNER);
        assertSuccess(r);
        assertEmittedActions(r, [{ action: 'SEND', params: { destination: RECIPIENT, tick: TICK, quantity: '500' } }]);
        assertContractBalance(h.ledger, ADDR, TICK, '0');
        assertBalance(h.ledger, RECIPIENT, TICK, '500');
        assertContractState(h.ledger, ADDR, 'status', 'CLOSED');
    });

    it('onlyOwner: a stranger cannot withdraw', async function () {
        await deployVault();
        await fund('500');
        assertReverted(await run(h, 'withdraw', [STRANGER], STRANGER), 'not the owner');
        assertContractBalance(h.ledger, ADDR, TICK, '500'); // untouched
    });

    it('whenNotPaused: paused vault blocks withdraw, unpause restores it', async function () {
        await deployVault();
        await fund('500');
        assertSuccess(await run(h, 'pause', [], OWNER));
        assertReverted(await run(h, 'withdraw', [RECIPIENT], OWNER), 'paused');
        assertSuccess(await run(h, 'unpause', [], OWNER));
        assertSuccess(await run(h, 'withdraw', [RECIPIENT], OWNER));
        assertBalance(h.ledger, RECIPIENT, TICK, '500');
    });

    it('requireStatus: withdraw is once-only (CLOSED blocks a second sweep)', async function () {
        await deployVault();
        await fund('500');
        assertSuccess(await run(h, 'withdraw', [RECIPIENT], OWNER));
        assertReverted(await run(h, 'withdraw', [RECIPIENT], OWNER), 'invalid state');
    });

    it('requirePositive: withdraw with nothing deposited reverts', async function () {
        await deployVault();
        assertReverted(await run(h, 'withdraw', [RECIPIENT], OWNER), 'nothing to withdraw');
    });

    it('requireUninitialized: a second initialize from a stranger reverts and changes nothing', replayedInitialize);

    it('requireAddress: initialize rejects an empty owner', async function () {
        const bad = new E2EHarness(XChainVM);
        bad.seedBalance(OWNER, 'XCHAIN', '1000000');
        const r = await bad.deploy({ code: VAULT, deployer: OWNER, contractAddress: 'C:BTC:2', params: ['', TICK] });
        assert.strictEqual(r.success, false, 'deploy with empty owner should revert in initialize');
    });
});

const INTVALIDATOR = HELPERS + '\n' + `
module.exports = {
    initialize: function (xchain) {
        requireIntInRange(xchain, xchain.getInputParam(0), 1, 1000000, 'deadlineBlocks');
        xchain.state.set('ok', 'true');
    }
};`;

const DECIMALVALIDATOR = HELPERS + '\n' + `
module.exports = {
    initialize: function (xchain) {
        var amount = xchain.getInputParam(0);
        requirePositive(xchain, amount, 'amount');
        requirePlainDecimal(xchain, amount, 'amount');
        xchain.state.set('amount', amount);
    }
};`;

registerValidatorSuites({
    INTVALIDATOR, DECIMALVALIDATOR, XChainVM, E2EHarness, OWNER, assert
});

// test/gate-wiring.test.js fails on any patterns/*.js helper no contract here calls. This
// companion calls the rest the vault and both validators above skip, among them onlyRole,
// requireHeld, depositedSince and requireEnum (AccessControl, SafeERC20, Enumerable in oz-aliases).
const ROLEVAULT = HELPERS + '\n' + `
module.exports = {
    initialize: function (xchain) {
        requireUninitialized(xchain, 'owner');
        var owner   = xchain.getInputParam(0);
        var arbiter = xchain.getInputParam(1);
        var tick    = xchain.getInputParam(2);
        var mode    = xchain.getInputParam(3);
        requireAddress(xchain, owner, 'owner');
        requireAddress(xchain, arbiter, 'arbiter');
        requireEnum(xchain, mode, ['STRICT', 'LENIENT'], 'mode');
        xchain.state.set('owner', owner);
        xchain.state.set('arbiter', arbiter);
        xchain.state.set('tick', tick);
        xchain.state.set('mode', mode);
        xchain.state.set('paused', 'false');
        setStatus(xchain, 'OPEN');
        // 'reserve' is deliberately NOT seeded: settle()'s first call is what
        // exercises depositedSince's reserve || '0' default on a null state read.
    },
    // The non-throwing branch forms, recorded so a test can read them back.
    snapshot: function (xchain) {
        xchain.state.set('sawOwner', isOwner(xchain) ? 'true' : 'false');
        xchain.state.set('sawPaused', isPaused(xchain) ? 'true' : 'false');
    },
    pause: function (xchain) { onlyRole(xchain, 'arbiter'); setPaused(xchain, true); },
    mark:  function (xchain) {
        xchain.require(isOwner(xchain), 'owner only');
        xchain.state.set('reserve', heldBalance(xchain, xchain.state.get('tick')));
    },
    hold:  function (xchain) { onlyRole(xchain, 'arbiter'); setStatus(xchain, 'HELD'); },
    // Record isAtLeastExact's verdict on two amounts so a test can read it back.
    atLeast: function (xchain) {
        xchain.state.set('atLeast', isAtLeastExact(xchain, xchain.getInputParam(0), xchain.getInputParam(1)) ? 'true' : 'false');
    },
    // Record the strict exact helpers' verdicts the same way.
    exceeds: function (xchain) {
        xchain.state.set('exceeds', exceedsExactly(xchain, xchain.getInputParam(0), xchain.getInputParam(1)) ? 'true' : 'false');
    },
    positive: function (xchain) {
        xchain.state.set('positive', isPositiveExact(xchain.getInputParam(0)) ? 'true' : 'false');
    },
    // Record an amount floored onto the vault tick's grid, as read from the ledger.
    floor: function (xchain) {
        xchain.state.set('floored', floorToDecimals(xchain.getInputParam(0), tickDecimals(xchain, xchain.state.get('tick'))));
    },
    settle: function (xchain) {
        onlyRole(xchain, 'arbiter');
        whenNotPaused(xchain);
        requireStatusIn(xchain, ['OPEN', 'HELD']);
        var tick   = xchain.state.get('tick');
        var amount = xchain.getInputParam(0);
        requireHeld(xchain, tick, amount);
        xchain.state.set('fresh', depositedSince(xchain, tick, xchain.state.get('reserve')));
        setStatus(xchain, 'CLOSED');
    }
};`;

const ARBITER = 'arbiter';

registerNonFiniteAmounts({ ROLEVAULT, ADDR, OWNER, ARBITER, TICK, XChainVM, E2EHarness, assert });

// `mode` is passed through verbatim, never defaulted with `||`: an empty mode is
// one of the cases under test, and a falsy default would quietly deploy 'STRICT'
// instead and turn that assertion into a test of nothing.
async function deployRoleVault(mode) {
    h = new E2EHarness(XChainVM);
    for (const a of [OWNER, ARBITER, STRANGER]) h.seedBalance(a, 'XCHAIN', '1000000');
    h.seedBalance(OWNER, TICK, '1000');
    return h.deploy({
        code: ROLEVAULT, deployer: OWNER, contractAddress: ADDR,
        params: [OWNER, ARBITER, TICK, mode === undefined ? 'STRICT' : mode]
    });
}

async function snapshotForms() {
    await deployRoleVault();
    assertSuccess(await run(h, 'snapshot', [], OWNER));
    assertContractState(h.ledger, ADDR, 'sawOwner', 'true');
    assertContractState(h.ledger, ADDR, 'sawPaused', 'false');

    assertSuccess(await run(h, 'snapshot', [], STRANGER));
    assertContractState(h.ledger, ADDR, 'sawOwner', 'false');

    assertSuccess(await run(h, 'pause', [], ARBITER));
    assertSuccess(await run(h, 'snapshot', [], OWNER));
    assertContractState(h.ledger, ADDR, 'sawPaused', 'true');
}

// A tolerant gte reads 100000 as covering 100000.00000001 (1e-12 relative), so
// pin that isAtLeastExact and requireHeld decide by the exact sign, per base unit.
async function atLeastExact() {
    await deployRoleVault();
    const CASES = [['100000', '100000', 'true'], ['100000.00000001', '100000', 'true'],
        ['100000', '100000.00000001', 'false'], ['0', '0.00000001', 'false'], ['1.10', '1.1', 'true']];
    for (const [a, b, want] of CASES) {
        assertSuccess(await run(h, 'atLeast', [a, b], OWNER));
        assertContractState(h.ledger, ADDR, 'atLeast', want);
    }
    h.seedBalance(OWNER, TICK, '200000');
    h.deposit(OWNER, ADDR, TICK, '100000');
    assertReverted(await run(h, 'settle', ['100000.00000001'], ARBITER), 'insufficient contract balance of ' + TICK);
    assertSuccess(await run(h, 'settle', ['100000'], ARBITER));
}

// A tolerant gt reads 100000.00000001 as no greater than 100000, and 1e-18 as zero, so
// pin that exceedsExactly and isPositiveExact decide per base unit and fail closed.
async function strictExact() {
    await deployRoleVault();
    const GT = [['100000.00000001', '100000', 'true'], ['100000', '100000', 'false'], ['1.10', '1.1', 'false'],
        ['100000', '100000.00000001', 'false']];
    for (const [a, b, want] of GT) {
        assertSuccess(await run(h, 'exceeds', [a, b], OWNER));
        assertContractState(h.ledger, ADDR, 'exceeds', want);
    }
    const POS = [['0.000000000000000001', 'true'], ['1', 'true'], ['0', 'false'], ['0.000', 'false'],
        ['-0.00000001', 'false'], ['Infinity', 'false'], ['NaN', 'false']];
    for (const [v, want] of POS) {
        assertSuccess(await run(h, 'positive', [v], OWNER));
        assertContractState(h.ledger, ADDR, 'positive', want);
    }
}

// The indexer rounds an off-grid emission half-up, so pin that the floor truncates
// onto the ledger's grid and that tickDecimals refuses a tick with no token info.
async function gridFloor() {
    await deployRoleVault();
    h.ledger.setTokenDecimals(TICK, 8);
    const CASES = [['1.234567899', '1.23456789'], ['1.23456789', '1.23456789'], ['7', '7'],
        ['0.000000009', '0.00000000'], ['-1.234567899', '-1.23456789']];
    for (const [v, want] of CASES) {
        assertSuccess(await run(h, 'floor', [v], OWNER));
        assertContractState(h.ledger, ADDR, 'floored', want);
    }
    h.ledger.setTokenDecimals(TICK, 0);
    assertSuccess(await run(h, 'floor', ['5.9'], OWNER));
    assertContractState(h.ledger, ADDR, 'floored', '5');

    await deployRoleVault();
    assertReverted(await run(h, 'floor', ['1.5'], OWNER), 'token decimals unavailable: ' + TICK);
}

async function depositedSinceReserve() {
    await deployRoleVault();
    h.deposit(OWNER, ADDR, TICK, '500');
    // No reserve has ever been written, so the helper's `reserve || '0'`
    // default is what makes this the full held balance.
    assertSuccess(await run(h, 'settle', ['500'], ARBITER));
    assertContractState(h.ledger, ADDR, 'fresh', '500');

    await deployRoleVault();
    h.deposit(OWNER, ADDR, TICK, '200');
    assertSuccess(await run(h, 'mark', [], OWNER));
    h.deposit(OWNER, ADDR, TICK, '300');
    assertSuccess(await run(h, 'settle', ['500'], ARBITER));
    assertContractState(h.ledger, ADDR, 'fresh', '300');
}

(XChainVM ? describe : describe.skip)('Patterns: role vault (the branch-form and multi-state helpers)', function () {
    this.timeout(0);
    it('requireEnum: a mode outside the allowed set is rejected at deploy', async function () {
        assertSuccess(await deployRoleVault('STRICT'));
        assertSuccess(await deployRoleVault('LENIENT'));
        assert.strictEqual((await deployRoleVault('BOGUS')).success, false, 'BOGUS should not deploy');
        assert.strictEqual((await deployRoleVault('')).success, false, 'an empty mode should not deploy');
    });

    it('isOwner / isPaused: the non-throwing forms report the caller and the flag', snapshotForms);

    it('onlyRole: the role holder passes and the owner does not inherit the role', async function () {
        await deployRoleVault();
        assertReverted(await run(h, 'pause', [], OWNER), 'not authorized (arbiter)');
        assertReverted(await run(h, 'pause', [], STRANGER), 'not authorized (arbiter)');
        assertSuccess(await run(h, 'pause', [], ARBITER));
    });

    it('requireHeld: settling more than the contract holds reverts', async function () {
        await deployRoleVault();
        h.deposit(OWNER, ADDR, TICK, '400');
        assertReverted(await run(h, 'settle', ['500'], ARBITER), 'insufficient contract balance of ' + TICK);
        assertContractState(h.ledger, ADDR, 'status', 'OPEN');
        assertSuccess(await run(h, 'settle', ['400'], ARBITER));
        assertContractState(h.ledger, ADDR, 'status', 'CLOSED');
    });

    it('isAtLeastExact / requireHeld: exact to one base unit where gte is tolerant', atLeastExact);

    it('exceedsExactly / isPositiveExact: strict and exact where gt is tolerant', strictExact);

    it('depositedSince: defaults an unset reserve to 0, then measures growth past a mark', depositedSinceReserve);

    it('floorToDecimals / tickDecimals: truncate onto the ledger grid, refuse a tick with no info', gridFloor);

    it('requireStatusIn: OPEN and HELD both settle, CLOSED does not', async function () {
        await deployRoleVault();
        h.deposit(OWNER, ADDR, TICK, '500');
        assertSuccess(await run(h, 'hold', [], ARBITER));
        assertContractState(h.ledger, ADDR, 'status', 'HELD');
        assertSuccess(await run(h, 'settle', ['500'], ARBITER));
        assertReverted(await run(h, 'settle', ['1'], ARBITER), 'CLOSED not in [OPEN, HELD]');
    });
});
