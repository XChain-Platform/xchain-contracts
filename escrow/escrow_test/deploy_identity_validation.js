// SPDX-License-Identifier: MIT
//
// escrow_test/deploy_identity_validation.js: constructor role and tick shape tests

'use strict';

module.exports = function registerIdentityValidationTests(tests) {
    const { XChainVM, E2EHarness, assert, BUYER, SELLER, ARBITER, TICK, CODE } = tests;

    async function deployWith(params) {
        const bad = new E2EHarness(XChainVM);
        bad.seedBalance(BUYER, 'XCHAIN', '1000000');
        return bad.deploy({ code: CODE, deployer: BUYER, contractAddress: 'C:BTC:2', params: params });
    }

    describe('deploy-time role and tick validation', function () {
        it('refuses role values that cannot receive settlement SENDs', async function () {
            const malformed = ['C:BTC:9', 'buyer|seller', 'buyer;refund', 'buyer address'];
            for (let role = 0; role < 3; role++) {
                for (const value of malformed) {
                    const params = [BUYER, SELLER, ARBITER, TICK, '200', '3'];
                    params[role] = value;
                    assert.strictEqual((await deployWith(params)).success, false,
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
    });
};
