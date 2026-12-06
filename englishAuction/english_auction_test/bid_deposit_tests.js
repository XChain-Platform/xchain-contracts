// SPDX-License-Identifier: MIT
//
// XChain Platform: Contract Template Library
// english_auction_test/bid_deposit_tests.js: bid deposit ownership regressions
//
// Copyright (c) 2026 Dankest, LLC. MIT License.

'use strict';

module.exports = function registerBidDepositTests(tests) {
    describe('bid deposit ownership', function registerBidDepositOwnershipTests() {
        registerPendingBidDepositTests(tests);
        registerActiveBidDepositTests(tests);
    });
};

function stray(tests, amount) {
    const { BID, ADDR, env } = tests;
    env.h.seedBalance('donor', BID, amount);
    env.h.deposit('donor', ADDR, BID, amount);
}

function registerPendingBidDepositTests(tests) {
    const { assertSuccess, assertReverted, assertBalance, assertContractBalance,
        assertContractState, SELLER, BID, ADDR, env, deployAuction, depositAndFund, bid } = tests;

    // 21336 remains pending because the VM does not expose deposit provenance.
    it.skip('a stray deposit cannot turn an underbid into a winning bid', async function () {
        await deployAuction();
        assertSuccess(await depositAndFund());
        assertSuccess(await bid('alice', '50'));
        stray(tests, '100');
        assertReverted(await bid('bob', '10'), 'below the minimum');
        assertContractState(env.h.ledger, ADDR, 'highBid', '50');
        assertContractState(env.h.ledger, ADDR, 'highBidder', 'alice');
        assertBalance(env.h.ledger, 'alice', BID, '0');
    });

    // 21336 remains pending because the VM does not expose deposit provenance.
    it.skip('a valid bid credits only its own deposit despite a stray deposit', async function () {
        await deployAuction();
        assertSuccess(await depositAndFund());
        stray(tests, '100');
        assertSuccess(await bid('alice', '80'));
        assertContractState(env.h.ledger, ADDR, 'highBid', '80');
        assertContractBalance(env.h.ledger, ADDR, BID, '180');
    });

    // 21336 remains pending because the VM does not expose deposit provenance.
    it.skip('outbid refunds and seller proceeds exclude stray deposits', async function () {
        await deployAuction();
        assertSuccess(await depositAndFund());
        stray(tests, '100');
        assertSuccess(await bid('alice', '80'));
        assertSuccess(await bid('bob', '200'));
        assertBalance(env.h.ledger, 'alice', BID, '80');
        assertContractState(env.h.ledger, ADDR, 'highBid', '200');
        env.h.mineBlock(); env.h.mineBlock(); env.h.mineBlock();
        env.h.mineBlock(); env.h.mineBlock();
        assertSuccess(await env.h.execute({ contractAddress: ADDR, method: 'settle', params: [], caller: 'anyone' }));
        assertBalance(env.h.ledger, SELLER, BID, '200');
        assertContractBalance(env.h.ledger, ADDR, BID, '100');
    });
}

async function snapshot(tests, ownAmount, strayAmount) {
    const { assertSuccess, BID, ADDR, env, deployAuction, depositAndFund } = tests;
    await deployAuction();
    assertSuccess(await depositAndFund());
    env.h.seedBalance('alice', BID, ownAmount);
    env.h.seedBalance('donor', BID, strayAmount);
    if (strayAmount !== '0') env.h.deposit('donor', ADDR, BID, strayAmount);
    env.h.deposit('alice', ADDR, BID, ownAmount);
    return {
        caller: 'alice', contractAddress: ADDR, params: [],
        state: env.h.ledger.getContractState(ADDR),
        balances: env.h.ledger.buildBalancesMap(),
        tokenInfo: env.h.ledger.buildTokenInfoMap(),
        blockContext: env.h.ledger.getBlockContext()
    };
}

function registerActiveBidDepositTests(tests) {
    const { assert, assertSuccess, assertBalance, assertContractBalance,
        assertContractState, BID, ADDR, env, deployAuction, depositAndFund, bid } = tests;

    it('a normal parameterless bid still works and refunds the previous bid exactly', async function () {
        await deployAuction();
        assertSuccess(await depositAndFund());
        assertSuccess(await bid('alice', '50'));
        assertSuccess(await bid('bob', '80'));
        assertContractState(env.h.ledger, ADDR, 'highBid', '80');
        assertContractState(env.h.ledger, ADDR, 'highBidder', 'bob');
        assertBalance(env.h.ledger, 'alice', BID, '50');
        assertContractBalance(env.h.ledger, ADDR, BID, '80');
    });

    it('different deposit owners can produce identical bid context snapshots', async function () {
        const ownBid = await snapshot(tests, '110', '0');
        const inflatedBid = await snapshot(tests, '10', '100');
        assert.deepStrictEqual(inflatedBid, ownBid);
    });
}
