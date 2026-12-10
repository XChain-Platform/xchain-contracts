// SPDX-License-Identifier: MIT
//
// XChain Platform: Contract Template Library
// treasury.js: poll-governed treasury with timelock and guardian veto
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
// A token community's treasury. Anyone can deposit; contract-controlled exits
// require a proposal that a binding VOTE poll approved and a public timelock.
// The deployer path described under CUSTODY MODEL is separate. This is the
// answer to the low-turnout governance raid (BonkDAO, July 2026: $4.4M of
// freshly bought tokens passed a $20M treasury transfer with 7 wallets voting,
// and the transfer executed the moment the vote closed). Four stacked defenses:
//
//   1. Proposal gate - only holders of the governance token can propose.
//   2. Poll binding  - arm() pins the poll's electorate to the governance
//                      token, and in 'guardian' mode (the recommended posture)
//                      each poll must also be bound to its proposal by the
//                      guardian BEFORE it finalizes; a hostile look-alike poll
//                      can never arm.
//   3. Timelock      - an armed proposal waits `timelockBlocks` before it can
//                      execute; the pending transfer is public contract state.
//   4. Guardian veto - the guardian can kill a proposal any time before it
//                      executes.
//
// WHY THE GUARDIAN EXISTS (read before choosing 'open' mode)
//
// The VOTE finalization callback now tells this contract WHICH token voted:
// the poll's electorate TICK rides in the callback arguments, and the
// xchain.getPollResult snapshot carries it too. arm() and executeProposal()
// both pin that tick to govTick, so the classic swap - create a poll over a
// worthless token you fully control, point its CALLBACK_CONTRACT at this
// treasury, "pass" it unanimously - is inert in BOTH modes.
//
// What no protocol surface reports is whether the poll's gates were REAL.
// The protocol makes a binding poll set QUORUM and MIN_VOTERS, but their size
// is the poll creator's choice and arm() sees only met/not-met flags (see POLL
// CONVENTIONS below). Nothing on-chain says which option index the poll's own
// text called "approve" either, so a poll over the governance token itself can
// still be shaped to pass on almost no turnout. Verifying that off-chain
// before binding the poll via approvePoll() is what the guardian is for, and
// it is why 'guardian' stays the recommended posture. In 'open' mode any
// passing governance-token poll that names a live proposal arms it, and the
// timelock plus veto window is the ONLY barrier left. Choose 'open' only with
// an actively watching guardian and holders who will see the pending transfer
// in time.
//
// POLL CONVENTIONS (the poll creator must follow these)
//
//   - The poll's TICK must be the governance token this treasury was deployed
//     with, spelled identically; arm() compares the two as exact strings.
//   - options[0] is the approval option ("approve"); arm() rejects any other
//     winner, so "reject" polls and multi-option polls cannot move funds.
//   - The protocol breaks an exact weight tie toward the lowest option index,
//     so a tied poll reports option 0 as its winner and arm() arms it.
//     executeProposal() then refuses to pay unless option 0 strictly outweighs
//     every other option. Only a strict plurality is enforced; anything
//     stronger has to come from the poll's QUORUM and option design.
//   - Set QUORUM and MIN_VOTERS on the poll. The protocol requires both on a
//     binding poll (QUORUM > 0, MIN_VOTERS >= 1) but leaves their size to the
//     poll creator, and arm() gets only met/not-met flags, so it cannot tell a
//     real gate from a token-sized one (QUORUM 0.000001, MIN_VOTERS 1). A poll
//     created before that requirement activated can carry no gates at all,
//     which also reads as met. The guardian verifies the sizes before binding.
//   - CALLBACK_CONTRACT = this contract's deploy action index,
//     CALLBACK_METHOD = "arm", CALLBACK_PARAMS = [proposalId] and nothing
//     else (arm() pins the argument count, so a spare param reverts),
//     CALLBACK_ON = "pass" (the default), and a GAS_ESCROW that covers
//     arm()'s execution.
//
// CUSTODY MODEL
//
// XChain has no msg.value. Fund the treasury with plain DEPOSIT actions to the
// contract's address: any tick, any amount, any time, no method call needed.
// Every armed proposal names an exact (recipient, tick, amount); execution
// sends that amount, floored onto the tick's decimal grid, and nothing else
// (the on-grid figure paid is recorded on the proposal as `paid`).
//
// DEPLOYER WITHDRAW. A raw WITHDRAW moves custody to the address that broadcast
// DEPLOY without running this contract. This template omits meta.ownerWithdraw,
// so OWNER_WITHDRAW_OPT_IN refuses that path only when the rule was active at
// the deploy block. An earlier deployment still trusts its deployer, who can
// bypass every proposal, poll, timelock and veto and empty the treasury.
// ---------------------------------------------------------------------------

// Upper bound for the two integer constructor params. A sanity ceiling, not a
// protocol limit: both values are added to a plain JS block height, so the point
// is to keep a fat-fingered constructor term inside the exactly-representable
// integer range rather than to constrain a real treasury.
// MAX_WINDOW_BLOCKS is 1e6 blocks (~19 years at 10-minute blocks), the same
// ceiling priceBet.js and patterns/validation.js use for a block window.
var MAX_WINDOW_BLOCKS = 1000000;

// Proposal records are the only state whose cardinality follows user traffic.
// Keep that cardinality fixed: a treasury can have this many live proposals in
// total, one proposer ADDRESS can occupy only this many of those slots (the
// governance balance is read only when propose() runs, so the cap is per address,
// not per stake), and terminal summaries rotate through one bounded archive
// value. PROPOSED records that do not arm within exec_window blocks are stale
// and release their slots the next time propose() compacts the live set.
var MAX_LIVE_PROPOSALS = 64;
var MAX_LIVE_PER_PROPOSER = 16;
var MAX_ARCHIVED_PROPOSALS = 16;
var MAX_TICK_LENGTH = 250;
var MAX_AMOUNT_LENGTH = 64;

// Payout SEND limits, checked at propose() so a poll-approved proposal cannot
// stall ARMED on a payout the indexer would refuse. MAX_MEMO_LENGTH mirrors
// the SEND memo cap (UTF-16 units). The recipient bounds are the shortest and
// longest strings a bech32 or base58 address can take (a 2-byte witness
// program is 14 characters, bech32 tops out at 90). The recipient walk is a
// shape check only: a checksum or network mismatch still passes it.
var MAX_MEMO_LENGTH = 250;
var MIN_RECIPIENT_LENGTH = 14;
var MAX_RECIPIENT_LENGTH = 90;

function requireRecipientShape(xchain, value) {
    var s = (typeof value === 'string') ? value : '';
    var ok = s.length >= MIN_RECIPIENT_LENGTH && s.length <= MAX_RECIPIENT_LENGTH;
    for (var i = 0; ok && i < s.length; i++) {
        var c = s.charAt(i);
        ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
    }
    xchain.require(ok, 'recipient must be a plain address: 14-90 letters and digits');
}

// The memo rides the payout SEND, which refuses a pipe, a semicolon or an
// over-long memo. A proposal without a memo stays memo-less: a payout is never
// sent under a memo the voters did not see.
function requireSendableMemo(xchain, value) {
    xchain.require(typeof value === 'string', 'memo must be a string');
    xchain.require(value.length <= MAX_MEMO_LENGTH, 'memo must be at most 250 characters');
    for (var i = 0; i < value.length; i++) {
        var c = value.charAt(i);
        xchain.require(c !== '|' && c !== ';', 'memo cannot contain | or ;');
    }
}

function requireTickShape(xchain, value) {
    xchain.require(typeof value === 'string' && value.length > 0, 'tick required');
    xchain.require(value.length <= MAX_TICK_LENGTH,
        'tick must be at most 250 characters');
    for (var i = 0; i < value.length; i++) {
        var c = value.charAt(i);
        xchain.require(c !== '|' && c !== ';', 'tick cannot contain | or ;');
    }
}

// Length cap, then the notation gate, at the door untrusted text comes through,
// ahead of the magnitude check so unparseable text gets the plain-decimal
// message. `amount` is raw proposer text that is stored verbatim and only met by
// executeProposal()'s floorToDecimals BLOCKS LATER, after a poll has approved it;
// the floor is string surgery that presupposes fixed notation and math.gt() is no
// filter (see requirePlainDecimal). Rejecting here, rather than at execute time,
// is deliberate: a proposal that fails the check at execute would be stuck ARMED
// with a poll mandate behind it until its window expired.
function requireProposalAmount(xchain, amount) {
    xchain.require(String(amount).length <= MAX_AMOUNT_LENGTH,
        'amount must be at most 64 characters');
    requirePlainDecimal(xchain, amount, 'amount');
    xchain.require(xchain.math.gt(amount, '0'), 'amount must be positive');
}

function executableHeight(xchain, rec) {
    var height = xchain.getBlockHeight();
    var ready = rec.armed + parseInt(xchain.state.get('timelock'));
    xchain.require(height >= ready, 'timelock has not elapsed');
    xchain.require(height <= ready + parseInt(xchain.state.get('exec_window')),
        'execution window has passed');
    return height;
}

function requireApprovedPoll(xchain, rec) {
    var poll = xchain.getPollResult(rec.poll);
    xchain.require(poll !== null && poll.status === 'finalized' &&
        String(poll.winning_option) === '0', 'poll result not verifiable on-chain');
    xchain.require(poll.tick === xchain.state.get('gov_tick'),
        'poll electorate is not the governance token');

    var options = poll.options || [];
    var approval = null;
    for (var i = 0; i < options.length; i++)
        if (String(options[i].index) === '0') approval = options[i].weight;
    xchain.require(approval !== null,
        'approval option did not strictly outweigh every other option');
    for (var j = 0; j < options.length; j++)
        if (String(options[j].index) !== '0')
            xchain.require(exceedsExactly(xchain, approval, options[j].weight),
                'approval option did not strictly outweigh every other option');
}

function payProposal(xchain, id, rec, height) {
    var amount = floorToDecimals(rec.amount, tickDecimals(xchain, rec.tick));
    xchain.require(exceedsExactly(xchain, amount, '0'),
        'amount is below one unit of the tick');
    var held = xchain.math.add(xchain.getBalance(xchain.getContractAddress(), rec.tick) || '0', '0');
    xchain.require(isAtLeastExact(xchain, held, amount), 'insufficient treasury balance');

    rec.status = 'EXECUTED';
    rec.executed = height;
    rec.paid = amount;
    settleProposal(xchain, id, rec);
    xchain.emit.send({
        destination: rec.recipient,
        tick: rec.tick,
        quantity: amount,
        memo: rec.memo
    });
    return amount;
}

module.exports = {

    // Contract identity, read off this export at deploy and recorded on chain:
    // consensus REQUIRES name and description under CONTRACT_META_REQUIRED, and
    // meta.version must be bumped on any edit to this source (see CONTRIBUTING.md).
    meta: {
        name:        'Treasury',
        description: 'Poll-governed community treasury with a binding vote, timelock and guardian veto; deployments before OWNER_WITHDRAW_OPT_IN still let the deployer withdraw custody outside that process.',
        version:     '1.10.0'
    },

    // Self-declared display metadata for wallets/explorers (spec:
    // xchain-documentation/protocol/contract-abi.md). Advisory only; never
    // read by the VM or indexer, and not verified against the code.
    abi: { version: 1, methods: {
        propose:         { summary: 'Governance-token holder records a spend proposal (recipient, tick, amount, memo)', params: [ { name: 'recipient', type: 'address' }, { name: 'tick', type: 'tick' }, { name: 'amount', type: 'amount' }, { name: 'memo', type: 'string' } ] },
        approvePoll:     { summary: 'Guardian binds a verified poll to a proposal (guardian mode only)', params: [ { name: 'proposalId', type: 'number' }, { name: 'pollIndex', type: 'number' } ] },
        // arm's nine params are the VOTE finalization signature the indexer injects,
        // not user inputs (buildCallbackParams in xchain-indexer's
        // src/actions/vote/binding_callback.js builds them); declaring them keeps
        // the metadata honest about an arity arm() pins and reverts on.
        arm:             { summary: 'Poll finalization callback: arms the proposal and starts the timelock (set as the binding poll\'s CALLBACK_METHOD; not user-callable)', params: [ { name: 'pollIndex', type: 'number' }, { name: 'status', type: 'string' }, { name: 'winningOption', type: 'number' }, { name: 'totalWeight', type: 'amount' }, { name: 'totalVoters', type: 'number' }, { name: 'quorumMet', type: 'number' }, { name: 'minVotersMet', type: 'number' }, { name: 'tick', type: 'tick' }, { name: 'proposalId', type: 'number' } ] },
        veto:            { summary: 'Guardian kills a proposed or armed proposal', params: [ { name: 'proposalId', type: 'number' } ] },
        cancel:          { summary: 'Proposer withdraws their own not-yet-armed proposal', params: [ { name: 'proposalId', type: 'number' } ] },
        executeProposal: { summary: 'Anyone executes an armed proposal after the timelock, inside the execution window', params: [ { name: 'proposalId', type: 'number' } ] },
        info:            { summary: 'Read the treasury configuration and proposal count', params: [], view: true },
        proposalInfo:    { summary: 'Read one proposal, with EXPIRED derived for a stale armed proposal', params: [ { name: 'proposalId', type: 'number' } ], view: true }
    } },

    // initialize(guardian, govTick, timelockBlocks, executeWindowBlocks,
    //            minProposeBalance, mode)
    // `mode` is 'guardian' (polls must be bound via approvePoll before they can
    // arm) or 'open' (any passing poll naming a live proposal arms it).
    initialize: function (xchain) {
        // EXECUTE can name any export; guardian is set only here, so a rerun is refused.
        xchain.require(xchain.state.get('guardian') === null, 'already initialized');
        var guardian    = xchain.getInputParam(0);
        var govTick     = xchain.getInputParam(1);
        var timelockRaw = xchain.getInputParam(2);
        var windowRaw   = xchain.getInputParam(3);
        var minProp     = xchain.getInputParam(4);
        var mode        = xchain.getInputParam(5);

        xchain.require(guardian, 'guardian required');
        xchain.require(govTick, 'govTick required');
        // Shape-check the integers, do NOT parseInt-then-range-check them. A
        // radix-less parseInt blesses spellings that mean something else entirely
        // ('1e3' -> 1, '0x10' -> 16, '7abc' -> 7, ' 7' -> 7, '5.99' -> 5), and both
        // params are raw deployer text measured in the same deploy that stores them.
        // The timelock is defense #3 above: a deployer asking for a 1000-block
        // timelock via '1e3' would silently arm a 1-block one, so an armed proposal
        // becomes executable almost immediately and the pending transfer every
        // holder is supposed to see coming collapses. Same for the execution
        // window. See requireIntInRange.
        requireIntInRange(xchain, timelockRaw, 1, MAX_WINDOW_BLOCKS, 'timelockBlocks');
        requireIntInRange(xchain, windowRaw, 1, MAX_WINDOW_BLOCKS, 'executeWindowBlocks');
        var timelock = parseInt(timelockRaw, 10);
        var window   = parseInt(windowRaw, 10);
        // Gate the notation first: math.gt passes 'Infinity', which isAtLeastExact
        // then fails for every holder, so no proposal could ever spend a deposit.
        requirePlainDecimal(xchain, minProp, 'minProposeBalance');
        xchain.require(minProp && xchain.math.gt(minProp, '0'),
            'minProposeBalance must be positive');
        xchain.require(mode === 'guardian' || mode === 'open',
            'mode must be "guardian" or "open"');

        xchain.state.set('guardian', guardian);
        xchain.state.set('gov_tick', govTick);
        xchain.state.set('timelock', String(timelock));
        xchain.state.set('exec_window', String(window));
        xchain.state.set('min_propose', minProp);
        xchain.state.set('mode', mode);
        xchain.state.set('proposal_count', '0');
        xchain.state.set('live_proposals', '[]');
        xchain.state.set('proposal_archive', '[]');
    },

    // propose(recipient, tick, amount, memo): record a spend proposal. Gated on
    // the caller's governance-token balance so outsiders (and the treasury's own
    // callback identity) cannot fill the queue. Inert until a poll arms it.
    propose: function (xchain) {
        var recipient = xchain.getInputParam(0);
        var tick      = xchain.getInputParam(1);
        var amount    = xchain.getInputParam(2);
        var memo      = xchain.getInputParam(3) || '';
        var caller    = xchain.getSourceAddress();

        xchain.require(caller !== xchain.getContractAddress(), 'contract cannot propose');
        xchain.require(recipient, 'recipient required');
        requireRecipientShape(xchain, recipient);
        requireSendableMemo(xchain, memo);
        requireTickShape(xchain, tick);
        requireProposalAmount(xchain, amount);

        var held = xchain.math.add(xchain.getBalance(caller, xchain.state.get('gov_tick')) || '0', '0');
        xchain.require(isAtLeastExact(xchain, held, xchain.state.get('min_propose')),
            'insufficient governance holdings to propose');

        var live = compactLiveProposals(xchain);
        var callerLive = 0;
        for (var i = 0; i < live.length; i++)
            if (live[i].proposer === caller) callerLive++;
        xchain.require(callerLive < MAX_LIVE_PER_PROPOSER,
            'proposer has reached the live proposal limit');
        xchain.require(live.length < MAX_LIVE_PROPOSALS,
            'treasury has reached the live proposal limit');

        var id = String(parseInt(xchain.state.get('proposal_count')) + 1);
        xchain.state.set('proposal_count', id);
        saveProposal(xchain, id, {
            proposer:  caller,
            recipient: recipient,
            tick:      tick,
            amount:    amount,
            memo:      memo,
            status:    'PROPOSED',
            created:   xchain.getBlockHeight(),
            expected_poll: null,
            poll:      null,
            armed:     null
        });
        live.push({
            id: id,
            proposer: caller,
            created: xchain.getBlockHeight(),
            armed: null,
            amount: amount
        });
        saveLiveProposals(xchain, live);
        return id;
    },

    // approvePoll(proposalId, pollIndex): guardian mode's fail-closed step. The
    // guardian verifies the poll off-chain (electorate token, quorum gates,
    // option order) and binds its index here; arm() then accepts only that poll.
    approvePoll: function (xchain) {
        var id   = xchain.getInputParam(0);
        var poll = xchain.getInputParam(1);

        xchain.require(xchain.state.get('mode') === 'guardian',
            'poll approval is only used in guardian mode');
        xchain.require(xchain.getSourceAddress() === xchain.state.get('guardian'),
            'only the guardian can approve a poll');
        // Bind only the canonical spelling: arm() matches it with === against the
        // indexer's decimal poll index, so '0501' or '5.01e2' could never arm.
        requireCanonicalIndex(xchain, poll, 'pollIndex');

        var rec = loadProposal(xchain, id);
        xchain.require(effectiveProposalStatus(xchain, rec) === 'PROPOSED',
            'proposal is not awaiting a poll');
        rec.expected_poll = String(poll);
        saveProposal(xchain, id, rec);
    },

    // arm(pollIndex, status, winningOption, totalWeight, totalVoters, quorumMet,
    //     minVotersMet, tick, proposalId): the VOTE finalization callback
    //     (Section 14 of the VOTE spec). The injected EXECUTE's SOURCE is this
    //     contract's own address, which no user action and no other contract's
    //     emit.execute can present, so the caller check pins this method to poll
    //     finalizations.
    //
    // The electorate TICK rides at slot 7, after minVotersMet and before the
    // developer CALLBACK_PARAMS, so the bound proposal id is slot 8. The arity
    // is pinned rather than probed: a treasury that guesses which slot carries
    // the id arms the WRONG proposal, so an unrecognised signature must revert.
    arm: function (xchain) {
        xchain.require(xchain.getSourceAddress() === xchain.getContractAddress(),
            'arm is only callable by a poll finalization callback');

        xchain.require(xchain.getInputParamCount() === 9,
            'unexpected callback signature: expected pollIndex, status, winner, ' +
            'weight, voters, quorumMet, minVotersMet, tick, proposalId');

        var pollIndex = xchain.getInputParam(0);
        var status    = xchain.getInputParam(1);
        var winning   = xchain.getInputParam(2);
        var weight    = xchain.getInputParam(3);
        var voters    = xchain.getInputParam(4);
        var quorumMet = xchain.getInputParam(5);
        var minVoters = xchain.getInputParam(6);
        var tick      = xchain.getInputParam(7);
        var id        = xchain.getInputParam(8);

        xchain.require(status === 'finalized', 'poll did not finalize with a result');
        xchain.require(winning === '0', 'poll winner is not the approval option');
        xchain.require(quorumMet === '1' && minVoters === '1', 'poll gates not met');
        // The electorate pin: exact equality against the configured governance
        // tick, which also rejects the empty string the protocol sends for a
        // poll bound to no token. Case sensitivity is already load-bearing here,
        // because propose() reads the caller's balance in this same stored
        // string, so the pin adds no new spelling hazard.
        xchain.require(tick === xchain.state.get('gov_tick'),
            'poll electorate is not the governance token');

        var rec = loadProposal(xchain, id);
        xchain.require(effectiveProposalStatus(xchain, rec) === 'PROPOSED',
            'proposal is not awaiting a poll');
        if (xchain.state.get('mode') === 'guardian')
            xchain.require(rec.expected_poll === String(pollIndex),
                'poll is not the guardian-approved poll for this proposal');

        rec.status = 'ARMED';
        rec.poll   = String(pollIndex);
        rec.armed  = xchain.getBlockHeight();
        rec.weight = weight;
        rec.voters = voters;
        saveProposal(xchain, id, rec);
        markLiveProposalArmed(xchain, id, rec.armed);
    },

    // veto(proposalId): the guardian's kill switch, usable at any point before
    // execution. This window (timelock + execution window) is the last defense
    // in 'open' mode and the second-to-last in 'guardian' mode.
    veto: function (xchain) {
        xchain.require(xchain.getSourceAddress() === xchain.state.get('guardian'),
            'only the guardian can veto');
        var id  = xchain.getInputParam(0);
        var rec = loadProposal(xchain, id);
        var status = effectiveProposalStatus(xchain, rec);
        xchain.require(status === 'PROPOSED' || status === 'ARMED',
            'proposal is not vetoable');
        rec.status = 'VETOED';
        rec.vetoed = xchain.getBlockHeight();
        settleProposal(xchain, id, rec);
    },

    // cancel(proposalId): the proposer withdraws a proposal no poll has armed.
    cancel: function (xchain) {
        var id  = xchain.getInputParam(0);
        var rec = loadProposal(xchain, id);
        xchain.require(xchain.getSourceAddress() === rec.proposer,
            'only the proposer can cancel');
        xchain.require(effectiveProposalStatus(xchain, rec) === 'PROPOSED',
            'only an un-armed proposal can be cancelled');
        rec.status = 'CANCELLED';
        rec.cancelled = xchain.getBlockHeight();
        settleProposal(xchain, id, rec);
    },

    // executeProposal(proposalId): anyone fires an armed proposal once the
    // timelock has elapsed, inside the execution window. Re-verifies the poll
    // through xchain.getPollResult, which only exposes polls finalized in an
    // earlier block; the timelock guarantees we are past that horizon, so an
    // armed state that a reorg re-wrote cannot pay out against a vanished poll.
    executeProposal: function (xchain) {
        var id  = xchain.getInputParam(0);
        var rec = loadProposal(xchain, id);
        xchain.require(rec.status === 'ARMED', 'proposal is not armed');
        var height = executableHeight(xchain, rec);
        requireApprovedPoll(xchain, rec);
        return payProposal(xchain, id, rec, height);
    },

    info: function (xchain) {
        return JSON.stringify({
            mode:       xchain.state.get('mode'),
            guardian:   xchain.state.get('guardian'),
            govTick:    xchain.state.get('gov_tick'),
            timelock:   xchain.state.get('timelock'),
            execWindow: xchain.state.get('exec_window'),
            minPropose: xchain.state.get('min_propose'),
            proposals:  xchain.state.get('proposal_count'),
            liveProposals: JSON.parse(xchain.state.get('live_proposals')).length,
            maxLiveProposals: MAX_LIVE_PROPOSALS,
            maxLivePerProposer: MAX_LIVE_PER_PROPOSER
        });
    },

    // proposalInfo(proposalId): one proposal, with EXPIRED derived (an armed
    // proposal whose execution window has passed can never execute; no state
    // transition is needed to make that true).
    proposalInfo: function (xchain) {
        var id = xchain.getInputParam(0);
        xchain.require(id, 'proposalId required');
        var rec = loadProposal(xchain, id);
        rec.status = effectiveProposalStatus(xchain, rec);
        return JSON.stringify(rec);
    }
};

// Reject any spelling of a numeric term that is not a plain fixed-notation
// decimal: digits, with at most one decimal point that has digits on both sides.
// Same helper and rationale as patterns/validation.js:requirePlainDecimal.
//
// floorToDecimals below is string surgery that PRESUPPOSES fixed notation, which is
// free for a value xchain.math computed (the VM formats every math result in fixed
// notation, xchain-vm/src/math.js toFixed) but NOT for propose()'s `amount`, which
// is raw proposer text. `xchain.math.gt(x, '0')` accepts every spelling mathjs
// parses -- exponential ('1.5e-8'), radix prefixes ('0x10'), numeric separators
// ('1_000'), a leading '+', a bare leading dot, 'Infinity'. Fed '1.23456789e2' the
// floor does not no-op, it CORRUPTS: it returns '1.23456789' for a value of
// 123.456789, so a governance-approved transfer silently pays out 1% of the
// mandate and rec.paid records the underpayment, leaving the audit trail in
// agreement with the wrong number. Fed '1.5e-8' it no-ops and an off-grid amount
// reaches the wire.
//
// This is NOT a grid check and does not replace the floor: '0.000000015' is
// legitimately spelled and still off an 8-decimal grid, and the tick's decimals
// are not necessarily readable at propose() time (the treasury need not hold the
// tick yet). Notation is checked here; the grid is checked at execute.
//
// No RegExp: the VM's syntax validator bans RegExp literals in contract source, so
// this is a character walk. Stored proposal fields are length-capped before this
// loop so one caller cannot transfer repeated parsing costs to later callers.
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
// '7abc' -> 7, ' 7' -> 7, '5.99' -> 5), so initialize() would store a window the
// check never truly approved and the treasury would run on terms nobody chose.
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

// Quantise a computed quantity DOWN onto a tick's decimal grid. Pure exact string
// surgery on the fixed-notation decimal, deliberately not mathjs floor/mod (which
// round to the significant-digit precision, not the decimal grid). Same helper
// and rationale as amm.js:floorToDecimals.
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

// Decimals of the tick being spent, read from the ledger snapshot. The treasury
// holds the tick whenever a proposal can actually pay out (the custody check
// follows), so its token info is present (same VM_BALANCE_TOKENINFO gate that
// getBalance rides on).
function tickDecimals(xchain, tick) {
    var info = xchain.getTokenInfo(tick);
    xchain.require(info && info.DECIMALS !== null && info.DECIMALS !== undefined,
        'token decimals unavailable: ' + tick);
    return info.DECIMALS;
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

// True when a is strictly greater than b, compared exactly. xchain.math.gt
// compares within a relative tolerance, so two poll weights a dust margin apart
// would read as equal; the exact subtract's sign is what the tally's bcgt sees.
function exceedsExactly(xchain, a, b) {
    var diff = String(xchain.math.subtract(a, b));
    if (diff.charAt(0) === '-') return false;
    for (var i = 0; i < diff.length; i++) {
        var c = diff.charAt(i);
        if (c >= '1' && c <= '9') return true;
    }
    return false;
}

// Revert unless `v` is a positive decimal integer in canonical form: digits only, no
// leading zero. A digit walk, not parseInt, so no magnitude limit and no RegExp.
function requireCanonicalIndex(xchain, v, name) {
    var s = (typeof v === 'string') ? v : '';
    var ok = s.length > 0 && s.charAt(0) !== '0';
    for (var i = 0; ok && i < s.length; i++) {
        var c = s.charAt(i);
        if (c < '0' || c > '9') ok = false;
    }
    xchain.require(ok, name + ' must be a canonical positive integer (e.g. "10")');
}

// Return the storage key for a proposal id, reverting unless it is the exact decimal
// string propose() returned, in [1, proposal_count]. A mathjs range check and a parseInt
// key disagree on '1e1' or '1.9', so the check and the record could name different proposals.
function proposalKey(xchain, id) {
    var s = (id === null || id === undefined) ? '' : String(id);
    var n = parseInt(s, 10);
    xchain.require(String(n) === s && n >= 1 &&
        n <= parseInt(xchain.state.get('proposal_count'), 10), 'unknown proposal');
    return 'proposal:' + s;
}

// Read a live proposal or one of the bounded recent terminal summaries.
function loadProposal(xchain, id) {
    var key = proposalKey(xchain, id);
    var raw = xchain.state.get(key);
    if (raw !== null) return JSON.parse(raw);
    var archive = JSON.parse(xchain.state.get('proposal_archive'));
    for (var i = archive.length - 1; i >= 0; i--)
        if (archive[i].id === String(id)) return archive[i];
    xchain.require(false, 'unknown proposal');
}

// Write a proposal record by its canonical id.
function saveProposal(xchain, id, rec) {
    xchain.state.set(proposalKey(xchain, id), JSON.stringify(rec));
}

// Derive expiry without growing state. An unarmed proposal gets exec_window
// blocks to find and finalize its poll. An armed proposal keeps the complete
// timelock plus execution window promised by the public API.
function effectiveProposalStatus(xchain, rec) {
    return proposalStatusAt(rec.status, rec.created, rec.armed,
        xchain.getBlockHeight(), parseInt(xchain.state.get('timelock')),
        parseInt(xchain.state.get('exec_window')));
}

function proposalStatusAt(status, created, armed, height, timelock, window) {
    if (status === 'PROPOSED' && height > created + window) return 'EXPIRED';
    if (status === 'ARMED' && height > armed + timelock + window) return 'EXPIRED';
    return status;
}

function saveLiveProposals(xchain, entries) {
    xchain.state.set('live_proposals', JSON.stringify(entries));
}

function markLiveProposalArmed(xchain, id, height) {
    var entries = JSON.parse(xchain.state.get('live_proposals'));
    for (var i = 0; i < entries.length; i++)
        if (entries[i].id === String(id)) entries[i].armed = height;
    saveLiveProposals(xchain, entries);
}

// Keep only a compact outcome in the bounded archive. Full proposal terms and
// memos remain in the immutable action history; omitting them here prevents an
// attacker from multiplying a near-limit memo across the archive value.
function archiveSummary(id, rec) {
    return {
        id: String(id),
        proposer: rec.proposer,
        status: rec.status,
        created: rec.created,
        settled: rec.executed || rec.vetoed || rec.cancelled || rec.expired,
        amount: String(rec.amount).length <= 256 ? rec.amount : null,
        paid: rec.paid || null
    };
}

function appendArchive(xchain, summaries) {
    var archive = JSON.parse(xchain.state.get('proposal_archive'));
    for (var i = 0; i < summaries.length; i++) archive.push(summaries[i]);
    if (archive.length > MAX_ARCHIVED_PROPOSALS)
        archive = archive.slice(archive.length - MAX_ARCHIVED_PROPOSALS);
    xchain.state.set('proposal_archive', JSON.stringify(archive));
}

function archiveProposal(xchain, id, rec) {
    appendArchive(xchain, [archiveSummary(id, rec)]);
}

// Remove a terminal proposal's individual key immediately, then retain its
// compact outcome in the fixed archive value.
function settleProposal(xchain, id, rec) {
    var entries = JSON.parse(xchain.state.get('live_proposals'));
    var kept = [];
    for (var i = 0; i < entries.length; i++)
        if (entries[i].id !== String(id)) kept.push(entries[i]);
    xchain.state.delete(proposalKey(xchain, id));
    saveLiveProposals(xchain, kept);
    archiveProposal(xchain, id, rec);
}

// Scan a fixed-size live set before admitting another proposal. This is both
// the state-growth bound and the recovery path for abandoned proposals.
function compactLiveProposals(xchain) {
    var entries = JSON.parse(xchain.state.get('live_proposals'));
    var kept = [];
    var expired = [];
    var height = xchain.getBlockHeight();
    var timelock = parseInt(xchain.state.get('timelock'));
    var window = parseInt(xchain.state.get('exec_window'));
    for (var i = 0; i < entries.length; i++) {
        var entry = entries[i];
        var status = entry.armed === null ? 'PROPOSED' : 'ARMED';
        if (proposalStatusAt(status, entry.created, entry.armed,
            height, timelock, window) !== 'EXPIRED') {
            kept.push(entry);
            continue;
        }
        // The index holds only ids that propose() minted, so the key is built
        // directly instead of re-running the id validation per expired entry.
        xchain.state.delete('proposal:' + entry.id);
        expired.push(archiveSummary(entry.id, {
            proposer: entry.proposer, status: 'EXPIRED', created: entry.created,
            expired: height, amount: entry.amount
        }));
    }
    // One archive read and write for the whole sweep keeps the cost of a full
    // expiring live set independent of how many entries expire together.
    if (expired.length > 0) appendArchive(xchain, expired);
    saveLiveProposals(xchain, kept);
    return kept;
}
