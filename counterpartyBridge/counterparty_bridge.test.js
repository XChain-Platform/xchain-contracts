// SPDX-License-Identifier: MIT
//
// XChain Platform: Contract Template Library
// counterparty_bridge.test.js: behavioral + adversarial tests for counterpartyBridge.js
//
// Copyright (c) 2026 Dankest, LLC. MIT License.
//
// Runs against the real VM via xchain-vm's E2E harness (isolated-vm / Node 22).
// Loads the ACTUAL counterpartyBridge.js template (no copy), so the test can
// never drift.
//
// Run from the xchain-vm package so its deps (mocha, isolated-vm, mathjs) resolve:
//   cd xchain-vm && npx mocha --timeout 0 ../xchain-contracts/counterpartyBridge/counterparty_bridge.test.js

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const registerHappyPathTests = require('./counterparty_bridge_test/happy_path_tests');
const registerNoBurnFailureTests = require('./counterparty_bridge_test/no_burn_failure_tests');
const registerAttackTests = require('./counterparty_bridge_test/attack_tests');
const registerQuantityParseTests = require('./counterparty_bridge_test/quantity_parse_tests');
const registerDeployValidationTests = require('./counterparty_bridge_test/deploy_validation_tests');
const registerKeyLimitTests = require('./counterparty_bridge_test/key_limit_tests');
const registerKeyCapacityTests = require('./counterparty_bridge_test/key_capacity_tests');
const registerBurnFloodTests = require('./counterparty_bridge_test/burn_flood_tests');

const VM_DIR = path.join(__dirname, '..', '..', 'xchain-vm');
let XChainVM, E2EHarness, assertSuccess, assertReverted, assertEmittedActions, assertContractState;
try {
    XChainVM = require(path.join(VM_DIR, 'src', 'index.js'));
    ({ E2EHarness } = require(path.join(VM_DIR, 'test', 'e2e', 'helpers', 'harness.js')));
    ({ assertSuccess, assertReverted, assertEmittedActions, assertContractState }
       = require(path.join(VM_DIR, 'test', 'e2e', 'helpers', 'assertions.js')));
} catch (e) { XChainVM = null; console.log('Skipping counterpartyBridge tests: xchain-vm harness not available (need adjacent xchain-vm install on Node 22)'); }

const CODE = fs.readFileSync(path.join(__dirname, 'counterpartyBridge.js'), 'utf8');

const ADDR         = 'C:BTC:1';
const HOLDER       = '1HolderBtcAddress11111111111111111';
const OTHER        = '1OtherBtcAddress222222222222222222';
const CP_ASSET     = 'XCPCARD';
const XC_TICK      = 'BRIDGEDCARD';
const MAX_SUPPLY   = '1000000';
const BURN_ADDRESS = '1BitcoinEaterAddressDontSendf59kuE';

let txCounter = 0;
function nextTxHash() { txCounter += 1; return String(txCounter).padStart(64, '0'); }

// Shape of a real tokenscan.io GET /api/sends/{address}/{page}/{limit}
// response (see https://tokenscan.io/api#sends): every Send that ever
// landed on BURN_ADDRESS, across every asset and every sender.
function sendsPayload(rows) {
    return JSON.stringify({
        data: rows.map(function (r) {
            return {
                asset: r.asset || CP_ASSET,
                asset_longname: '',
                block_index: r.blockIndex || 900000,
                destination: BURN_ADDRESS,
                quantity: r.quantity,
                source: r.source || HOLDER,
                status: r.status || 'valid',
                timestamp: 1700000000,
                tx_hash: r.txHash,
                tx_index: r.txIndex || 1
            };
        }),
        total: rows.length
    });
}

// Builds the shared context the register* modules read. The harness `h` is
// created per deploy and reached through getHarness(), so each test sees the
// harness its own deployBridge() call made.
function buildContext() {
    let h;

    // Credits the ISSUE's mintSupply to the contract by hand: the harness
    // MockIndexer ignores ISSUE, while the real indexer credits MINT_SUPPLY to
    // the issuing contract, and every claim is a SEND from that custody.
    async function deployBridge(maxSupply, decimals) {
        h = new E2EHarness(XChainVM);
        const deployed = await h.deploy({
            code: CODE, deployer: HOLDER, contractAddress: ADDR,
            params: [CP_ASSET, XC_TICK, maxSupply || MAX_SUPPLY, decimals || '8']
        });
        assert.strictEqual(deployed.success, true, 'bridge deploy failed: ' + deployed.error);
        h.ledger.creditContractBalance(ADDR, XC_TICK, maxSupply || MAX_SUPPLY);
        return deployed;
    }

    // Seeds a settled attestation response on the harness's MockLedger, the
    // way the indexer would after off-chain providers agree on the sends
    // API's body. h.execute() reads it via ledger.buildAttestationAccessor().
    // The live attestation view the indexer hands the VM holds only rows whose
    // response status is 'ok'; a failed, error or expired outcome has no
    // readable row. A non-ok status therefore seeds nothing, so no test can
    // pass by reading a row the live path would hide.
    function seedSendsResponse(requestId, payload, status) {
        const effective = status || 'ok';
        if (effective !== 'ok') return;
        h.ledger.seedAttestation(requestId, {
            status: effective, payload: payload, providerId: 'http_get', blockIndex: 200, validatorCount: 3
        });
    }

    return {
        ADDR,
        HOLDER,
        OTHER,
        CP_ASSET,
        XC_TICK,
        MAX_SUPPLY,
        CODE,
        XChainVM,
        E2EHarness,
        assert,
        assertSuccess,
        assertReverted,
        assertEmittedActions,
        assertContractState,
        deployBridge,
        getHarness: function () { return h; },
        seedSendsResponse,
        sendsPayload,
        nextTxHash
    };
}

(XChainVM ? describe : describe.skip)('Template: counterpartyBridge', function () {
    this.timeout(0);
    const context = buildContext();

    registerHappyPathTests(context);
    registerNoBurnFailureTests(context);
    registerAttackTests(context);
    registerQuantityParseTests(context);
    registerDeployValidationTests(context);
    registerKeyLimitTests(context);
    registerKeyCapacityTests(context);
    registerBurnFloodTests(context);
});
