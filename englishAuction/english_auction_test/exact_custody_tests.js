'use strict';

// Register the strict-raise and dust-deposit cases: a tolerant gt reads one base unit over 10000 as equal.
function registerExactRaiseTests(tests, deployExact) {
    const { assertSuccess, assertReverted, assertBalance, assertContractState,
        BID, ADDR, env, depositAndFund, bid } = tests;

    it('bid() accepts a raise one base unit above a large high bid', async function () {
        assertSuccess(await deployExact('10', '1'));
        assertSuccess(await depositAndFund('10'));
        assertSuccess(await bid('alice', '10000'));
        assertSuccess(await bid('bob', '10000.00000001'));
        assertContractState(env.h.ledger, ADDR, 'highBid', '10000.00000001');
        assertContractState(env.h.ledger, ADDR, 'highBidder', 'bob');
        assertBalance(env.h.ledger, 'alice', BID, '10000');
    });

    // A dust deposit is a real bid attempt: it must be refused by the reserve check
    // ('bid below the minimum'), not misread as no deposit at all.
    it('bid() reads a dust deposit below the comparison tolerance as a bid, refused by the reserve', async function () {
        assertSuccess(await deployExact('10', '1'));
        env.h.ledger.setTokenDecimals(BID, 18);
        assertSuccess(await depositAndFund('10'));
        assertReverted(await bid('alice', '0.000000000000000001'), 'bid below the minimum');
        assertContractState(env.h.ledger, ADDR, 'highBidder', null);
    });

    it('bid() still rejects a bid exactly equal to a large high bid', async function () {
        assertSuccess(await deployExact('10', '1'));
        assertSuccess(await depositAndFund('10'));
        assertSuccess(await bid('alice', '10000'));
        assertReverted(await bid('bob', '10000'), 'bid must exceed the current high bid');
        assertContractState(env.h.ledger, ADDR, 'highBidder', 'alice');
    });
}

module.exports = function registerExactCustodyTests(tests) {
    const {
        XChainVM, E2EHarness, assertSuccess, assertReverted, assertBalance,
        assertContractState, CODE, SELLER, ITEM, BID, ADDR, env, depositAndFund, bid
    } = tests;

    // Custody and reserve compare exactly: a tolerant gte admits up to 1e-12 relative
    // short, one base unit of an 8-decimal tick at 10000.
    describe('custody and minimum-bid checks are exact (no mathjs tolerance)', function () {
        async function deployExact(itemAmount, minBid) {
            env.h = new E2EHarness(XChainVM);
            env.h.seedBalance(SELLER, 'XCHAIN', '1000000');
            env.h.seedBalance(SELLER, ITEM, '20000');
            env.h.ledger.setTokenDecimals(ITEM, 8);
            env.h.ledger.setTokenDecimals(BID, 8);
            return env.h.deploy({ code: CODE, deployer: SELLER, contractAddress: ADDR,
                params: [SELLER, ITEM, itemAmount, BID, minBid, '3'] });
        }

        it('fund() rejects an item deposit one base unit short, and a top-up then settles exactly', async function () {
            assertSuccess(await deployExact('10000', '1'));
            assertReverted(await depositAndFund('9999.99999999'), 'insufficient item deposit');
            assertContractState(env.h.ledger, ADDR, 'status', 'INIT');
            assertSuccess(await depositAndFund('0.00000001'));
            assertContractState(env.h.ledger, ADDR, 'status', 'ACTIVE');
            assertSuccess(await bid('alice', '5'));
            env.h.mineBlock(); env.h.mineBlock(); env.h.mineBlock();
            assertSuccess(await env.h.execute({ contractAddress: ADDR, method: 'settle', params: [], caller: 'anyone' }));
            assertBalance(env.h.ledger, 'alice', ITEM, '10000');
        });

        it('bid() rejects a bid one base unit under a large minBid', async function () {
            assertSuccess(await deployExact('10', '10000'));
            assertSuccess(await depositAndFund('10'));
            assertReverted(await bid('alice', '9999.99999999'), 'bid below the minimum');
            assertContractState(env.h.ledger, ADDR, 'highBidder', null);
            // Rejected deposits remain in custody but never count toward another caller's bid.
            assertReverted(await bid('bob', '0.00000001'), 'bid below the minimum');
            assertSuccess(await bid('carol', '10000'));
            assertContractState(env.h.ledger, ADDR, 'highBid', '10000');
            assertContractState(env.h.ledger, ADDR, 'highBidder', 'carol');
        });

        registerExactRaiseTests(tests, deployExact);

        it('an Infinity minBid is refused at deploy, so no auction can carry one', async function () {
            const r = await deployExact('10', 'Infinity');
            tests.assert.strictEqual(r.success, false, 'deploy with minBid Infinity should revert');
            tests.assert.ok(String(r.error).includes('minBid must be a plain decimal'), 'got: ' + r.error);
        });
    });
};
