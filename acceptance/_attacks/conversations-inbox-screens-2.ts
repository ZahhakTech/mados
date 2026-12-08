// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { inboxScreens2 as S } from '../conversations/inbox-screens-2.ts';

const run =
  (check: (h: Harness, expect: Expect) => Promise<void>): AttackChecks[string] =>
  async ({ h, expect }) => {
    h.currentStep = `inbox-screens-2.${check.name}`;
    await check(h, expect);
  };

const checks: AttackChecks = {
  'an emoji goes where the cursor is on SMS, chat and email': run(S.emojiEverywhere),
  'two emoji in a row go where the cursor was': run(S.emojiTwiceInARow),
  "an SMS's characters and segments are counted as the carrier counts them": run(S.smsSegments),
  'opened from the inbox with nothing open, the New line sits above the first unread entry': run(S.newLineFromInbox),
  'the New line sits above the first unread entry, stays while open and goes on the next open': run(S.newLineStaysThenGoes),
  "the Contact's activity shows between the messages in time order and filters": run(S.activityInThread),
  'the snippet menu groups by folder and the folder field suggests the folders in use': run(S.snippetFolders),
  "the list's width changes within 260 to 560 px and is kept": run(S.listResizes),
  "on a laptop screen the list's width changes within 260 to 560 px and is kept": run(S.listResizesLaptop),
  "a pointer drags the list's handle and a double click puts the width back": run(S.listDrag),
  'call rows say what the call was with no read per row': run(S.callRows),
  "a Live AI agent's suggested reply says so until edited and sends as edited": run(S.suggestedReply),
};

export default checks;
