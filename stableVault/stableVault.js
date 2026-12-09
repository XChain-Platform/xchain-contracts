// SPDX-License-Identifier: MIT
//
// XChain Platform: Contract Template Library
// stableVault.js: a mini-MakerDAO -- over-collateralized stablecoin vaults
//
// Copyright (c) 2026 Dankest, LLC
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED. See the MIT License for the full text.
//
// ---------------------------------------------------------------------------
// WHAT THIS IS
//
// A single-collateral stablecoin engine, MakerDAO-style. Anyone opens a vault
// by depositing the collateral token; against that collateral the CONTRACT
// lends its stable token from a pre-minted, mint-locked inventory as debt, as
// long as the vault stays over-collateralized against
// the PRICE oracle:
//
//     collateral * price * 100  >=  debt * minRatioPct
//
// Repaying returns stable to the inventory. If the oracle price falls and a
// vault drops below the minimum ratio, ANYONE can liquidate it: the
// liquidator deposits stable covering the full debt and seizes
// collateral worth debt * (100 + liqBonusPct)% at the oracle price. Whatever
// collateral is left after the seizure still belongs to the vault owner.
//
// CUSTODY AND ATTRIBUTION
//
// There is no msg.value on XChain. Tokens enter via DEPOSIT to the contract's
// address; logic runs via EXECUTE. Fund and act in one transaction with BATCH:
//
//     BATCH [ DEPOSIT(collateral -> vault) , EXECUTE deposit() ]
//
// A BATCH is NOT atomic: its sub-actions settle independently, so an EXECUTE that
// reverts leaves the DEPOSIT ahead of it in custody but untracked, and the next
// caller's delta credits it to them.
//
// A DEPOSIT carries no sender attribution, so the contract attributes by
// DELTA: it tracks the total collateral and stable it has accounted for
// (trackedColl / stableInventory) and credits the caller of the batched EXECUTE
// with (actual custody - tracked total). The on-chain balance is the source
// of truth; caller-supplied amounts are never trusted for funding.
//
// ORACLE
//
// getPrice(coinPair) is the latest consensus-finalized round, as the object
// { price, roundNumber, timestamp } (a bare string price is also accepted).
// Price-sensitive operations (borrow, withdraw, liquidate) additionally
// require getSnapshotAge() <= maxSnapshotAge seconds AND, when getPrice returns
// the object shape, getBlockTimestamp() - timestamp <= maxSnapshotAge for the
// configured pair's own round, so nobody can act on a stale price during an
// oracle outage, including one where only this pair stops publishing while the
// rest of the fleet advances. maxSnapshotAge must exceed the pair's normal
// round interval, or price-sensitive operations revert between rounds. Deposits
// and repayments are always allowed -- de-risking a vault must never be blocked.
//
// INTERIM UNIT ON LIVE HOSTS. getSnapshotAge() reads seconds only once the
// host indexer's oracle_snapshot_age_seconds_activation is armed on the
// network. Until then it returns a block count: on BTC the window is about
// 600x looser than its face value, and on LTC and DOGE it is the chain's own
// height minus a BTC reference height (millions), not an age at all, so
// borrow, withdraw-with-debt and liquidate revert 'oracle price is stale' and
// an under-water vault cannot be liquidated. Do not deploy on LTC or DOGE
// before the activation is armed, and never widen maxSnapshotAge into the
// millions to get around it (that switches the freshness check off). A vault
// deployed from a revision that measured maxSnapshotAge in blocks must be
// redeployed once the activation is armed.
//
// SUPPLY MODEL. XChain MINT is not issuer-gated, so initialize() pre-mints the
// whole stable cap into this contract's custody with both mint paths locked,
// borrow() pays out of that inventory by SEND, and repay() and liquidate()
// return covered stable to it. The ledger SUPPLY of the stable stays at the
// cap; outstanding stable is info().totalDebt, not SUPPLY. A vault deployed
// from a revision before 2.0.0 left MINT public and must be redeployed.
//
// DEPLOYER WITHDRAW. A raw WITHDRAW moves custody to the deployer without
// running this code. This template does not declare meta.ownerWithdraw, so
// from the OWNER_WITHDRAW_OPT_IN activation the deployer is refused; on a
// network where that rule was not active at the deploy block, the deployer can
// take borrowers' collateral and stable inventory alike. Stable taken that way
// is unbacked, and while custody holds less stable than stableInventory the
// gap absorbs the next deposits, so repay() and liquidate() credit less than
// was sent or revert. Users of such a vault are trusting the deployer.
//
// NOT PRODUCTION-GRADE ON PURPOSE. A real system adds stability fees, partial
// liquidations, auctions, debt ceilings, and multiple collateral types. This
// template shows the mechanism in its smallest deterministic form.

'use strict';

// Upper bound for the oracle freshness window, in seconds. A sanity ceiling,
// not a protocol limit: maxSnapshotAge is compared against the snapshot age in
// seconds, so the point is to keep a fat-fingered constructor term inside a
// sensible range rather than to constrain a real vault. 31536000 is one year.
var MAX_AGE_SECONDS = 31536000;
// Each admitted vault may use one collateral key and one debt key. Together
// with initialize() state, this ceiling stays below the VM's 10,000-key cap.
var MAX_VAULTS = 4900;
var STABLE_MAX_SUPPLY = '1000000000';

module.exports = {

    // Contract identity, read off this export at deploy and recorded on chain:
    // consensus REQUIRES name and description under CONTRACT_META_REQUIRED, and
    // meta.version must be bumped on any edit to this source (see CONTRIBUTING.md).
    meta: {
        name:        'Stable Vault',
        description: 'Over-collateralized single-collateral stablecoin engine: vault owners borrow from a pre-minted, mint-locked stable inventory against deposited collateral while they stay above the minimum ratio at the oracle price, and anyone may liquidate a vault that falls below it for a bonus; it is a teaching template, not a production-grade stablecoin.',
        version:     '2.2.0'
    },

    // Self-declared display metadata for wallets/explorers (spec:
    // xchain-documentation/protocol/contract-abi.md). Advisory only; never
    // read by the VM or indexer, and not verified against the code.
    abi: { version: 1, methods: {
        deposit:   { summary: 'Credit the caller\'s vault with the collateral custody delta (BATCH after a collateral DEPOSIT)', params: [] },
        borrow:    { summary: 'Send stable from locked inventory against the vault, refused below the minimum ratio at the fresh oracle price', params: [ { name: 'amount', type: 'amount' } ] },
        repay:     { summary: 'Return up to the vault\'s debt to inventory and refund any excess (BATCH after a stable DEPOSIT)', params: [] },
        withdraw:  { summary: 'Return collateral to the vault owner, refused below the minimum ratio; oracle-free when the debt is 0', params: [ { name: 'amount', type: 'amount' } ] },
        liquidate: { summary: 'Return an under-water vault\'s debt to inventory and take its collateral plus the bonus (BATCH after a stable DEPOSIT covering the debt)', params: [ { name: 'vaultOwner', type: 'address' } ] },
        vault:     { summary: 'Read one address\'s collateral and debt', params: [ { name: 'addr', type: 'address' } ], view: true },
        info:      { summary: 'Read the vault system configuration and totals', params: [], view: true }
    } },

    // initialize(collateralTick, stableTick, coinPair, minRatioPct,
    //            liqBonusPct, maxSnapshotAge, stableDecimals)
    //
    //   collateralTick  token accepted as collateral (e.g. 'XCHAIN')
    //   stableTick      token this contract mints as debt (e.g. 'DUSD')
    //   coinPair        oracle pair pricing 1 collateral in stable units
    //   minRatioPct     minimum collateralization, percent (e.g. '150')
    //   liqBonusPct     liquidator's bonus over the debt, percent (e.g. '10')
    //   maxSnapshotAge  max oracle age (seconds, 1 to 31536000) for price-sensitive ops
    //   stableDecimals  decimal grid of the stable this contract issues,
    //                   0-18, default '8'
    initialize: function (xchain) {
        // EXECUTE can name any export; collateralTick is set only here, so a rerun is refused.
        xchain.require(xchain.state.get('collateralTick') === null, 'already initialized');
        var collateralTick = xchain.getInputParam(0);
        var stableTick     = xchain.getInputParam(1);
        var coinPair       = xchain.getInputParam(2);
        var minRatioPct    = xchain.getInputParam(3);
        var liqBonusPct    = xchain.getInputParam(4);
        var maxSnapshotAge = xchain.getInputParam(5);
        var stableDecs     = xchain.getInputParam(6) || '8';

        xchain.require(collateralTick, 'collateralTick required');
        xchain.require(stableTick, 'stableTick required');
        xchain.require(collateralTick !== stableTick, 'collateral and stable must differ');
        xchain.require(coinPair, 'coinPair required');
        // Require plain decimals for both percentage terms before the magnitude checks:
        // math.gt/gte accept '1.5e2' or '0x96' and a sub-tolerance negative bonus, and
        // info() echoes the stored text as the vault's terms. See requirePlainDecimal.
        requirePlainDecimal(xchain, minRatioPct, 'minRatioPct');
        requirePlainDecimal(xchain, liqBonusPct, 'liqBonusPct');
        // Below 100% the "stable" would be under-backed by construction.
        xchain.require(minRatioPct && xchain.math.gt(minRatioPct, '100'),
            'minRatioPct must exceed 100');
        xchain.require(liqBonusPct && xchain.math.gte(liqBonusPct, '0'),
            'liqBonusPct must be >= 0');
        // Shape-check the integer, do NOT parseInt-then-range-check it. A
        // radix-less parseInt blesses spellings that mean something else entirely
        // ('1e3' -> 1, '0x10' -> 16, '7abc' -> 7, ' 7' -> 7, '5.99' -> 5), and this
        // param is raw deployer text measured in the same deploy that stores it:
        // a deployer asking for a 1000-second staleness window via '1e3' would
        // silently get a 1-second one, and freshPrice() would then revert borrow(),
        // withdraw() and liquidate() on every call whenever the oracle cadence is
        // slower than once per second. See requireIntInRange.
        requireIntInRange(xchain, maxSnapshotAge, 1, MAX_AGE_SECONDS, 'maxSnapshotAge');
        var maxAge = parseInt(maxSnapshotAge, 10);
        // The stable's grid is deployer text with TWO permanent sinks: the
        // emit.issue below (decimals lock once supply exists) and the state key
        // borrow() floors against. Shape-check it for the same reason
        // maxSnapshotAge is shape-checked, then store the canonical spelling in
        // both places so the two can never disagree ('08' issued, 8 floored).
        // ISSUE permits 0-18.
        requireIntInRange(xchain, stableDecs, 0, 18, 'stableDecimals');
        var stableGrid = String(parseInt(stableDecs, 10));

        xchain.state.set('collateralTick', collateralTick);
        xchain.state.set('stableTick', stableTick);
        xchain.state.set('coinPair', coinPair);
        xchain.state.set('minRatioPct', minRatioPct);
        xchain.state.set('liqBonusPct', liqBonusPct);
        xchain.state.set('maxSnapshotAge', String(maxAge));
        // borrow()'s decimal grid. Persisted because the ledger cannot serve it:
        // see the note above tickDecimals().
        xchain.state.set('stableDecimals', stableGrid);
        xchain.state.set('trackedColl', '0');
        xchain.state.set('stableInventory', STABLE_MAX_SUPPLY);
        xchain.state.set('totalDebt', '0');
        xchain.state.set('vaults', '0');

        // Pre-mint the full supply into custody and lock both mint paths.
        // Outstanding stable is max supply minus stableInventory while custody
        // still holds the inventory (see DEPLOYER WITHDRAW above); ledger SUPPLY
        // stays fixed at the cap.
        xchain.emit.issue({
            tick: stableTick,
            maxSupply: STABLE_MAX_SUPPLY,
            decimals: stableGrid,
            mintSupply: STABLE_MAX_SUPPLY,
            lockMint: '1',
            lockMintSupply: '1'
        });
    },

    // deposit(): credit the caller's vault with the collateral that arrived
    // in this batch (custody delta). BATCHed after a DEPOSIT of collateral.
    // Always allowed: adding collateral only ever makes a vault safer.
    deposit: function (xchain) {
        var addr  = xchain.getSourceAddress();
        var delta = collDelta(xchain);
        // Exact: a tolerant gt reads a delta at or below 1e-15 as zero and leaves it to the next caller.
        xchain.require(exceedsExactly(xchain, delta, '0'), 'no collateral received');

        // Reserve both per-vault key slots before admitting a new owner. At the
        // ceiling, return this caller's custody delta instead of leaving it for
        // the next existing vault owner to collect.
        if (xchain.state.get('v:' + addr + ':coll') === null &&
                parseInt(xchain.state.get('vaults'), 10) >= MAX_VAULTS) {
            xchain.emit.send({
                destination: addr,
                tick: xchain.state.get('collateralTick'),
                quantity: delta
            });
            return;
        }

        setVault(xchain, addr, 'coll', xchain.math.add(getVault(xchain, addr, 'coll'), delta));
        xchain.state.set('trackedColl', xchain.math.add(xchain.state.get('trackedColl'), delta));
    },

    // borrow(amount): send `amount` of stable inventory against the caller's vault.
    // The vault must remain at/above the minimum ratio AFTER the new debt.
    borrow: function (xchain) {
        var addr   = xchain.getSourceAddress();
        var amount = xchain.getInputParam(0);
        // Notation gate, and it must come BEFORE the magnitude check and the floor
        // below. `amount` is raw per-call caller text, so unlike liquidate()'s
        // mathjs-computed seizure it is not guaranteed fixed-notation, and math.gt()
        // is no filter at all (see requirePlainDecimal). Fed '1.5e-8' the floor
        // silently NO-OPS and the off-grid debt reaches the books and the wire anyway.
        requirePlainDecimal(xchain, amount, 'amount');
        xchain.require(exceedsExactly(xchain, amount, '0'), 'amount must be positive');
        // Quantise onto the stable tick's grid BEFORE the ratio check, the debt
        // book writes, and the emissions. The indexer ROUNDS emission amounts to
        // the tick's decimals on the wire; an off-grid `amount` would book raw
        // but round up when minted/sent, leaving a debt the borrower can never
        // repay to exactly '0' (residual dust locks collateral via ratioOk).
        // Same guard liquidate() applies to the collateral tick, but the grid
        // comes from state, not from the ledger: the vault never custodies the
        // stable and borrow() is the only source of it in existence, so
        // getTokenInfo(stableTick) is structurally empty here (see tickDecimals).
        amount = floorToDecimals(amount, stableGridOf(xchain));
        xchain.require(exceedsExactly(xchain, amount, '0'), 'amount must be positive after tick rounding');

        var price   = freshPrice(xchain);
        var coll    = getVault(xchain, addr, 'coll');
        var newDebt = xchain.math.add(getVault(xchain, addr, 'debt'), amount);
        xchain.require(ratioOk(xchain, coll, newDebt, price), 'vault would be under-collateralized');
        var inventory = xchain.state.get('stableInventory');
        xchain.require(isAtLeastExact(xchain, inventory, amount), 'stable supply exhausted');

        setVault(xchain, addr, 'debt', newDebt);
        xchain.state.set('totalDebt', xchain.math.add(xchain.state.get('totalDebt'), amount));
        xchain.state.set('stableInventory', xchain.math.subtract(inventory, amount));

        xchain.emit.send({
            destination: addr,
            tick: xchain.state.get('stableTick'),
            quantity: amount
        });
    },

    // repay(): return the stable that arrived in this batch to inventory against the
    // caller's debt; anything beyond the debt is returned. BATCHed after a
    // DEPOSIT of the stable. Always allowed (no oracle involved).
    repay: function (xchain) {
        var addr     = xchain.getSourceAddress();
        var received = stableDelta(xchain);
        xchain.require(exceedsExactly(xchain, received, '0'), 'no stable received');

        var debt   = getVault(xchain, addr, 'debt');
        // Pick the smaller amount exactly: a tolerant min returns `received` within
        // 1e-12 of the debt, burning the overpayment and booking a negative debt.
        var burned = isAtLeastExact(xchain, debt, received) ? received : debt;
        var excess = xchain.math.subtract(received, burned);

        setVault(xchain, addr, 'debt', xchain.math.subtract(debt, burned));
        xchain.state.set('totalDebt', xchain.math.subtract(xchain.state.get('totalDebt'), burned));
        xchain.state.set('stableInventory',
            xchain.math.add(xchain.state.get('stableInventory'), burned));
        if (exceedsExactly(xchain, excess, '0')) {
            xchain.emit.send({
                destination: addr,
                tick: xchain.state.get('stableTick'),
                quantity: excess
            });
        }
    },

    // withdraw(amount): take collateral out of the caller's vault. The vault
    // must remain at/above the minimum ratio afterwards (debt-free vaults can
    // withdraw everything; no oracle read is needed for them).
    withdraw: function (xchain) {
        var addr   = xchain.getSourceAddress();
        var amount = xchain.getInputParam(0);
        // Notation gate before the magnitude check and the floor, same reason as
        // borrow(): raw caller text spelled '1.5e-8' walks straight through math.gt
        // AND through the floor (its fraction is 4 chars, under the grid), so
        // trackedColl would be debited the raw value while custody moves the HALF-UP
        // rounded one.
        requirePlainDecimal(xchain, amount, 'amount');
        xchain.require(exceedsExactly(xchain, amount, '0'), 'amount must be positive');
        // Quantise onto the collateral tick's grid BEFORE the ratio check, the
        // book writes, and the emission. The indexer ROUNDS the emitted quantity
        // to the tick's decimals; an off-grid `amount` would debit trackedColl
        // by the raw value while custody moves the rounded-up value, opening a
        // pooled custody-vs-books shortfall (and cascading through collDelta).
        // Same guard liquidate() applies to its seize amount.
        amount = floorToDecimals(amount, tickDecimals(xchain, xchain.state.get('collateralTick')));
        xchain.require(exceedsExactly(xchain, amount, '0'), 'amount must be positive after tick rounding');

        var coll = getVault(xchain, addr, 'coll');
        // Compare exactly: a tolerant gte would let a debt-free vault overdraw the shared pool.
        xchain.require(isAtLeastExact(xchain, coll, amount), 'insufficient collateral');
        var left = xchain.math.subtract(coll, amount);

        var debt = getVault(xchain, addr, 'debt');
        // Exact: a tolerant gt reads a debt at or below 1e-15 as zero and skips the ratio check.
        if (exceedsExactly(xchain, debt, '0')) {
            var price = freshPrice(xchain);
            xchain.require(ratioOk(xchain, left, debt, price), 'vault would be under-collateralized');
        }

        setVault(xchain, addr, 'coll', left);
        xchain.state.set('trackedColl', xchain.math.subtract(xchain.state.get('trackedColl'), amount));

        xchain.emit.send({
            destination: addr,
            tick: xchain.state.get('collateralTick'),
            quantity: amount
        });
    },

    // liquidate(vaultOwner): permissionless. If the vault is BELOW the
    // minimum ratio at the fresh oracle price, the caller's batched stable
    // deposit covers the full debt and the caller seizes collateral
    // worth debt * (100 + liqBonusPct)% at that price, capped at the vault's
    // collateral. Leftover collateral stays credited to the vault owner; any
    // stable sent beyond the debt is returned to the liquidator.
    liquidate: function (xchain) {
        var liquidator = xchain.getSourceAddress();
        var owner      = xchain.getInputParam(0);
        xchain.require(owner, 'vaultOwner required');
        xchain.require(liquidator !== owner, 'cannot liquidate your own vault');

        var debt = getVault(xchain, owner, 'debt');
        xchain.require(exceedsExactly(xchain, debt, '0'), 'vault has no debt');

        var price = freshPrice(xchain);
        var coll  = getVault(xchain, owner, 'coll');
        xchain.require(!ratioOk(xchain, coll, debt, price), 'vault is healthy');

        var received = stableDelta(xchain);
        // Compare exactly, as withdraw() does: the full debt is burned below.
        xchain.require(isAtLeastExact(xchain, received, debt), 'must cover the full debt');
        var excess = xchain.math.subtract(received, debt);

        // Collateral owed to the liquidator: debt * (100 + bonus) / (price * 100),
        // capped at what the vault actually holds.
        var owed  = xchain.math.divide(
            xchain.math.multiply(debt, xchain.math.add('100', xchain.state.get('liqBonusPct'))),
            xchain.math.multiply(price, '100')
        );
        // Quantise the seizure DOWN to the collateral tick's decimal grid
        // BEFORE the state writes and the emission. The indexer re-rounds every
        // emitted amount to the tick's decimals HALF-UP at ledger-write time
        // (the indexer's bcmath rounds half-up, NOT half-even: the mode is
        // stated in xchain-indexer/src/consensus/xchain_price.js and pinned by test,
        // because a mis-read mode at the .5 boundary is a consensus fork);
        // an off-grid seize written exactly into trackedColl/vault books but
        // rounded UP on the wire would debit custody more than books, opening a
        // pooled shortfall other vaults would eat (bad-debt DoS on the last
        // full-balance withdrawal). Flooring makes the indexer's normalisation
        // a numeric no-op, so custody == books holds exactly.
        // Cap at the collateral exactly: a tolerant min returns `owed` when it sits
        // within 1e-12 above `coll`, seizing more than the vault holds.
        var capped = isAtLeastExact(xchain, coll, owed) ? owed : coll;
        var seize = floorToDecimals(
            capped,
            tickDecimals(xchain, xchain.state.get('collateralTick'))
        );

        setVault(xchain, owner, 'debt', '0');
        setVault(xchain, owner, 'coll', xchain.math.subtract(coll, seize));
        xchain.state.set('totalDebt', xchain.math.subtract(xchain.state.get('totalDebt'), debt));
        xchain.state.set('trackedColl', xchain.math.subtract(xchain.state.get('trackedColl'), seize));
        xchain.state.set('stableInventory',
            xchain.math.add(xchain.state.get('stableInventory'), debt));

        xchain.emit.send({
            destination: liquidator,
            tick: xchain.state.get('collateralTick'),
            quantity: seize
        });
        if (exceedsExactly(xchain, excess, '0')) {
            xchain.emit.send({
                destination: liquidator,
                tick: xchain.state.get('stableTick'),
                quantity: excess
            });
        }
    },

    // vault(addr): a vault's collateral and debt, JSON-encoded.
    vault: function (xchain) {
        var addr = xchain.getInputParam(0);
        xchain.require(addr, 'address required');
        return JSON.stringify({
            collateral: getVault(xchain, addr, 'coll'),
            debt:       getVault(xchain, addr, 'debt')
        });
    },

    // info(): system terms and totals, JSON-encoded.
    info: function (xchain) {
        return JSON.stringify({
            collateralTick: xchain.state.get('collateralTick'),
            stableTick:     xchain.state.get('stableTick'),
            coinPair:       xchain.state.get('coinPair'),
            minRatioPct:    xchain.state.get('minRatioPct'),
            liqBonusPct:    xchain.state.get('liqBonusPct'),
            maxSnapshotAge: xchain.state.get('maxSnapshotAge'),
            totalDebt:      xchain.state.get('totalDebt'),
            trackedColl:    xchain.state.get('trackedColl'),
            stableInventory:xchain.state.get('stableInventory'),
            maxSupply:      STABLE_MAX_SUPPLY,
            vaults:         xchain.state.get('vaults'),
            maxVaults:      String(MAX_VAULTS)
        });
    }
};

// --- helpers -------------------------------------------------------------

// Per-vault state, namespaced by address. Missing keys read as '0'.
function getVault(xchain, addr, field) {
    return xchain.state.get('v:' + addr + ':' + field) || '0';
}
function setVault(xchain, addr, field, value) {
    var key = 'v:' + addr + ':' + field;
    var existed = xchain.state.get(key) !== null;
    var live = exceedsExactly(xchain, value, '0');
    if (live) xchain.state.set(key, value);
    else xchain.state.delete(key);
    if (field === 'coll' && existed !== live) {
        var delta = live ? '1' : '-1';
        xchain.state.set('vaults', xchain.math.add(xchain.state.get('vaults'), delta));
    }
}

// Un-attributed collateral or stable sitting in custody: actual balance minus
// what the ledger has already accounted for. This is what a batched DEPOSIT
// just delivered.
function collDelta(xchain) {
    var held = xchain.math.add(xchain.getBalance(xchain.getContractAddress(), xchain.state.get('collateralTick')) || '0', '0');
    return xchain.math.subtract(held, xchain.state.get('trackedColl'));
}
function stableDelta(xchain) {
    var held = xchain.math.add(xchain.getBalance(xchain.getContractAddress(), xchain.state.get('stableTick')) || '0', '0');
    return xchain.math.subtract(held, xchain.state.get('stableInventory'));
}

// Latest price for the configured pair as a string (object or bare-string shape).
// Reverts when the fleet snapshot or the pair's own round is older than maxSnapshotAge.
function freshPrice(xchain) {
    var maxAge = parseInt(xchain.state.get('maxSnapshotAge'), 10);
    var age = xchain.oracle.getSnapshotAge();
    xchain.require(age <= maxAge, 'oracle price is stale');

    var r = xchain.oracle.getPrice(xchain.state.get('coinPair'));
    xchain.require(r !== null && r !== undefined, 'no oracle price for pair');
    if (typeof r === 'object') {
        // Round timestamp and block time are both chain unix seconds; a round
        // stamped after the block (time skew) reads as age <= 0 and passes.
        var ts = parseInt(r.timestamp, 10);
        if (ts > 0)
            xchain.require(xchain.getBlockTimestamp() - ts <= maxAge, 'oracle price is stale');
    }
    var price = (typeof r === 'object') ? r.price : r;
    xchain.require(price !== null && price !== undefined, 'no oracle price for pair');
    price = String(price);
    xchain.require(xchain.math.gt(price, '0'), 'oracle price must be positive');
    return price;
}

// Reject any spelling of a numeric term that is not a plain fixed-notation
// decimal: digits, with at most one decimal point that has digits on both sides.
// Same helper and rationale as patterns/validation.js:requirePlainDecimal.
//
// floorToDecimals below is string surgery that PRESUPPOSES fixed notation. Every
// value liquidate() feeds it was computed by xchain.math, and the VM formats every
// math result in fixed notation (xchain-vm/src/math.js toFixed), so the
// precondition is free there. borrow()/withdraw() are different: their `amount` is
// raw per-call caller text, and `xchain.math.gt(x, '0')` accepts every spelling
// mathjs parses -- exponential ('1.5e-8'), radix prefixes ('0x10'), numeric
// separators ('1_000'), a leading '+', a bare leading dot, 'Infinity'. Fed
// '1.5e-8' the floor no-ops (the fraction '5e-8' is 4 chars, under an 8-decimal
// grid, so the already-on-grid early return fires), the raw off-grid value is
// written to the vault books and emitted, and the indexer re-rounds the wire
// amount HALF-UP to 0.00000002 while the books say 0.000000015: half a base unit
// of pooled custody-versus-books shortfall, on EVERY call, which is exactly the
// drift the liquidate() comment above warns about.
//
// This is NOT a grid check and does not replace the floor: '0.000000015' is
// legitimately spelled and still off an 8-decimal grid. Notation is checked here;
// the grid is checked there.
//
// No RegExp: the VM's syntax validator bans RegExp literals in contract source, so
// this is a character walk. The loop is gas-metered per iteration, so an oversized
// param exhausts the caller's own gas rather than costing anyone else.
function requirePlainDecimal(xchain, value, label) {
    var s = String(value);
    xchain.require(s.length > 0, label + ' must be a plain decimal string');
    var dot = -1;
    for (var i = 0; i < s.length; i++) {
        var c = s.charAt(i);
        if (c === '.') {
            xchain.require(dot < 0, label + ' must carry at most one decimal point');
            xchain.require(i > 0 && i < s.length - 1,
                label + ' needs digits on both sides of its decimal point');
            dot = i;
        } else {
            xchain.require(c >= '0' && c <= '9',
                label + ' must be a plain decimal: digits and one optional decimal point, ' +
                'no exponent / sign / radix prefix (got "' + s + '")');
        }
    }
}

// Throw unless `v` is a canonical base-10 integer string within [min, max]
// inclusive. Same helper and rationale as patterns/validation.js:requireIntInRange.
//
// Validate the SHAPE of `v`, not parseInt(v): a radix-less parseInt silently
// accepts spellings a magnitude check then blesses ('1e2' -> 1, '0x10' -> 16,
// '7abc' -> 7, ' 7' -> 7, '5.99' -> 5), so initialize() would store a value the
// check never truly approved and the deployer would get terms they never asked for.
// No RegExp (the VM's determinism validator rejects RegExp in contract source), so
// this is a character walk, the same constraint that shaped requirePlainDecimal.
function requireIntInRange(xchain, v, min, max, name) {
    var msg = name + ' must be an integer in [' + min + ', ' + max + ']';
    var s = (typeof v === 'string') ? v : '';
    var i = (s.charAt(0) === '-') ? 1 : 0;
    var ok = s.length > i; // at least one digit after an optional sign
    for (; i < s.length; i++) {
        var ch = s.charAt(i);
        if (ch < '0' || ch > '9') { ok = false; break; }
    }
    xchain.require(ok, msg);
    var n = parseInt(s, 10);
    xchain.require(min >= -9007199254740991 && max <= 9007199254740991 && n >= min && n <= max, msg);
}

// Truncate a fixed-notation decimal string DOWN to `decimals` fraction digits.
// Pure string surgery (same helper as amm.js/crowdsale.js): exact and
// deterministic, and it deliberately avoids mathjs floor/mod, which round a
// large bignumber to the configured significant-digit precision (not the
// decimal grid) and would corrupt the result.
function floorToDecimals(value, decimals) {
    var s = String(value);
    var neg = s.charAt(0) === '-';
    if (neg) s = s.substring(1);
    var dot = s.indexOf('.');
    if (dot < 0) return value;                          // already an integer
    var frac = s.substring(dot + 1);
    if (frac.length <= decimals) return value;          // already on the grid
    var kept = decimals > 0 ? '.' + frac.substring(0, decimals) : '';
    var out = s.substring(0, dot) + kept;
    return neg ? '-' + out : out;
}

// Decimals of a tick the vault CUSTODIES, read from the ledger snapshot.
//
// Custody is the precondition, not a convenience: getTokenInfo is a lookup into
// a snapshot the indexer builds only from the pre-action balance rows of SOURCE
// and the contract address, so a tick neither side holds has no entry and this
// helper fails closed. The contract always holds the collateral it seizes, so
// withdraw() and liquidate() are safe callers.
//
// The stable grid is still read from state so borrow accounting depends only on
// the constructor term locked into the ISSUE action.
function tickDecimals(xchain, tick) {
    var info = xchain.getTokenInfo(tick);
    xchain.require(info && info.DECIMALS !== null && info.DECIMALS !== undefined,
        'token decimals unavailable: ' + tick);
    return info.DECIMALS;
}

// The stable's decimal grid, as declared at deploy time and locked onto the
// token by initialize()'s emit.issue. Fails closed on an unreadable value rather
// than letting parseInt(NaN) turn floorToDecimals into a truncate-to-integer.
function stableGridOf(xchain) {
    var d = parseInt(xchain.state.get('stableDecimals'), 10);
    xchain.require(d >= 0 && d <= 18, 'stableDecimals unavailable');
    return d;
}

// Return true when a >= b exactly, by the sign of the exact subtract ('-0' is zero).
// xchain.math.gte is tolerant (1e-12 relative). Same helper as patterns/validation.js.
function isAtLeastExact(xchain, a, b) {
    var diff = String(xchain.math.subtract(a, b));
    var neg = diff.charAt(0) === '-';
    var nonzero = false;
    for (var i = neg ? 1 : 0; i < diff.length; i++) {
        var c = diff.charAt(i);
        if (c >= '1' && c <= '9') nonzero = true;
        else if (c !== '0' && c !== '.') return false;
    }
    return !(neg && nonzero);
}

function exceedsExactly(xchain, a, b) {
    var diff = String(xchain.math.subtract(a, b));
    if (diff.charAt(0) === '-') return false;
    for (var i = 0; i < diff.length; i++) {
        var c = diff.charAt(i);
        if (c >= '1' && c <= '9') return true;
    }
    return false;
}

// Collateralization check without division:
//     coll * price * 100  >=  debt * minRatioPct
// Zero debt is always healthy. Both comparisons are exact: the ratio is a cap
// guard, and a tolerant gte would pass a vault up to 1e-12 relative below it.
function ratioOk(xchain, coll, debt, price) {
    if (!exceedsExactly(xchain, debt, '0')) return true;
    var lhs = xchain.math.multiply(xchain.math.multiply(coll, price), '100');
    var rhs = xchain.math.multiply(debt, xchain.state.get('minRatioPct'));
    return isAtLeastExact(xchain, lhs, rhs);
}
