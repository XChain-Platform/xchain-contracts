// SPDX-License-Identifier: MIT
//
// XChain Platform: Contract Template Library
// allocation_syntax_table.test.js: every template and pattern deploys where the
// VM charges contracts for memory.
//
// Copyright (c) 2026 Dankest, LLC. MIT License.
//
// Where the VM allocation meter is armed, a deploy is refused when the source uses
// any syntax outside the meter's closed table (writes through super, member targets
// inside destructuring or for-in and for-of heads, and the like). This drives the
// real deploy check, vm.validateSyntax with the meter's flag on, over every shipped
// source, so a template that stops deploying on such a chain fails here first.
//
//   node ../xchain-vm/node_modules/mocha/bin/mocha.js test/allocation_syntax_table.test.js

'use strict';

const assert = require('assert');
const fs     = require('fs');
const path   = require('path');
// The deploy check of the sibling checkout, which test/preflight.test.js proves loads.
const { validateSyntax } = require(path.join(__dirname, '..', '..', 'xchain-vm', 'src', 'syntax.js'));

const REPO_DIR = path.join(__dirname, '..');
const SKIP_DIRS = new Set(['test', 'bin', 'lib', 'node_modules']);

// Each template is <dir>/<dir>.js, and each pattern is a top-level file in patterns/.
function shippedSources() {
    const out = [];
    for (const d of fs.readdirSync(REPO_DIR, { withFileTypes: true })) {
        if (!d.isDirectory() || d.name.startsWith('.') || SKIP_DIRS.has(d.name)) continue;
        for (const f of fs.readdirSync(path.join(REPO_DIR, d.name))) {
            if (!f.endsWith('.js') || f.endsWith('.test.js')) continue;
            if (d.name === 'patterns' || f === d.name + '.js') out.push(d.name + '/' + f);
        }
    }
    return out.sort();
}

const SOURCES = shippedSources();

describe('allocation meter syntax table: shipped sources', function () {
    it('finds every template and pattern', function () {
        assert.ok(SOURCES.length >= 19, 'found only ' + SOURCES.length + ' sources: ' + SOURCES.join(', '));
        assert.ok(SOURCES.includes('escrow/escrow.js') && SOURCES.includes('patterns/pausable.js'));
    });

    it('refuses a write through super, so the check is live', function () {
        const verdict = validateSyntax('module.exports={m(){var o={n(){super.x=1}};return 1}};',
            { enforceAllocationSyntax: true });
        assert.strictEqual(verdict.valid, false);
    });

    for (const rel of SOURCES) {
        it(rel + ' passes the deploy check with the allocation meter on', function () {
            const code = fs.readFileSync(path.join(REPO_DIR, rel), 'utf8');
            const plain = validateSyntax(code, {});
            const metered = validateSyntax(code, { enforceAllocationSyntax: true });
            assert.deepStrictEqual(metered, plain, rel + ' changes verdict under the allocation meter');
        });
    }
});
