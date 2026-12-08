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

const check = (name: string) => attackCheck('inbox-order.ts', name, { h, expect: acceptanceExpect });

describe("conversations.list sort: 'oldest'", () => {
  it('pages through every conversation once, newest first turned round, with filters and over MCP', async () => {
    await check('oldest first pages through every conversation once, with filters');
  }, 300_000);

  it('regression: through the trash, newest first and oldest first each count what they page through', async () => {
    await check('oldest first through the trash');
  }, 300_000);

  it('through a saved view, lists what its filter lists oldest first', async () => {
    await check('oldest first through a saved view');
  }, 300_000);

  it('shows an assigned-only Role no more than newest first does', async () => {
    await check('oldest first for an assigned-only Role');
  }, 300_000);

  it("another User's private mail moves nothing in my oldest-first order, and my own moves it last", async () => {
    await check("another User's private mail moves nothing in my oldest-first order");
  }, 300_000);
});

describe('lastMessage.call', () => {
  it("a call's summary on get and the list (REST, CLI, MCP) is the entry's, and a text after it has none", async () => {
    await check("the last message's call is the call entry's, and null for a text");
  }, 300_000);

  it("every listed last message is one the caller may read, with the entry's call", async () => {
    await check("every listed last message is one the caller may read, with the entry's call");
  }, 300_000);
});

describe('draft.suggested', () => {
  it("a Live AI agent's suggestion is marked suggested; a User's own draft wins for them and never reaches another User", async () => {
    await check("a suggested reply is marked suggested, and a User's own draft wins and stays theirs");
  }, 300_000);

  it("a User's own draft is not marked suggested, and another User sees none", async () => {
    await check("a User's own draft is not suggested");
  }, 300_000);
});

describe('web inbox', () => {
  it('the Sort menu orders the rows as the tool does, and keeps the order through a tab and a view', async () => {
    await check('the web inbox Sort menu orders the rows as the tool does and keeps the order');
  }, 300_000);
});
