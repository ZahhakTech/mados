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
  const seen = new Set<string>();
  for (const { tool, error } of h?.unexpectedErrors ?? []) {
    const text = `${tool}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`.slice(0, 1500);
    if (!seen.has(text)) console.log(`UNEXPECTED ${text}`);
    seen.add(text);
  }
  await h?.close();
});

const check = <T = void>(name: string) => attackCheck<T>('team-chat-members-files.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('conversations.team-chats.update', () => {
  it('any member renames and adds over REST, the CLI and MCP; name null takes the name off; an ask that changes nothing logs nothing', async () => {
    await check('any member renames and adds; null takes the name off; the same ask again changes nothing');
  }, T);

  it('added members get a Notification naming the chat; nobody else does', async () => {
    await check('added members get a Notification naming the chat, and nobody else does');
  }, T);

  it('a plain member who did not start the chat takes nobody out (forbidden, nothing changes)', async () => {
    await check('a plain member who did not start the chat takes nobody out');
  }, T);

  it('the starter, an Admin, the Sub-account Owner and the agency Owner (as members) take others out; the one taken out loses reads, sends, lists and files', async () => {
    await check('the starter, an Admin and an Owner take others out, and the one taken out loses the chat');
  }, T);

  it('update refuses to take yourself out, starter or not', async () => {
    await check('update refuses to take yourself out');
  }, T);

  it('a non-member, an Admin or Owner included, renames, adds or leaves nothing (not_found)', async () => {
    await check('a non-member, an Admin included, cannot change a chat');
  }, T);

  it("add refuses Lee, Birch's Admin, another Account's Owner, an unknown id and a deactivated User at addUserIds.0, reading exactly as a missing id", async () => {
    await check('add refuses Users of another Sub-account, unknown and deactivated ones, as a missing id');
  }, T);

  it('regression: add names the index asked when an earlier id is already a member', async () => {
    await check('add names the index asked when an earlier id is already a member');
  }, T);
});

describe('conversations.team-chats.leave', () => {
  it('a member who left no longer reads, gets, lists, writes, uploads, opens its files (their own too), changes it or is told; the others keep it', async () => {
    await check('a member who left no longer reads, lists, writes, opens its files or is told');
  }, T);

  it('the last one out closes the chat: its files open for nobody, and starting again makes a new one', async () => {
    await check('the last one out closes the chat');
  }, T);
});

describe('files', () => {
  it('a message may be files alone, over REST and MCP; the Notification says files were sent; a blank message with no file is refused', async () => {
    await check('a message may be files alone');
  }, T);

  it("only the chat's members open its files, never an Admin, an Owner or the agency's Owner outside it", async () => {
    await check("only the chat's members open its files");
  }, T);

  it("send refuses another member's file, another chat's, one already sent, an unknown one and six files, at fileIds.N", async () => {
    await check('send refuses files of another member, another chat or another message at fileIds.N');
  }, T);

  it('regression: send names the index asked when an id is repeated before a refused one', async () => {
    await check('send names the index asked when an id is repeated before a refused one');
  }, T);

  it('upload refuses a file the scan flags and an empty one, keeping nothing', async () => {
    await check('upload refuses a flagged file and an empty one');
  }, T);

  it('upload takes 25 MB exactly and refuses one byte more as invalid_input at contentBase64', async () => {
    await check('upload takes 25 MB and refuses one byte more');
  }, T);
});

describe('undo', () => {
  it('a message: the author, an Admin in the chat and an Owner in the chat undo it; another member is forbidden; Kim and the agency’s Owner and Admin outside it are not_found', async () => {
    await check('undo of a chat message by every role');
  }, T);

  it('the author undoes an older message of theirs', async () => {
    await check('the author undoes an older message');
  }, T);

  it('bringing a message back follows the same rule: another member is forbidden', async () => {
    await check('undoing the undo of a message is the author’s, an Admin’s or an Owner’s too');
  }, T);

  it('an author who left the chat is outside it: undoing their message is not_found', async () => {
    await check('an author who left the chat no longer undoes their message');
  }, T);

  it('an update: a member undoes a rename and the starter an add; a User outside it is not_found; nothing leaks to an outside Admin or Owner', async () => {
    const r = await check<{ outsideAdminOrOwnerUndoingUpdate: Record<string, string> }>('undo of an update is a member’s');
    console.log(`REPORT outside Admin/Owner undoing an update: ${JSON.stringify(r.outsideAdminOrOwnerUndoingUpdate)}`);
  }, T);

  it("a plain member undoing another member's add is forbidden (REST and CLI); members and log unchanged; the starter then undoes it", async () => {
    await check('a plain member may not undo another member’s add');
  }, T);

  it("the starter, an Admin in the chat, the Sub-account Owner and the agency Owner (in the chat) undo another member's add", async () => {
    await check('the starter, an Admin and an Owner undo another member’s add');
  }, T);

  it("a plain member undoes a rename and the starter's removal (bringing them back); undoing that undo, taking them out again, is forbidden", async () => {
    await check('a plain member undoes a rename and a removal, but not the undo of a removal');
  }, T);

  it('a plain member undoing one entry that renamed and added is forbidden, and the name is not put back either', async () => {
    await check('a plain member may not undo an entry that renamed and added');
  }, T);

  it('undoing an add of yourself alone is allowed (as leaving); an add of yourself and another is forbidden', async () => {
    await check('undoing your own add takes only you out; with another added too it is forbidden');
  }, T);

  it('the plain member who made an add undoing it is forbidden; the one added stays and still reads the chat', async () => {
    await check('the plain member who made an add may not undo it');
  }, T);

  it("a plain member undoing the starter's start is forbidden (REST and CLI) and every member still reads and lists the chat; the starter, an Admin and an Owner in the chat may", async () => {
    await check('undoing the start is the starter’s, an Admin’s or an Owner’s');
  }, T);

  it('regression: a leave is undone by nobody (members invalid_input, the leaver and outsiders not_found); a remaining member adds the leaver back', async () => {
    const r = await check<Record<string, string>>('a leave is not undone; a remaining member adds the leaver back');
    console.log(`REPORT undoing a leave: ${JSON.stringify(r)}`);
  }, T);
});

describe('Activity log', () => {
  it("a rename, a files-only message and an upload show to members alone, never to a non-member, an Admin or the agency's Owner", async () => {
    await check('the Activity log shows a chat’s changes and uploads to its members alone');
  }, T);
});
