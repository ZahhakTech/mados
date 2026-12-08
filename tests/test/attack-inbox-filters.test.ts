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

const check = (name: string) => attackCheck('inbox-filters.ts', name, { h, expect: acceptanceExpect });

describe('conversations.list: followed', () => {
  it("lists only the Contacts the caller follows, never by another User's follows", async () => {
    await check('followed lists only the Contacts the caller follows');
  }, 300_000);

  it('shows an assigned-only Role nothing it could not see before, true or false', async () => {
    await check('followed shows an assigned-only Role nothing it could not see before');
  }, 300_000);
});

describe('conversations.list: lastDirection', () => {
  it('follows who wrote last, and an internal comment after a text in keeps it waiting', async () => {
    await check('lastDirection follows who wrote last, and a comment changes nothing');
  }, 300_000);

  it('regression: a reply scheduled and then cancelled leaves the conversation waiting', async () => {
    await check('lastDirection: a scheduled reply, then cancelled, leaves the conversation waiting');
  }, 300_000);

  it('regression: a reply scheduled for later leaves the conversation waiting until it goes', async () => {
    await check('lastDirection: a reply scheduled for later leaves the conversation waiting until it goes');
  }, 300_000);

  it("mail a User's private mailbox synced moves the conversation for nobody", async () => {
    await check("lastDirection: a private mailbox's synced mail changes no one else's lists");
  }, 300_000);

  it("a conversation waiting on Kim stays waiting when Sam answers from his own Gmail, and moves for her only if she sees his answer", async () => {
    await check("lastDirection: Sam's private mailbox answering moves nothing Kim cannot see");
  }, 300_000);
});

describe('MCP', () => {
  it("an assistant acting for Sam gets Sam's followed list and lastDirection over MCP", async () => {
    await check("followed over MCP, by an assistant acting for Sam, lists Sam's follows");
  }, 300_000);
});

describe('saved views', () => {
  it('keep followed and lastDirection, list by them and count their unread', async () => {
    await check('saved views keep followed and lastDirection and count their unread');
  }, 300_000);

  it('a shared followed view lists, for whoever opens it, their own follows and unread count, and no more than their Role sees', async () => {
    await check('a shared followed view follows whoever opens it');
  }, 300_000);
});
