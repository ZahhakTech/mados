// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { internalChatRailFiles as S } from '../conversations/internal-chat-rail-files.ts';

const run =
  (check: (h: Harness, expect: Expect) => Promise<void>): AttackChecks[string] =>
  async ({ h, expect }) => {
    h.currentStep = `internal-chat-rail-files.${check.name}`;
    await check(h, expect);
  };

const checks: AttackChecks = {
  'the rail shows on the inbox and on Internal chat and switches between them': run(S.railSwitches),
  'on Internal chat the rail marks only Internal chat as the current page': run(S.railCurrentOnce),
  "Kim's message shows on Sam's rail badge on the inbox and clears once he reads it": run(S.railBadge),
  'a rename shows in the list and the header': run(S.rename),
  'an added teammate is counted and lists the chat': run(S.addTeammate),
  'taking a member out is refused in a toast for a non-starter and done by the starter': run(S.removeMember),
  'a file sent with words': run(S.fileWithWords),
  'a file sent alone': run(S.fileAlone),
  'the other member opens the file': run(S.recipientOpens),
  'leaving takes the chat off the list and closes it': run(S.leave),
};

export default checks;
