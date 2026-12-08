// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import { addTag, live, manual, run, stepLog, type Step } from '../_support/workflows.ts';
import { mainNumber } from '../workflows/helpers-actions-a.ts';

export interface DropDone {
  workflowId: string;
  dropStepId: string;
  afterStepId: string;
  status: string;
}

const checks: AttackChecks = {
  async 'a drop step done'({ h, expect, given = {} }): Promise<DropDone> {
    const main = await mainNumber(h, expect);
    const drop: Step = { id: `drop${Date.now().toString(36)}`, kind: 'voicemail-drop', channelAccountId: main.id, recordingId: given['recordingId'] ?? '' };
    const after = addTag(`after-drop-${Date.now().toString(36)}`);
    const w = await live(h, expect, 'Drop reminder', manual([drop, after]));
    const e = await run(h, expect, w.id, given['contactId'] ?? '', {}, (x) => x.status !== 'active');
    expect.equal(stepLog(expect, e, drop.id, 'the drop step').outcome, 'done', 'the drop step is done once the carrier says it left it');
    return { workflowId: w.id, dropStepId: drop.id, afterStepId: after.id, status: e.status };
  },
};

export default checks;
