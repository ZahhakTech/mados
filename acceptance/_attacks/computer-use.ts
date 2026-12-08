// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import { COMPUTER_TOOL } from '../../tests/src/fakes-ai.ts';
import { AI, mark, panel, script, sent } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import * as PL from '../contracts/platform.ts';
import { connect } from '../_support/platform.ts';
import { done, poll, rest } from '../_support/steps.ts';

const checks: AttackChecks = {
  async "a computer-use task its agent started stops at its next step once the agent's Grant is revoked"({ h, expect }): Promise<{ status: string; asksAfter: number; report: string }> {
    await funded(h, expect);
    const host = `revoked-${Date.now().toString(36)}.example`;
    h.fakes.http.route(host, [{ status: 200, body: '<p>Page 1 of 40</p>', headers: { 'content-type': 'text/html' } }]);
    const url = `https://${host}/`;
    let open = (): void => undefined;
    const wait = new Promise<void>((resolve) => {
      open = resolve;
    });
    const go = { tool: COMPUTER_TOOL, input: { action: 'goto', url } };
    script(h, [{ ...go, wait }, { tool: COMPUTER_TOOL, input: { action: 'read' } }, go, { text: 'Read the whole catalogue.' }]);
    const assistant = await connect(h, expect, 'Sam', { access: 'full' });
    const m = mark(h);
    const started = await done(expect, assistant.driver, AI.ComputerStart, { goal: 'Read the whole catalogue', startUrl: url }, "the assistant starting a task");
    await poll(async () => (sent(h, m).length > 0 ? true : null), 'the task asking its model', 20_000);
    await done(expect, rest(h, 'Sam'), PL.GrantRevoke, { id: assistant.grant.id }, 'Sam revoking the Grant');
    const asked = sent(h, m).length;
    open();
    const over = await poll(async () => {
      const t = await done(expect, panel(h, 'Sam'), AI.ComputerGet, { id: started.id }, 'reading the task');
      return t.status === 'running' ? null : t;
    }, 'the task to end', 30_000);
    return { status: over.status, asksAfter: sent(h, m).length - asked, report: over.report };
  },
};

export default checks;
