// SPDX-License-Identifier: MIT
//
// XChain Platform: Contract Template Library
// englishAuction.js: ascending-bid auction with instant outbid refunds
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
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND. See the MIT
// License for the full text.
//
// ---------------------------------------------------------------------------
// WHAT THIS IS
//
// A seller locks a quantity of `itemTick` in this contract. Bidders compete in
// `bidTick`; every new bid must strictly exceed the current high bid, and the
// PREVIOUS high bidder is refunded in the same EXECUTE, so only the leader's
// funds sit idle. After `deadlineBlocks` from funding, anyone can settle(): the
// item goes to the high bidder and the bid to the seller, or the item returns
// to the seller when nobody bid.
//
// CUSTODY MODEL (read this before forking)
//
// XChain has no msg.value. The item enters via a DEPOSIT to the contract's own
// address, funded in one transaction with BATCH:
//
//     BATCH( DEPOSIT(auction, ITEM_TICK, itemAmount), EXECUTE(auction, "fund") )
//
// Each bid works the same way:
//
//     BATCH( DEPOSIT(auction, BID_TICK, amount), EXECUTE(auction, "bid") )
//
// A BATCH is NOT atomic, so a rejected bid's DEPOSIT is not rolled back (README,
// "A rejected bid's DEPOSIT is not rolled back", and the test that pins it).
//
// bid() never trusts a caller-supplied amount. After transaction payment
// activation it reads only valid deposits this caller made to this contract
// earlier in the same transaction; unrelated custody never counts as a bid.
// ---------------------------------------------------------------------------

// Sanity ceiling for the deadline constructor term, not a protocol limit:
// fund() adds it to a plain JS block height, so it keeps a fat-fingered term in
// the exactly-representable integer range. 1e6 blocks (~19 years at 10-minute
// blocks), the same ceiling escrow.js, treasury.js and patterns/validation.js use.
var MAX_WINDOW_BLOCKS = 1000000;
var SEND_MEMO = 'englishAuction settlement';

// Quantise an amount DOWN onto a tick's decimal grid. Used only to ASK whether an
// amount is on the grid, never to rewrite the seller's terms. Same helper and
// rationale as dutchAuction.js/vesting.js/crowdsale.js/amm.js:floorToDecimals.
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

// Decimals of a tick, read from the ledger snapshot. Mirrors
// dutchAuction.js/vesting.js/amm.js:tickDecimals. The indexer builds balances and
// token info from ONE snapshot over SOURCE and the contract address, so a tick
// this contract holds always carries its info.
function tickDecimals(xchain, tick) {
    var info = xchain.getTokenInfo(tick);
    xchain.require(info && info.DECIMALS !== null && info.DECIMALS !== undefined,
        'token decimals unavailable: ' + tick);
    return info.DECIMALS;
}

// Deployer WITHDRAW is refused only where OWNER_WITHDRAW_OPT_IN was active at deploy (README).
module.exports = {

    // Contract identity, read off this export at deploy and recorded on chain:
    // consensus REQUIRES name and description under CONTRACT_META_REQUIRED, and
    // meta.version must be bumped on any edit to this source (see CONTRIBUTING.md).
    meta: {
        name:        'English Auction',
        description: 'Ascending-bid auction: each new bid must strictly exceed the current high bid and refunds the bidder it topped in the same execution, and after the deadline anyone can settle the item to the high bidder and the winning bid to the seller. Not for value: see README (21336).',
        version:     '1.9.0'
    },

    // Self-declared display metadata for wallets/explorers (spec:
    // xchain-documentation/protocol/contract-abi.md). Advisory only; never
    // read by the VM or indexer, and not verified against the code.
    abi: { version: 1, methods: {
        fund:   { summary: 'Seller deposits the item (BATCH after a DEPOSIT)', params: [] },
        bid:    { summary: 'Place a strictly-higher bid (BATCH after a DEPOSIT); outbids the prior leader who is refunded instantly', params: [] },
        settle: { summary: 'After the deadline: pay the item to the high bidder and the bid to the seller (or return the item, if unsold)', params: [] },
        cancel: { summary: 'Seller reclaims the item: before any bid has been placed, or from the pre-funded state after fund() rejected the terms', params: [] },
        info:   { summary: 'Read the auction status and current high bid', params: [], view: true }
    } },

    // initialize(seller, itemTick, itemAmount, bidTick, minBid, deadlineBlocks)
    // Sets the immutable terms at deploy time. The bidding clock does NOT start
    // here - it starts at fund(), when the item is actually in custody, same
    // deadline-anchoring rationale as the sibling escrow/vesting templates.
    initialize: function (xchain) {
        // EXECUTE can name any export; seller is set only here, so a rerun is refused.
        xchain.require(xchain.state.get('seller') === null, 'already initialized');
        var seller      = xchain.getInputParam(0);
        var itemTick    = xchain.getInputParam(1);
        var itemAmount  = xchain.getInputParam(2);
        var bidTick     = xchain.getInputParam(3);
        var minBid      = xchain.getInputParam(4);
        var deadline    = xchain.getInputParam(5);

        xchain.require(seller, 'seller required');
        requirePayableAddress(xchain, seller, 'seller');
        xchain.require(itemTick && bidTick, 'itemTick, bidTick required');
        xchain.require(itemTick !== bidTick, 'itemTick and bidTick must differ');
        // Gate the NOTATION of itemAmount before any magnitude check reads it, and
        // before fund()'s grid check does string surgery on it. xchain.math accepts
        // every spelling mathjs parses ('2.5e-2', '0x10', '+1.5', '.5') and the
        // accepted string is stored verbatim and emitted verbatim at settlement, so
        // an exotic spelling does not no-op through floorToDecimals, it corrupts.
        // Same gate and rationale as dutchAuction.js's price terms.
        requirePlainDecimal(xchain, itemAmount, 'itemAmount');
        xchain.require(itemAmount && xchain.math.gt(itemAmount, '0'), 'itemAmount must be positive');
        // Gate the notation of minBid too: it is stored verbatim and echoed by info().
        requirePlainDecimal(xchain, minBid, 'minBid');
        xchain.require(minBid && xchain.math.gt(minBid, '0'), 'minBid must be positive');

        // Shape-check the window, do NOT parseInt-then-range-check it: a radix-less
        // parseInt reads '1e3' as 1 ('0x10' as 16, '7abc' as 7, '5.99' as 5), so a seller
        // reading '1e3' off the DEPLOY action believes they armed a 1000-block auction
        // while initialize() armed a 1-block one, and every bid that then reverts on
        // the deadline guard strands its batched DEPOSIT. See requireIntInRange.
        requireIntInRange(xchain, deadline, 1, MAX_WINDOW_BLOCKS, 'deadlineBlocks');
        var window = parseInt(deadline, 10);

        xchain.state.set('seller', seller);
        xchain.state.set('itemTick', itemTick);
        xchain.state.set('itemAmount', itemAmount);
        xchain.state.set('bidTick', bidTick);
        xchain.state.set('minBid', minBid);
        xchain.state.set('window', String(window));
        xchain.state.set('highBid', '0');
        xchain.state.set('status', 'INIT');
    },

    // fund(): seller deposits the item. Verifies custody, then arms the
    // bidding window from THIS block.
    fund: function (xchain) {
        xchain.require(xchain.state.get('status') === 'INIT', 'auction not awaiting the item');
        xchain.require(xchain.getSourceAddress() === xchain.state.get('seller'), 'only the seller can fund');

        var itemTick   = xchain.state.get('itemTick');
        var itemAmount = xchain.state.get('itemAmount');
        // getBalance can hand back exponent text ("5e-7", "1e+21"), which an emitted
        // amount may not carry; math.add(x, '0') renders it as a plain decimal.
        var held       = xchain.math.add(xchain.getBalance(xchain.getContractAddress(), itemTick) || '0', '0');
        // Require the full itemAmount exactly: settle() emits it verbatim, so a dust-short
        // custody arms an auction whose every settle() reverts with the winning bid held.
        xchain.require(isAtLeastExact(xchain, held, itemAmount), 'insufficient item deposit');

        // itemAmount is emitted VERBATIM by settle() and cancel(), and the indexer
        // re-quantises every emitted amount onto the tick's grid at ledger-write time
        // (bcadd(amount, 0, decimals), HALF-UP). Off the grid that rewrite is silent
        // and a zero amount is a VALID SEND that moves nothing: with a 0-decimal item
        // and itemAmount '0.25', the auction reaches SOLD, the seller is paid in full,
        // the winner receives nothing, and the deposit is stranded in a terminal
        // contract with no cancel() path left. The constructor cannot check this - the
        // item tick's decimals are unreadable at deploy, when the contract holds none
        // of it. Here is the first point the ledger can answer AND the last point
        // before the auction arms. The deposit that reached this call has already
        // settled and a revert does NOT roll it back (a BATCH is not atomic, see the
        // custody note at the top of this file), so the rejected seller reclaims it
        // with cancel(), which is reachable from INIT and returns the HELD balance.
        var itemGrid = tickDecimals(xchain, itemTick);
        // Numeric, not string, equality: '1.00000000' is on a 0-decimal grid.
        xchain.require(isAtLeastExact(xchain, floorToDecimals(itemAmount, itemGrid), itemAmount),
            'itemAmount is not representable at itemTick decimals (' + itemGrid + ')');

        xchain.state.set('deadline', String(xchain.getBlockHeight() + parseInt(xchain.state.get('window'))));
        xchain.state.set('status', 'ACTIVE');
    },

    // bid(): place a strictly-higher bid. BATCH after a DEPOSIT of bidTick.
    // The prior high bidder (if any) is refunded in this same execution.
    bid: function (xchain) {
        xchain.require(xchain.state.get('status') === 'ACTIVE', 'auction not active');
        xchain.require(xchain.getBlockHeight() < parseInt(xchain.state.get('deadline')), 'bidding closed (deadline passed); call settle()');

        var caller = xchain.getSourceAddress();
        requirePayableAddress(xchain, caller, 'bidder');
        var prevBidder = xchain.state.get('highBidder');
        // Keep every accepted bid associated with a fresh leader. A rejected
        // self-raise still strands its preceding DEPOSIT because BATCH sub-actions
        // settle independently; see the README's "Known limitations".
        xchain.require(caller !== prevBidder, 'you are already the high bidder');

        var bidTick  = xchain.state.get('bidTick');
        var held     = xchain.math.add(xchain.getBalance(xchain.getContractAddress(), bidTick) || '0', '0');
        var highBid  = xchain.state.get('highBid');
        // After TRANSACTION_PAYMENT_ACTIVATION, use only what this caller paid to this
        // contract earlier in the transaction; fallback preserves pre-activation execution.
        var newBid   = typeof xchain.getTransactionPayment === 'function'
            ? (xchain.getTransactionPayment(bidTick) || '0')
            : xchain.math.subtract(held, highBid);

        // Exact, because gt reads any amount <= 1e-15 as zero: a dust deposit on an
        // 18-decimal tick must reach the reserve check and be refused there by name.
        xchain.require(exceedsExactly(xchain, newBid, '0'), 'no bid received (DEPOSIT in the same BATCH)');
        // Compare the reserve exactly (minBid is a plain decimal, gated at deploy).
        var minBid = xchain.state.get('minBid');
        xchain.require(isAtLeastExact(xchain, newBid, minBid), 'bid below the minimum');
        // Compare the raise exactly; both operands are finite here, since highBid only
        // ever holds a newBid that passed the reserve check above.
        xchain.require(exceedsExactly(xchain, newBid, highBid), 'bid must exceed the current high bid');

        // Commit the new leader first, then refund the displaced one. `highBid` is
        // the local read above, so the refund still pays the previous amount.
        xchain.state.set('highBid', newBid);
        xchain.state.set('highBidder', caller);

        if (prevBidder) {
            xchain.emit.send({ destination: prevBidder, tick: bidTick, quantity: highBid, memo: SEND_MEMO });
        }
    },

    // settle(): after the deadline, pay out the item and the winning bid (or
    // return the item to the seller if nobody bid). Callable by anyone.
    settle: function (xchain) {
        xchain.require(xchain.state.get('status') === 'ACTIVE', 'auction not active');
        xchain.require(xchain.getBlockHeight() >= parseInt(xchain.state.get('deadline')), 'deadline not reached');

        var itemTick   = xchain.state.get('itemTick');
        var itemAmount = xchain.state.get('itemAmount');
        var highBidder = xchain.state.get('highBidder');
        // fund() accepts custody at or above itemAmount; the seller receives every item
        // unit the winner does not, since no method can reach it after settlement.
        var itemHeld   = xchain.math.add(xchain.getBalance(xchain.getContractAddress(), itemTick) || '0', '0');
        var itemSurplus = xchain.math.subtract(itemHeld, itemAmount);

        if (highBidder) {
            xchain.state.set('status', 'SOLD');
            xchain.emit.send({ destination: highBidder, tick: itemTick, quantity: itemAmount, memo: SEND_MEMO });
            xchain.emit.send({ destination: xchain.state.get('seller'), tick: xchain.state.get('bidTick'), quantity: xchain.state.get('highBid'), memo: SEND_MEMO });
            if (!isAtLeastExact(xchain, '0', itemSurplus)) {
                xchain.emit.send({ destination: xchain.state.get('seller'), tick: itemTick, quantity: itemSurplus, memo: SEND_MEMO });
            }
        } else {
            xchain.state.set('status', 'UNSOLD');
            xchain.emit.send({ destination: xchain.state.get('seller'), tick: itemTick, quantity: itemHeld, memo: SEND_MEMO });
        }
    },

    // cancel(): seller reclaims the item, either before any bid has landed on a
    // live auction or from the pre-funded INIT state after fund() rejected the
    // terms. The INIT leg exists because a rejected fund() does NOT roll back the
    // DEPOSIT that reached it, batched or not, so without it the item is stranded.
    // In both states it sweeps the contract's HELD item balance rather than the
    // stored itemAmount: off the tick's grid itemAmount is exactly the unusable value
    // fund() refused (the ledger re-quantises it at write time, possibly to zero),
    // after an 'insufficient item deposit' rejection the held balance is the smaller
    // truth, and on a live auction it also returns any surplus fund() accepted.
    // cancel() is terminal - a seller who was short and would rather top up should
    // deposit the remainder and call fund() again instead of cancelling.
    cancel: function (xchain) {
        var status = xchain.state.get('status');
        xchain.require(status === 'ACTIVE' || status === 'INIT', 'auction not cancellable');
        xchain.require(xchain.getSourceAddress() === xchain.state.get('seller'), 'only the seller can cancel');
        xchain.require(!xchain.state.get('highBidder'), 'cannot cancel: a bid has already been placed');

        var itemTick = xchain.state.get('itemTick');
        var quantity = xchain.math.add(xchain.getBalance(xchain.getContractAddress(), itemTick) || '0', '0');
        // Guard the empty INIT case: without this a cancel() on a contract holding
        // nothing burns the terminal status on a send that moves no value, and the
        // seller can no longer fund the auction they deployed. Exact, because gt reads
        // any amount <= 1e-15 as zero and would strand a dust deposit on an 18-decimal tick.
        xchain.require(exceedsExactly(xchain, quantity, '0'), 'nothing to reclaim');

        xchain.state.set('status', 'CANCELLED');
        xchain.emit.send({
            destination: xchain.state.get('seller'),
            tick: itemTick,
            quantity: quantity, memo: SEND_MEMO
        });
    },

    info: function (xchain) {
        return JSON.stringify({
            status: xchain.state.get('status'),
            highBid: xchain.state.get('highBid'),
            highBidder: xchain.state.get('highBidder') || null,
            minBid: xchain.state.get('minBid'),
            deadline: xchain.state.get('deadline') || null
        });
    }
};

// Stored payees must be SEND destinations. Contract callers contain ':' while base58
// and bech32 addresses are alphanumeric, so a RegExp-free character walk catches them.
function requirePayableAddress(xchain, value, label) {
    var s = (typeof value === 'string') ? value : '';
    var ok = s.length > 0;
    for (var i = 0; ok && i < s.length; i++) {
        var c = s.charAt(i);
        ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
    }
    xchain.require(ok, label + ' must be a plain address that can receive SEND');
}

// Require a plain fixed-notation decimal: digits and at most one interior decimal
// point, no exponent, sign or radix prefix. The magnitude checks in initialize()
// are no filter, because xchain.math accepts every spelling mathjs parses, and
// floorToDecimals is string surgery that presupposes fixed notation: on '2.5e-2'
// it does not no-op, it returns '2.5e-2' unchanged and the grid check passes an
// amount the ledger reads as 0.025. Same helper and rationale as
// dutchAuction.js / treasury.js / stableVault.js / priceBet.js:requirePlainDecimal,
// which is the rule patterns/validation.js states for exactly this seam.
//
// No RegExp (the VM's determinism validator rejects RegExp in contract source), so
// this is a character walk. Inlined rather than imported for the same single-file
// reason requireIntInRange below carries its own copy.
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
// accepts spellings a magnitude check then blesses ('1e3' -> 1, '0x10' -> 16,
// '7abc' -> 7, ' 7' -> 7, '5.99' -> 5), so initialize() would store a window the
// check never truly approved and the auction would run on terms nobody chose.
// No RegExp (the VM's determinism validator rejects RegExp in contract source), so
// this is a character walk. Inlined rather than imported: contract sources load
// as a single file into the isolated VM, which is why every adopting sibling
// (escrow.js, treasury.js, stableVault.js, priceBet.js) carries its own copy.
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

// Return true when a >= b exactly, by the sign of the exact subtract ('-0' is zero).
// xchain.math.gte treats values within a 1e-12 relative tolerance as equal, so it
// cannot guard custody. Same helper as patterns/validation.js:isAtLeastExact.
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

// Return true when a > b exactly, by the sign and digits of the exact subtract.
// xchain.math.gt treats values within a 1e-12 relative tolerance as equal, so a raise
// one base unit over a large high bid would read as no raise. Same helper as treasury.js.
function exceedsExactly(xchain, a, b) {
    var diff = String(xchain.math.subtract(a, b));
    if (diff.charAt(0) === '-') return false;
    for (var i = 0; i < diff.length; i++) {
        var c = diff.charAt(i);
        if (c >= '1' && c <= '9') return true;
    }
    return false;
}
