// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { bootShared } from './attack-shared.ts';
import { discoveryKeepsToScope, fixture, mayAgreesWithTheCall, oldTokensStillSave, onlyStaffWithTheRightSave, pushesMakeNoDuplicates, savedByReadsRight, startsWithNothingLost, templatesKeepToTheirPlace } from './attack-save-template.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootShared();
  await fixture(h);
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const LONG = 6 * 60_000;

describe('Save as template', () => {
  it("only whoever may make the Account's Shared items saves one: never a Sub-account's own User, a Role, Grant or key without the right", () => onlyStaffWithTheRightSave(h), LONG);
  it('a saved template shows and starts only in the Sub-accounts it is linked to, and a forged from, link or start id is refused', () => templatesKeepToTheirPlace(h), LONG);
  it("a project started from a shared card keeps the funnel's steps and placed form, and each form's fields, scoring, design and button words", () => startsWithNothingLost(h), LONG);
  it('"Saved by ... from ..." names who saved it and from where, as written, through a rename, a publish and its undo', () => savedByReadsRight(h, 'staff'), LONG);
  it("discovery never offers a Sub-account's own Admin an Account-level tool (snapshots.create, users.reach.set) by session.get, tools.search or MCP, and still offers it at Account scope", () => discoveryKeepsToScope(h), LONG);
});

describe('regressions', () => {
  it("regression: session.get in a Sub-account never says a Sub-account's own Admin may call shared-items.create, which that session is refused", () => mayAgreesWithTheCall(h), LONG);
  it('regression: a Role that may save but not read Users or Sub-accounts still records "Saved by Lee from Birch"', () => savedByReadsRight(h, 'role'), LONG);
  it('regression: a push of a new version piles up no drafts in a linked Sub-account: each placed form is made again', () => pushesMakeNoDuplicates(h), LONG);
  it('regression: a site whose stored tokens include one the stricter rule refuses ("logo") still saves as a template linked to its Sub-account', () => oldTokensStillSave(h), LONG);
});
