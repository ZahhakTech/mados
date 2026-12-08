// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { ROLE_ACTIONS } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Driver, type Harness } from '../src/index.ts';
import { connectNumber, phone } from './attack-conversations.ts';
import { fund, marketingReady, recipient, unsubscribeToken } from './attack-email.ts';
import { OWNER, ok, rest } from './attack-records.ts';
import { key } from './attack-workflows.ts';

const ADMIN = 'Acme Admin';
const MINUTE = 60_000;
const LONG = 10 * MINUTE;
const TAG = newId().slice(-5).toLowerCase();

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  await fund(h);
  await marketingReady(h);
}, 10 * MINUTE);
afterAll(async () => {
  await h?.close();
});

const admin = (): Driver => rest(h, ADMIN);
const owner = (): Driver => rest(h, OWNER, 'Acme');
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const PATIENTS: readonly [string, string][] = [
  ['Rosa', 'Delgado'],
  ['Marcus', 'Bell'],
  ['Elena', 'Sokolova'],
  ['Priya', 'Natarajan'],
  ['Tom', 'Fischer'],
  ['Hannah', 'Okafor'],
];
let met = 0;

async function patient(withPhone = false): Promise<{ id: string; email: string; phone: string | null }> {
  const n = met++;
  const [firstName, lastName] = PATIENTS[n % PATIENTS.length] ?? ['Rosa', 'Delgado'];
  const email = `${firstName}.${lastName}.${TAG}${n}@baysidedental.example`.toLowerCase();
  const number = withPhone ? phone() : null;
  const id = ok<{ id: string }>(await admin().call('contacts.create', { firstName, lastName, email, ...(number ? { phone: number } : {}) }), `adding ${firstName} ${lastName}`).id;
  return { id, email, phone: number };
}

const outside = (who: string) => `${who}.${key('o')}@baysidedental.example`.toLowerCase();

async function emailIdOf(messageId: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id::text FROM email_messages WHERE message_id = $1 ORDER BY created_at DESC LIMIT 1', [messageId]);
  return rows[0]?.id ?? '';
}

async function asHiding<T>(field: 'email' | 'phone', fn: (sam: Driver) => Promise<T>): Promise<T> {
  const org = await h.tenant(OWNER, null);
  const all = [...ROLE_ACTIONS];
  const made = await h.roles.create(org, { name: `Front desk ${TAG} ${key('r')}`, rights: { contacts: all, conversations: all, email: all, workflows: all }, hiddenFields: [field] });
  if (!made.id) throw new Error('the Role has no id');
  await h.roles.assign(org, h.world.user('Sam').id, { roleId: made.id });
  try {
    return await fn(rest(h, 'Sam', 'Acme'));
  } finally {
    await h.roles.assign(await h.tenant(OWNER, null), h.world.user('Sam').id, { builtIn: 'user' });
  }
}

const shown = (out: { ok: boolean; data?: unknown; error?: { code: string } }) => (out.ok ? JSON.stringify(out.data) : `refused: ${out.error?.code ?? ''}`);

async function reads(d: Driver, workflowId: string, runId: string): Promise<Record<'get' | 'list' | 'logs' | 'export' | 'line', string>> {
  const exported = await d.call('workflows.logs.export', { workflowId });
  return {
    get: shown(await d.call('workflows.enrollments.get', { id: runId })),
    list: shown(await d.call('workflows.enrollments.list', { workflowId, limit: 50 })),
    logs: shown(await d.call('workflows.logs.list', { workflowId, limit: 100 })),
    export: exported.ok ? (exported.data as { csv: string }).csv : `refused: ${exported.error.code}`,
    line: shown(await d.call('activity-log.list', { recordId: runId })),
  };
}

const naming = (r: Record<string, string>, values: readonly string[]) => Object.fromEntries(Object.entries(r).map(([where, text]) => [where, values.filter((v) => text.toLowerCase().includes(v.toLowerCase()))]));

async function reasonOf(d: Driver, runId: string, stepId: string): Promise<string | null> {
  const run = ok<{ log: { stepId: string | null; reason: string | null }[] }>(await d.call('workflows.enrollments.get', { id: runId }), 'reading the run');
  return run.log.filter((l) => l.stepId === stepId).at(-1)?.reason ?? null;
}

interface Ran {
  workflowId: string;
  runId: string;
  stepId: string;
  messageId: string;
}

async function ran(contactId: string, send: Record<string, unknown>, meanwhile?: () => Promise<void>): Promise<Ran> {
  const wait = { id: key('wait'), kind: 'wait', for: { amount: 3, unit: 'days' }, next: null };
  const step = { id: key('send'), ...send, next: wait.id };
  const workflowId = ok<{ id: string }>(await owner().call('workflows.create', { name: `Winter check-up ${TAG}-${key('w')}`, type: 'informational:reminders', from: { format: 1, triggers: [], steps: [step, wait], settings: {} } }), 'making the workflow').id;
  ok(await owner().call('workflows.publish', { id: workflowId }), 'publishing it');
  const runId = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId, recordIds: [contactId] }), 'enrolling her').enrollments[0]?.id ?? '';
  const entry = async () => ok<{ log: { stepId: string | null; outcome: string; output: Record<string, unknown> | null }[] }>(await owner().call('workflows.enrollments.get', { id: runId }), 'reading the run').log.filter((l) => l.stepId === step.id).at(-1);
  for (let i = 0; i < 40 && (await entry()) === undefined; i++) {
    await h.engine?.settle();
    await pause(150);
  }
  if (meanwhile) await meanwhile();
  for (let i = 0; i < 40 && (await entry())?.outcome === 'waiting'; i++) {
    await h.dispatch?.move(MINUTE);
    await h.clock.advance(MINUTE);
    await h.engine?.settle();
  }
  const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id::text FROM messages WHERE contact_id = $1 ORDER BY created_at DESC LIMIT 1', [contactId]);
  ok(await owner().call('workflows.enrollments.remove', { ids: [runId] }), 'removing the run by hand');
  await h.engine?.settle();
  return { workflowId, runId, stepId: step.id, messageId: rows[0]?.id ?? '' };
}

const emailStep = (subject: string, extra: Record<string, unknown>) => ({ kind: 'send', channel: 'email', subject, body: 'Your winter check-up is due.', ...extra });

describe("an email step's copy left out as the email is recorded", () => {
  it("Sam, whose Role hides the Contact's email, reads no recipient in the run, the list, the Execution logs, their export or the run's Activity log line, the drop reading \"Not sent to hidden (Do Not Disturb).\"; the Owner reads them all", async () => {
    const rosa = await patient();
    const dan = await patient();
    ok(await admin().call('contacts.dnd.set', { id: dan.id, channels: ['email'], on: true }), 'he turns on email Do Not Disturb');
    const carer = outside('carer');
    const r = await ran(rosa.id, emailStep(`Winter check-up ${key('s')}`, { cc: [carer, dan.email.toUpperCase()] }));
    const addresses = [rosa.email, dan.email, carer];
    const ownerReads = await reads(owner(), r.workflowId, r.runId);
    const ownerReason = await reasonOf(owner(), r.runId, r.stepId);
    const sam = await asHiding('email', async (d) => ({ reads: await reads(d, r.workflowId, r.runId), reason: await reasonOf(d, r.runId, r.stepId) }));
    expect(
      { owner: { reason: ownerReason, line: naming(ownerReads, addresses)['line'] }, sam: { reason: sam.reason, named: naming(sam.reads, addresses), refused: Object.values(sam.reads).filter((t) => t.startsWith('refused')) } },
      JSON.stringify(sam.reads).slice(0, 2000),
    ).toEqual({
      owner: { reason: `Not sent to ${dan.email} (Do Not Disturb).`, line: [rosa.email, dan.email, carer] },
      sam: { reason: 'Not sent to hidden (Do Not Disturb).', named: { get: [], list: [], logs: [], export: [], line: [] }, refused: [] },
    });
  }, LONG);
});

describe("an email step's email held as it leaves by one of its copies", () => {
  it("Sam reads the step's reason with \"a copy\" and no recipient anywhere a run's log is read, and Email's email line with its To hidden and \"a copy\" in its words; the Owner reads the copy's address in both", async () => {
    const rosa = await patient();
    const ana = await patient();
    h.fakes.email.failNext({ code: 'temporarily_unavailable', message: 'Service unavailable, try again later.' }, 1);
    const r = await ran(rosa.id, emailStep(`Winter check-up ${key('s')}`, { cc: [ana.email] }), async () => {
      ok(await admin().call('contacts.dnd.set', { id: ana.id, channels: ['email'], on: true }), 'she turns on email Do Not Disturb while it waits');
    });
    const emailId = await emailIdOf(r.messageId);
    const addresses = [rosa.email, ana.email];
    const emailLine = async (d: Driver) => shown(await d.call('activity-log.list', { recordId: emailId }));
    const ownerSees = { reason: await reasonOf(owner(), r.runId, r.stepId), line: naming({ line: await emailLine(owner()) }, addresses)['line'] };
    const sam = await asHiding('email', async (d) => ({ reads: await reads(d, r.workflowId, r.runId), reason: await reasonOf(d, r.runId, r.stepId), emailLine: await emailLine(d) }));
    expect(
      {
        owner: ownerSees,
        sam: { reason: sam.reason, named: naming({ ...sam.reads, emailLine: sam.emailLine }, addresses), aCopy: sam.emailLine.includes("a copy can't receive email"), toHidden: /"to_addresses":\["hidden"\]/.test(sam.emailLine) },
      },
      `${JSON.stringify(sam.reads.get).slice(0, 1200)} ## ${sam.emailLine.slice(0, 1200)}`,
    ).toEqual({
      owner: { reason: `Not sent: ${ana.email} can't receive email (Do Not Disturb). Remove them from Cc to send it.`, line: [rosa.email, ana.email] },
      sam: {
        reason: "Not sent: a copy can't receive email (Do Not Disturb). Remove it from Cc to send it.",
        named: { get: [], list: [], logs: [], export: [], line: [], emailLine: [] },
        aCopy: true,
        toHidden: true,
      },
    });
  }, LONG);
});

describe("a bulk email's reasons", () => {
  it("Sam, who sent it, reads in records.bulk.get's results the reason of the patient who unsubscribed with no address of hers; the Owner reads her address in it", async () => {
    const rosa = await patient();
    const marcus = await patient();
    const offer = ok<{ id: string }>(
      await admin().call('conversations.send', { contactId: rosa.id, channel: 'email', subject: `Spring whitening offer ${key('s')}`, body: 'Book a whitening session this spring.', purpose: 'marketing' }),
      'a marketing email to her',
    );
    await h.engine?.settle();
    ok(await recipient(h).call('email.unsubscribe', { token: await unsubscribeToken(h, await emailIdOf(offer.id)) }), 'she unsubscribes through its link');
    const outcome = await asHiding('email', async (d) => {
      const job = ok<{ id: string }>(
        await d.call('records.bulk.start', { kind: 'contact', selection: { ids: [rosa.id, marcus.id] }, action: { type: 'send', channel: 'email', subject: `Summer whitening offer ${key('s')}`, body: 'Book a summer whitening session.' } }),
        'Sam sends the offer to both',
      ).id;
      for (let i = 0; i < 20; i++) {
        await h.engine?.settle();
        await h.dispatch?.settle();
        const status = ok<{ status: string }>(await d.call('records.bulk.get', { id: job }), 'reading the job').status;
        if (!['queued', 'running'].includes(status)) break;
        await h.clock.advance(MINUTE);
      }
      return { job, sam: shown(await d.call('records.bulk.get', { id: job, results: true })) };
    });
    const ownerReads = shown(await owner().call('records.bulk.get', { id: outcome.job, results: true }));
    expect({ owner: ownerReads.includes(rosa.email), sam: [rosa.email, marcus.email].filter((a) => outcome.sam.toLowerCase().includes(a)), samHidden: outcome.sam.includes('hidden') }, `${outcome.sam.slice(0, 1500)} ## ${ownerReads.slice(0, 800)}`).toEqual({
      owner: true,
      sam: [],
      samHidden: true,
    });
  }, LONG);
});

describe("a text step's recipient, for a Role that hides the Contact's phone", () => {
  it("Sam reads no phone number of hers in the run, the list, the Execution logs, their export or the run's Activity log line; the Owner reads it in the run's line", async () => {
    const number = await connectNumber(h, 'Acme');
    const rosa = await patient(true);
    const r = await ran(rosa.id, { kind: 'send', channel: 'sms', channelAccountId: number.id, body: 'Reply YES to confirm your winter check-up.' });
    const her = rosa.phone ?? '';
    const ownerReads = await reads(owner(), r.workflowId, r.runId);
    const sam = await asHiding('phone', (d) => reads(d, r.workflowId, r.runId));
    expect({ owner: Object.values(naming(ownerReads, [her])).some((n) => n.length > 0), sam: naming(sam, [her]) }, JSON.stringify(sam).slice(0, 1500)).toEqual({
      owner: true,
      sam: { get: [], list: [], logs: [], export: [], line: [] },
    });
  }, LONG);
});
