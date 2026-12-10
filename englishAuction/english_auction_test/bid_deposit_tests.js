// SPDX-License-Identifier: MIT
//
// XChain Platform: Contract Template Library
// english_auction_test/bid_deposit_tests.js: bid deposit ownership regressions
//
// Copyright (c) 2026 Dankest, LLC. MIT License.

'use strict';

module.exports = function registerBidDepositTests(tests) {
    describe('bid deposit ownership', function registerBidDepositOwnershipTests() {
        registerBidDepositRegressions(tests);
        registerActiveBidDepositTests(tests);
    });
};

function stray(tests, amount) {
    const { BID, ADDR, env } = tests;
    env.h.seedBalance('donor', BID, amount);
    env.h.deposit('donor', ADDR, BID, amount);
}

function registerBidDepositRegressions(tests) {
    const { assertSuccess, assertReverted, assertBalance, assertContractBalance,
        assertContractState, SELLER, BID, ADDR, env, deployAuction, depositAndFund, bid } = tests;

    it('a stray deposit cannot turn an underbid into a winning bid', async function () {
        await deployAuction();
        assertSuccess(await depositAndFund());
        assertSuccess(await bid('alice', '50'));
        stray(tests, '100');
        assertReverted(await bid('bob', '10'), 'below the minimum');
        assertContractState(env.h.ledger, ADDR, 'highBid', '50');
        assertContractState(env.h.ledger, ADDR, 'highBidder', 'alice');
        assertBalance(env.h.ledger, 'alice', BID, '0');
    });

    it('a valid bid credits only its own deposit despite a stray deposit', async function () {
        await deployAuction();
        assertSuccess(await depositAndFund());
        stray(tests, '100');
        assertSuccess(await bid('alice', '80'));
        assertContractState(env.h.ledger, ADDR, 'highBid', '80');
        assertContractBalance(env.h.ledger, ADDR, BID, '180');
    });

    it('outbid refunds and seller proceeds exclude stray deposits', async function () {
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

    it('own 110 succeeds while own 10 plus stray 100 is rejected', async function () {
        await deployAuction();
        assertSuccess(await depositAndFund());
        assertSuccess(await bid('alice', '110'));
        assertContractState(env.h.ledger, ADDR, 'highBid', '110');

        await deployAuction();
        assertSuccess(await depositAndFund());
        stray(tests, '100');
        const inflated = await bid('alice', '10');
        assert.strictEqual(inflated.success, false);
        assert.ok(String(inflated.error).includes('below the minimum'));
        assertContractState(env.h.ledger, ADDR, 'highBid', '0');
    });
}
