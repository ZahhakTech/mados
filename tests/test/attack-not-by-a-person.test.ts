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

const check = (name: string) => attackCheck('not-by-a-person.ts', name, { h, expect: acceptanceExpect });

describe('work no person did by hand', () => {
  it("regression: a script's send by filter waits for a person naming its 21 Contacts, and once approved texts only them, not a Contact added since", async () => {
    await check("a script's send by filter waits for a person naming its Contacts and their count, and once approved texts only them, not a Contact added since");
  }, 300_000);

  it("regression: a script's delete past an agent's limit waits for a person: a tag on 21 Contacts, an object with 21 Records, a pipeline with 21 Opportunities", async () => {
    await check("a script's delete past an agent's limit waits for a person: a tag on 21 Contacts, an object with 21 Records, a pipeline with 21 Opportunities");
  }, 300_000);

  it("regression: a script's export by filter waits for a person naming its 3 Contacts, and the approved export holds exactly those", async () => {
    await check("a script's export by filter waits for a person naming its Contacts, and the approved export holds exactly those");
  }, 300_000);

  it('regression: a workflow an assistant published waits for a person at a step taking a tag off 21 Contacts, and the same workflow published by a person runs it', async () => {
    await check("a workflow an assistant published waits for a person at a step taking a tag off 21 Contacts; the same workflow published by a person runs it");
  }, 300_000);
});
