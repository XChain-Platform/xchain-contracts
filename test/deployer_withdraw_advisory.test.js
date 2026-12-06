// SPDX-License-Identifier: MIT
//
// XChain Platform: Contract Template Library
// deployer_withdraw_advisory.test.js: custody templates disclose raw WITHDRAW.
//
// Copyright (c) 2026 Dankest, LLC. MIT License.

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const CUSTODY_TEMPLATES = [
    'treasury', 'escrow', 'escrowDelivery', 'englishAuction', 'dutchAuction',
    'crowdsale', 'vesting', 'priceBet', 'priceBetTimed'
];

// Sources that already sit at the 400 line file limit carry the advisory in
// their README only.
const README_ONLY = ['dutchAuction'];

describe('deployer raw WITHDRAW advisories', function () {
    for (const name of CUSTODY_TEMPLATES) {
        it(name + ' discloses the activation-dependent custody path', function () {
            const source = fs.readFileSync(path.join(ROOT, name, name + '.js'), 'utf8');
            const readme = fs.readFileSync(path.join(ROOT, name, 'README.md'), 'utf8');
            const texts = [['README', readme]];
            if (!README_ONLY.includes(name)) texts.push(['source', source]);
            for (const [kind, text] of texts) {
                assert.match(text, /OWNER_WITHDRAW_OPT_IN/,
                    name + ' ' + kind + ' must name the rule that closes raw WITHDRAW');
                assert.match(text, /deployer[\s\S]{0,180}WITHDRAW|WITHDRAW[\s\S]{0,180}deployer/i,
                    name + ' ' + kind + ' must say the deployer can bypass contract custody');
            }
        });
    }

    it('treasury does not promise that proposals are the only exit', function () {
        const source = fs.readFileSync(path.join(ROOT, 'treasury', 'treasury.js'), 'utf8');
        const readme = fs.readFileSync(path.join(ROOT, 'treasury', 'README.md'), 'utf8');
        assert.doesNotMatch(source, /funds leave ONLY through a/);
        assert.doesNotMatch(readme, /no withdraw path outside an executed proposal/);
    });
});
