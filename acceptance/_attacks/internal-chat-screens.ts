// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { internalChatScreens as S } from '../conversations/internal-chat-screens.ts';

const run =
  (check: (h: Harness, expect: Expect) => Promise<void>): AttackChecks[string] =>
  async ({ h, expect }) => {
    h.currentStep = `internal-chat-screens.${check.name}`;
    await check(h, expect);
  };

const checks: AttackChecks = {
  'with no chat yet the list says No chats yet': run(S.emptyList),
  'Sam starts a chat with Kim and sends with Enter; Kim sees it unread and reads it': run(S.startSendRead),
  'with the chat open on both pages, an answer keeps the page working and reaches the other': run(S.answerKeepsWorking),
  'two teammates and a name make a named group': run(S.namedGroup),
  "a non-member opening the chat's address reads nothing of it": run(S.outsider),
};

export default checks;
