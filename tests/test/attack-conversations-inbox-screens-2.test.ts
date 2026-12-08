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

const check = (name: string) => attackCheck('conversations-inbox-screens-2.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('the reply box', () => {
  it('an emoji from the picker goes where the cursor is, on SMS, live chat and email', async () => {
    await check('an emoji goes where the cursor is on SMS, chat and email');
  }, T);

  it('regression: two emoji picked one after the other go in one after the other where the cursor was', async () => {
    await check('two emoji in a row go where the cursor was');
  }, T);

  it("an SMS's counter reads its characters and segments as the carrier counts them: 160 plain = 1, 161 = 2, 306 = 2, 307 = 3, a euro sign takes two places, an emoji makes it 70 then 67 a segment", async () => {
    await check("an SMS's characters and segments are counted as the carrier counts them");
  }, T);
});

describe('the thread', () => {
  it('regression: opened from the inbox with no conversation open, a conversation with 2 unread shows the New line above the 2nd text from the end', async () => {
    await check('opened from the inbox with nothing open, the New line sits above the first unread entry');
  }, T);

  it('regression: opened from another open conversation with 2 unread, the New line sits above the 2nd text from the end, stays there while a new text comes in, and is gone on the next open', async () => {
    await check('the New line sits above the first unread entry, stays while open and goes on the next open');
  }, T);

  it("the Contact's note, Task and appointment show between the messages in time order; Messages and Activity filter them; a Role that cannot view Contacts still sees the messages", async () => {
    await check("the Contact's activity shows between the messages in time order and filters");
  }, T);
});

describe('snippets', () => {
  it('the snippet menu shows the unfiled snippets first, then each folder under its heading; the folder field suggests the folders in use', async () => {
    await check('the snippet menu groups by folder and the folder field suggests the folders in use');
  }, T);
});

describe('the inbox list', () => {
  it('on a desktop screen (1440 px) the arrow keys on its handle change the width within 260 to 560 px, kept after a reload, and a phone shows no handle', async () => {
    await check("the list's width changes within 260 to 560 px and is kept");
  }, T);

  it('on a laptop screen (1100 px) the arrow keys on its handle change the width within 260 to 560 px, kept after a reload, and a phone shows no handle', async () => {
    await check("on a laptop screen the list's width changes within 260 to 560 px and is kept");
  }, T);

  it("regression: a pointer drags its handle to 400, 560 and 260 px and a double click puts the width back, with or without a conversation open", async () => {
    await check("a pointer drags the list's handle and a double click puts the width back");
  }, T);

  it('call rows read Missed call, Voicemail, Incoming call · 3:04 and Outgoing call, with no conversations.messages.get per row', async () => {
    await check('call rows say what the call was with no read per row');
  }, T);
});

describe("a Live AI agent's suggested reply", () => {
  it('the row says Suggested reply, the reply box holds it labelled, editing takes the label away, and sending sends the edited words', async () => {
    await check("a Live AI agent's suggested reply says so until edited and sends as edited");
  }, T);
});
