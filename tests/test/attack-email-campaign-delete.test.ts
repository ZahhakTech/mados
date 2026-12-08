// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { defineTool, type AnyTool } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';
import * as z from 'zod';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, defaultTools, type Harness, type Outcome } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { rest } from './attack-records.ts';

const DELETE = 'email-campaigns.delete';
const WENT_OUT = 'email-logs.went-out';
const PROBE = 'e2e-probe.went-out';
const BULK_CANCEL = 'email.bulk.cancel';
const CANCEL_PROBE = 'e2e-probe.bulk-cancel';
const ADMIN = 'Acme Admin';
const SLOW = 6 * 60_000;

let wentOutDown = false;

function wrapped(tool: AnyTool): AnyTool {
  if (tool.name !== WENT_OUT) return tool;
  const inner = tool.handler.bind(tool);
  const handler: AnyTool['handler'] = async (input, context) => {
    if (wentOutDown) throw new Error('e2e: the went-out read is down on purpose');
    return inner(input, context);
  };
  (tool as { handler: AnyTool['handler'] }).handler = handler;
  return tool;
}

const probe = defineTool({
  scope: 'sub-account',
  caps: {},
  spends: false,
  principals: ['user', 'connected-assistant'],
  sensitive: false,
  consent: false,
  exposure: 'all',
  copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
  name: PROBE,
  title: 'Ask whether any email of bulk sends went out',
  description: "Use this to ask Email's went-out read from outside a Campaign's delete (the harness's own probe).",
  input: z.object({ bulkJobIds: z.array(z.string()).min(1).max(50) }),
  output: z.object({ answer: z.string() }),
  tables: [],
  actionClass: 'read',
  undo: { none: 'Reads change nothing.' },
  permission: { module: 'email', action: 'view' },
  examples: [{ bulkJobIds: ['00000000-0000-7000-8000-000000000000'] }],
  handler: async (input, context) => {
    const asked = await context.tools.call(WENT_OUT, { bulkJobIds: input.bulkJobIds });
    return { answer: asked.ok ? `answered ${JSON.stringify(asked.data)}` : `${asked.error.code}: ${asked.error.message}` };
  },
}) as unknown as AnyTool;

const cancelProbe = defineTool({
  scope: 'sub-account',
  caps: {},
  spends: false,
  principals: ['user', 'connected-assistant'],
  sensitive: false,
  consent: false,
  exposure: 'all',
  copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
  name: CANCEL_PROBE,
  title: "Cancel bulk sends' emails not yet gone",
  description: "Use this to ask Email's bulk cancel from outside a Campaign's cancel (the harness's own probe).",
  input: z.object({ bulkJobIds: z.array(z.string()).min(1).max(50) }),
  output: z.object({ answer: z.string() }),
  tables: ['email_messages'],
  actionClass: 'irreversible',
  undo: { none: 'The probe only asks.' },
  permission: { module: 'email', action: 'send' },
  examples: [{ bulkJobIds: ['00000000-0000-7000-8000-000000000000'] }],
  handler: async (input, context) => {
    const asked = await context.tools.call(BULK_CANCEL, { bulkJobIds: input.bulkJobIds });
    context.activity.keep();
    return { answer: asked.ok ? `answered ${JSON.stringify(asked.data)}` : `${asked.error.code}: ${asked.error.message}` };
  },
}) as unknown as AnyTool;

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true, tools: (deps) => [...defaultTools(deps).map(wrapped), probe, cancelProbe] });
  h.currentStep = 'attack-email-campaign-delete';
  if (h.registry.get(DELETE)) await check('the sender is ready');
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const check = <T = void>(name: string) => attackCheck<T>('email-campaign-delete.ts', name, { h, expect: acceptanceExpect });

function needs(ctx: TestContext, ...tools: string[]): void {
  const missing = tools.filter((tool) => !h.registry.get(tool));
  if (missing.length) ctx.skip(`not built yet: ${missing.join(', ')}`);
}

const said = (o: Outcome) => (o.ok ? `ok ${JSON.stringify(o.data).slice(0, 200)}` : `${o.error.code}: ${o.error.message}`);
const SENDS = ['email-campaigns.create', 'email-campaigns.schedule', 'email-campaigns.cancel', 'email-campaigns.list', 'campaigns.list', 'activity-log.undo'];

describe('email-campaigns.delete, as specified', () => {
  it('its description says the rule: a Campaign cancelled or failed before any email went is deleted, one from which any went is refused', (ctx) => {
    needs(ctx, DELETE);
    const words = h.registry.get(DELETE)?.description ?? '';
    expect({
      saysCancelledBefore: /cancelled or failed before any email went/.test(words),
      saysPartway: /any email went out, even one cancelled or failed partway, is refused/.test(words),
      noBlanketRefusal: !/(sent|paused), failed or cancelled is refused/.test(words),
    }, words).toEqual({ saysCancelledBefore: true, saysPartway: true, noBlanketRefusal: true });
  });

  it('"Spring check-up reminder", a draft, deletes over REST, the CLI and MCP: off the list, its folder and the calendar, and back by Undo or its entry in the Activity log', async (ctx) => {
    needs(ctx, DELETE, ...SENDS, 'email-campaigns.folders.create', 'email-campaigns.move', 'campaigns.reschedule', 'activity-log.list');
    await check('a draft deletes over REST, the CLI and MCP, leaving the list, its folder and the calendar, and Undo or the Activity log brings it back');
  }, SLOW);

  it('scheduled, sending and paused are refused saying to cancel it; sent and cancelled after an email went saying to file it in a folder; each refusal changes nothing', async (ctx) => {
    needs(ctx, DELETE, ...SENDS, 'email-campaigns.pause');
    await check('a Campaign scheduled, sending or paused is refused saying to cancel it, one any email of which went saying to file it, and nothing changes');
  }, SLOW);

  it('cancelled before any email went: deleted, and Undo brings it back cancelled', async (ctx) => {
    needs(ctx, DELETE, ...SENDS);
    await check('a Campaign cancelled before any email went deletes, and Undo brings it back cancelled');
  }, SLOW);

  it('a draft with an approval asked (an email Campaign is never left waiting for approval): deleted, its request no longer opens, and Undo brings both back', async (ctx) => {
    needs(ctx, DELETE, ...SENDS, 'campaigns.approval.request', 'campaigns.approval.decide');
    await check('a draft with an approval asked deletes, its request no longer opens, and Undo brings both back');
  }, SLOW);

  it('the delete right is required; Email view is not; Kim on "assigned to me only" is still refused one whose emails went to Contacts she cannot see', async (ctx) => {
    needs(ctx, DELETE, ...SENDS);
    await check('the delete right is required, Email view is not, and a Role that sees few Contacts never reads "none went"');
  }, SLOW);

  it('regression: a Campaign whose every email Email holds for a later day is set to go: the delete refuses it saying to cancel it, changing nothing', async (ctx) => {
    needs(ctx, DELETE, ...SENDS, 'email-domains.warm-up.set');
    await check('a Campaign whose emails Email holds for a later day is set to go: refused saying to cancel it');
  }, SLOW);

  it('regression: a Campaign whose emails are held for a later day is refused, then cancelled: its emails are recorded not sent, count against nothing, none reaches the provider 17 days on, and it then deletes', async (ctx) => {
    needs(ctx, DELETE, ...SENDS, 'email-domains.warm-up.set', 'email-health.get', 'email-campaigns.results.get');
    await check('cancelling a Campaign whose emails Email holds for a later day stops them, and it can then be deleted');
  }, SLOW);

  it("a Campaign held for a later day on a domain with delivered and bounced history, cancelled: the Campaigns' statistics, both Campaigns' results and the domain's health read the same straight after and 17 days on (health as a domain with the same history and nothing held), and none of its emails reaches the provider", async (ctx) => {
    needs(ctx, ...SENDS, 'email-domains.warm-up.set', 'email-health.get', 'email-campaigns.results.get', 'email-campaigns.statistics.get');
    await check('cancelling a Campaign held for a later day on a domain with history leaves its statistics, results and health as they were');
  }, 2 * SLOW);

  it('driven: an email the dispatcher already took when its Campaign is cancelled goes once and stays sent; one the cancel stopped never leaves', async (ctx) => {
    needs(ctx, DELETE, ...SENDS, 'email-domains.warm-up.set');
    await check('an email the dispatcher already took when its Campaign is cancelled goes once and stays sent');
  }, SLOW);
});

describe("Email's went-out read, reachable only inside the delete", () => {
  it('called directly over REST, the CLI and MCP, and nested in another read, it is refused and answers nothing', async (ctx) => {
    needs(ctx, DELETE, WENT_OUT, ...SENDS);
    const c = await check<{ id: string; jobs: string }>('a cancelled Campaign');
    const jobs = JSON.parse(c.jobs) as unknown;
    const bulkJobIds = Array.isArray(jobs) ? jobs.map(String) : [];
    expect(bulkJobIds.length, `the cancelled Campaign keeps its send (${c.jobs})`).toBeGreaterThan(0);
    const direct = {
      rest: await rest(h, ADMIN).call(WENT_OUT, { bulkJobIds }),
      cli: await h.as(ADMIN, { subAccount: 'Acme' }).driver('cli').call(WENT_OUT, { bulkJobIds }),
      mcp: await h.assistant(ADMIN, { subAccount: 'Acme' }).driver('mcp').call(WENT_OUT, { bulkJobIds }),
    };
    const nested = await rest(h, ADMIN).call(PROBE, { bulkJobIds });
    const nestedAnswer = nested.ok ? (nested.data as { answer: string }).answer : `probe refused ${said(nested)}`;
    expect(
      { rest: direct.rest.ok, cli: direct.cli.ok, mcp: direct.mcp.ok, nested: nestedAnswer.startsWith('answered') },
      JSON.stringify({ rest: said(direct.rest), cli: said(direct.cli), mcp: said(direct.mcp), nested: nestedAnswer }),
    ).toEqual({ rest: false, cli: false, mcp: false, nested: false });
  }, SLOW);

  it("email.bulk.cancel, nested only in email-campaigns.cancel: called directly over REST, the CLI and MCP, and nested in another tool, it is refused and cancels nothing", async (ctx) => {
    needs(ctx, DELETE, BULK_CANCEL, ...SENDS, 'email-domains.warm-up.set');
    const c = await check<{ id: string; jobId: string }>('a Campaign whose emails are held');
    const statuses = async () => (await h.pools.admin.query<{ status: string }>('SELECT status FROM email_messages WHERE bulk_job_id = $1 ORDER BY id', [c.jobId])).rows.map((r) => r.status);
    const before = await statuses();
    const input = { bulkJobIds: [c.jobId] };
    const direct = {
      rest: await rest(h, ADMIN).call(BULK_CANCEL, input),
      cli: await h.as(ADMIN, { subAccount: 'Acme' }).driver('cli').call(BULK_CANCEL, input),
      mcp: await h.assistant(ADMIN, { subAccount: 'Acme' }).driver('mcp').call(BULK_CANCEL, input),
    };
    const nested = await rest(h, ADMIN).call(CANCEL_PROBE, input);
    if (!nested.ok) throw new Error(`the probe itself was refused, so it shows nothing: ${said(nested)}`);
    const nestedAnswer = (nested.data as { answer: string }).answer;
    expect(
      { rest: direct.rest.ok, cli: direct.cli.ok, mcp: direct.mcp.ok, nested: nestedAnswer.startsWith('answered'), before, after: await statuses() },
      JSON.stringify({ rest: said(direct.rest), cli: said(direct.cli), mcp: said(direct.mcp), nested: nestedAnswer }),
    ).toEqual({ rest: false, cli: false, mcp: false, nested: false, before: ['held', 'held'], after: ['held', 'held'] });
  }, SLOW);

  it('a delete whose went-out read cannot run refuses, saying so, and changes nothing; once it runs again the same delete goes', async (ctx) => {
    needs(ctx, DELETE, WENT_OUT, ...SENDS);
    const c = await check<{ id: string }>('a cancelled Campaign');
    const before = (await h.pools.admin.query<{ r: unknown }>('SELECT to_jsonb(c) AS r FROM campaigns c WHERE id = $1', [c.id])).rows[0]?.r;
    let refused: Outcome;
    wentOutDown = true;
    try {
      refused = await rest(h, ADMIN).call(DELETE, { id: c.id });
    } finally {
      wentOutDown = false;
    }
    const after = (await h.pools.admin.query<{ r: unknown }>('SELECT to_jsonb(c) AS r FROM campaigns c WHERE id = $1', [c.id])).rows[0]?.r;
    const again = await rest(h, ADMIN).call(DELETE, { id: c.id });
    expect(
      { refused: refused.ok ? 'deleted' : [refused.error.code, /could not be read/.test(refused.error.message)], unchanged: JSON.stringify(after) === JSON.stringify(before), again: again.ok ? 'deleted' : said(again) },
      said(refused),
    ).toEqual({ refused: ['invalid_input', true], unchanged: true, again: 'deleted' });
  }, SLOW);
});

describe('the Campaign screen in the browser', () => {
  it('a draft deletes from its page with a dialog and the notice offers Undo; one scheduled, sent or paused says why it cannot be deleted; one cancelled partway shows the refusal in words naming no tool, one paused is told it is paused; the dialogs fit at 1440 and 390', async (ctx) => {
    needs(ctx, DELETE, ...SENDS, 'email-campaigns.pause', 'email-campaigns.folders.create', 'email-campaigns.move', 'campaigns.reschedule');
    await check('the Campaign screen deletes a draft with Undo, and says why for one going or sent');
  }, 2 * SLOW);
});
