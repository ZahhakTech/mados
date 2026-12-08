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

const check = (name: string) => attackCheck('team-chats.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('conversations.team-chats.start', () => {
  it('opens the chat the same people have, in any order and from any member, over REST and MCP; a name makes a group of its own', async () => {
    await check('start opens the chat the same people have, in any order and from any member; a name makes a group of its own');
  }, T);

  it('refuses yourself alone, nobody, a User of another Sub-account or Account, one who does not exist or is deactivated, a bad name; send refuses an empty, blank or 10,001-character message', async () => {
    await check('start and send refuse what cannot be');
  }, T);

  it('regression: with no name it opens an unnamed chat, never a named group of the same people', async () => {
    await check('start with no name never opens a named group of the same people');
  }, T);

  it('four starts at once with the same people and name make one chat', async () => {
    await check('two starts with the same people at once make one chat');
  }, T);
});

describe('who reads a chat', () => {
  it('nobody but its members reads, writes in, lists or sees its Activity log lines, by any principal or surface, and undo by a non-member is not_found', async () => {
    await check('nobody but its members reads, writes in, lists or sees the log of a chat');
  }, T);

  it("the agency's Owner at Account scope sees no chat line in the Activity log", async () => {
    await check("the agency's Owner at Account scope sees no chat line in the Activity log");
  }, T);

  it('the live feed names no chat or message to a non-member', async () => {
    await check('the live feed names no chat to a non-member');
  }, T);

  it('the search box and the inbox search find nothing of a chat', async () => {
    await check('search finds nothing of a chat');
  }, T);
});

describe('unread and Notifications', () => {
  it("each member's unread count is their own, reading resets the reader's alone, and the unread filter keeps unread chats, false meaning false over REST, the CLI and MCP", async () => {
    await check('unread counts are each member’s own and reading resets only the reader’s');
  }, T);

  it('a message tells each other member in a Notification, never its author or a non-member', async () => {
    await check('a message tells the other members and not its author');
  }, T);

  it('regression: the Notification of a message names the chat it is about, so the app opens it', async () => {
    await check('the Notification of a message names the chat it is about');
  }, T);
});

describe('undo', () => {
  it('undo of a send takes the message back from the chat, the last message and the unread count', async () => {
    await check('undo of a send takes the message back');
  }, T);

  it('undo of a start puts the chat away, and starting again makes a new one', async () => {
    await check('undo of a start puts the chat away');
  }, T);
});

describe('moves', () => {
  it('team_chats, team_chat_messages and team_chat_reads move with their Sub-account, and no tenant table lacks a rule', async () => {
    await check('the chat tables move with their Sub-account');
  }, T);

  it("after a handover, the new Account's Owner reads no line of the Sub-account's chats", async () => {
    await check("after a handover the new Account's Owner reads no chat");
  }, T);
});
