'use strict';

// 21334: the shared burn address history is read one page at a time, so a flood of
// small burns by another sender must never keep a legitimate burn out of reach.

function buildKit(context) {
    const { ADDR, HOLDER, OTHER, getHarness, seedSendsResponse, nextTxHash } = context;

    async function request(params, caller) {
        const h = getHarness();
        const req = await h.execute({ contractAddress: ADDR, method: 'requestClaim', params: params, caller: caller || HOLDER });
        return req;
    }

    async function settle(req, payload, caller) {
        const h = getHarness();
        const id = JSON.parse(req.returnValue);
        seedSendsResponse(id, payload);
        return h.execute({ contractAddress: ADDR, method: 'onClaim', params: [id, 'http_get', 'ok', '', caller || HOLDER], caller: caller || HOLDER });
    }

    function floodRows(count) {
        const rows = [];
        for (let i = 0; i < count; i++) rows.push({ txHash: nextTxHash(), quantity: '0.00000001', source: OTHER });
        return rows;
    }

    return Object.assign({}, context, { request, settle, floodRows });
}

async function defaultPageTest(kit) {
    const { assert, assertSuccess, deployBridge, request } = kit;
    await deployBridge();
    const req = await request([]);
    assertSuccess(req);
    assert.ok(req.emittedActions[0].params.requestPayload.endsWith('/sends/1BitcoinEaterAddressDontSendf59kuE/1/15'));
}

async function laterPageCreditTest(kit) {
    const {
        assert, HOLDER, XC_TICK, assertSuccess, assertEmittedActions, assertContractState,
        deployBridge, getHarness, sendsPayload, nextTxHash, request, settle, floodRows, ADDR
    } = kit;
    await deployBridge();
    const h = getHarness();
    const legit = nextTxHash();

    // Page 1 holds only the attacker's newer burns: nothing for HOLDER.
    const first = await request([]);
    const r1 = await settle(first, sendsPayload(floodRows(15)));
    assertSuccess(r1);
    assertEmittedActions(r1, []);

    // HOLDER asks for page 2, where the legitimate burn now sits.
    const second = await request(['2']);
    assertSuccess(second);
    assert.ok(second.emittedActions[0].params.requestPayload.endsWith('/1/15') === false);
    assert.ok(second.emittedActions[0].params.requestPayload.endsWith('/2/15'),
        'page 2 must be requested, got ' + second.emittedActions[0].params.requestPayload);
    const page2 = sendsPayload(floodRows(14).concat([{ txHash: legit, quantity: '5' }]));
    const r2 = await settle(second, page2);
    assertSuccess(r2);
    assertEmittedActions(r2, [{ action: 'SEND', params: {
        destination: HOLDER, tick: XC_TICK, quantity: '5', memo: 'counterpartyBridge claim'
    } }]);
    assertContractState(h.ledger, ADDR, 'claimedTotal:' + HOLDER, '5');

    // The same burn seen again, on page 2 or after it slides to page 3, never mints twice.
    const again = await request(['2']);
    const r3 = await settle(again, page2);
    assertSuccess(r3);
    assertEmittedActions(r3, []);
    const later = await request(['3']);
    const r4 = await settle(later, sendsPayload([{ txHash: legit, quantity: '5' }]));
    assertSuccess(r4);
    assertEmittedActions(r4, []);
    assertContractState(h.ledger, ADDR, 'totalClaimed', '5');
}

async function repeatBurnTest(kit) {
    const {
        ADDR, HOLDER, XC_TICK, assertEmittedActions, assertContractState,
        deployBridge, getHarness, sendsPayload, nextTxHash, request, settle
    } = kit;
    await deployBridge();
    const h = getHarness();
    const tx = nextTxHash();
    const r1 = await settle(await request([]), sendsPayload([{ txHash: tx, quantity: '7' }]));
    assertEmittedActions(r1, [{ action: 'SEND', params: { destination: HOLDER, tick: XC_TICK, quantity: '7' } }]);
    const r2 = await settle(await request([]), sendsPayload([{ txHash: tx, quantity: '7' }]));
    assertEmittedActions(r2, []);
    assertContractState(h.ledger, ADDR, 'totalClaimed', '7');
}

async function flooderIsolationTest(kit) {
    const {
        ADDR, HOLDER, OTHER, assertSuccess, assertEmittedActions, assertContractState,
        deployBridge, getHarness, sendsPayload, nextTxHash, request, settle, floodRows
    } = kit;
    await deployBridge();
    const h = getHarness();
    const legit = nextTxHash();
    const rows = floodRows(3).concat([{ txHash: legit, quantity: '9' }]);
    const flooder = await settle(await request([], OTHER), sendsPayload(rows), OTHER);
    assertSuccess(flooder);
    assertContractState(h.ledger, ADDR, 'burned:' + legit, undefined);
    const holder = await settle(await request([]), sendsPayload(rows));
    assertEmittedActions(holder, [{ action: 'SEND', params: { destination: HOLDER, quantity: '9' } }]);
}

async function badPageTest(kit) {
    const { assertSuccess, assertReverted, deployBridge, request } = kit;
    await deployBridge();
    for (const bad of ['0', '-1', '1.5', 'abc', '', '01', '1e3', '100001', ' 2']) {
        assertReverted(await request([bad]), 'page must be');
    }
    assertSuccess(await request(['100000']));
}

module.exports = function registerBurnFloodTests(context) {
    const kit = buildKit(context);
    describe('burn flood on the shared address (21334)', function () {
        it('a default request reads page 1 of 15 rows', () => defaultPageTest(kit));
        it('a legitimate burn pushed past page 1 by a flood is still credited from a later page, exactly once', () => laterPageCreditTest(kit));
        it('a normal burn on page 1 still mints and a repeat does not mint again', () => repeatBurnTest(kit));
        it('the flooder cannot steal or block: each burner is credited only for their own burns', () => flooderIsolationTest(kit));
        it('rejects a page that is not a plain positive integer within the ceiling', () => badPageTest(kit));
    });
};
