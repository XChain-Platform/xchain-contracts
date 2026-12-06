'use strict';

// Bounds on what one proposal can cost every later propose(): field length
// caps, an index that never reads full records, and a full live set that
// still admits and expires inside the execution ceiling.

const assert = require('assert');
const { Harness } = require('../../test/helpers/harness.js');

const MAX_FIELDS = {
    tick: 'T'.repeat(250),
    amount: '1'.repeat(64),
    memo: ('"\\\u0001').repeat(62).slice(0, 250),
    recipient: 'A'.repeat(90)
};
const HOLDERS = ['max1', 'max2', 'max3', 'max4'];

function seed(h, context) {
    for (const who of [context.GUARDIAN, context.HOLDER, context.ATTACKER, context.PAYEE])
        h.seedBalance(who, 'XCHAIN', '1000000');
    h.seedBalance(context.HOLDER, context.GOV, '1000');
    h.seedBalance(context.ATTACKER, context.GOV, '1000');
}

function deployParams(context) {
    return [context.GUARDIAN, context.GOV, String(context.TIMELOCK),
        String(context.WINDOW), context.MIN_PROPOSE, 'guardian'];
}

function deployRoomy(context) {
    const h = new Harness({ limits: { maxStateKeys: 100 } });
    seed(h, context);
    const result = h.deploy({ code: context.CODE, deployer: context.GUARDIAN,
        contractAddress: context.ADDR, params: deployParams(context) });
    assert.ok(result.success, result.error);
    return h;
}

async function deployE2E(context) {
    const h = new context.E2EHarness(context.XChainVM);
    seed(h, context);
    context.assertSuccess(await h.deploy({ code: context.CODE, deployer: context.GUARDIAN,
        contractAddress: context.ADDR, params: deployParams(context) }));
    return h;
}

const helpers = {
    deployRoomy,
    deployE2E,
    inProcessCall: (h, context, method, params, caller) =>
        h.execute({ contractAddress: context.ADDR, method, params, caller }),
    e2eCall: (context, h, method, params, caller) =>
        h.execute({ contractAddress: context.ADDR, method, params, caller })
};

async function fillMaxLiveSet(context, count) {
    const h = await helpers.deployE2E(context);
    for (const holder of HOLDERS) h.seedBalance(holder, context.GOV, '1000');
    for (let i = 0; i < count; i++) context.assertSuccess(await helpers.e2eCall(
        context, h, 'propose',
        [MAX_FIELDS.recipient, MAX_FIELDS.tick, MAX_FIELDS.amount, MAX_FIELDS.memo],
        HOLDERS[i % HOLDERS.length]));
    return h;
}

function honestPropose(context, h) {
    return helpers.e2eCall(context, h, 'propose',
        [context.PAYEE, context.PAY, '1', 'honest'], context.ATTACKER);
}

function registerInProcessBoundTests(context) {
    describe('proposal field bounds (in-process)', function () {
        it('rejects proposal fields that exceed their stored bounds', function () {
            const h = helpers.deployRoomy(context);
            const tickResult = helpers.inProcessCall(h, context, 'propose',
                [context.PAYEE, 'T'.repeat(251), '1', 'bounded'], context.HOLDER);
            assert.strictEqual(tickResult.success, false);
            assert.match(tickResult.error, /tick must be at most 250 characters/);
            const amountResult = helpers.inProcessCall(h, context, 'propose',
                [context.PAYEE, context.PAY, '1'.repeat(65), 'bounded'], context.HOLDER);
            assert.strictEqual(amountResult.success, false);
            assert.match(amountResult.error, /amount must be at most 64 characters/);
        });

        it('keeps live admission metadata independent of proposal record size', function () {
            const h = helpers.deployRoomy(context);
            const proposed = helpers.inProcessCall(h, context, 'propose',
                [context.PAYEE, context.PAY, '1', 'bounded'], context.HOLDER);
            assert.ok(proposed.success, proposed.error);
            const live = JSON.parse(h.ledger.state[context.ADDR].live_proposals);
            assert.deepStrictEqual(Object.keys(live[0]).sort(),
                ['amount', 'armed', 'created', 'id', 'proposer']);
            assert.strictEqual(live[0].id, '1');
        });
    });
}

function registerE2EBoundTests(context) {
    (context.XChainVM ? describe : describe.skip)('maximum-size live set (E2EHarness gas)', function () {
        it('keeps a full maximum-size live set below the execution ceiling', async function () {
            const h = await fillMaxLiveSet(context, 63);
            const result = await honestPropose(context, h);
            context.assertSuccess(result);
            assert.ok(result.gasUsed < 1000000, 'gas used: ' + result.gasUsed);
        });

        it('expires a full maximum-size live set inside one propose() below the ceiling', async function () {
            const h = await fillMaxLiveSet(context, 64);
            h.ledger.blockHeight += context.WINDOW + 1;
            const result = await honestPropose(context, h);
            context.assertSuccess(result);
            assert.ok(result.gasUsed < 1000000, 'gas used: ' + result.gasUsed);
            const live = JSON.parse(h.ledger.getContractState(context.ADDR).live_proposals);
            assert.strictEqual(live.length, 1);
        });
    });
}

module.exports = function registerGrowthBoundTests(context) {
    registerInProcessBoundTests(context);
    registerE2EBoundTests(context);
};
