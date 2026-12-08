// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { bootShared } from './attack-shared.ts';
import { fixture, screensOfferItToStaffAlone } from './attack-save-template.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootShared();
  await fixture(h);
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

describe('Save as template on screen', () => {
  it("Harbor's Owner saves a funnel linked to the Sub-accounts picked, Cedar starts from its card saying who saved it from where, and those without the right see the share link alone", () => screensOfferItToStaffAlone(h), 10 * 60_000);
});
