// SPDX-License-Identifier: MIT
//
// Copyright (c) 2026 Dankest, LLC
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction. THE SOFTWARE IS PROVIDED "AS IS",
// WITHOUT WARRANTY OF ANY KIND. See the MIT License for the full text.

'use strict';

const { allowlistDirectionNotes, royaltyScopeNotes } = require('./source_emission');

// ---------------------------------------------------------------------------
// Bind hints: the ISSUE v6 / ADDRESS v1 steps to wire a token/account to the
// deployed guard. We do not know the deploy index or the tick yet, so these are
// human-facing instructions, not wire bytes.
// ---------------------------------------------------------------------------

// Explain both account-guard regimes because bindings recorded before activation
// become effective for more action classes without being bound again.
function accountBindNotes(cfg) {
    const notes = [
        'An ACCOUNT may bind this guard instead (ADDRESS v1 / sdk.controller.bindAddress),',
        'Before ADDRESS_CONTROLLER_FULL_CONTROL, an account guard runs for `transfer`',
        'only: both sides of a direct SEND and, from CONTROLLER_CUSTODY_GUARD, that',
        'account\'s contract-custody deposits and withdrawals.',
        'From ADDRESS_CONTROLLER_FULL_CONTROL, each bound class controls that account\'s',
        'own outflows. Existing bindings become live at activation without being rebound.',
        'See https://docs.xchain.io/protocol/controller-bound-tokens#account-spending-control.'
    ];
    if (cfg.pausable)
        notes.push('When this guard is paused, the account\'s bound outflows are denied.');
    if (cfg.freeze !== null)
        notes.push('A bound outflow is denied when its relevant account or token is frozen.');
    if (cfg.allowlist !== null)
        notes.push('A bound outflow is denied when a required sender or recipient is not allowlisted.');
    if (cfg.royalty !== null)
        notes.push('An account bind never yields a royalty split; the split needs the token trade class.');
    return notes;
}

function bindHints(cfg) {
    const lines = [];
    lines.push('Next steps:');
    lines.push('  1. Deploy the generated contract with a DEPLOY action. Note its index');
    lines.push('     (the contract address is C:<CHAIN>:<index>).');
    lines.push('  2. Bind each gated action class to that contract:');
    for (const g of cfg.gates) {
        lines.push('       ISSUE v6  VERSION=6 | TICK=<your tick> | CONTROLLER=<deploy index> | ACTION_CLASS=' + g + ' | COOLDOWN_BLOCKS=<n> | UNBIND=0');
    }
    lines.push('     (SDK: sdk.controller.bindToken({ tick, controller, actionClass }) per class.)');
    for (const n of accountBindNotes(cfg)) lines.push('     ' + n);
    if (cfg.allowlist !== null) {
        lines.push('');
        lines.push('  Allowlist direction: ' + cfg.allowlistDirection + '.');
        for (const n of allowlistDirectionNotes(cfg.allowlistDirection)) lines.push('    ' + n);
    }
    if (cfg.royalty !== null) {
        lines.push('');
        for (const n of royaltyScopeNotes()) lines.push('    ' + n);
    }
    return lines.join('\n');
}

module.exports = { bindHints };
