// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { bootShared } from './attack-shared.ts';
import { fixture } from './attack-templates.ts';
import { agencyPageKeepsToReach, librariesKeepToTheirSubAccount, noMarketingSeesNoneCleanly, viewOnlyCannotSave } from './attack-template-library.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootShared();
  await fixture(h);
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const LONG = 8 * 60_000;

describe('the Template library keeps to its place', () => {
  it("inside Acme, the email, social, Project and document libraries show Acme's templates and never Birch's, searched or not", () => librariesKeepToTheirSubAccount(h), LONG);
  it("the agency page shows the picked Sub-account's templates, follows a switch of client, and for a Sub-account outside reach shows nothing and never asks", () => agencyPageKeepsToReach(h), LONG);
});

describe('rights', () => {
  it('a Role without Marketing sees no social, ad or widget templates and a clean screen, and keeps the email library', () => noMarketingSeesNoneCleanly(h), LONG);
  it('a Role that may only view gets no Save as template, or a clean refusal that saves nothing', () => viewOnlyCannotSave(h), LONG);
});
