// SPDX-License-Identifier: MIT
//
// XChain Platform: Contract Template Library
// escrowDelivery.js: escrow that releases itself on a delivery attestation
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
// Same custody model as the sibling `escrow` template (buyer deposits, arbiter
// can settle disputes, buyer can time out), plus one more path: ANYONE can
// ask the contract to check the tracking URL fixed at deploy, and if the page's
// body contains the configured delivery marker, the escrow releases itself to
// the seller with no human settlement call. This is the pattern for
// "the shipment scanned as delivered -> pay the seller" without a trusted
// human in the loop for the happy path.
//
// A contract cannot fetch a URL directly (the sandbox strips fetch/Date/
// timers so every validator agrees bit-for-bit). It asks the network via the
// attestation framework instead - see the `urlOracle` template for the
// request/callback round trip in isolation. This template composes that
// round trip with `escrow`'s custody model:
//
//   1. requestDelivery() -> emits an ATTEST http_get request for the URL fixed
//      in the deploy terms,
//      remembers its request_id.
//   2. (off-chain) N providers GET the URL, sign the body, the indexer
//      anchors the agreed response on-chain.
//   3. onDelivery(request_id) -> the indexer calls this back. If the settled
//      body contains `deliveryMarker`, the ENTIRE held balance pays the
//      seller and the escrow goes terminal. Otherwise the check is a no-op:
//      pending clears and anyone can retry later (the courier hasn't
//      scanned it yet). An expired or failed framework callback also clears it.
//
// The manual paths from `escrow` (release/refund/timeout) stay available as
// a fallback: a false negative (marker text changes, tracking page moves) or
// a genuine dispute still resolves through the buyer/seller/arbiter/deadline
// paths, not just automation.
//
// KNOWN LIMITATIONS (teaching baseline, not for value)
// Treat the raw marker as untrusted: an unrelated occurrence of the substring marker can release the escrow.
// Use a schema-aware, shipment-specific check before adapting this template for value.
//
// CUSTODY MODEL: identical to `escrow` (read that template first). Fund in one
// transaction with BATCH(DEPOSIT(this, TICK, AMOUNT), EXECUTE(this, "fund")).
// A BATCH is NOT atomic: a fund() that reverts leaves the DEPOSIT ahead of it
// standing in custody.
// Settlement always sends the contract's ENTIRE balance of the escrowed tick.
// ---------------------------------------------------------------------------

// Upper bound for the deadline constructor param. A sanity ceiling, not a
// protocol limit: fund() adds this window to a plain JS block height, so the
// point is to keep a fat-fingered constructor term inside the exactly-
// representable integer range rather than to constrain a real escrow.
// MAX_WINDOW_BLOCKS is 1e6 blocks (~19 years at 10-minute blocks), the same
// ceiling escrow.js, treasury.js and patterns/validation.js use.
var MAX_WINDOW_BLOCKS = 1000000;

// DEPLOYER WITHDRAW. A raw WITHDRAW lets the address that broadcast DEPLOY move
// custody without running this contract. This template omits meta.ownerWithdraw,
// so OWNER_WITHDRAW_OPT_IN refuses that path only when active at the deploy block;
// an earlier deployment still trusts its deployer with all escrowed funds.
module.exports = {

    // Contract identity, read off this export at deploy and recorded on chain:
    // consensus REQUIRES name and description under CONTRACT_META_REQUIRED, and
    // meta.version must be bumped on any edit to this source (see CONTRIBUTING.md).
    meta: {
        name:        'Delivery Escrow',
        description: 'Teaching baseline, not for value: an attested carrier page releases escrow when a raw substring marker matches, so the substring marker can false-positive in unrelated content; use a schema-aware, shipment-specific check for value.',
        version:     '1.6.0'
    },

    abi: { version: 1, methods: {
        fund:            { summary: 'Confirm the escrow is funded (BATCH after a DEPOSIT)', params: [] },
        requestDelivery: { summary: 'Ask the network to check the tracking URL fixed at deploy', params: [] },
        // onDelivery's params ARE the indexer's fixed attestation preamble (attest/index.js
        // injectCallbackExecute); requestDelivery() registers an empty context array,
        // so the wire is exactly those four slots; the body reads slots 0 and 2.
        onDelivery:      { summary: 'Callback: auto-releases to seller if the tracking body matched; the indexer supplies the attestation preamble (not user-callable)', params: [ { name: 'requestId', type: 'string' }, { name: 'providerId', type: 'string' }, { name: 'status', type: 'string' }, { name: 'responsePayload', type: 'string' } ] },
        release:         { summary: 'Pay the seller (buyer or arbiter only)', params: [] },
        refund:          { summary: 'Return funds to the buyer (seller or arbiter only)', params: [] },
        timeout:         { summary: 'Buyer reclaims after the deadline', params: [] },
        cancel:          { summary: 'Buyer reclaims a stranded deposit before the escrow is funded', params: [] },
        status:          { summary: 'Read the escrow status', params: [], view: true }
    } },

    // initialize(buyer, seller, arbiter, tick, amount, deadlineBlocks, deliveryMarker, trackingUrl)
    // Same terms as `escrow`, plus `deliveryMarker`: a substring that must
    // appear in the tracking URL's settled body for onDelivery to treat the
    // shipment as delivered (e.g. '"status":"delivered"' or 'Delivered').
    // Kept as a plain substring match, not JSON parsing, so this works
    // against any carrier's tracking page without coupling to one schema. The
    // exact tracking URL is fixed in the same deploy terms so a caller cannot
    // choose a page that contains the public marker.
    initialize: function (xchain) {
        // EXECUTE can name any export; buyer is set only here, so a rerun is refused.
        xchain.require(xchain.state.get('buyer') === null, 'already initialized');
        var buyer          = xchain.getInputParam(0);
        var seller         = xchain.getInputParam(1);
        var arbiter        = xchain.getInputParam(2);
        var tick           = xchain.getInputParam(3);
        var amount         = xchain.getInputParam(4);
        var deadlineBlocks = xchain.getInputParam(5);
        var deliveryMarker = xchain.getInputParam(6);
        var trackingUrl     = xchain.getInputParam(7);

        xchain.require(buyer && seller && arbiter, 'buyer, seller, arbiter required');
        xchain.require(buyer !== seller, 'buyer and seller must differ');
        xchain.require(buyer !== arbiter, 'buyer and arbiter must differ');
        xchain.require(seller !== arbiter, 'seller and arbiter must differ');
        xchain.require(tick, 'tick required');
        xchain.require(amount, 'amount required');
        requirePlainDecimal(xchain, amount, 'amount');
        xchain.require(xchain.math.gt(amount, '0'), 'amount must be positive');
        xchain.require(typeof deliveryMarker === 'string' && deliveryMarker.length > 0, 'deliveryMarker required');
        xchain.require(typeof trackingUrl === 'string' && trackingUrl.length > 0, 'trackingUrl required');

        // Shape-check the window, do NOT parseInt-then-range-check it. A radix-less
        // parseInt blesses spellings that mean something else entirely ('1e9' -> 1,
        // '0x10' -> 16, '7abc' -> 7, ' 7' -> 7, '5.99' -> 5), and deadlineBlocks is
        // raw deployer text measured in the same deploy that stores it. A seller
        // reading '1e9' off the DEPLOY action sees a ~19,000-year protection window
        // while initialize() installs a 1-block one, so the buyer can fund(), take
        // delivery, and reclaim the entire held balance via timeout() one block
        // later, bypassing the seller/arbiter settlement path this template exists
        // to provide. Same hazard, same helper and same ceiling as escrow.js.
        requireIntInRange(xchain, deadlineBlocks, 1, MAX_WINDOW_BLOCKS, 'deadlineBlocks');
        var window = parseInt(deadlineBlocks, 10);

        xchain.state.set('buyer', buyer);
        xchain.state.set('seller', seller);
        xchain.state.set('arbiter', arbiter);
        xchain.state.set('tick', tick);
        xchain.state.set('amount', amount);
        xchain.state.set('window', String(window));
        xchain.state.set('deliveryMarker', deliveryMarker);
        xchain.state.set('trackingUrl', trackingUrl);
        xchain.state.set('status', 'INIT');
    },

    // fund(): arms off the on-chain balance with the exact custody check `escrow`
    // uses (never a caller-supplied amount) and anchors the reclaim deadline here,
    // at the block custody is actually taken.
    fund: function (xchain) {
        xchain.require(xchain.state.get('status') === 'INIT', 'escrow not awaiting funds');

        var tick   = xchain.state.get('tick');
        var amount = xchain.state.get('amount');
        // getBalance can hand back exponent text ("5e-7", "1e+21"), which an emitted
        // amount may not carry; math.add(x, '0') renders it as a plain decimal.
        var held   = xchain.math.add(xchain.getBalance(xchain.getContractAddress(), tick) || '0', '0');

        // Require the full amount exactly; isAtLeastExact fails closed on a non-finite amount.
        xchain.require(isAtLeastExact(xchain, held, amount), 'insufficient deposit');

        xchain.state.set('deadline', String(xchain.getBlockHeight() + parseInt(xchain.state.get('window'))));
        xchain.state.set('status', 'FUNDED');
    },

    // requestDelivery(): ask the network to fetch the carrier tracking page
    // fixed at deploy. Permissionless like a liquidation call - anyone can
    // trigger a check (buyer chasing their order, seller proving they
    // shipped, arbiter investigating), and the check itself can't move funds
    // on its own; only a matching onDelivery body can.
    requestDelivery: function (xchain) {
        xchain.require(xchain.state.get('status') === 'FUNDED', 'escrow not funded');
        xchain.require(!xchain.state.get('pending'), 'a delivery check is already pending');

        var trackingUrl = xchain.state.get('trackingUrl');

        var requestId = xchain.attestation.request(
            'http_get',
            trackingUrl,
            'onDelivery',
            [],
            { redundancy: 3, deadlineBlocks: 20 }
        );

        xchain.state.set('pending', requestId);
        xchain.log('delivery check requested', trackingUrl, requestId);
        return requestId;
    },

    // onDelivery(request_id): the indexer's callback once the tracking check
    // settles. Pinned to the outstanding request (unlike the urlOracle
    // teaching example, which documents this as a known gap) so a stale
    // settled response for some earlier request can't be replayed to force
    // a release. If the escrow already settled through another path (e.g.
    // an arbiter resolved a dispute while the check was in flight), this is
    // a harmless no-op guarded by the FUNDED check.
    onDelivery: function (xchain) {
        var requestId = xchain.getInputParam(0);
        xchain.require(requestId === xchain.state.get('pending'), 'not the outstanding delivery request');

        if (xchain.state.get('status') !== 'FUNDED') {
            xchain.state.delete('pending');
            return 'ignored: escrow already settled';
        }

        var resp = xchain.attestation.getResponse(requestId);
        // Non-ok outcomes have no readable response row. Trust callback status
        // only when SOURCE is the contract itself, as framework callbacks are.
        var expired = resp === null && xchain.getInputParam(2) !== 'ok' &&
            xchain.getSourceAddress() === xchain.getContractAddress();
        xchain.require(resp !== null || expired, 'no response yet');

        // A failed/undelivered check is not fatal: clear pending so anyone
        // can call requestDelivery again once the shipment actually moves.
        if (expired || resp.status !== 'ok' || resp.payload.indexOf(xchain.state.get('deliveryMarker')) === -1) {
            xchain.state.delete('pending');
            xchain.log('delivery not confirmed', requestId, expired ? 'expired' : resp.status);
            return 'not delivered yet';
        }

        xchain.state.delete('pending');
        payout(xchain, 'seller', 'DELIVERED');
        xchain.log('delivery confirmed, released to seller', requestId);
        return 'delivered';
    },

    // release(): manual fallback (buyer satisfied, or arbiter dispute) - same
    // authorization as `escrow`, for when the tracking marker never matches
    // (wrong marker, carrier page redesign) but the goods did arrive.
    release: function (xchain) {
        settle(xchain, ['buyer', 'arbiter'], 'seller', 'RELEASED', false);
    },

    // refund(): seller calls off the deal, or arbiter rules for the buyer.
    refund: function (xchain) {
        settle(xchain, ['seller', 'arbiter'], 'buyer', 'REFUNDED', false);
    },

    // timeout(): buyer reclaims after the deadline if nothing ever settled -
    // the shipment never scanned as delivered and nobody intervened.
    timeout: function (xchain) {
        settle(xchain, ['buyer'], 'buyer', 'REFUNDED', true);
    },

    // cancel(): the buyer takes back a deposit that landed while the escrow is
    // still INIT (a BATCH whose fund() reverted leaves the DEPOSIT standing).
    // Requires a positive held balance and closes the escrow so it cannot be
    // funded afterwards.
    cancel: function (xchain) {
        xchain.require(xchain.state.get('status') === 'INIT', 'escrow not awaiting funds');
        xchain.require(xchain.getSourceAddress() === xchain.state.get('buyer'), 'caller not authorized for this action');
        payout(xchain, 'buyer', 'CANCELLED');
    },

    status: function (xchain) {
        return xchain.state.get('status');
    }
};

// Throw unless `v` is a canonical base-10 integer string within [min, max]
// inclusive. Same helper and rationale as patterns/validation.js:requireIntInRange.
//
// Validate the SHAPE of `v`, not parseInt(v): a radix-less parseInt silently
// accepts spellings a magnitude check then blesses ('1e9' -> 1, '0x10' -> 16,
// '7abc' -> 7, ' 7' -> 7, '5.99' -> 5), so initialize() would store a window the
// check never truly approved and the escrow would run on terms nobody chose.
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
    xchain.require(n >= min && n <= max, msg);
}

// Throw unless `value` is digits with at most one interior decimal point: no
// exponent, sign, radix prefix, 'Infinity' or 'NaN'. Same helper as
// patterns/validation.js:requirePlainDecimal, inlined because a contract loads
// as a single file. No RegExp (the VM determinism validator rejects it).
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

// Return true when v > 0 exactly, by the sign and digits of the value itself.
// xchain.math.gt treats a value within the absolute tolerance of zero as equal to
// it, so a real dust balance would be refused. Same helper as
// patterns/validation.js:isPositiveExact.
function isPositiveExact(v) {
    var s = String(v);
    if (s.charAt(0) === '-') return false;
    for (var i = 0; i < s.length; i++) {
        var c = s.charAt(i);
        if (c >= '1' && c <= '9') return true;
        if (c !== '0' && c !== '.') return false;
    }
    return false;
}

// payout(xchain, payeeRole, terminalStatus): the shared settlement action -
// mark terminal, then send the entire held balance to the named role. Used
// both by the automated onDelivery path (no caller authorization: the
// attestation itself is the authorization) and by settle() below (which adds
// caller authorization first for the manual paths).
function payout(xchain, payeeRole, terminalStatus) {
    var tick = xchain.state.get('tick');
    var held = xchain.math.add(xchain.getBalance(xchain.getContractAddress(), tick) || '0', '0');
    // Test the balance exactly: gt reads any amount <= 1e-15 as zero, which would strand a
    // real dust deposit on an 18-decimal tick, an INIT cancel included.
    xchain.require(isPositiveExact(held), 'nothing to settle');

    // Mark terminal BEFORE emitting: the write and the emission commit
    // together, so a second settlement attempt - manual or automated - sees
    // the terminal status and cannot double-pay.
    xchain.state.set('status', terminalStatus);

    xchain.emit.send({
        destination: xchain.state.get(payeeRole),
        tick: tick,
        quantity: held
    });
}

// settle(xchain, allowedRoles, payeeRole, terminalStatus, requireDeadline)
// Manual settlement path: authorize the caller against the stored roles
// (also blocks any second settlement once the status is terminal, since only
// FUNDED escrows are settleable), optionally gate on the deadline, then hand
// off to payout().
function settle(xchain, allowedRoles, payeeRole, terminalStatus, requireDeadline) {
    xchain.require(xchain.state.get('status') === 'FUNDED', 'escrow not funded / already settled');

    var caller = xchain.getSourceAddress();
    var ok = false;
    for (var i = 0; i < allowedRoles.length; i++) {
        if (caller === xchain.state.get(allowedRoles[i])) { ok = true; break; }
    }
    xchain.require(ok, 'caller not authorized for this action');

    if (requireDeadline) {
        xchain.require(
            xchain.getBlockHeight() >= parseInt(xchain.state.get('deadline')),
            'deadline not reached'
        );
    }

    payout(xchain, payeeRole, terminalStatus);
}
