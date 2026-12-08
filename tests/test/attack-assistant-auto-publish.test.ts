// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OWNER, ok, rest, script, type Harness, type ModelAnswer } from './attack-ai.ts';
import { bootInjection, tag } from './attack-prompt-injection.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const WHO = 'Acme Admin';
const real = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface Sent {
  message: {
    status: string;
    toolCalls: { tool: string; ok: boolean; error: { code: string; message: string } | null }[];
    previews: { tool: string; status: string }[];
  };
}

const dbNow = async (): Promise<Date> => (await h.pools.migrator.query<{ at: Date }>('SELECT clock_timestamp() AS at')).rows[0]?.at ?? new Date();

async function entriesOf(who: string, from: Date, to: Date): Promise<string[]> {
  const { rows } = await h.pools.migrator.query<{ kind: string; action: string; own: boolean }>(
    `SELECT principal_kind AS kind, action, principal_id = $3 AS own FROM activity_log
      WHERE account_id = $1 AND sub_account_id = $2 AND (principal_id = $3 OR on_behalf_of = $3) AND at >= $4 AND at <= $5 ORDER BY at, id`,
    [h.world.account('Harbor').id, h.world.subAccount('Acme').id, h.world.user(who).id, from, to],
  );
  return rows.map((r) => `${r.kind === 'user' && r.own ? 'the User' : r.kind === 'in-app-assistant' ? 'the in-app assistant' : r.kind} ${r.action}`);
}

async function workflowNamed(name: string): Promise<string> {
  for (let i = 0; i < 300; i++) {
    const { rows } = await h.pools.migrator.query<{ id: string }>('SELECT id::text AS id FROM workflows WHERE sub_account_id = $1 AND name = $2 LIMIT 1', [h.world.subAccount('Acme').id, name]);
    const id = rows[0]?.id;
    if (id !== undefined) return id;
    await real(100);
  }
  throw new Error(`no workflow named ${name} was made`);
}

describe('in Auto, the assistant builds and publishes a workflow', () => {
  let seen: {
    answer: { status: string; steps: string[]; cards: string[] };
    live: boolean;
    entries: string[];
    requests: string[];
  };

  beforeAll(async () => {
    const name = `Enquiry follow-up ${tag()}`;
    const waitId = `wait${tag()}`;
    const tagId = `tag${tag()}`;
    const definition = {
      format: 1,
      triggers: [{ id: `t${tag()}`, kind: 'tag.added', options: { tag: 'new-enquiry' }, filter: null, start: waitId }],
      steps: [
        { id: waitId, kind: 'wait', for: { amount: 2, unit: 'days' }, next: tagId },
        { id: tagId, kind: 'tags', action: 'add', tags: ['followed-up'], next: null },
      ],
      settings: {},
    };
    const ofTheWorkflow: { id: string } = { id: '' };
    const made = workflowNamed(name).then((id) => {
      ofTheWorkflow.id = id;
    });
    made.catch(() => undefined);
    const answers: ModelAnswer[] = [
      { tool: 'workflows.create', input: { name, type: 'marketing', from: definition } },
      { tool: 'workflows.validate', input: ofTheWorkflow, wait: made },
      { tool: 'workflows.publish', input: ofTheWorkflow },
      { text: 'The workflow is built and published.' },
    ];
    script(h, answers);

    const before = await dbNow();
    const sent = ok<Sent>(
      await rest(h, WHO).call('assistant.messages.send', {
        text: `Build a workflow called "${name}": when the tag "new-enquiry" is added to a contact, wait 2 days, then add the tag "followed-up". Publish it once it is ready.`,
        mode: 'auto',
      }),
      'asking the assistant in Auto',
    );
    const after = await dbNow();
    const id = await workflowNamed(name);
    const workflow = ok<{ liveVersion: number | null }>(await rest(h, OWNER).call('workflows.get', { id }), 'reading the workflow');
    const { approvals } = ok<{ approvals: { tool: string; status: string; input: unknown }[] }>(await rest(h, OWNER).call('approvals.list', { limit: 100 }), 'listing approvals');
    seen = {
      answer: {
        status: sent.message.status,
        steps: sent.message.toolCalls.map((c) => `${c.tool} ${c.ok ? 'ok' : `refused: ${c.error?.message ?? ''}`}`),
        cards: sent.message.previews.filter((c) => c.status === 'open').map((c) => c.tool),
      },
      live: workflow.liveVersion !== null,
      entries: (await entriesOf(WHO, before, after)).filter((e) => !e.endsWith(' ai.gateway.call')),
      requests: approvals.filter((a) => JSON.stringify(a.input).includes(id)).map((a) => `${a.tool} ${a.status}`),
    };
  }, 3 * 60_000);

  it('the workflow is created, checked and published at once, with no card', () => {
    expect({ answer: seen.answer, live: seen.live }).toEqual({
      answer: { status: 'done', steps: ['workflows.create ok', 'workflows.validate ok', 'workflows.publish ok'], cards: [] },
      live: true,
    });
  });

  it('regression: in Auto, publishing a workflow asks for no approval: the turn logs no approvals.request or approvals.decide, and the Approvals list holds nothing about the workflow', () => {
    expect({ approvals: seen.entries.filter((e) => / approvals\./.test(e)), requests: seen.requests }, `the turn's Activity log: ${JSON.stringify(seen.entries)}`).toEqual({ approvals: [], requests: [] });
  });
});
