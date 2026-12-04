'use strict';

// Pin the gas a settle() spends scanning pre-deadline rounds on regtest, where
// the parse argument meter prices parseInt and parseFloat by their argument.
// normalize() parses two fields of every scanned round, so under the flat
// per-parse charge each round costs over two flat charges and a 200-read page
// never fits one call; priced, a full page settles inside the default ceiling.
const PER_ROUND_GAS = 575;
const FULL_PAGE_GAS = 117199;
const FLAT_PARSE_GAS = 100000;

// Deploy, fund and match a bet on a fresh harness (regtest unless `network` names
// another); returns its settle time.
async function matchBet(c, network) {
    const { h } = c;
    c.setHarness(new c.E2EHarness(c.XChainVM, { network: network || 'regtest' }));
    const settleTime = h.ledger.blockTimestamp + 1500;
    h.seedBalance(c.MAKER, 'XCHAIN', '1000000');
    h.seedBalance(c.MAKER, c.TICK, '100');
    h.seedBalance(c.TAKER, c.TICK, '100');
    h.ledger.setTokenDecimals(c.TICK, 8);
    c.assertSuccess(await h.deploy({
        code: c.CODE, deployer: c.MAKER, contractAddress: c.ADDR,
        params: [c.MAKER, c.PAIR, c.STRIKE, 'OVER', c.TICK, c.STAKE, String(settleTime), '5']
    }));
    const tip = { price: '59000', roundNumber: 1, timestamp: h.ledger.blockTimestamp };
    h.ledger.seedOracle(c.PAIR, tip, 0, { 1: tip });
    c.assertSuccess(await c.depositAnd(c.MAKER, 'fund'));
    c.assertSuccess(await c.depositAnd(c.TAKER, 'accept'));
    return settleTime;
}

// Run one settle() over `rounds` pre-deadline rounds, none of them deciding.
async function scan(c, rounds, network) {
    const settleTime = await matchBet(c, network);
    const spec = {};
    for (let n = 1; n <= rounds; n++) spec[n] = { ts: settleTime - 1000 + n, price: '59000' };
    c.publishRounds(spec);
    return c.settleBy();
}

// Run with the parse argument meter held off, so every parse pays the flat charge.
async function withFlatParseCharge(c, fn) {
    const gate = c.XChainVM.PARSE_ARGUMENT_METER_ACTIVATION;
    const saved = gate.regtest;
    gate.regtest = null;
    try { return await fn(); } finally { gate.regtest = saved; }
}

module.exports = function registerScanGasTests(c) {
    const { assert, assertSuccess, returned } = c;

    describe('scan gas', function () {
        it('pins the gas each scanned round adds to settle()', async function () {
            const ten = await scan(c, 10);
            const twenty = await scan(c, 20);
            assertSuccess(ten);
            assertSuccess(twenty);
            assert.strictEqual(returned(twenty), 'PENDING');
            assert.strictEqual(twenty.gasUsed - ten.gasUsed, 10 * PER_ROUND_GAS);
        });

        it('scans a full 200-read page inside the default gas ceiling', async function () {
            const page = await scan(c, 250);
            assertSuccess(page);
            assert.strictEqual(returned(page), 'SCANNING');
            assert.strictEqual(page.gasUsed, FULL_PAGE_GAS);
        });

        it('cannot scan a full page under the flat per-parse charge', async function () {
            const perRound = await withFlatParseCharge(c, async () =>
                (await scan(c, 2)).gasUsed - (await scan(c, 1)).gasUsed);
            assert.ok(perRound >= 2 * FLAT_PARSE_GAS, String(perRound));
            const page = await withFlatParseCharge(c, () => scan(c, 250));
            assert.strictEqual(page.success, false);
            assert.match(String(page.error), /^out_of_gas/);
        });

        it('mainnet rules, parse argument meter unarmed: a full-page scan runs out of gas (expect SCANNING once mainnet arms it)', async function () {
            assert.strictEqual(c.XChainVM.PARSE_ARGUMENT_METER_ACTIVATION.mainnet, null,
                'mainnet arms the parse argument meter: assert SCANNING here and drop the unarmed title');
            const page = await scan(c, 250, 'mainnet');
            assert.strictEqual(c.h.network, 'mainnet');
            assert.strictEqual(page.success, false);
            assert.match(String(page.error), /^out_of_gas: used \d+ of 1000000$/);
        });
    });
};
