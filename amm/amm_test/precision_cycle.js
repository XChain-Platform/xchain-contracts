// SPDX-License-Identifier: MIT
//
// XChain Platform: Contract Template Library
// amm_test/precision_cycle.js: repeated add/remove precision reconciliation
//
// Copyright (c) 2026 Dankest, LLC. MIT License.

'use strict';

module.exports = function registerPrecisionCycleTest(ctx) {
    const {
        LP1, ADDR, LP, assert, assertSuccess, bn, norm, math,
        deploy, addLiq, emitted, reserves, getHarness
    } = ctx;

    it('keeps totalShares equal to gridded LP supply across repeated adds and removes', async function () {
        await deploy();
        let issued = bn('0.001');
        const first = await addLiq(LP1, '1000', '1000');
        assertSuccess(first);
        issued = math.add(issued, bn(norm(emitted(first, 'SEND', LP).params.quantity, 8)));

        for (let i = 0; i < 3; i++) {
            const added = await addLiq(LP1, '10', '10');
            assertSuccess(added);
            issued = math.add(issued, bn(norm(emitted(added, 'SEND', LP).params.quantity, 8)));

            getHarness().deposit(LP1, ADDR, LP, '1.000000009');
            const removed = await getHarness().execute({ contractAddress: ADDR, method: 'removeLiquidity', params: [], caller: LP1 });
            assertSuccess(removed);
            issued = math.subtract(issued, bn(norm(emitted(removed, 'DESTROY', LP).params.quantity, 8)));
        }

        assert.strictEqual(norm(reserves().shares, 12), norm(issued, 12),
            'totalShares must equal the gridded LP supply after repeated cycles');
    });
};
