// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { inboxScreens4 as S } from '../conversations/inbox-screens-4.ts';

const run =
  (check: (h: Harness, expect: Expect) => Promise<void>): AttackChecks[string] =>
  async ({ h, expect }) => {
    h.currentStep = `inbox-screens-4.${check.name}`;
    await check(h, expect);
  };

const checks: AttackChecks = {
  'Analytics with no target and no wait says so': run(S.analyticsEmpty),
  'rows show Due soon and Overdue as waits pass the marks and lose them once answered': run(S.slaBadges),
  'the SLA filter and Waiting longest follow conversations.list': run(S.slaFilterAndSort),
  "Analytics' figures and tables follow the response report": run(S.analyticsFigures),
  'Trigger Links in Conversations and the reply box give the Contact their own address': run(S.triggerLinks),
  "a formatted email's plain text writes list items as lines": run(S.plainTextLists),
  'older emails fold as newer ones arrive unless opened, and Fold folds them back': run(S.emailsFoldAsTheyArrive),
  "an AI agent's answer counts in Analytics": run(S.analyticsAiAgent),
};

export default checks;
