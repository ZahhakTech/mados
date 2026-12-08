// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { join, resolve } from 'node:path';
import type { SendProvider, SendRequest, SendResult } from '@mados/engine';
import { sendSeam, servedSendProvider } from '@mados/engine';
import { fakeProvider, paymentsSeam, servedPayments } from '@mados/payments';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { cloneTemplate, dropDatabase, endPool, type DatabaseTarget } from '../src/database.ts';
import { createFakeRelay } from '../src/fakes-relay.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const RELAY_URL = 'https://relay.mados.test';
const SECOND_OWNER = 'second-owner@harbor.example';

interface CallResult {
  ok: boolean;
  data?: unknown;
  error?: unknown;
}
interface Composition {
  runtime: { run(name: string, input: unknown, options: { tenant: Record<string, unknown>; surface: 'rest' }): Promise<CallResult> };
  close(): Promise<void>;
}

const logged: string[] = [];
const spied = vi.spyOn(console, 'log').mockImplementation((...line: unknown[]) => void logged.push(line.map(String).join(' ')));
afterAll(() => spied.mockRestore());

async function composed(database: DatabaseTarget, env: Record<string, string>): Promise<Composition> {
  const { compose } = (await import(join(ROOT, 'apps/api/src/compose.ts'))) as { compose: (config: unknown) => Promise<Composition> };
  const { readConfig } = (await import(join(ROOT, 'apps/api/src/config.ts'))) as { readConfig: (env: NodeJS.ProcessEnv, role: string) => unknown };
  return compose(
    readConfig(
      {
        ...process.env,
        MADOS_ENVIRONMENT: 'local',
        DATABASE_APP_URL: database.app,
        DATABASE_MIGRATOR_URL: database.migrator,
        MADOS_NEUTRAL_DOMAIN: 'brand-host.net',
        MADOS_HOOK_BASE: 'https://hooks.mados.test',
        MADOS_FILE_ORIGIN: 'https://files.mados.localhost',
        MADOS_FIRST_RUN_AGENCY: '',
        MADOS_FIRST_OPERATOR_EMAIL: '',
        MADOS_EMAIL_ZONE: 'mados.test',
        ...env,
      },
      'all',
    ),
  );
}

function relayServing(provider: SendProvider, payments = false): { env: Record<string, string>; stop: () => void } {
  const relay = createFakeRelay();
  relay.serveAt(RELAY_URL);
  relay.serve(sendSeam('email'), servedSendProvider(provider));
  if (payments) {
    relay.serve(
      paymentsSeam('stripe'),
      servedPayments(fakeProvider({ charge: (c) => Promise.resolve({ id: `ch_${c.idempotencyKey.length}_${Date.now()}` }), refund: () => Promise.reject(new Error('nothing here refunds')) })),
    );
  }
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (new URL(url).origin === RELAY_URL) return relay.fetch(input instanceof Request ? input : new Request(url, init));
    return realFetch(input, init);
  });
  return { env: { MADOS_RELAY_URL: RELAY_URL, MADOS_RELAY_KEY: `${relay.key.id}.${relay.key.secret}` }, stop: () => void vi.unstubAllGlobals() };
}

async function until<T>(find: () => T | undefined, ms: number): Promise<T | undefined> {
  const end = Date.now() + ms;
  for (;;) {
    const found = find();
    if (found !== undefined || Date.now() > end) return found;
    await new Promise((done) => setTimeout(done, 250));
  }
}

describe("our billing's email to two Owners, when a send does not go or its answer is lost", () => {
  let database: DatabaseTarget;
  let composition: Composition;
  let stop = (): void => undefined;
  let owner = { accountId: '', id: '', email: '', permissionVersion: 1 };
  const asked: SendRequest[] = [];
  const went: SendRequest[] = [];

  beforeAll(async () => {
    database = await cloneTemplate();
    const admin = new pg.Pool({ connectionString: database.admin, max: 1 });
    try {
      const found = await admin.query<{ account_id: string; id: string; email: string; permission_version: string }>(
        `SELECT u.account_id::text, u.id::text, u.email, u.permission_version::text FROM users u JOIN accounts a ON a.id = u.account_id WHERE a.name = 'Harbor' AND u.name = 'Owner of Harbor'`,
      );
      const row = found.rows[0];
      if (row === undefined) throw new Error('the seed has no Owner of Harbor');
      owner = { accountId: row.account_id, id: row.id, email: row.email, permissionVersion: Number(row.permission_version) };
      expect(owner.email < SECOND_OWNER, 'billing writes to the seeded Owner first').toBe(true);
      await admin.query(
        `WITH u AS (INSERT INTO users (account_id, id, email, name, reach) VALUES ($1, gen_random_uuid(), $2, 'Second Owner', 'all') RETURNING account_id, id)
         INSERT INTO account_user_roles (account_id, user_id, built_in) SELECT account_id, id, 'owner' FROM u`,
        [owner.accountId, SECOND_OWNER],
      );
      await admin.query(`INSERT INTO platform_objects (account_id, id, kind, data) VALUES (tenancy.install_account_id(), gen_random_uuid(), 'relay-own-payments', $1::jsonb)`, [
        JSON.stringify({ providerAccountId: 'acct_install_own' }),
      ]);
      await admin.query('UPDATE billing.accounts SET trial_used = true WHERE account_id = $1', [owner.accountId]);
    } finally {
      await endPool(admin);
    }

    const provider: SendProvider = {
      send: (request) => {
        asked.push(request);
        const first = asked.filter((a) => a.to === request.to && a.subject === request.subject).length === 1;
        let answer: SendResult = { status: 'sent', providerId: `relay-mail-${asked.length}` };
        if (first && request.to === SECOND_OWNER && (request.subject ?? '').startsWith('Invoice ')) answer = { status: 'throttled', retryAfterSeconds: 1 };
        else if (first && request.to === owner.email && (request.subject ?? '').startsWith('Receipt ')) answer = { status: 'uncertain' };
        if (answer.status !== 'throttled') went.push(request);
        return Promise.resolve(answer);
      },
      lookup: () => Promise.resolve(false),
    };
    const relayed = relayServing(provider, true);
    stop = relayed.stop;
    composition = await composed(database, { ...relayed.env, MADOS_BILLING: 'on' });
  }, 5 * 60_000);

  afterAll(async () => {
    await composition?.close();
    stop();
    if (database) await dropDatabase(database);
  });

  it('regression: each Owner gets the start invoice and its receipt once; only the Owner a send missed is tried again, under the same reference', async () => {
    const started = await composition.runtime.run(
      'billing.subscription.start',
      { planId: 'agency' },
      { tenant: { accountId: owner.accountId, subAccountId: null, principal: { kind: 'user', id: owner.id }, permissionVersion: owner.permissionVersion }, surface: 'rest' },
    );
    expect(started.ok, JSON.stringify(started.error ?? null)).toBe(true);
    const number = (started.data as { invoice: { number: string } | null }).invoice?.number ?? '';
    const invoice = `Invoice ${number} `;
    const receipt = `Receipt for invoice ${number}`;
    const reached = (to: string, subject: string) => went.filter((s) => s.to === to && (s.subject ?? '').startsWith(subject));
    const retried = await until(() => reached(SECOND_OWNER, invoice)[0], 240_000);
    const seen = () => JSON.stringify(asked.map((s) => [s.to, s.subject, s.ref]));
    expect(retried, `the second Owner's invoice never went; asked: ${seen()}; logged: ${logged.slice(-10).join('\n')}`).toBeDefined();
    await new Promise((done) => setTimeout(done, 15_000));

    expect(
      {
        'first Owner, invoice': reached(owner.email, invoice).length,
        'first Owner, receipt': reached(owner.email, receipt).length,
        'second Owner, invoice': reached(SECOND_OWNER, invoice).length,
        'second Owner, receipt': reached(SECOND_OWNER, receipt).length,
      },
      seen(),
    ).toEqual({ 'first Owner, invoice': 1, 'first Owner, receipt': 1, 'second Owner, invoice': 1, 'second Owner, receipt': 1 });
    expect(asked.filter((s) => s.to === owner.email && (s.subject ?? '').startsWith(receipt)).length, seen()).toBe(1);
    const secondTries = asked.filter((s) => s.to === SECOND_OWNER && (s.subject ?? '').startsWith(invoice));
    expect(secondTries.length, seen()).toBe(2);
    expect(new Set(secondTries.map((s) => s.ref)).size, seen()).toBe(1);
    expect(secondTries[0]?.ref.startsWith('platform:')).toBe(true);
    expect(secondTries[0]?.ref).not.toBe(reached(owner.email, invoice)[0]?.ref);
  }, 6 * 60_000);
});

describe("a 911 call's Notification whose email gets no answer", () => {
  let database: DatabaseTarget;
  let composition: Composition;
  let stop = (): void => undefined;
  const asked: SendRequest[] = [];
  let place = { accountId: '', acmeId: '', ownerId: '', ownerVersion: 1, samId: '', samEmail: '' };
  const title = `911 call from +15555550123 at ${Date.now()}`;

  beforeAll(async () => {
    database = await cloneTemplate();
    const admin = new pg.Pool({ connectionString: database.admin, max: 1 });
    try {
      const { rows } = await admin.query<{ account_id: string; acme_id: string; owner_id: string; owner_version: string; sam_id: string; sam_email: string }>(
        `SELECT a.id::text AS account_id, s.id::text AS acme_id, o.id::text AS owner_id, o.permission_version::text AS owner_version, u.id::text AS sam_id, u.email AS sam_email
           FROM accounts a JOIN sub_accounts s ON s.account_id = a.id AND s.name = 'Acme'
           JOIN users o ON o.account_id = a.id AND o.name = 'Owner of Harbor' JOIN users u ON u.account_id = a.id AND u.name = 'Sam'
          WHERE a.name = 'Harbor'`,
      );
      const row = rows[0];
      if (row === undefined) throw new Error('the seed has no Harbor, Acme, Owner of Harbor or Sam');
      place = { accountId: row.account_id, acmeId: row.acme_id, ownerId: row.owner_id, ownerVersion: Number(row.owner_version), samId: row.sam_id, samEmail: row.sam_email };
    } finally {
      await endPool(admin);
    }
    const relayed = relayServing({
      send: (request) => {
        asked.push(request);
        const answer: SendResult = (request.subject ?? '').startsWith(title) ? { status: 'uncertain' } : { status: 'sent', providerId: `relay-mail-${asked.length}` };
        return Promise.resolve(answer);
      },
      lookup: () => Promise.resolve(false),
    });
    stop = relayed.stop;
    composition = await composed(database, relayed.env);
  }, 5 * 60_000);

  afterAll(async () => {
    await composition?.close();
    stop();
    if (database) await dropDatabase(database);
  });

  it('regression: it is sent once, never again, and Needs attention says it may not have arrived', async () => {
    const owner = { accountId: place.accountId, subAccountId: place.acmeId, principal: { kind: 'user', id: place.ownerId }, permissionVersion: place.ownerVersion };
    const sent = await composition.runtime.run('notifications.send', { userIds: [place.samId], kind: 'emergency-call', title, body: 'Sam called 911 from the front desk.' }, { tenant: owner, surface: 'rest' });
    expect(sent.ok, JSON.stringify(sent.error ?? null)).toBe(true);
    const mailed = await until(() => asked.find((s) => s.to === place.samEmail && (s.subject ?? '').startsWith(title)), 60_000);
    expect(mailed, `no 911 email reached the provider; logged: ${logged.slice(-10).join('\n')}`).toBeDefined();
    const items = async () => {
      const listed = await composition.runtime.run('needs-attention.list', {}, { tenant: owner, surface: 'rest' });
      return listed.ok ? (listed.data as { items: { kind: string; title: string }[] }).items : [];
    };
    let raised: { kind: string; title: string } | undefined;
    const end = Date.now() + 30_000;
    while (raised === undefined && Date.now() < end) {
      raised = (await items()).find((i) => i.kind === 'urgent-email-failed' && i.title.includes(title));
      if (raised === undefined) await new Promise((done) => setTimeout(done, 500));
    }
    expect(raised, `Needs attention holds: ${JSON.stringify(await items())}`).toBeDefined();
    expect(raised?.title).toContain('may not have arrived');
    expect(asked.filter((s) => (s.subject ?? '').startsWith(title)).length, 'the 911 email is asked once: it may have gone').toBe(1);
  }, 4 * 60_000);
});
