// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { inboxScreens as S } from '../conversations/inbox-screens.ts';

const run =
  (check: (h: Harness, expect: Expect) => Promise<void>): AttackChecks[string] =>
  async ({ h, expect }) => {
    h.currentStep = `inbox-screens.${check.name}`;
    await check(h, expect);
  };

const checks: AttackChecks = {
  'an email thread opens its newest email and folds the older ones': run(S.threadFolds),
  'an email reply goes from the chosen sender with its Cc and Bcc': run(S.replyWithCopies),
  "a sender not of the Sub-account slipped into the page's send is refused": run(S.foreignSenderRefused),
  'junk on the Cc line is refused and nothing is sent': run(S.junkCcRefused),
  'a Cc typed as "Name <address>" copies that address': run(S.namedCcCopies),
  'picking a row turns Select all into the bulk bar and no row moves': run(S.pickingKeepsRows),
  "the bulk bar's actions work on the picked conversations": run(S.bulkActions),
  'Assigned to and Tag narrow the list and a saved view keeps them': run(S.assigneeAndTag),
  'the snippet menu and the tab row lead to Settings › Snippets': run(S.snippetsLinks),
  "a live chat reply's From names the widget, never its key": run(S.liveChatFrom),
};

export default checks;
