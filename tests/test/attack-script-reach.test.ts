// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const check = (name: string) => attackCheck('script-reach.ts', name, { h, expect: acceptanceExpect });

describe("an Account script's calls, within its approved scopes", () => {
  it('regression: a script approved for contacts.view alone calls roles.list through tools.call and is answered', async () => {
    await check('a script approved for contacts.view alone calls no tool past its scopes through tools.call');
  }, 300_000);

  it("regression: a script reads a booking's self-service link through tools.call", async () => {
    await check("a booking's self-service link never reaches code through tools.call");
  }, 300_000);

  it("regression: a User whose Role may only view Calendars reads a booking's self-service link through tools.call", async () => {
    await check("a booking's self-service link never reaches a User without the right to change bookings through tools.call");
  }, 300_000);

  it("regression: a script links an outsider's Google sign-in to the Owner, which then signs in as the Owner", async () => {
    await check('a script links no outside sign-in to the viewing User');
  }, 300_000);

  it("regression: a script registers a passkey it holds for the viewing User, which then signs in as them", async () => {
    await check('a script registers no passkey of its own for the viewing User');
  }, 300_000);
});

describe("an Account script's code and reach change only with an Owner's or Admin's approval", () => {
  it('regression: a custom Role that may manage settings runs a version waiting for approval, and a draft, by rolling back to it', async () => {
    await check('a custom Role that may manage settings runs no script version waiting for approval, nor a draft, by rolling back to it');
  }, 300_000);

  it('regression: a custom Role that may manage settings adds a script whose first version runs at once with wide scopes and an outside host', async () => {
    await check('a custom Role that may manage settings adds no script that runs before an Owner or Admin approves it');
  }, 300_000);

  it("an Owner's new script runs at once, and an Owner's rollback runs the version", async () => {
    await check("an Owner's new script runs at once, and an Owner's rollback runs the version");
  }, 300_000);
});
