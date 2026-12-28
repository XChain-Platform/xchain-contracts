// SPDX-License-Identifier: MIT
//
// escrow_test/deploy_identity_validation.js: constructor role and tick shape tests

'use strict';

module.exports = function registerIdentityValidationTests(tests) {
    const { XChainVM, E2EHarness, assert, BUYER, SELLER, ARBITER, TICK, CODE } = tests;

    // Last mainnet block before VM_PAYABLE_ADDRESS_ACTIVATION, where only the shape rule applies.
    const BELOW = { blockHeight: 982271 };

    async function deployWith(params, overrides) {
        const bad = new E2EHarness(XChainVM, overrides);
        bad.seedBalance(BUYER, 'XCHAIN', '1000000');
        return bad.deploy({ code: CODE, deployer: BUYER, contractAddress: 'C:BTC:2', params: params });
    }

    async function deployRegtest(params) {
        const harness = new E2EHarness(XChainVM, { network: 'regtest', coin: 'BTC', blockHeight: 0 });
        const deployer = params[0];
        harness.seedBalance(deployer, 'XCHAIN', '1000000');
        return harness.deploy({ code: CODE, deployer, contractAddress: 'C:BTC:2', params });
    }

    describe('deploy-time role and tick validation', function () {
        it('refuses role values that cannot receive settlement SENDs', async function () {
            const malformed = ['C:BTC:9', 'buyer|seller', 'buyer;refund', 'buyer address'];
            for (let role = 0; role < 3; role++) {
                for (const value of malformed) {
                    const params = [BUYER, SELLER, ARBITER, TICK, '200', '3'];
                    params[role] = value;
                    for (const overrides of [undefined, BELOW])
                        assert.strictEqual((await deployWith(params, overrides)).success, false,
                            `role ${role} value ${JSON.stringify(value)} must not deploy`);
                }
            }
        });

        it('refuses tick values that cannot be carried by token actions', async function () {
            const malformed = ['BAD|TICK', 'BAD;TICK', 'T'.repeat(251)];
            for (const tick of malformed) {
                const r = await deployWith([BUYER, SELLER, ARBITER, tick, '200', '3']);
                assert.strictEqual(r.success, false, `tick ${JSON.stringify(tick)} must not deploy`);
            }
        });

        it('uses full chain validation above the gate and the shape fallback below it', async function () {
            const legacy = ['buyer', 'seller', 'arbiter', TICK, '200', '3'];
            assert.strictEqual((await deployWith(legacy, BELOW)).success, true, 'mainnet fallback');
            assert.strictEqual((await deployWith(legacy)).success, false, 'mainnet full validator');
            assert.strictEqual((await deployRegtest(legacy)).success, false, 'regtest full validator');

            const payable = [
                'mr9be3iRkfcWj9onyGFzyDSpfRwga2WtxH',
                'mtr6NtB5KJRAxTX5AbuRtV7S4FF2PZJXUs',
                'mn2YrLgFdvZ9MUK64a7TBn3ZVDKFo13b86',
                TICK, '200', '3'
            ];
            assert.strictEqual((await deployRegtest(payable)).success, true, 'valid regtest roles');
        });
    });
};
