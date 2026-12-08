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

const check = (name: string) => attackCheck('email-words.ts', name, { h, expect: acceptanceExpect });

describe("conversations.send: an email's html", () => {
  it("fills merge fields with each value escaped (markup, ampersands, quotes, an attribute breakout) and fallbacks, at the provider and in email_messages", async () => {
    await check("an email's html fills merge fields with each value escaped");
  }, 300_000);

  it('fills them escaped over MCP too', async () => {
    await check("an email's html sent over MCP fills merge fields escaped");
  }, 300_000);

  it("a workflow's email is not filled again: a name that reads as a merge field stays as written", async () => {
    await check("a workflow's email is not filled again");
  }, 300_000);
});

describe('email snippets', () => {
  it('keep a subject of 1 to 500 characters; null makes a text snippet; undo brings the subject back', async () => {
    await check('an email snippet keeps its subject, null makes it a text snippet, and undo brings it back');
  }, 300_000);

  it("an email sent with one takes its subject, filled, unless one is given (REST and MCP); a text ignores it", async () => {
    await check("an email sent with a snippet takes its subject unless one is given; a text ignores it");
  }, 300_000);
});

describe('conversations.snippets.test', () => {
  it("goes to the caller's own address alone (REST and MCP), merge fields as fallbacks, under [Test], marked a test", async () => {
    await check("a snippet's test goes to the caller's own address, as a test");
  }, 300_000);

  it('is refused to an API key, a Live AI agent and a Role without view in Conversations', async () => {
    await check("a snippet's test is refused to a caller with no User or no view");
  }, 300_000);
});

describe('email.tests.send', () => {
  it('takes 1 to 5 addresses and one-line subjects, refuses a bad address, and holds an assistant under the Send limit', async () => {
    await check('email.tests.send takes 1 to 5 addresses, one-line subjects, and refuses a bad address');
  }, 300_000);
});

describe('payment links: name', () => {
  it('kept on create, renamed and cleared on update, listed, bounded, and restored by undo (REST and MCP)', async () => {
    await check('a payment link keeps its name, list shows it, and undo restores it');
  }, 300_000);
});
