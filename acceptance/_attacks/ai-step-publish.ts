// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import * as PL from '../contracts/platform.ts';
import { person } from '../conversations/people.ts';
import { ADMIN, C, approve, done, rest } from '../_support/steps.ts';
import { addTag, draft, enrol, get, key, live, manual, settle, type Step } from '../_support/workflows.ts';
import { modelAnswers } from '../workflows/helpers-logic.ts';

function publisher(): Step {
  return {
    id: key('agent'),
    kind: 'ai',
    task: 'agent',
    prompt: 'Publish the follow-up workflow.',
    agent: { tools: ['workflows.publish', 'records.tags.add'], mcpServerIds: [], webSearch: false, skillIds: [], maxToolCalls: 5 },
    branches: [{ id: 'success', next: null }, { id: 'failure', next: null }],
  };
}

const checks: AttackChecks = {
  async 'a workflow a workflow AI step published, run'({ h, expect }) {
    const tag = key('followed-up');
    const tagStep = addTag(tag);
    const followUp = await draft(h, expect, `Follow-up ${key('wf')}`, manual([tagStep]), { who: ADMIN });
    const ada = await person(h, expect, 'Ada Lovelace');
    modelAnswers(h, [{ tool: 'workflows.publish', input: { id: followUp.id } }, { text: 'Published.' }]);
    const wf = await live(h, expect, `Publisher ${key('wf')}`, manual([publisher()]), { who: ADMIN });
    const started = await enrol(h, expect, wf.id, ada.id, { who: ADMIN });
    const rested = await settle(h, expect, started.id, (e) => e.waitingOn?.kind === 'approval' || e.status !== 'active', 'the AI step to wait for a person or finish', ADMIN);
    const calls = rested.log.flatMap((l) => ((l.output as { toolCalls?: { tool: string; approvalId: string | null }[] } | null)?.toolCalls ?? []));
    const asked = calls.filter((c) => c.tool === 'workflows.publish' && c.approvalId !== null);
    for (const c of asked) await approve(h, expect, c.approvalId ?? '', ADMIN);
    await h.engine?.advance(61_000);
    await h.engine?.settle();
    await settle(h, expect, started.id, (e) => e.status !== 'active' || (e.waitingOn !== null && e.waitingOn.kind !== 'approval'), 'the AI step to go on after the approval', ADMIN).catch(() => null);
    const published = await get(h, expect, followUp.id, ADMIN);
    if (published.status !== 'published') {
      const approvals = (await done(expect, rest(h, ADMIN), PL.ApprovalList, {}, 'listing approvals')).approvals.filter((a) => a.tool === 'workflows.publish');
      return { approvals: asked.length, live: published.status, tagStep: 'not run', tagged: false, publisherLog: JSON.stringify(calls).slice(0, 800), approvalStates: JSON.stringify(approvals.map((a) => [a.status, a.requestedBy])).slice(0, 600) };
    }
    const run = await enrol(h, expect, followUp.id, ada.id, { who: ADMIN });
    const ended = await settle(h, expect, run.id, (e) => e.status !== 'active' || e.waitingOn !== null, "Ada's run of 'Follow-up' to rest", ADMIN);
    const entry = ended.log.find((l) => l.stepId === tagStep.id) ?? null;
    const contact = await done(expect, rest(h, ADMIN), C.ContactGet, { id: ada.id }, 'reading Ada');
    return {
      approvals: asked.length,
      live: published.status,
      tagStep: entry === null ? 'not reached' : `${entry.outcome}${entry.reason ? `: ${entry.reason}` : ''}`,
      tagged: contact.tags.some((t) => t.name === tag),
    };
  },
};

export default checks;
