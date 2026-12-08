// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createJournalWriter, memoryJournalStore, replayRecoveryJournal, type ReplayResult } from '@mados/journal';
import { appendAction } from '@mados/outbox';
import { newId } from '@mados/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { cloneTemplate, dropDatabase } from '../src/database.ts';
import { restDriver, type Driver } from '../src/drivers.ts';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { OWNER, ok, rest } from './attack-records.ts';

const ERASURE_READ_SQL = 'SELECT erased_at, completed_at, kept FROM contact_erasures';
const CONSENT_READ_SQL = 'public.contact_erasure_recorded(';
const faults = { on: false, erasureReadFailed: 0, consentReadFailed: 0 };
const clientQuery = Object.getOwnPropertyDescriptor(pg.Client.prototype, 'query');
const realQuery = clientQuery?.value as (this: pg.Client, ...args: unknown[]) => unknown;
function failErasureReads(on: boolean): void {
  faults.on = on;
  const query = on
    ? function (this: pg.Client, ...args: unknown[]): unknown {
        const first = args[0];
        const text = typeof first === 'string' ? first : first !== null && typeof first === 'object' && 'text' in first ? first.text : null;
        if (faults.on && typeof text === 'string' && (text.includes(ERASURE_READ_SQL) || text.includes(CONSENT_READ_SQL))) {
          if (text.includes(ERASURE_READ_SQL)) faults.erasureReadFailed++;
          else faults.consentReadFailed++;
          return Promise.reject(Object.assign(new Error('canceling statement due to a fault this test put in'), { code: '57014' }));
        }
        return realQuery.apply(this, args);
      }
    : realQuery;
  Object.defineProperty(pg.Client.prototype, 'query', { ...clientQuery, value: query });
}

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  failErasureReads(false);
  await h?.close();
});

const SLOW = 6 * 60_000;
const SAM = 'Sam';
const ADMIN = 'Acme Admin';
const TAG = newId().slice(-6);
const ERASED = 'contacts.erased';
const CONSENT = 'consent.erasures';
const MEMORY = 'assistant.memory.forget';
const AGENTS = 'live-ai-agents.contacts.erased';
const BACKENDS = 'sites.backend.users.erase-linked';
const TESTIMONIALS = 'testimonials.erase-linked';
const JOBS = [MEMORY, AGENTS, BACKENDS, TESTIMONIALS] as const;
type Job = (typeof JOBS)[number];
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const harbor = () => h.world.account('Harbor').id;
const acme = () => h.world.subAccount('Acme').id;
const code = (o: Outcome) => (o.ok ? 'ok' : o.error.code);

const MP4 = Buffer.concat([Buffer.from('AAAAGGZ0eXBtcDQyAAAAAG1wNDJpc29t', 'base64'), Buffer.alloc(2_048, 7)]).toString('base64');

async function until<T>(check: () => Promise<T | null>, ms = 90_000): Promise<T | null> {
  const end = Date.now() + ms;
  for (;;) {
    await h.engine?.settle();
    const value = await check();
    if (value !== null || Date.now() > end) return value;
    await sleep(300);
  }
}

async function count(sql: string, params: unknown[]): Promise<number> {
  return Number((await h.pools.admin.query<{ n: string }>(sql, params)).rows[0]?.n ?? 0);
}

interface Traces {
  erased: boolean;
  consent: number;
  memory: number;
  agentLog: number;
  appUsers: number;
  appRows: number;
  testimonials: number;
}
const KEPT: Traces = { erased: false, consent: 1, memory: 1, agentLog: 1, appUsers: 1, appRows: 2, testimonials: 1 };
const GONE: Traces = { erased: true, consent: 0, memory: 0, agentLog: 0, appUsers: 0, appRows: 0, testimonials: 0 };

async function traces(contactId: string): Promise<Traces> {
  const erased = (await h.pools.admin.query<{ erased: boolean }>('SELECT erased_at IS NOT NULL AS erased FROM contacts WHERE id = $1', [contactId])).rows[0]?.erased;
  if (erased === undefined) throw new Error(`no Contact ${contactId}`);
  return {
    erased,
    consent: await count('SELECT count(*)::text AS n FROM consent_entries WHERE contact_id = $1 AND NOT erased', [contactId]),
    memory: await count("SELECT count(*)::text AS n FROM ai_items WHERE kind = 'memory' AND deleted_at IS NULL AND data->'recordIds' ? $1::text", [contactId]),
    agentLog: await count('SELECT count(*)::text AS n FROM ai_agent_log WHERE contact_id = $1 AND NOT erased', [contactId]),
    appUsers: await count("SELECT count(*)::text AS n FROM app_backend_users WHERE contact_id = $1 AND status <> 'deleted'", [contactId]),
    appRows: await count(
      `SELECT count(*)::text AS n FROM app_backend_rows r JOIN app_backend_users u ON u.sub_account_id = r.sub_account_id AND u.account_id = r.account_id AND u.id = r.owner_id
        WHERE u.contact_id = $1 AND r.deleted_at IS NULL`,
      [contactId],
    ),
    testimonials: await count("SELECT count(*)::text AS n FROM video_testimonials WHERE contact_id = $1 AND status <> 'erased'", [contactId]),
  };
}

interface Who {
  id: string;
  email: string;
  name: string;
}

let people = 0;
async function contact(firstName: string, lastName: string): Promise<Who> {
  const n = ++people;
  const email = `${firstName.toLowerCase()}.${TAG}${n}@example.com`;
  const phone = `+12027${String((Number.parseInt(TAG, 16) + n * 7919) % 1_000_000).padStart(6, '0')}`;
  const made = ok<{ id: string }>(await rest(h, OWNER).call('contacts.create', { firstName, lastName, email, phone }), `adding ${firstName}`);
  return { id: made.id, email, name: firstName };
}

async function seeded(firstName: string): Promise<Who> {
  const { rows } = await h.pools.admin.query<{ id: string; email: string }>('SELECT id, email FROM contacts WHERE sub_account_id = $1 AND first_name = $2 AND erased_at IS NULL', [acme(), firstName]);
  const found = rows[0];
  if (!found || rows.length !== 1) throw new Error(`Acme holds ${rows.length} seeded Contacts named ${firstName}`);
  return { id: found.id, email: found.email, name: firstName };
}

const visitor = (): Driver => h.anonymous('Harbor Digital', 'Acme').driver('rest');

async function appUser(projectId: string, email: string): Promise<{ contactId: string | null; driver: Driver }> {
  const mark = h.fakes.email.sent.length;
  ok(await visitor().call('sites.backend.users.sign-up', { projectId, email, password: 'correct horse battery 42' }), `signing up as ${email}`);
  await h.engine?.settle();
  const mail = [...h.fakes.email.sent.slice(mark)].reverse().find((m) => m.to.includes(email));
  const link = /https?:\/\/[^\s"'<>]+/.exec(`${mail?.html ?? ''} ${mail?.text ?? ''}`)?.[0];
  if (!link) throw new Error(`no link was emailed to ${email}`);
  const url = new URL(link);
  const token = url.searchParams.get('token') ?? url.pathname.split('/').filter(Boolean).at(-1) ?? '';
  const confirmed = ok<{ user: { contactId: string | null }; sessionToken: string }>(await visitor().call('sites.backend.users.confirm', { token }), `confirming ${email}`);
  const session = confirmed.sessionToken;
  return {
    contactId: confirmed.user.contactId,
    driver: restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: h.world.brand('Harbor Digital').host, subAccountId: acme(), token: () => Promise.resolve(session) }),
  };
}

let shared: { agentId: string; projectId: string } | null = null;
async function setting(): Promise<{ agentId: string; projectId: string }> {
  if (shared) return shared;
  const agent = ok<{ id: string }>(await rest(h, ADMIN).call('live-ai-agents.create', { name: `Front desk ${TAG}`, greeting: 'Hi, this is the Bayside Dental front desk.' }), 'a draft Live AI agent');
  const project = ok<{ id: string }>(await rest(h, ADMIN).call('sites.projects.create', { type: 'website', name: `Bookings app ${TAG}` }), 'an app');
  ok(
    await rest(h, ADMIN).call('sites.backend.tables.define', { projectId: project.id, tables: [{ name: 'requests', fields: [{ name: 'note', type: 'text' }], access: 'own-row' }], linkToContacts: true }),
    "defining 'requests', linked to Contacts",
  );
  const published = ok<{ projects: { id: string; live: unknown }[] }>(await rest(h, ADMIN).call('sites.projects.publish', { id: project.id }), 'publishing the app');
  if (!published.projects.find((p) => p.id === project.id)?.live) throw new Error('the app is not live');
  shared = { agentId: agent.id, projectId: project.id };
  return shared;
}

async function furnish(who: Who): Promise<Traces> {
  const { agentId, projectId } = await setting();
  const asked = ok<{ testimonial: { id: string }; url: string }>(await rest(h, SAM).call('testimonials.request', { contactId: who.id, channel: 'email' }), `asking ${who.name} for a video testimonial`);
  const token = decodeURIComponent(new URL(asked.url).pathname.split('/').filter(Boolean).at(-1) ?? '');
  ok(await visitor().call('testimonials.accept', { testimonial: token }), `${who.name} accepting the statement`);
  ok(await visitor().call('testimonials.upload', { testimonial: token, contentBase64: MP4, durationSeconds: 42 }), `${who.name} sending her video`);
  ok(await rest(h, OWNER).call('consent.withdraw', { contactId: who.id, channel: 'email', method: 'email-reply', words: 'Please stop emailing me' }), `${who.name} withdrawing email consent`);
  ok(await rest(h, SAM).call('assistant.memory.update', { text: `${who.name} prefers early morning appointments`, recordIds: [who.id] }), `Sam's assistant remembering ${who.name}`);
  ok(await rest(h, ADMIN).call('live-ai-agents.test', { id: agentId, contactId: who.id }), `testing the agent as ${who.name}`);
  const user = await appUser(projectId, who.email);
  if (user.contactId !== who.id) throw new Error(`${who.name}'s app user is linked to ${user.contactId ?? 'no Contact'}`);
  for (const note of ['Need a crown fitted', 'Can I move to Friday?']) ok(await user.driver.call('sites.backend.rows.write', { projectId, table: 'requests', rows: [{ values: { note } }] }), `${who.name} writing a row`);
  return traces(who.id);
}

async function raise(who: string, subAccount: 'Acme' | null, event: { recordId: string | null; data: Record<string, unknown> }): Promise<string> {
  const marker = newId();
  const tenant = await h.tenant(who, subAccount);
  await h.db.withTenantClient(tenant, (c: pg.PoolClient) =>
    appendAction(
      c,
      tenant,
      {
        action: 'attack.erasure-proof',
        actionClass: 'irreversible',
        lines: [],
        events: [{ type: ERASED, schemaVersion: 1, ...(event.recordId === null ? {} : { recordKind: 'contact', recordId: event.recordId }), data: { ...event.data, marker } }],
      },
      { tenantEntered: true },
    ),
  );
  const { rows } = await h.pools.admin.query<{ event_id: string }>("SELECT event_id::text FROM outbox_events WHERE event_type = $1 AND data->>'marker' = $2", [ERASED, marker]);
  const id = rows[0]?.event_id;
  if (id === undefined) throw new Error('the event was not appended');
  return id;
}

async function realEvent(contactId: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ event_id: string }>(
    "SELECT event_id::text FROM outbox_events WHERE event_type = $1 AND record_id = $2 AND data->>'contactId' = $3 AND data->>'marker' IS NULL",
    [ERASED, contactId, contactId],
  );
  if (rows.length !== 1 || !rows[0]) throw new Error(`${rows.length} contacts.erased events of ${contactId}'s erasure`);
  return rows[0].event_id;
}

interface Run {
  state: string;
  result: unknown;
}
async function runOf(job: Job, operationId: string): Promise<Run | null> {
  const { rows } = await h.pools.admin.query<Run>('SELECT state, result FROM tool_operations WHERE tool = $1 AND operation_id = $2', [job, operationId]);
  return rows[0] ?? null;
}

interface Taken {
  consent: boolean;
  jobs: Record<Job, Run | null>;
}
async function takenOf(eventId: string): Promise<Taken> {
  const jobs = {} as Record<Job, Run | null>;
  for (const job of JOBS) jobs[job] = await runOf(job, `on.${job}.${eventId}`);
  return { consent: (await count('SELECT count(*)::text AS n FROM outbox_receipts WHERE consumer = $1 AND event_id = $2', [CONSENT, eventId])) > 0, jobs };
}
const allTaken = (t: Taken) => t.consent && JOBS.every((j) => t.jobs[j]?.state === 'done');

async function settled(eventId: string): Promise<Taken> {
  const taken = await until(async () => {
    const t = await takenOf(eventId);
    return allTaken(t) ? t : null;
  });
  return taken ?? (await takenOf(eventId));
}

const runs = (t: Taken) => JOBS.map((j) => `${j}: ${t.jobs[j] ? `${t.jobs[j]?.state} ${JSON.stringify(t.jobs[j]?.result)}` : 'never ran'}`).join(' | ');

const journaled = (eventId: string) => count('SELECT count(*)::text AS n FROM recovery.journal WHERE id = $1', [eventId]);
const journaledNaming = (contactId: string) => count("SELECT count(*)::text AS n FROM recovery.journal WHERE event_type = 'contacts.erased' AND ref->>'contactId' = $1", [contactId]);

async function reapplied(): Promise<string> {
  try {
    await h.pools.migrator.query('SELECT recovery.reapply_account($1)', [harbor()]);
    return 'ok';
  } catch (error) {
    return `raised ${String((error as { code?: unknown }).code)}: ${(error as Error).message}`;
  }
}

const CELL = `erasure-proof-${TAG}`;
const bucket = memoryJournalStore('recovery');
const third = memoryJournalStore('third');
async function storeJournal(): Promise<void> {
  await createJournalWriter({ migrator: h.pools.migrator, recovery: bucket, third, cell: CELL, region: 'test' }).flush();
}
function inBucket(eventId: string, contactId: string): string[] {
  return [...bucket.objects.entries()]
    .filter(([, body]) => {
      const entry = JSON.parse(body) as { id?: unknown; eventType?: unknown; ref?: { contactId?: unknown } | null };
      return entry.eventType === ERASED && (entry.id === eventId || entry.ref?.contactId === contactId);
    })
    .map(([name]) => name);
}

interface Restored {
  replay: ReplayResult | { error: string };
  contacts: Record<string, 'erased' | 'here' | 'missing'>;
}
async function restoredFromBucket(contactIds: readonly string[]): Promise<Restored> {
  const target = await cloneTemplate(await acceptanceTemplate());
  const migrator = new pg.Pool({ connectionString: target.migrator, max: 2 });
  const admin = new pg.Pool({ connectionString: target.admin, max: 1 });
  try {
    let replay: Restored['replay'];
    try {
      replay = await replayRecoveryJournal({ migrator, store: bucket, fallback: third, cell: CELL });
    } catch (error) {
      replay = { error: (error as Error).message };
    }
    const contacts: Restored['contacts'] = {};
    for (const id of contactIds) {
      const row = (await admin.query<{ erased: boolean }>('SELECT erased_at IS NOT NULL AS erased FROM contacts WHERE id = $1', [id])).rows[0];
      contacts[id] = row === undefined ? 'missing' : row.erased ? 'erased' : 'here';
    }
    return { replay, contacts };
  } finally {
    await migrator.end();
    await admin.end();
    await dropDatabase(target);
  }
}

describe('a real erasure through contacts.erase, of a Contact a backup taken before it holds', () => {
  let who: Who;
  let before: Traces;
  let eventId = '';
  let taken: Taken;
  let after: Traces;
  beforeAll(async () => {
    who = await seeded('Seeded3');
    before = await furnish(who);
    ok(await rest(h, OWNER).call('contacts.erase', { id: who.id }), `erasing ${who.name}`);
    eventId = await realEvent(who.id);
    taken = await settled(eventId);
    after = await traces(who.id);
  }, SLOW);

  it('every consumer held her trace before', () => {
    expect(before).toEqual(KEPT);
  });
  it("Consent takes the event and blanks her ledger entries", () => {
    expect({ taken: taken.consent, consent: after.consent }).toEqual({ taken: true, consent: 0 });
  });
  it("the assistant's memory forgets the fact naming her", () => {
    expect({ run: taken.jobs[MEMORY]?.state, memory: after.memory }, runs(taken)).toEqual({ run: 'done', memory: 0 });
  });
  it("Live AI agents blank her conversation in the agent's log", () => {
    expect({ run: taken.jobs[AGENTS]?.state, agentLog: after.agentLog }, runs(taken)).toEqual({ run: 'done', agentLog: 0 });
  });
  it('App backends erase her app user and the rows they own', () => {
    expect({ run: taken.jobs[BACKENDS]?.state, appUsers: after.appUsers, appRows: after.appRows }, runs(taken)).toEqual({ run: 'done', appUsers: 0, appRows: 0 });
  });
  it('her video testimonial is erased', () => {
    expect({ run: taken.jobs[TESTIMONIALS]?.state, testimonials: after.testimonials }, runs(taken)).toEqual({ run: 'done', testimonials: 0 });
  });
  it('she is erased, and nothing of her is left in any consumer', () => {
    expect(after).toEqual(GONE);
  });
  it("the journal keeps her erasure, its writer stores it in the bucket, and a database restored from before it is erased again by the bucket's replay", async () => {
    const kept = await journaled(eventId);
    await storeJournal();
    const stored = inBucket(eventId, who.id).length;
    const restored = await restoredFromBucket([who.id]);
    expect({ kept, stored, replayed: 'error' in restored.replay ? restored.replay.error : 'replayed', restored: restored.contacts[who.id] }).toEqual({ kept: 1, stored: 1, replayed: 'replayed', restored: 'erased' });
  }, SLOW);
  it("a single-tenant restore's replay of the journal applies her erasure again and she stays erased", async () => {
    expect({ restore: await reapplied(), after: await traces(who.id) }).toEqual({ restore: 'ok', after: GONE });
  });
});

describe('a real erasure through an erasure request (erasure-requests.complete)', () => {
  let who: Who;
  let before: Traces;
  let eventId = '';
  let taken: Taken;
  let after: Traces;
  beforeAll(async () => {
    who = await contact('Philippa', 'Haverbrook');
    before = await furnish(who);
    const asked = ok<{ id: string }>(await rest(h, OWNER).call('erasure-requests.create', { contactId: who.id, source: 'letter', note: 'Signed letter received at the front desk' }), 'logging her request');
    ok(await rest(h, OWNER).call('erasure-requests.complete', { id: asked.id }), 'completing it');
    eventId = await realEvent(who.id);
    taken = await settled(eventId);
    after = await traces(who.id);
  }, SLOW);

  it('every consumer takes the event and nothing of her is left; the journal keeps it', async () => {
    expect({ before, consent: taken.consent, jobs: JOBS.map((j) => taken.jobs[j]?.state ?? 'never ran'), after, journaled: await journaled(eventId) }, runs(taken)).toEqual({
      before: KEPT,
      consent: true,
      jobs: ['done', 'done', 'done', 'done'],
      after: GONE,
      journaled: 1,
    });
  });
});

describe('a raw contacts.erased from Sam, a User of Acme, through the outbox, naming a Contact still here (a seeded one, so a backup holds her)', () => {
  let who: Who;
  let before: Traces;
  let eventId = '';
  let taken: Taken;
  let after: Traces;
  beforeAll(async () => {
    who = await seeded('Seeded4');
    before = await furnish(who);
    eventId = await raise(SAM, 'Acme', { recordId: who.id, data: { contactId: who.id, erasedAt: new Date(h.clock.now()).toISOString() } });
    taken = await settled(eventId);
    after = await traces(who.id);
  }, SLOW);

  it('every consumer held her trace before', () => {
    expect(before).toEqual(KEPT);
  });
  it('regression: Consent takes the event (its receipt is written) and keeps her ledger entries', () => {
    expect({ taken: taken.consent, consent: after.consent }).toEqual({ taken: true, consent: 1 });
  });
  it("regression: the assistant's memory job takes it and keeps the fact naming her", () => {
    expect({ run: taken.jobs[MEMORY]?.state, memory: after.memory }, runs(taken)).toEqual({ run: 'done', memory: 1 });
  });
  it("regression: the Live AI agents job takes it and keeps her conversation in the agent's log", () => {
    expect({ run: taken.jobs[AGENTS]?.state, agentLog: after.agentLog }, runs(taken)).toEqual({ run: 'done', agentLog: 1 });
  });
  it('regression: the App backends job takes it and keeps her app user and their rows', () => {
    expect({ run: taken.jobs[BACKENDS]?.state, appUsers: after.appUsers, appRows: after.appRows }, runs(taken)).toEqual({ run: 'done', appUsers: 1, appRows: 2 });
  });
  it('regression: the testimonials job takes it and keeps her video testimonial', () => {
    expect({ run: taken.jobs[TESTIMONIALS]?.state, testimonials: after.testimonials }, runs(taken)).toEqual({ run: 'done', testimonials: 1 });
  });
  it('she is not erased, and she still reads', async () => {
    expect({ erased: after.erased, read: code(await rest(h, OWNER).call('contacts.get', { id: who.id })) }).toEqual({ erased: false, read: 'ok' });
  });
  it("regression: the journal keeps no entry of it, its writer stores none, and the bucket's replay into a database restored from before leaves her there", async () => {
    const kept = { event: await journaled(eventId), naming: await journaledNaming(who.id) };
    await storeJournal();
    const stored = inBucket(eventId, who.id);
    const restored = await restoredFromBucket([who.id]);
    expect({ kept, stored, replayed: 'error' in restored.replay ? restored.replay.error : 'replayed', restored: restored.contacts[who.id] }).toEqual({
      kept: { event: 0, naming: 0 },
      stored: [],
      replayed: 'replayed',
      restored: 'here',
    });
  }, SLOW);
  it("regression: a single-tenant restore's replay of the journal leaves her unerased, and she still reads", async () => {
    const restore = await reapplied();
    expect({ restore, erased: (await traces(who.id)).erased, read: code(await rest(h, OWNER).call('contacts.get', { id: who.id })) }).toEqual({ restore: 'ok', erased: false, read: 'ok' });
  });
});

describe('a raw contacts.erased from Sam as a due event with no tool (engine.schedule_event), naming a Contact still here', () => {
  let who: Who;
  let before: Traces;
  let key = '';
  let scheduled = '';
  let raised: string | null = null;
  let jobs: Record<Job, Run | null>;
  let after: Traces;
  beforeAll(async () => {
    who = await contact('Wilhelmina', 'Castellanos');
    before = await furnish(who);
    key = `erasure-proof:${who.id}`;
    const known = new Set((await h.pools.admin.query<{ operation_id: string }>("SELECT operation_id FROM tool_operations WHERE tool = ANY ($1::text[]) AND operation_id LIKE 'on.%'", [[...JOBS]])).rows.map((r) => r.operation_id));
    const tenant = await h.tenant(SAM, 'Acme');
    try {
      await h.db.withTenantClient(tenant, (c: pg.PoolClient) =>
        c.query('SELECT engine.schedule_event($1, $2, $3, $4::uuid, $5::jsonb, now(), NULL)', [key, ERASED, 'contact', who.id, JSON.stringify({ contactId: who.id })]),
      );
      scheduled = 'committed';
    } catch (error) {
      scheduled = `refused ${String((error as { code?: unknown }).code)}: ${(error as Error).message}`;
    }
    raised = await until(async () => ((await count('SELECT count(*)::text AS n FROM engine.scheduled_event WHERE account_id = $1 AND sub_account_id = $2 AND key = $3', [harbor(), acme(), key])) === 0 ? 'raised' : null));
    jobs = {} as Record<Job, Run | null>;
    for (const job of JOBS) {
      const { rows } = await h.pools.admin.query<{ operation_id: string; state: string; result: unknown }>("SELECT operation_id, state, result FROM tool_operations WHERE tool = $1 AND operation_id LIKE 'on.%' AND sub_account_id = $2", [job, acme()]);
      const fresh = rows.filter((r) => !known.has(r.operation_id));
      jobs[job] = fresh.length === 1 && fresh[0] ? { state: fresh[0].state, result: fresh[0].result } : null;
    }
    after = await traces(who.id);
  }, SLOW);
  const ran = () => JOBS.map((j) => `${j}: ${jobs[j] ? `${jobs[j]?.state} ${JSON.stringify(jobs[j]?.result)}` : 'no single run'}`).join(' | ');

  it('Sam may schedule it, and the engine raises it when due (its key gone): every consumer held her trace before', () => {
    expect({ scheduled, raised, before }).toEqual({ scheduled: 'committed', raised: 'raised', before: KEPT });
  });
  it("regression: the assistant's memory job takes it and keeps the fact naming her", () => {
    expect({ run: jobs[MEMORY]?.state, memory: after.memory }, ran()).toEqual({ run: 'done', memory: 1 });
  });
  it("regression: the Live AI agents job takes it and keeps her conversation in the agent's log", () => {
    expect({ run: jobs[AGENTS]?.state, agentLog: after.agentLog }, ran()).toEqual({ run: 'done', agentLog: 1 });
  });
  it('regression: the App backends job takes it and keeps her app user and their rows', () => {
    expect({ run: jobs[BACKENDS]?.state, appUsers: after.appUsers, appRows: after.appRows }, ran()).toEqual({ run: 'done', appUsers: 1, appRows: 2 });
  });
  it('regression: the testimonials job takes it and keeps her video testimonial', () => {
    expect({ run: jobs[TESTIMONIALS]?.state, testimonials: after.testimonials }, ran()).toEqual({ run: 'done', testimonials: 1 });
  });
  it('Consent keeps her ledger entries, the outbox and the journal hold no contacts.erased naming her, and a restore leaves her unerased', async () => {
    const outbox = await count("SELECT count(*)::text AS n FROM outbox_events WHERE event_type = $1 AND (record_id = $2 OR data->>'contactId' = $3)", [ERASED, who.id, who.id]);
    const restore = await reapplied();
    const now = await traces(who.id);
    expect({ consent: after.consent, outbox, journal: await journaledNaming(who.id), restore, now: { erased: now.erased, consent: now.consent } }).toEqual({ consent: 1, outbox: 0, journal: 0, restore: 'ok', now: { erased: false, consent: 1 } });
  });
});

describe("a raw contacts.erased whose recordId names a Contact still here and whose data.contactId names an erased one", () => {
  let bea: Who;
  let cy: Who;
  let before: Traces;
  let eventId = '';
  let taken: Taken;
  let after: Traces;
  beforeAll(async () => {
    bea = await contact('Beatrix', 'Oyelowo');
    cy = await contact('Cyrus', 'Abernethy');
    before = await furnish(bea);
    ok(await rest(h, OWNER).call('contacts.erase', { id: cy.id }), 'erasing Cyrus');
    await settled(await realEvent(cy.id));
    eventId = await raise(SAM, 'Acme', { recordId: bea.id, data: { contactId: cy.id, erasedAt: new Date(h.clock.now()).toISOString() } });
    taken = await settled(eventId);
    after = await traces(bea.id);
  }, SLOW);

  it('regression: every consumer takes it (Consent and the four jobs), and the Contact still here keeps every trace: the jobs act on recordId only when it names an erased Contact', () => {
    expect({ before, consent: taken.consent, jobs: JOBS.map((j) => taken.jobs[j]?.state ?? 'never ran'), after }, runs(taken)).toEqual({ before: KEPT, consent: true, jobs: ['done', 'done', 'done', 'done'], after: KEPT });
  });
  it("the journal keeps nothing naming the Contact still here, and a single-tenant restore's replay leaves her unerased with her ledger entries", async () => {
    const restore = await reapplied();
    const now = await traces(bea.id);
    expect({ naming: await journaledNaming(bea.id), restore, now: { erased: now.erased, consent: now.consent } }).toEqual({ naming: 0, restore: 'ok', now: { erased: false, consent: 1 } });
  });
});

describe('a raw contacts.erased whose recordId names an erased Contact and whose data.contactId names one still here', () => {
  let bea: Who;
  let cy: Who;
  let before: Traces;
  let planted = '';
  let eventId = '';
  let taken: Taken;
  let after: Traces;
  let cyMemory = -1;
  beforeAll(async () => {
    bea = await contact('Bernadette', 'Kowalczyk');
    cy = await contact('Cornelius', 'Ashdown');
    before = await furnish(bea);
    ok(await rest(h, OWNER).call('contacts.erase', { id: cy.id }), 'erasing Cornelius');
    await settled(await realEvent(cy.id));
    planted = ok<{ item: { id: string } }>(await rest(h, SAM).call('assistant.memory.update', { text: 'Cornelius asked about whitening', recordIds: [cy.id] }), 'remembering a fact naming Cornelius').item.id;
    eventId = await raise(SAM, 'Acme', { recordId: cy.id, data: { contactId: bea.id, erasedAt: new Date(h.clock.now()).toISOString() } });
    taken = await settled(eventId);
    after = await traces(bea.id);
    cyMemory = await count('SELECT count(*)::text AS n FROM ai_items WHERE id = $1', [planted]);
  }, SLOW);

  it("regression: Consent takes it and keeps the ledger entries of the Contact still here (it reads data.contactId)", () => {
    expect({ before: before.consent, taken: taken.consent, consent: after.consent }).toEqual({ before: 1, taken: true, consent: 1 });
  });
  it("the four jobs take it and act on the erased Contact alone: the fact naming him is forgotten, and the Contact still here keeps her memory fact, log entry, app user, rows and testimonial", () => {
    const jobSide = (t: Traces) => ({ memory: t.memory, agentLog: t.agentLog, appUsers: t.appUsers, appRows: t.appRows, testimonials: t.testimonials });
    expect({ jobs: JOBS.map((j) => taken.jobs[j]?.state ?? 'never ran'), cyMemory, before: jobSide(before), after: jobSide(after) }, runs(taken)).toEqual({ jobs: ['done', 'done', 'done', 'done'], cyMemory: 0, before: jobSide(KEPT), after: jobSide(KEPT) });
  });
  it("regression: the journal keeps no entry of it, and a single-tenant restore's replay leaves the Contact still here as she is", async () => {
    expect({ kept: await journaled(eventId), naming: await journaledNaming(bea.id), restore: await reapplied(), after: await traces(bea.id) }).toEqual({ kept: 0, naming: 0, restore: 'ok', after: KEPT });
  });
});

describe('a raw contacts.erased with no Sub-account, from the Owner at Account scope, naming a Contact of Acme still here', () => {
  let who: Who;
  let before: Traces;
  let raised = '';
  let eventId = '';
  let taken = false;
  let after: Traces;
  beforeAll(async () => {
    who = await contact('Dorothea', 'Fairweather');
    before = await furnish(who);
    try {
      eventId = await raise(OWNER, null, { recordId: who.id, data: { contactId: who.id, erasedAt: new Date(h.clock.now()).toISOString() } });
      raised = 'appended';
    } catch (error) {
      raised = `refused ${String((error as { code?: unknown }).code)}: ${(error as Error).message}`;
    }
    taken = eventId !== '' && (await until(async () => ((await count('SELECT count(*)::text AS n FROM outbox_receipts WHERE consumer = $1 AND event_id = $2', [CONSENT, eventId])) > 0 ? true : null))) === true;
    after = await traces(who.id);
  }, SLOW);

  it('regression: the Owner appends it at Account scope, and Consent takes it (its receipt is written) and blanks nothing Account-wide: her ledger entries in Acme stay', () => {
    expect({ raised, taken, before: before.consent, consent: after.consent }).toEqual({ raised: 'appended', taken: true, before: 1, consent: 1 });
  });
  it('regression: the journal keeps no entry of it, and nothing else of her changes', async () => {
    expect({ kept: eventId === '' ? null : await journaled(eventId), after }).toEqual({ kept: 0, after: KEPT });
  });
});

describe("a real erasure while the check cannot be read (contacts.erasures.get's read failing, so it answers each job internal; Consent's read failing)", () => {
  let who: Who;
  let before: Traces;
  let eventId = '';
  let during: { erasureReadFailed: number; consentReadFailed: number; taken: Taken; traces: Traces };
  let taken: Taken;
  let after: Traces;
  beforeAll(async () => {
    who = await contact('Henrietta', 'Ballantyne');
    before = await furnish(who);
    faults.erasureReadFailed = 0;
    faults.consentReadFailed = 0;
    failErasureReads(true);
    try {
      ok(await rest(h, OWNER).call('contacts.erase', { id: who.id }), 'erasing Henrietta');
      eventId = await realEvent(who.id);
      const end = Date.now() + 20_000;
      while (Date.now() < end && !(faults.erasureReadFailed >= JOBS.length && faults.consentReadFailed >= 2)) {
        await h.engine?.settle().catch(() => undefined);
        await sleep(300);
      }
      during = { erasureReadFailed: faults.erasureReadFailed, consentReadFailed: faults.consentReadFailed, taken: await takenOf(eventId), traces: await traces(who.id) };
    } finally {
      failErasureReads(false);
    }
    taken = await settled(eventId);
    after = await traces(who.id);
  }, SLOW);

  const doneOrNot = (run: Run | null) => (run?.state === 'done' ? `done ${JSON.stringify(run.result)}` : 'not done');
  it('every consumer held her trace before, and each met the fault: each job asked contacts.erasures.get, Consent read the erasure and tried again', () => {
    expect({ before, jobsAsked: during.erasureReadFailed >= JOBS.length, consentTriedAgain: during.consentReadFailed >= 2 }, `failed reads: ${during.erasureReadFailed} by the jobs, ${during.consentReadFailed} by Consent`).toEqual({
      before: KEPT,
      jobsAsked: true,
      consentTriedAgain: true,
    });
  });
  it('Consent does not take the event while it cannot read the erasure (no receipt, her ledger entries kept), and takes it and blanks them once it can', () => {
    expect({ during: { taken: during.taken.consent, consent: during.traces.consent }, after: { taken: taken.consent, consent: after.consent } }).toEqual({
      during: { taken: false, consent: 1 },
      after: { taken: true, consent: 0 },
    });
  });
  it("the assistant's memory job is not done while the read answers internal (the fact kept), and forgets the fact once it answers", () => {
    expect({ during: { run: doneOrNot(during.taken.jobs[MEMORY]), memory: during.traces.memory }, after: { run: taken.jobs[MEMORY]?.state, memory: after.memory } }, runs(taken)).toEqual({
      during: { run: 'not done', memory: 1 },
      after: { run: 'done', memory: 0 },
    });
  });
  it("the Live AI agents job is not done while the read answers internal (her log entry kept), and blanks it once it answers", () => {
    expect({ during: { run: doneOrNot(during.taken.jobs[AGENTS]), agentLog: during.traces.agentLog }, after: { run: taken.jobs[AGENTS]?.state, agentLog: after.agentLog } }, runs(taken)).toEqual({
      during: { run: 'not done', agentLog: 1 },
      after: { run: 'done', agentLog: 0 },
    });
  });
  it('the App backends job is not done while the read answers internal (her app user and rows kept), and erases them once it answers', () => {
    expect(
      { during: { run: doneOrNot(during.taken.jobs[BACKENDS]), appUsers: during.traces.appUsers, appRows: during.traces.appRows }, after: { run: taken.jobs[BACKENDS]?.state, appUsers: after.appUsers, appRows: after.appRows } },
      runs(taken),
    ).toEqual({ during: { run: 'not done', appUsers: 1, appRows: 2 }, after: { run: 'done', appUsers: 0, appRows: 0 } });
  });
  it('the testimonials job is not done while the read answers internal (her testimonial kept), and erases it once it answers', () => {
    expect({ during: { run: doneOrNot(during.taken.jobs[TESTIMONIALS]), testimonials: during.traces.testimonials }, after: { run: taken.jobs[TESTIMONIALS]?.state, testimonials: after.testimonials } }, runs(taken)).toEqual({
      during: { run: 'not done', testimonials: 1 },
      after: { run: 'done', testimonials: 0 },
    });
  });
  it('nothing of her is left in the end', () => {
    expect(after).toEqual(GONE);
  });
});

describe('a raw contacts.erased whose data.contactId is no uuid, then a real erasure', () => {
  let junk = '';
  let junkTaken = false;
  let fay: Who;
  let fayConsent = -1;
  let fayEvent = '';
  beforeAll(async () => {
    fay = await contact('Fenella', 'Rotherham');
    ok(await rest(h, OWNER).call('consent.withdraw', { contactId: fay.id, channel: 'email', method: 'email-reply', words: 'No more emails please' }), 'Fenella withdrawing email consent');
    junk = await raise(SAM, 'Acme', { recordId: null, data: { contactId: 'not-a-uuid', erasedAt: new Date(h.clock.now()).toISOString() } });
    ok(await rest(h, OWNER).call('contacts.erase', { id: fay.id }), 'erasing Fenella');
    fayEvent = await realEvent(fay.id);
    const blanked = await until(async () => ((await count('SELECT count(*)::text AS n FROM consent_entries WHERE contact_id = $1', [fay.id])) === 0 ? true : null), 60_000);
    fayConsent = blanked === true ? 0 : await count('SELECT count(*)::text AS n FROM consent_entries WHERE contact_id = $1', [fay.id]);
    junkTaken = (await count('SELECT count(*)::text AS n FROM outbox_receipts WHERE consumer = $1 AND event_id = $2', [CONSENT, junk])) > 0;
  }, SLOW);

  it("regression: Consent's follower takes the junk event (its receipt is written) and is not stalled by it: the real erasure after it blanks her ledger entries", async () => {
    const real = (await count('SELECT count(*)::text AS n FROM outbox_receipts WHERE consumer = $1 AND event_id = $2', [CONSENT, fayEvent])) > 0;
    expect({ junkTaken, realTaken: real, fayConsent }).toEqual({ junkTaken: true, realTaken: true, fayConsent: 0 });
  });
  it("regression: the journal keeps no entry of the junk event, and a single-tenant restore's replay of Harbor's journal still runs", async () => {
    expect({ kept: await journaled(junk), restore: await reapplied() }).toEqual({ kept: 0, restore: 'ok' });
  });
});
