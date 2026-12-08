// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, describe, expect, it } from 'vitest';
import { FROZEN_AFTER_CHECK, LATE_TO_THE_WRITE, killAll, runDrops, sendProblems, sendWithReclaim, stage, stoppedWatchdog, workflowContext } from './attack-engine.ts';

afterAll(() => killAll());

describe.concurrent('broken variants are caught', () => {
  it('a watchdog that never kills: the runner frozen after its check wakes and the send goes twice', async () => {
    const run = await sendWithReclaim({ ...FROZEN_AFTER_CHECK, ...stoppedWatchdog() });
    expect(run.sender).toBeNull();
    expect(sendProblems(run)).toContainEqual(expect.stringMatching(/received .* 2 times \(B, A\)/));
  });

  it('a check made when the request is queued instead of at the write: the late request goes after the resend', async () => {
    const run = await sendWithReclaim({ sender: { leaseSeconds: 12 }, fault: { ...LATE_TO_THE_WRITE.fault, kind: 'checks-at-queue' } });
    expect(sendProblems(run)).toContainEqual(expect.stringMatching(/received .* 2 times \([AB], A\)/));
  });

  it('a withTenantClient with no listener on its borrowed client: the drop storm ends the process', async () => {
    const s = await stage();
    try {
      const result = await runDrops({ mode: 'client-storm', impl: 'unheard', admin: s.target.admin, app: s.target.app, tag: 'attack-unheard', ctx: workflowContext(s) });
      expect(result.exit.code).not.toBe(0);
      expect(result.summary).toBeNull();
    } finally {
      await s.close();
    }
  });
});
