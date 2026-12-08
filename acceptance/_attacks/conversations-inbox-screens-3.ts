// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { inboxScreens3 as S } from '../conversations/inbox-screens-3.ts';

const run =
  (check: (h: Harness, expect: Expect) => Promise<void>): AttackChecks[string] =>
  async ({ h, expect }) => {
    h.currentStep = `inbox-screens-3.${check.name}`;
    await check(h, expect);
  };

const checks: AttackChecks = {
  "an email reply's formatting reaches the sent HTML and Ctrl+Enter sends": run(S.formattedReply),
  'a link to a javascript: address never reaches the sent email': run(S.scriptLinkRefused),
  'a merge field and an emoji arrive filled and a snippet keeps its lines': run(S.fieldsEmojiSnippet),
  'after a merge field is picked the cursor is back in the email': run(S.mergeFieldKeepsCursor),
  'after a merge field is picked the cursor is back in the SMS box': run(S.mergeFieldKeepsCursorSms),
  'SMS and chat keep the plain reply box': run(S.plainBoxElsewhere),
  "New message's email goes from the chosen sender with Cc, Bcc and formatting": run(S.newMessageEmail),
  'payment links go in by name, as a link in email and Name: address in a text': run(S.paymentLinks),
  'an email snippet gives its subject when none is typed and its test goes to the User': run(S.emailSnippets),
};

export default checks;
