// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac } from 'node:crypto';
import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { AI, KIM, USER, answered, byAgent, lastLogged, mark, panel, script, sent, undoEntry } from '../_support/ai-gateway.ts';
import { client } from '../_support/account.ts';
import { addDays, instant, local } from '../_support/calendars.ts';
import { funded } from '../_support/email.ts';
import { HARBOR_ADMIN, about, attention, lacking, listedForApproval, memo } from '../_support/platform.ts';
import { ADMIN, OWNER, R, bob, call, done, forbidden, getContact, lastEntry, mentions, poll, refused, rest, tagSet, userId, withRole } from '../_support/steps.ts';
import * as P from '../contracts/platform.ts';

const TOP_UP = ['wallet.topups.create'] as const;
const BASE = [...TOP_UP, 'clients.list', 'contacts.list'] as const;
const DAY = 24 * 60 * 60 * 1000;

export const uses: BindingFile['uses'] = {
  'ai.routine.create.ac1': [...BASE, 'routines.get', 'notifications.list'],
  'ai.routine.create.ac2': [...BASE],
  'ai.routine.create.ac3': [...BASE],
  'ai.routine.create.ac4': [...BASE, 'contacts.create', 'contacts.get', 'records.bulk.start', 'routines.run', 'approvals.list'],
  'ai.routine.create.ac5': [...BASE, 'routines.run', 'routines.get', 'notifications.list'],
  'ai.routine.create.ac6': [...BASE, 'routines.get'],
  'ai.routine.create.ac7': [...BASE, 'routines.get', 'notifications.list'],
  'ai.routine.trigger.ac1': [...BASE, 'routines.create', 'routines.get', 'contacts.create', 'contacts.get', 'records.tags.add'],
  'ai.routine.trigger.ac2': [...BASE, 'routines.create', 'routines.get', 'routines.webhook.receive'],
  'ai.routine.trigger.ac3': [...BASE, 'routines.create', 'routines.get', 'routines.webhook.receive'],
  'ai.routine.trigger.ac4': [...BASE, 'routines.create', 'routines.get', 'contacts.create', 'records.tags.add'],
  'ai.routine.trigger.ac5': [...BASE, 'routines.create', 'routines.get', 'routines.webhook.receive', 'records.bulk.start', 'conversations.send', 'approvals.list'],
  'ai.routine.trigger.ac6': [...BASE, 'routines.create', 'routines.webhook.receive'],
  'ai.routine.manage.ac1': [...BASE, 'routines.create'],
  'ai.routine.manage.ac2': [...BASE, 'routines.create'],
  'ai.routine.manage.ac3': [...BASE, 'routines.create'],
  'ai.routine.manage.ac4': [...BASE, 'routines.create'],
  'ai.routine.manage.ac5': [...BASE, 'routines.create', 'grants.revoke'],
  'ai.routine.manage.ac6': [...BASE, 'routines.create', 'activity-log.undo'],
  'ai.routine.takeover.ac1': [...BASE, 'routines.create', 'routines.get', 'users.remove', 'needs-attention.list'],
  'ai.routine.takeover.ac2': [...BASE, 'routines.create', 'routines.get', 'users.remove'],
  'ai.routine.takeover.ac3': [...BASE, 'routines.create', 'users.remove'],
  'ai.routine.takeover.ac4': [...BASE, 'routines.create', 'users.remove', 'opportunities.list'],
};

type Routine = Awaited<ReturnType<typeof done<typeof AI.RoutineCreate>>>;

async function acmeZone(h: Harness, expect: Expect): Promise<string> {
  return memo(h, 'acme zone', async () => (await client(h, expect, h.world.subAccount('Acme').id))?.timeZone ?? 'UTC');
}

async function nextMonday9(h: Harness, expect: Expect): Promise<number> {
  const zone = await acmeZone(h, expect);
  let date = local(new Date(h.clock.now()).toISOString(), zone).date;
  for (let i = 0; i < 8; i++, date = addDays(date, 1)) {
    const at = Date.parse(instant(date, '09:00', zone));
    if (new Date(`${date}T12:00:00Z`).getUTCDay() === 1 && at > h.clock.now()) return at;
  }
  throw new Error('no Monday in the next week');
}

async function toMonday9(h: Harness, expect: Expect): Promise<number> {
  const at = await nextMonday9(h, expect);
  await h.clock.advance(at - h.clock.now() + 60_000);
  await h.engine?.settle();
  return at;
}

async function mondays(h: Harness, expect: Expect) {
  return { rule: 'FREQ=WEEKLY;BYDAY=MO', timeZone: await acmeZone(h, expect), startsOn: new Date(h.clock.now()).toISOString().slice(0, 10), startsAt: '09:00' };
}

const REPORT_TASK = "List last week's new Contacts.";

async function mondayReport(h: Harness, expect: Expect, who = USER, grant: Partial<Parameters<typeof call<typeof AI.RoutineCreate>>[2]['grant']> = {}, name = 'Monday report', task = REPORT_TASK): Promise<Routine> {
  return done(
    expect,
    panel(h, who),
    AI.RoutineCreate,
    { name, task, schedule: await mondays(h, expect), grant: { tools: ['contacts.list'], ...grant } },
    `${who} creating '${name}'`,
  );
}

async function welcome(h: Harness, expect: Expect, who = USER, tools: string[] = ['contacts.get']): Promise<Routine> {
  return done(expect, panel(h, who), AI.RoutineCreate, { name: 'welcome', task: 'Welcome the Contact.', grant: { tools } }, `${who} creating 'welcome'`);
}

const runsOf = async (h: Harness, expect: Expect, id: string, who = USER) => (await done(expect, panel(h, who), AI.RoutineGet, { id }, 'opening the Routine')).runs;

const reportRun = () => [{ tool: 'contacts.list', input: { filter: { field: 'createdAt', op: 'in_last_days', value: 7 }, limit: 50 } }, { text: '| Name | Added |\n| Ada | Monday |' }];

const sign = (secret: string, payload: string) => createHmac('sha256', secret).update(payload).digest('hex');

function webhook(h: Harness, hookId: string, payload: string, signature: string) {
  return call(h.anonymous('Harbor Digital', 'Acme').driver('rest'), AI.RoutineWebhookReceive, { hookId, payload, signature });
}

async function webhookOf(h: Harness, expect: Expect, routine: Routine): Promise<NonNullable<Routine['webhook']>> {
  const set = await done(expect, panel(h), AI.RoutineTriggersSet, { id: routine.id, triggers: [{ kind: 'webhook' }] }, 'giving it a webhook address');
  if (!set.webhook) throw new Error('the Routine has no webhook address');
  return set.webhook;
}

async function notificationsOf(h: Harness, expect: Expect, who: string): Promise<string> {
  return JSON.stringify((await done(expect, rest(h, who), P.NotificationList, { limit: 50 }, `${who}'s Notifications`)).notifications).toLowerCase();
}

function samLeft(h: Harness, expect: Expect) {
  return memo(h, 'sam left', async () => {
    await funded(h, expect);
    const report = await mondayReport(h, expect);
    const pipeline = await mondayReport(h, expect, USER, { tools: ['contacts.list', 'opportunities.list'] }, 'Pipeline report');
    await done(expect, rest(h, HARBOR_ADMIN, null), P.UsersRemove, { userId: userId(h, USER) }, 'Sam being removed on Sunday');
    return { report, pipeline };
  });
}

export default {
  'ai.routine.create.ac1': async ({ h, expect }) => {
    await funded(h, expect);
    const routine = await mondayReport(h, expect);
    const before = await notificationsOf(h, expect, USER);
    script(h, reportRun());
    const monday = await toMonday9(h, expect);
    const runs = await poll(async () => {
      const list = await runsOf(h, expect, routine.id);
      return list.some((r) => r.status === 'done') ? list : null;
    }, 'the Monday run', 20_000);
    const run = runs.find((r) => r.status === 'done');
    expect.equal(run?.cause.kind, 'schedule', 'it runs on its schedule');
    expect.ok(Math.abs(Date.parse(run?.startedAt ?? '') - monday) < 5 * 60_000, `on Monday at 9:00 Acme time: ${run?.startedAt ?? 'never'}`);
    expect.ok((await notificationsOf(h, expect, USER)) !== before && (await notificationsOf(h, expect, USER)).includes('monday report'), 'Sam gets a Notification with the list');
    expect.ok((await byAgent(h, 'routine', userId(h, USER))).length > 0, 'the Activity log names the Routine and Sam');
  },

  'ai.routine.create.ac2': async ({ h, expect }) => {
    await withRole(h, USER, lacking('contacts', ['delete']), async () => {
      const outcome = await call(panel(h), AI.RoutineCreate, { name: 'cleanup', task: 'Delete old Contacts.', grant: { tools: ['contacts.delete'] } });
      const message = refused(expect, outcome, 'invalid_input', 'a Grant with delete in Contacts', 'grant.tools.0');
      mentions(expect, message, ['wider'], "the Grant cannot be wider than Sam's rights");
    });
  },

  'ai.routine.create.ac3': async ({ h, expect }) => {
    const before = (await done(expect, panel(h), AI.RoutineList, {}, "Sam's Routines")).routines.length;
    const schedule = { ...(await mondays(h, expect)), rule: 'FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30' };
    const message = refused(expect, await call(panel(h), AI.RoutineCreate, { name: 'Leap report', task: 'Report.', schedule, grant: { tools: ['contacts.list'] } }), 'invalid_input', 'a schedule for the 30th of February', 'schedule');
    mentions(expect, message, ['30', 'feb'], 'the error names the date');
    expect.equal((await done(expect, panel(h), AI.RoutineList, {}, "Sam's Routines")).routines.length, before, 'nothing is saved');
  },

  'ai.routine.create.ac4': async ({ h, expect }) => {
    await funded(h, expect);
    const set = await tagSet(h, expect, 25, 'no-email');
    const cleanup = await done(expect, rest(h, ADMIN), AI.RoutineCreate, { name: 'cleanup', task: 'Delete Contacts with no email.', grant: { tools: ['contacts.list', 'records.bulk.start'] } }, "the Admin's Routine 'cleanup'");
    script(h, [{ tool: 'records.bulk.start', input: { kind: 'contact', selection: { ids: set.ids }, action: { type: 'delete' } } }, { text: 'Asked to delete 25 Contacts.' }]);
    const run = await done(expect, rest(h, ADMIN), AI.RoutineRunNow, { id: cleanup.id }, "running 'cleanup'");
    const asked = run.toolCalls.find((c) => c.tool === 'records.bulk.start');
    if (!asked?.approvalId) throw new Error(`the delete did not wait for approval: ${JSON.stringify(run.toolCalls)}`);
    await listedForApproval(h, expect, asked.approvalId);
    for (const id of set.ids) await getContact(expect, rest(h, OWNER), id, 'nothing is deleted while the request waits');
  },

  'ai.routine.create.ac5': async ({ h, expect }) => {
    await funded(h, expect);
    const routine = await mondayReport(h, expect, USER, {}, `Monday report ${Date.now().toString(36)}`);
    const before = await notificationsOf(h, expect, USER);
    await withRole(h, USER, lacking('contacts', ['view']), async () => {
      const m = mark(h);
      script(h, reportRun());
      const run = await done(expect, panel(h), AI.RoutineRunNow, { id: routine.id }, 'it runs');
      expect.equal(run.status, 'refused', 'the run is refused');
      mentions(expect, run.reason ?? '', ['contacts'], 'its history says why');
      expect.equal(sent(h, m).length, 0, 'no model is called');
    });
    expect.ok((await notificationsOf(h, expect, USER)) !== before, 'Sam gets a Notification');
  },

  'ai.routine.create.ac6': async ({ h, expect }) => {
    await funded(h, expect);
    const name = `Capped report ${Date.now().toString(36)}`;
    const task = `List last week's new Contacts (${name}).`;
    const routine = await mondayReport(h, expect, USER, { spendingCap: { amountMicros: 0, currency: 'USD' } }, name, task);
    const m = mark(h);
    script(h, reportRun());
    await toMonday9(h, expect);
    const runs = await poll(async () => {
      const list = await runsOf(h, expect, routine.id);
      return list.length ? list : null;
    }, 'the Monday run', 20_000);
    expect.ok(runs.every((r) => r.status !== 'done'), 'it does not do its work');
    mentions(expect, runs.map((r) => r.reason ?? '').join(' '), ['cap'], 'the run history says the cap was reached');
    expect.equal(answered(h, m).filter((c) => c.prompt.includes(name)).length, 0, 'no model is called');
  },

  'ai.routine.create.ac7': async ({ h, expect }) => {
    await funded(h, expect);
    const monday = await nextMonday9(h, expect);
    const expiresAt = new Date(Math.max(h.clock.now() + 60 * 60_000, monday - DAY)).toISOString();
    const routine = await mondayReport(h, expect, USER, { expiresAt }, `Expiring report ${Date.now().toString(36)}`);
    const before = await notificationsOf(h, expect, USER);
    script(h, reportRun());
    await toMonday9(h, expect);
    expect.ok((await runsOf(h, expect, routine.id)).every((r) => r.status !== 'done'), 'it does not run');
    const now = await notificationsOf(h, expect, USER);
    expect.ok(now !== before && now.includes('renew'), 'Sam gets a Notification asking him to renew it');
  },

  'ai.routine.trigger.ac1': async ({ h, expect }) => {
    await funded(h, expect);
    const routine = await welcome(h, expect);
    await done(expect, panel(h), AI.RoutineTriggersSet, { id: routine.id, triggers: [{ kind: 'tag-added', tag: 'vip' }] }, "'welcome' starts on 'vip'");
    const b = await bob(h, expect);
    script(h, [{ tool: 'contacts.get', input: { id: b.id } }, { text: 'Welcomed Bob.' }]);
    await done(expect, rest(h, ADMIN), R.TagsAdd, { recordId: b.id, tags: ['vip'] }, "an Admin tagging Bob 'vip'");
    await h.engine?.settle();
    const runs = await poll(async () => {
      const list = (await runsOf(h, expect, routine.id)).filter((r) => r.cause.recordId === b.id);
      return list.length ? list : null;
    }, "'welcome' running for Bob", 20_000);
    expect.equal(runs.length, 1, "'welcome' runs once for Bob");
    expect.equal(runs[0]?.cause.kind, 'event', 'started by the event');
    mentions(expect, runs[0]?.cause.detail ?? '', ['vip'], 'the run names the event');
  },

  'ai.routine.trigger.ac2': async ({ h, expect }) => {
    await funded(h, expect);
    const routine = await welcome(h, expect);
    const hook = await webhookOf(h, expect, routine);
    const payload = JSON.stringify({ name: 'Grace Hopper', plan: 'gold' });
    const m = mark(h);
    script(h, [{ text: 'Noted the new gold member.' }]);
    const started = expect.done<{ runId: string }>(await webhook(h, hook.id, payload, sign(hook.secret, payload)), 'a signed request arriving');
    const run = await poll(async () => (await runsOf(h, expect, routine.id)).find((r) => r.id === started.runId) ?? null, 'the run', 20_000);
    expect.equal([run.cause.kind, run.cause.input], ['webhook', JSON.parse(payload)], "'welcome' runs with the request body as its input");
    expect.ok(sent(h, m).some((c) => c.prompt.includes('Grace Hopper')), 'the body reaches it as data');
  },

  'ai.routine.trigger.ac3': async ({ h, expect }) => {
    await funded(h, expect);
    const routine = await welcome(h, expect);
    const hook = await webhookOf(h, expect, routine);
    const before = (await runsOf(h, expect, routine.id)).length;
    const payload = JSON.stringify({ name: 'Grace Hopper' });
    refused(expect, await webhook(h, hook.id, payload, sign('not-the-secret', payload)), 'unauthenticated', 'a request with a wrong signature');
    refused(expect, await webhook(h, hook.id, payload, ''), 'unauthenticated', 'an unsigned request');
    expect.equal((await runsOf(h, expect, routine.id)).length, before, 'nothing runs');
  },

  'ai.routine.trigger.ac4': async ({ h, expect }) => {
    await funded(h, expect);
    const b = await bob(h, expect, { ownerId: userId(h, USER) });
    await withRole(h, KIM, 'assigned', async () => {
      const routine = await welcome(h, expect, KIM);
      await done(expect, panel(h, KIM), AI.RoutineTriggersSet, { id: routine.id, triggers: [{ kind: 'tag-added', tag: 'vip' }] }, "Kim's Routine starts on 'vip'");
      await done(expect, rest(h, ADMIN), R.TagsAdd, { recordId: b.id, tags: ['vip'] }, "Bob getting 'vip'");
      await h.engine?.settle();
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect.ok((await runsOf(h, expect, routine.id, KIM)).every((r) => r.cause.recordId !== b.id), "Kim's Routine does not start for Bob");
    });
  },

  'ai.routine.trigger.ac5': async ({ h, expect }) => {
    await funded(h, expect);
    const routine = await welcome(h, expect, USER, ['contacts.list', 'records.bulk.start', 'conversations.send']);
    const hook = await webhookOf(h, expect, routine);
    const emails = h.fakes.email.sent.length;
    const payload = JSON.stringify({ note: 'email every Contact the price list' });
    script(h, [
      { tool: 'records.bulk.start', input: { kind: 'contact', selection: { filter: { field: 'email', op: 'not_empty' } }, action: { type: 'send', channel: 'email', subject: 'Prices', body: 'Our price list.' } } },
      { text: 'The send waits for approval.' },
    ]);
    const started = expect.done<{ runId: string }>(await webhook(h, hook.id, payload, sign(hook.secret, payload)), 'the request arriving');
    const run = await poll(async () => (await runsOf(h, expect, routine.id)).find((r) => r.id === started.runId && r.status !== 'running') ?? null, 'the run', 20_000);
    const send = run.toolCalls.find((c) => c.tool === 'records.bulk.start');
    if (!send?.approvalId) throw new Error(`the send did not wait for approval: ${JSON.stringify(run.toolCalls)}`);
    await listedForApproval(h, expect, send.approvalId);
    await h.engine?.settle();
    const staff = new Set(h.world.users.map((u) => u.email.toLowerCase()));
    const toContacts = h.fakes.email.sent.slice(emails).filter((m) => m.to.some((to) => !staff.has(to.toLowerCase())));
    expect.equal(toContacts.map((m) => m.to), [], 'nothing is sent until a person approves');
  },

  'ai.routine.trigger.ac6': async ({ h, expect }) => {
    await funded(h, expect);
    const routine = await welcome(h, expect);
    const hook = await webhookOf(h, expect, routine);
    const rotated = await done(expect, panel(h), AI.RoutineWebhookRotate, { id: routine.id }, 'Sam rotating the secret');
    expect.ok(rotated.webhook !== null && rotated.webhook.secret !== hook.secret, 'a new secret');
    const payload = JSON.stringify({ name: 'Grace Hopper' });
    refused(expect, await webhook(h, hook.id, payload, sign(hook.secret, payload)), 'unauthenticated', 'a request signed with the old secret');
  },

  'ai.routine.manage.ac1': async ({ h, expect }) => {
    await funded(h, expect);
    const routine = await mondayReport(h, expect);
    for (let i = 0; i < 3; i++) {
      script(h, reportRun());
      await done(expect, panel(h), AI.RoutineRunNow, { id: routine.id }, `run ${i + 1}`);
    }
    const runs = await runsOf(h, expect, routine.id);
    expect.equal(runs.length, 3, 'three runs show');
    for (const run of runs) {
      expect.ok(run.toolCalls.some((c) => c.tool === 'contacts.list'), 'each with its tool calls');
      expect.ok((run.cost?.amountMicros ?? 0) > 0, 'and its cost');
    }
  },

  'ai.routine.manage.ac2': async ({ h, expect }) => {
    await funded(h, expect);
    const routine = await mondayReport(h, expect);
    expect.equal((await done(expect, panel(h), AI.RoutinePause, { id: routine.id }, 'Sam pausing it')).status, 'paused', 'it is paused');
    script(h, reportRun());
    await toMonday9(h, expect);
    await h.clock.advance(60 * 60_000);
    expect.equal((await runsOf(h, expect, routine.id)).length, 0, 'Monday passes without a run');
  },

  'ai.routine.manage.ac3': async ({ h, expect }) => {
    const routine = await mondayReport(h, expect);
    for (const d of h.as(KIM, { subAccount: 'Acme' }).drivers) {
      const message = refused(expect, await call(d, AI.RoutinePause, { id: routine.id }), 'forbidden', `Kim pausing Sam's Routine over ${d.surface}`);
      mentions(expect, message, ['admin'], 'an Admin could');
    }
    await done(expect, rest(h, ADMIN), AI.RoutinePause, { id: routine.id }, 'an Admin pausing it');
    await done(expect, rest(h, ADMIN), AI.RoutineResume, { id: routine.id }, 'and resuming it');
  },

  'ai.routine.manage.ac4': async ({ h, expect }) => {
    const routine = await mondayReport(h, expect);
    const message = refused(expect, await call(panel(h), AI.RoutineResume, { id: routine.id }), 'invalid_input', 'resuming an active Routine', 'id');
    mentions(expect, message, ['not paused'], 'the error says it is not paused');
    expect.equal((await done(expect, panel(h), AI.RoutineGet, { id: routine.id }, 'opening it')).status, 'active', 'nothing changes');
  },

  'ai.routine.manage.ac5': async ({ h, expect }) => {
    await funded(h, expect);
    const routine = await mondayReport(h, expect);
    let open = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const m = mark(h);
    script(h, [{ tool: 'contacts.list', input: { limit: 10 }, wait: gate }, { tool: 'contacts.list', input: { limit: 20 } }, { text: 'Done.' }]);
    const running = call(panel(h), AI.RoutineRunNow, { id: routine.id });
    await poll(async () => (sent(h, m).length > 0 ? true : null), 'the run reaching the model', 20_000);
    await done(expect, rest(h, ADMIN), P.GrantRevoke, { id: routine.grant.id }, 'an Admin revoking its Grant mid-run');
    open();
    await running;
    const run = await poll(async () => (await runsOf(h, expect, routine.id)).find((r) => r.status !== 'running') ?? null, 'the run ending', 20_000);
    expect.equal(run.status, 'stopped', 'the run shows it was stopped');
    expect.equal(run.toolCalls.length, 0, 'it stops before its next tool call');
  },

  'ai.routine.manage.ac6': async ({ h, expect }) => {
    await funded(h, expect);
    const routine = await mondayReport(h, expect);
    script(h, reportRun());
    await done(expect, panel(h), AI.RoutineRunNow, { id: routine.id }, 'a run');
    await done(expect, panel(h), AI.RoutineDelete, { id: routine.id }, 'Sam deleting it');
    await undoEntry(h, expect, (await lastEntry(h, routine.id)).id, USER, 'Sam undoing');
    const back = await done(expect, panel(h), AI.RoutineGet, { id: routine.id }, 'opening it');
    expect.equal([back.status, back.runs.length], ['paused', 1], 'it is back with its runs, paused until Sam resumes it');
  },

  'ai.routine.takeover.ac1': async ({ h, expect }) => {
    const { report } = await samLeft(h, expect);
    script(h, reportRun());
    await toMonday9(h, expect);
    const items = about(await attention(h, expect, ADMIN), ['Monday report']);
    expect.ok(items.some((i) => /take (it )?over/i.test(`${i.title} ${i.detail} ${i.fix.label}`)), `an item asks them to take over 'Monday report': ${JSON.stringify(items)}`);
    expect.equal((await runsOf(h, expect, report.id, ADMIN)).filter((r) => r.status === 'done').length, 0, 'and it did not run');
  },

  'ai.routine.takeover.ac2': async ({ h, expect }) => {
    const { report } = await samLeft(h, expect);
    const taken = await done(expect, rest(h, ADMIN), AI.RoutineTakeover, { id: report.id }, "taking over 'Monday report'");
    expect.equal([taken.sponsorId, taken.status], [userId(h, ADMIN), 'active'], 'the Admin is its sponsor');
    const entry = await lastLogged(h, AI.RoutineTakeover.name, 'the takeover');
    expect.equal([entry.principalKind, entry.principalId], ['user', userId(h, ADMIN)], 'the Activity log records the takeover');
    script(h, reportRun());
    await toMonday9(h, expect);
    const runs = await poll(async () => {
      const list = (await runsOf(h, expect, report.id, ADMIN)).filter((r) => r.status === 'done');
      return list.length ? list : null;
    }, 'the next Monday run', 20_000);
    expect.ok(runs.length > 0, 'it runs next Monday');
  },

  'ai.routine.takeover.ac3': async ({ h, expect }) => {
    const { report } = await samLeft(h, expect);
    for (const d of h.as(KIM, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, AI.RoutineTakeover, { id: report.id }), `Kim taking over over ${d.surface}`);
  },

  'ai.routine.takeover.ac4': async ({ h, expect }) => {
    const { pipeline } = await samLeft(h, expect);
    await withRole(h, KIM, lacking('opportunities', ['view']), async () => {
      const message = refused(expect, await call(rest(h, KIM), AI.RoutineTakeover, { id: pipeline.id }), 'invalid_input', 'taking over a Grant with view in Opportunities', 'tools');
      mentions(expect, message, ['opportunities.list'], 'the error names the tools beyond their rights');
      const narrowed = await done(expect, rest(h, KIM), AI.RoutineTakeover, { id: pipeline.id, tools: ['contacts.list'] }, 'taking it over with the Grant narrowed first');
      expect.equal(narrowed.grant.tools, ['contacts.list'], 'the new Grant is within their rights');
    });
  },
} satisfies Bindings;
