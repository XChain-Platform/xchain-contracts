// SPDX-License-Identifier: MIT
//
// escrowDelivery_test/deploy_identity_validation.js: role and tick validation

'use strict';

module.exports = function registerIdentityValidationTests(tests) {
    const {
        XChainVM, E2EHarness, assert, BUYER, SELLER, ARBITER,
        TICK, CODE, MARKER, TRACKING_URL
    } = tests;

    function params(roles, tick) {
        return roles.concat([tick || TICK, '200', '3', MARKER, TRACKING_URL]);
    }

    // Last mainnet block before VM_PAYABLE_ADDRESS_ACTIVATION, where only the shape rule applies.
    const BELOW = { blockHeight: 982271 };

    async function deploy(values, overrides) {
        const harness = new E2EHarness(XChainVM, overrides);
        harness.seedBalance(values[0], 'XCHAIN', '1000000');
        return harness.deploy({
            code: CODE, deployer: values[0], contractAddress: 'C:BTC:2', params: values
        });
    }

    describe('deploy-time role and tick identity validation', function () {
        it('refuses role shapes that no SEND can carry below the VM gate', async function () {
            const malformed = ['C:BTC:9', 'buyer|seller', 'buyer;refund', 'buyer address'];
            for (let role = 0; role < 3; role++) {
                for (const value of malformed) {
                    const roles = [BUYER, SELLER, ARBITER];
                    roles[role] = value;
                    for (const overrides of [undefined, BELOW])
                        assert.strictEqual((await deploy(params(roles), overrides)).success, false,
                            'role ' + role + ' value ' + JSON.stringify(value));
                }
            }
        });

        it('refuses ticks that cannot be carried by a SEND', async function () {
            for (const tick of ['BAD|TICK', 'BAD;TICK', 'T'.repeat(251)]) {
                assert.strictEqual((await deploy(params([BUYER, SELLER, ARBITER], tick))).success, false,
                    'tick ' + JSON.stringify(tick));
            }
            assert.strictEqual((await deploy(params([BUYER, SELLER, ARBITER], 'T'.repeat(250)))).success,
                true, '250-character tick');
        });

        it('uses full chain validation above the gate and the shape fallback below it', async function () {
            const legacy = params(['buyer', 'seller', 'arbiter']);
            assert.strictEqual((await deploy(legacy, BELOW)).success, true, 'mainnet fallback');
            assert.strictEqual((await deploy(legacy)).success, false, 'mainnet full validator');
            const regtest = { network: 'regtest', coin: 'BTC', blockHeight: 0 };
            assert.strictEqual((await deploy(legacy, regtest)).success, false, 'regtest full validator');

            const payable = params([
                'mr9be3iRkfcWj9onyGFzyDSpfRwga2WtxH',
                'mtr6NtB5KJRAxTX5AbuRtV7S4FF2PZJXUs',
                'mn2YrLgFdvZ9MUK64a7TBn3ZVDKFo13b86'
            ]);
            assert.strictEqual((await deploy(payable, regtest)).success, true, 'valid regtest roles');
        });
    });
};
