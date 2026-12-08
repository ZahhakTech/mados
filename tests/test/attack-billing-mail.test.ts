// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createBilling, plansFromSettings } from '@mados/billing';
import { fakeProvider } from '@mados/payments';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cloneTemplate, dropDatabase, endPool, type DatabaseTarget } from '../src/database.ts';
import { boot, type Harness } from '../src/index.ts';
import { EARLY_PLAN_CODE } from '../src/modules/billing.ts';

let h: Harness;

beforeAll(async () => {
  h = await boot();
}, 10 * 60_000);

afterAll(async () => {
  await h?.close();
});

const HOUR = 60 * 60_000;

it('regression: a billing email that never goes is tried a limited number of times, then given up on, reported once, and never sent after', async () => {
  const subject = `Invoice MAIL-CAP-${Date.now()} from Billing`;
  const harbor = h.world.account('Harbor').id;
  h.fakes.email.failNext({ code: 'MessageRejected', message: 'Maximum sending rate exceeded.' }, 10_000);
  const errorsBefore = h.unexpectedErrors.length;
  await h.pools.admin.query(
    "INSERT INTO billing.mail (account_id, id, recipients, subject, body) VALUES ($1, gen_random_uuid(), '{accounts@harbor.example}', $2, 'Invoice MAIL-CAP for one month of the Agency Plan.')",
    [harbor, subject],
  );
  for (let n = 0; n < 24; n++) await h.clock.advance(HOUR);
  const reportsWhileFailing = h.unexpectedErrors.slice(errorsBefore).filter((e) => e.tool === 'billing.mail');
  h.fakes.email.failNext({ code: 'MessageRejected', message: '' }, 0);
  for (let n = 0; n < 3; n++) await h.clock.advance(HOUR);
  const reports = h.unexpectedErrors.slice(errorsBefore).filter((e) => e.tool === 'billing.mail');
  expect({
    'reported while failing': reportsWhileFailing.length,
    'reported in all': reports.length,
    'sent once the provider took email again': h.fakes.email.sent.filter((m) => m.subject === subject).length,
  }).toEqual({ 'reported while failing': 1, 'reported in all': 1, 'sent once the provider took email again': 0 });
  expect(String(reports[0]?.error)).toMatch(/Gave up .* after 8 tries/);
}, 10 * 60_000);

describe('billing jobs that stop, stall or overlap', () => {
  let database: DatabaseTarget | undefined;
  let admin: pg.Pool | undefined;
  let migrator: pg.Pool | undefined;

  beforeAll(async () => {
    database = await cloneTemplate();
    admin = new pg.Pool({ connectionString: database.admin, max: 2 });
    migrator = new pg.Pool({ connectionString: database.migrator, max: 6 });
  }, 5 * 60_000);

  afterAll(async () => {
    if (admin) await endPool(admin);
    if (migrator) await endPool(migrator);
    if (database) await dropDatabase(database);
  });

  const MINUTE = 60_000;

  function gate(): { opened: Promise<void>; open: () => void } {
    let open = (): void => undefined;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { opened, open };
  }

  async function mails(...lists: string[][]): Promise<string[]> {
    if (!admin) throw new Error('no database');
    const { rows } = await admin.query<{ id: string }>("SELECT id::text FROM accounts WHERE name = 'Harbor'");
    const harbor = rows[0]?.id;
    if (harbor === undefined) throw new Error('the seed has no Harbor Account');
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const subjects = lists.map((_, n) => `Invoice JOBS-${stamp}-${n} from Billing`);
    for (const [n, recipients] of lists.entries()) {
      await admin.query(
        `INSERT INTO billing.mail (account_id, id, recipients, subject, body, created_at) VALUES ($1, gen_random_uuid(), $2, $3, 'One month of the Agency Plan.', now() - make_interval(mins => $4))`,
        [harbor, recipients, subjects[n], lists.length - n],
      );
    }
    return subjects;
  }

  async function outcomes(subject: string): Promise<Record<string, string>> {
    if (!admin) throw new Error('no database');
    const { rows } = await admin.query<{ recipient: string; state: string }>(
      'SELECT s.recipient, s.state FROM billing.mail_sends s JOIN billing.mail m ON m.account_id = s.account_id AND m.id = s.mail_id WHERE m.subject = $1',
      [subject],
    );
    return Object.fromEntries(rows.map((r) => [r.recipient, r.state]));
  }

  function job(clock: { at: number }, ours: (subject: string) => boolean, asked: string[], reported: string[], send: (to: string) => Promise<unknown>) {
    const pool = migrator;
    if (!pool) throw new Error('no database');
    return createBilling({
      pools: { migrator: pool },
      provider: fakeProvider({ charge: () => Promise.reject(new Error('nothing is charged here')), refund: () => Promise.reject(new Error('nothing is refunded here')) }),
      plans: plansFromSettings({ MADOS_EARLY_AGENCY_CODE: EARLY_PLAN_CODE }),
      now: () => clock.at,
      sendEmail: (email) => {
        if (!ours(email.subject)) return Promise.resolve({});
        const to = email.to.join(',');
        asked.push(`${to}: ${email.subject}`);
        return send(to);
      },
      from: 'Billing <billing@billing.mados.example>',
      onError: (source, error) => {
        if (source === 'billing.mail') reported.push(String(error));
      },
    });
  }

  it("regression: the next job, once the stopped one's claim runs out, sends what it never began, and never sends again the one whose send began", async () => {
    const [invoice, receipt] = await mails(['owner@harbor.example', 'accounts@harbor.example'], ['owner@harbor.example']);
    if (invoice === undefined || receipt === undefined) throw new Error('no emails');
    const ours = (subject: string) => subject === invoice || subject === receipt;
    const asked: string[] = [];
    const reported: string[] = [];
    const clock = { at: Date.now() };
    void job(clock, ours, asked, reported, () => new Promise(() => undefined)).settle();
    await expect.poll(() => asked.length, { timeout: 30_000 }).toBe(1);
    const next = job(clock, ours, asked, reported, () => Promise.resolve({}));
    clock.at += MINUTE;
    await next.settle();
    const whileClaimed = [...asked];
    clock.at += 60 * MINUTE;
    await next.settle();
    clock.at += 60 * MINUTE;
    await next.settle();
    expect({ whileClaimed: whileClaimed.length, asked: [...asked].sort() }).toEqual({
      whileClaimed: 1,
      asked: [`owner@harbor.example: ${invoice}`, `accounts@harbor.example: ${invoice}`, `owner@harbor.example: ${receipt}`].sort(),
    });
  }, 5 * 60_000);

  it('regression: a send the stopped job began is kept unresolved and reported once, never recorded as sent and never sent again', async () => {
    const [invoice] = await mails(['owner@harbor.example']);
    if (invoice === undefined) throw new Error('no email');
    const asked: string[] = [];
    const reported: string[] = [];
    const clock = { at: Date.now() };
    void job(clock, (s) => s === invoice, asked, reported, () => new Promise(() => undefined)).settle();
    await expect.poll(() => asked.length, { timeout: 30_000 }).toBe(1);
    const next = job(clock, (s) => s === invoice, asked, reported, () => Promise.resolve({}));
    clock.at += 60 * MINUTE;
    await next.settle();
    clock.at += 60 * MINUTE;
    await next.settle();
    expect({ asked: asked.length, outcome: await outcomes(invoice), reported: reported.filter((r) => r.includes(invoice)).length }).toEqual({
      asked: 1,
      outcome: { 'owner@harbor.example': 'unresolved' },
      reported: 1,
    });
  }, 5 * 60_000);

  it('regression: a job that stalled past its claim never finishes an email another job took over; the send the other job left is reported unresolved', async () => {
    const [invoice] = await mails(['owner@harbor.example', 'accounts@harbor.example']);
    if (invoice === undefined) throw new Error('no email');
    const ours = (subject: string) => subject === invoice;
    const asked: string[] = [];
    const reported: string[] = [];
    const clock = { at: Date.now() };
    const stalled = gate();
    const a = job(clock, ours, asked, reported, (to) => (to === 'owner@harbor.example' ? stalled.opened.then(() => ({})) : Promise.resolve({}))).settle();
    await expect.poll(() => asked.length, { timeout: 30_000 }).toBe(1);
    clock.at += 11 * MINUTE;
    void job(clock, ours, asked, reported, (to) => (to === 'accounts@harbor.example' ? new Promise(() => undefined) : Promise.resolve({}))).settle();
    await expect.poll(() => asked.length, { timeout: 30_000 }).toBe(2);
    stalled.open();
    await a;
    clock.at += 11 * MINUTE;
    await job(clock, ours, asked, reported, () => Promise.resolve({})).settle();
    expect({ asked: [...asked].sort(), outcome: await outcomes(invoice), reported: reported.filter((r) => r.includes(invoice)).length }).toEqual({
      asked: [`accounts@harbor.example: ${invoice}`, `owner@harbor.example: ${invoice}`],
      outcome: { 'owner@harbor.example': 'sent', 'accounts@harbor.example': 'unresolved' },
      reported: 2,
    });
  }, 5 * 60_000);

  async function oldJob(at: Date, send: (to: string, subject: string) => Promise<unknown>, read: () => void, go: Promise<void>): Promise<void> {
    const pool = migrator;
    if (!pool) throw new Error('no database');
    const { rows: pending } = await pool.query<{ account_id: string; id: string; recipients: string[]; subject: string }>(
      `UPDATE billing.mail SET sent_at = now()
        WHERE (account_id, id) IN (
          SELECT m.account_id, m.id FROM billing.mail m
           WHERE m.sent_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM billing.mail_sends s WHERE s.account_id = m.account_id AND s.mail_id = m.id AND s.state = 'waiting' AND s.retry_at > $1)
           ORDER BY m.created_at LIMIT 200 FOR UPDATE OF m SKIP LOCKED)
        RETURNING account_id, id, recipients, subject`,
      [at],
    );
    const kept = new Map<string, Map<string, { state: string; attempts: number }>>();
    for (const mail of pending) {
      const { rows } = await pool.query<{ recipient: string; state: string; attempts: number }>('SELECT recipient, state, attempts FROM billing.mail_sends WHERE account_id = $1 AND mail_id = $2', [
        mail.account_id,
        mail.id,
      ]);
      kept.set(mail.id, new Map(rows.map((r) => [r.recipient, r])));
    }
    read();
    await go;
    for (const mail of pending) {
      const before = kept.get(mail.id) ?? new Map<string, { state: string; attempts: number }>();
      for (const to of new Set(mail.recipients)) {
        const was = before.get(to);
        if (was !== undefined && was.state !== 'waiting') continue;
        await pool.query(
          `INSERT INTO billing.mail_sends (account_id, mail_id, recipient, state, attempts, at) VALUES ($1, $2, $3, 'sending', $4, $5)
           ON CONFLICT (account_id, mail_id, recipient) DO UPDATE SET state = 'sending', attempts = EXCLUDED.attempts, retry_at = NULL, at = EXCLUDED.at`,
          [mail.account_id, mail.id, to, (was?.attempts ?? 0) + 1, at],
        );
        await send(to, mail.subject);
        await pool.query(`UPDATE billing.mail_sends SET state = 'sent', error = NULL WHERE account_id = $1 AND mail_id = $2 AND recipient = $3`, [mail.account_id, mail.id, to]);
      }
    }
  }

  it('regression: a job of the release before, running beside the new one as a deploy rolls over, never takes an email the new one holds', async () => {
    const [invoice] = await mails(['owner@harbor.example', 'accounts@harbor.example']);
    if (invoice === undefined) throw new Error('no email');
    const ours = (subject: string) => subject === invoice;
    const asked: string[] = [];
    const reported: string[] = [];
    const clock = { at: Date.now() };
    const held = gate();
    const fresh = job(clock, ours, asked, reported, (to) => (to === 'owner@harbor.example' ? held.opened.then(() => ({})) : Promise.resolve({}))).settle();
    await expect.poll(() => asked.length, { timeout: 30_000 }).toBe(1);
    let readIt = false;
    const go = gate();
    const old = oldJob(
      new Date(clock.at),
      (to, subject) => {
        if (ours(subject)) asked.push(`${to}: ${subject}`);
        return Promise.resolve();
      },
      () => {
        readIt = true;
      },
      go.opened,
    );
    await expect.poll(() => readIt, { timeout: 30_000 }).toBe(true);
    held.open();
    await fresh;
    go.open();
    await old;
    expect([...asked].sort()).toEqual([`accounts@harbor.example: ${invoice}`, `owner@harbor.example: ${invoice}`]);
  }, 5 * 60_000);
});
