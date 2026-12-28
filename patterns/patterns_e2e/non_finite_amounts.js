'use strict';

// The exact amount guards stay closed on a non-finite amount on both sides of the exact
// arithmetic rule: they answer false up to the block before the rule starts, and from its
// start block the call fails with the error of the exact subtract.
const PAIRS = [
    ['atLeast', '0', 'Infinity'], ['atLeast', 'Infinity', '100'], ['atLeast', 'NaN', '0'],
    ['atLeast', '0', 'NaN'], ['exceeds', 'Infinity', '100'], ['exceeds', 'NaN', '0']
];

module.exports = function registerNonFiniteAmounts(ctx) {
    const { ROLEVAULT, ADDR, OWNER, ARBITER, TICK, XChainVM, E2EHarness, assert } = ctx;

    // Run each pair on a vault deployed at one block of the Bitcoin main chain.
    async function answersAt(blockHeight) {
        const h = new E2EHarness(XChainVM, { network: 'mainnet', coin: 'BTC', blockHeight });
        h.seedBalance(OWNER, 'XCHAIN', '1000000');
        await h.deploy({ code: ROLEVAULT, deployer: OWNER, contractAddress: ADDR, params: [OWNER, ARBITER, TICK, 'STRICT'] });
        const answers = [];
        for (const [method, a, b] of PAIRS)
            answers.push(await h.execute({ contractAddress: ADDR, method, params: [a, b], caller: OWNER }));
        return answers;
    }

    (XChainVM ? describe : describe.skip)('Patterns: exact guards on a non-finite amount', function () {
        this.timeout(0);
        it('answers false on the last block before the exact arithmetic rule', async function () {
            const answers = await answersAt(XChainVM.MATH_EXACT_ARITH_ACTIVATION['BTC:mainnet'] - 1);
            answers.forEach((result, i) => {
                assert.strictEqual(result.success, true, String(result.error));
                assert.deepStrictEqual(result.stateChanges, [{ key: PAIRS[i][0], value: 'false' }]);
            });
        });
        it('fails the call from the start block of the rule', async function () {
            const answers = await answersAt(XChainVM.MATH_EXACT_ARITH_ACTIVATION['BTC:mainnet']);
            for (const result of answers) {
                assert.strictEqual(result.success, false);
                assert.match(String(result.error), /REVERT:math error: input is not a finite number$/);
                assert.strictEqual(result.stateChanges.length, 0);
            }
        });
    });
};
