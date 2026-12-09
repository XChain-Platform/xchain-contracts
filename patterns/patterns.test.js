// SPDX-License-Identifier: MIT
//
// Pattern-library lint gate. Every snippet here is meant to be pasted into a
// real contract, so each one (and a contract composed from several) must pass
// `xchain-lint` clean (zero errors, zero warnings). Uses lint-core directly
// (pure acorn, no isolated-vm), so it runs on any Node.
//
//   node ../xchain-vm/node_modules/mocha/bin/mocha.js patterns/patterns.test.js
//   (or from xchain-vm:  npx mocha ../xchain-contracts/patterns/patterns.test.js)

const assert = require('assert');
const fs     = require('fs');
const path   = require('path');

// Load xchain-vm's lint core at src/lint-core.js, falling back to src/lint_core.js,
// the name an older adjacent checkout may still carry. Pinning one spelling would
// leave lintSource undefined there and describe.skip() this file while still green.
const LINT_CORE_SPELLINGS = ['../../xchain-vm/src/lint-core.js',
                             '../../xchain-vm/src/lint_core.js'];
let lintSource;
for (const spec of LINT_CORE_SPELLINGS) {
    try { ({ lintSource } = require(spec)); break; }
    catch (e) {
        // Only an unresolvable module falls through: to the next spelling, or to
        // the skip below when there is no adjacent xchain-vm (or no install in
        // it) at all. A lint-core that is present and throws while loading is a
        // real error and must not be swallowed here.
        if (e.code !== 'MODULE_NOT_FOUND') throw e;
    }
}
if (!lintSource) console.log('Skipping pattern lint tests: xchain-vm linter not available (need adjacent xchain-vm install)');

const DIR = __dirname;
const PATTERN_FILES = fs.readdirSync(DIR).filter(f => f.endsWith('.js') && !f.endsWith('.test.js'));

// Pastes every real pattern source, sorted as patterns.e2e.test.js joins them, above
// methods that use the helpers (the documented authoring model). The methods validate
// via require* helpers, not a direct xchain.require, and must NOT trip missing-input-validation.
const LIBRARY = PATTERN_FILES.slice().sort()
    .map(f => fs.readFileSync(path.join(DIR, f), 'utf8'))
    .join('\n');
const EXPORTS = [
    "module.exports = {",
    "  initialize: function (xchain) {",
    "    requireUninitialized(xchain, 'owner');",
    "    var owner = xchain.getInputParam(0);",
    "    var amount = xchain.getInputParam(1);",
    "    requireAddress(xchain, owner, 'owner required');",  // validation via helper, not direct require
    "    requirePositive(xchain, amount, 'amount must be positive');",
    "    xchain.state.set('owner', owner);",
    "    xchain.state.set('status', 'OPEN');",
    "  },",
    "  payout: function (xchain) {",
    "    onlyOwner(xchain);",
    "    whenNotPaused(xchain);",
    "    requireStatus(xchain, 'OPEN');",
    "    var tick = xchain.state.get('tick');",
    "    var amount = heldBalance(xchain, tick);",
    "    setStatus(xchain, 'PAID');",
    "    xchain.emit.send({ destination: xchain.state.get('owner'), tick: tick, quantity: amount });",
    "  }",
    "};"
].join('\n');
const COMPOSED = LIBRARY + '\n' + EXPORTS;

// List the bare (non-member) calls in the methods; lint never resolves identifiers,
// so a renamed library helper would otherwise leave this fixture linting a dead name.
function undeclaredHelperCalls() {
    const declared = new Set([...LIBRARY.matchAll(/^function\s+([A-Za-z_$][\w$]*)\s*\(/gm)].map(m => m[1]));
    const called   = [...EXPORTS.matchAll(/(?:^|[^.\w$])([A-Za-z_$][\w$]*)\s*\(/gm)].map(m => m[1]);
    const keywords = new Set(['function', 'if', 'for', 'while', 'switch', 'return', 'typeof', 'catch']);
    return called.filter(fn => !keywords.has(fn) && !declared.has(fn));
}

(lintSource ? describe : describe.skip)('contract pattern library', function () {

    describe('every pattern file is lint-clean', function () {
        for (const f of PATTERN_FILES) {
            it(f + ' → 0 errors, 0 warnings', function () {
                const r = lintSource(fs.readFileSync(path.join(DIR, f), 'utf8'));
                assert.strictEqual(r.errors.length, 0, f + ' errors: ' + JSON.stringify(r.errors.map(e => e.rule)));
                assert.strictEqual(r.warnings.length, 0, f + ' warnings: ' + JSON.stringify(r.warnings.map(w => w.rule)));
            });
        }
    });

    describe('a contract composed from the patterns is lint-clean', function () {
        it('calls only helpers the real pattern sources declare', function () {
            assert.deepStrictEqual(undeclaredHelperCalls(), [],
                'the composed methods call helpers no patterns/*.js file declares');
        });

        it('lints with zero errors and zero warnings', function () {
            const r = lintSource(COMPOSED);
            assert.strictEqual(r.errors.length, 0, 'errors: ' + JSON.stringify(r.errors.map(e => e.rule)));
            assert.strictEqual(r.warnings.length, 0, 'warnings: ' + JSON.stringify(r.warnings.map(w => w.rule)));
        });

        it('validation-via-helper is NOT flagged as missing-input-validation', function () {
            const r = lintSource(COMPOSED);
            assert.ok(!r.warnings.some(w => w.rule === 'missing-input-validation'),
                'initialize() validates via requireAddress/requirePositive helpers');
        });
    });

});

// --- Library-versus-template parity -----------------------------------------
//
// XChain contracts are one self-contained blob with no imports, so a template
// that uses a pattern helper PASTES it rather than requiring it. That is the
// authoring model, but it means a fix to the library reaches the templates only
// if someone re-pastes it, and the failure is silent: a template keeps running
// the stale copy and its own tests keep passing.
//
// So pin it. Every template copy of a library helper must be byte-identical to
// the library's. Header comments are deliberately NOT compared: each template
// documents the hazard in its own terms and points back here. Only the executable
// body is consensus-relevant, and it is the part that must never drift.
//
// This block does not need the linter, so it runs on any Node.

const ROOT = path.join(DIR, '..');

// Source text of a top-level `function NAME(...) { ... }`, signature through
// the closing brace in column 0. Plain string scanning, no parser: the helpers
// are hand-written top-level declarations and every nested brace inside them
// is indented, which is exactly the shape the linter already enforces.
function helperSource(file, name) {
    const src = fs.readFileSync(file, 'utf8');
    const start = src.indexOf('\nfunction ' + name + '(');
    assert.notStrictEqual(start, -1, name + ' not found in ' + path.relative(ROOT, file));
    const end = src.indexOf('\n}\n', start);
    assert.notStrictEqual(end, -1, name + ' has no column-0 closing brace in ' + path.relative(ROOT, file));
    return src.slice(start + 1, end + 3);
}

// Top-level `function NAME(` declarations in a source file, by the same shape
// helperSource() scans for (oz-aliases.test.js uses the same extractor).
function topLevelFns(file) {
    const out = [];
    const re = /^function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/gm;
    const src = fs.readFileSync(file, 'utf8');
    let m;
    while ((m = re.exec(src)) !== null) out.push(m[1]);
    return out;
}

// Every shipped template, by the predicate bin/xchain-contracts.js listAvailable()
// and test/gate-wiring.test.js share: a directory holding <name>/<name>.js.
function discoverTemplates() {
    const rels = [];
    for (const entry of fs.readdirSync(ROOT, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        const rel = entry.name + '/' + entry.name + '.js';
        if (fs.existsSync(path.join(ROOT, rel))) rels.push(rel);
    }
    return rels.sort();
}

// helper name -> the pattern file that defines it. gate-wiring.test.js asserts
// no name is declared in two pattern files, so the map is single-valued.
function buildLibrary() {
    const library = new Map();
    for (const f of PATTERN_FILES) {
        for (const fn of topLevelFns(path.join(DIR, f))) library.set(fn, f);
    }
    return library;
}

// The adopter set is DISCOVERED, never enumerated: a template that declares a
// library helper's name at top level is pinned the moment it lands. A literal
// roster here would let an adopter ship unpinned while the block stays green.
//
// Deliberate variants are listed by `<template>::<helper>` with the reason. Each
// entry must still name a real declaration whose body DIFFERS from the library's,
// so an exemption outliving its divergence fails instead of widening the hole.
const DIVERGENT = {
    'escrowDelivery/escrowDelivery.js::requireIntInRange':
        'retains the pre-safe-integer form; its only caller caps at 1000000',
    'priceBet/priceBet.js::heldBalance':
        'one-arg heldBalance(xchain): the bet holds a single tick read from state',
    'priceBetTimed/priceBetTimed.js::heldBalance':
        'one-arg heldBalance(xchain): the bet holds a single tick read from state'
};

function collectPairs(templates, library) {
    const pairs = []; // { rel, name, lib }
    for (const rel of templates) {
        for (const name of topLevelFns(path.join(ROOT, rel))) {
            if (!library.has(name)) continue;
            if (DIVERGENT[rel + '::' + name] !== undefined) continue;
            pairs.push({ rel: rel, name: name, lib: library.get(name) });
        }
    }
    return pairs;
}

// One describe per pasted helper name, one it() per template copy.
function defineParityTests(pairs) {
    const byName = {};
    for (const p of pairs) (byName[p.name] = byName[p.name] || []).push(p);

    for (const name of Object.keys(byName).sort()) {
        describe(name, function () {
            const lib = byName[name][0].lib;
            const canonical = helperSource(path.join(DIR, lib), name);

            it('is exported by the pattern library', function () {
                assert.ok(canonical.length > 0);
            });

            for (const p of byName[name]) {
                it(p.rel + ' pastes the library body verbatim', function () {
                    assert.strictEqual(helperSource(path.join(ROOT, p.rel), name), canonical,
                        p.rel + ' has drifted from patterns/' + lib + ':' + name +
                        ' - re-paste the library body (comments above it may differ)');
                });
            }
        });
    }
}

const DECIMAL_CASES = [
    '1', '0', '10.5', '0.00000001', '123456789.123456789',
    '', '.5', '5.', '1.5e-8', '0x10', '1_000', '+1', '-1', 'Infinity',
    'abc', '1.2.3', ' 1', '1 ', 'NaN', '1e2'
];

describe('pattern helpers pasted into templates match the library source', function () {

    const LIBRARY = buildLibrary();
    const TEMPLATES = discoverTemplates();
    const PAIRS = collectPairs(TEMPLATES, LIBRARY);

    it('the scan is live: templates and pasted helpers are both discovered', function () {
        assert.ok(TEMPLATES.length > 0,
            'template discovery found nothing; the <name>/<name>.js predicate has drifted from ' +
            'bin/xchain-contracts.js listAvailable() and this guard is now inert');
        assert.ok(LIBRARY.size > 0, 'no top-level helper found in any patterns/*.js');
        // At least 58 pasted copies ship, 11 of them floorToDecimals and 9 tickDecimals. A
        // template that stops pasting a helper lowers this on purpose, here, in review.
        assert.ok(PAIRS.length >= 58,
            'only ' + PAIRS.length + ' pasted helper copies discovered; the scan has lost part ' +
            'of the population it pins');
    });

    it('every DIVERGENT entry names a real declaration that still differs from the library', function () {
        for (const key of Object.keys(DIVERGENT)) {
            const [rel, name] = key.split('::');
            assert.ok(LIBRARY.has(name), key + ': ' + name + ' is not a library helper');
            const body = helperSource(path.join(ROOT, rel), name);
            assert.notStrictEqual(body, helperSource(path.join(DIR, LIBRARY.get(name)), name),
                key + ' is byte-identical to the library, so the exemption is stale: remove it');
        }
    });

    it('keeps escrowDelivery integer bounds inside its reserved helper copy safe range', function () {
        const source = fs.readFileSync(path.join(ROOT, 'escrowDelivery/escrowDelivery.js'), 'utf8');
        assert.match(source, /var MAX_WINDOW_BLOCKS = 1000000;/);
        assert.match(source, /requireIntInRange\(xchain, deadlineBlocks, 1, MAX_WINDOW_BLOCKS,/);
    });

    defineParityTests(PAIRS);

    // The bridge deliberately carries a PREDICATE variant (it filters rows rather
    // than reverting), so it cannot be body-identical. What it must not do is
    // disagree about which strings are plain decimals.
    it('counterpartyBridge isPlainDecimal accepts exactly what requirePlainDecimal accepts', function () {
        const lib = helperSource(path.join(DIR, 'validation.js'), 'requirePlainDecimal');
        const bridge = helperSource(path.join(ROOT, 'counterpartyBridge/counterpartyBridge.js'), 'isPlainDecimal');
        const requirePlainDecimal = new Function('return (' + lib + ')')();
        const isPlainDecimal = new Function('return (' + bridge + ')')();
        const xchain = { require: (ok, msg) => { if (!ok) throw new Error(msg); } };
        for (const c of DECIMAL_CASES) {
            let requireAccepts = true;
            try { requirePlainDecimal(xchain, c, 'v'); } catch (e) { requireAccepts = false; }
            assert.strictEqual(isPlainDecimal(c), requireAccepts,
                'disagreement on ' + JSON.stringify(c) +
                ': isPlainDecimal=' + isPlainDecimal(c) + ' requirePlainDecimal accepts=' + requireAccepts);
        }
    });

});

describe('safe-transfer exact payout recommendation', function () {
    const source = fs.readFileSync(path.join(DIR, 'safe-transfer.js'), 'utf8');

    it('does not recommend a tolerant positive-amount guard', function () {
        assert.ok(!/math\.gt\(amount, '0'\)/.test(source));
        assert.ok(/!isAtLeastExact\(xchain, '0', amount\)/.test(source));
    });
});

// The README quickstart is the snippet most often copied as written, so run it on the
// in-process harness (no VM sibling needed, so this never skips): EXECUTE dispatches any
// exported function, initialize included, and a stranger's replay must be refused.
describe('README quickstart refuses a second initialize', function () {
    const { Harness } = require('../test/helpers/harness.js');
    const ADDR = 'C:BTC:1';

    function quickstart() {
        const readme = fs.readFileSync(path.join(DIR, 'README.md'), 'utf8');
        const m = readme.match(/## How to use[\s\S]*?```javascript\n([\s\S]*?)```/);
        assert.ok(m, 'README "How to use" has no javascript quickstart block');
        return m[1];
    }

    it('a stranger replaying initialize reverts, state is unchanged and the owner keeps control', function () {
        const h = new Harness();
        const d = h.deploy({ code: quickstart(), deployer: 'owner', contractAddress: ADDR, params: ['owner'] });
        assert.ok(d.success, 'quickstart must deploy: ' + d.error);
        const before = JSON.stringify(h.ledger.state[ADDR]);
        const r = h.execute({ contractAddress: ADDR, method: 'initialize', params: ['mallory'], caller: 'mallory' });
        assert.strictEqual(r.success, false, 'a second initialize was accepted');
        assert.match(r.error, /already initialized/);
        assert.strictEqual(JSON.stringify(h.ledger.state[ADDR]), before, 'a refused initialize must leave state untouched');
        assert.strictEqual(h.execute({ contractAddress: ADDR, method: 'close', caller: 'mallory' }).success, false);
        assert.ok(h.execute({ contractAddress: ADDR, method: 'close', caller: 'owner' }).success);
    });

    it('the quickstart pastes requireUninitialized byte-identical to the library', function () {
        const src = quickstart();
        const start = src.indexOf('function requireUninitialized(');
        assert.notStrictEqual(start, -1, 'the README quickstart does not paste requireUninitialized');
        assert.strictEqual(src.slice(start, src.indexOf('\n}\n', start) + 3),
            helperSource(path.join(DIR, 'access-control.js'), 'requireUninitialized'));
    });
});

// Seeded invariant suite for the helpers on the in-process harness (runs without the VM sibling).
require('./patterns_test/invariants');
