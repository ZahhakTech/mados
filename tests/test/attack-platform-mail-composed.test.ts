// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import type { SendProvider, SendRequest } from '@mados/engine';
import { sendSeam, servedSendProvider } from '@mados/engine';
import { fakeProvider, paymentsSeam, servedPayments } from '@mados/payments';
import { productName } from '@mados/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { cloneTemplate, dropDatabase, endPool, type DatabaseTarget } from '../src/database.ts';
import { createFakeRelay, type FakeRelay } from '../src/fakes-relay.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const RELAY_URL = 'https://relay.mados.test';
const NEUTRAL = 'brand-host.net';
const ZONE = 'mados.test';
const BRAND = 'Harbor Digital';
const BRAND_HOST = 'app.harbor-digital.example';
const BILLING_NAME = `${productName()} Billing`;
const WAIT_MS = 45_000;

interface CallResult {
  ok: boolean;
  data?: unknown;
  error?: unknown;
}
interface Composition {
  fetch(request: Request): Promise<Response>;
  runtime: { run(name: string, input: unknown, options: { tenant: Record<string, unknown>; surface: 'rest' }): Promise<CallResult> };
  failures: { count: number };
  close(): Promise<void>;
}

const logged: string[] = [];

async function composed(database: DatabaseTarget, env: Record<string, string>, role: 'api' | 'all' = 'api'): Promise<Composition> {
  const { compose } = (await import(join(ROOT, 'apps/api/src/compose.ts'))) as { compose: (config: unknown) => Promise<Composition> };
  const { readConfig } = (await import(join(ROOT, 'apps/api/src/config.ts'))) as { readConfig: (env: NodeJS.ProcessEnv, role: string) => unknown };
  return compose(
    readConfig(
      {
        ...process.env,
        MADOS_ENVIRONMENT: 'local',
        DATABASE_APP_URL: database.app,
        DATABASE_MIGRATOR_URL: database.migrator,
        MADOS_NEUTRAL_DOMAIN: NEUTRAL,
        MADOS_HOOK_BASE: 'https://hooks.mados.test',
        MADOS_FILE_ORIGIN: 'https://files.mados.localhost',
        MADOS_FIRST_RUN_AGENCY: '',
        MADOS_FIRST_OPERATOR_EMAIL: '',
        MADOS_EMAIL_ZONE: ZONE,
        MADOS_RELAY_URL: '',
        MADOS_RELAY_KEY: '',
        ...env,
      },
      role,
    ),
  );
}

async function seeded(database: DatabaseTarget) {
  const pool = new pg.Pool({ connectionString: database.admin, max: 2 });
  try {
    const one = async <T extends pg.QueryResultRow>(text: string, values: unknown[]): Promise<T> => {
      const row = (await pool.query<T>(text, values)).rows[0];
      if (row === undefined) throw new Error(`the seed holds nothing for ${text} ${JSON.stringify(values)}`);
      return row;
    };
    const account = await one<{ id: string }>('SELECT id::text FROM accounts WHERE name = $1', ['Harbor']);
    const acme = await one<{ id: string }>('SELECT id::text FROM sub_accounts WHERE account_id = $1 AND name = $2', [account.id, 'Acme']);
    const user = (name: string) => one<{ id: string; email: string; permission_version: string }>('SELECT id::text, email, permission_version::text FROM users WHERE account_id = $1 AND name = $2', [account.id, name]);
    const owner = await user('Owner of Harbor');
    const sam = await user('Sam');
    const as = (who: { id: string; permission_version: string }, subAccountId: string | null) => ({ accountId: account.id, subAccountId, principal: { kind: 'user', id: who.id }, permissionVersion: Number(who.permission_version) });
    return { accountId: account.id, acmeId: acme.id, sam, owner, ownerAt: (subAccountId: string | null) => as(owner, subAccountId) };
  } finally {
    await endPool(pool);
  }
}

async function until<T>(find: () => T | undefined, ms = WAIT_MS): Promise<T | undefined> {
  const end = Date.now() + ms;
  for (;;) {
    const found = find();
    if (found !== undefined || Date.now() > end) return found;
    await new Promise((done) => setTimeout(done, 250));
  }
}

function ok(result: CallResult, what: string): unknown {
  expect(result.ok, `${what}: ${JSON.stringify(result.error ?? null)}`).toBe(true);
  return result.data;
}

function fromTheBrand(sent: SendRequest): void {
  expect(sent.fromName).toBe(BRAND);
  expect(sent.from ?? '').toMatch(/^[^@\s]+@[^@\s]+\.[^@\s]+$/);
  expect(sent.from?.endsWith(`.${NEUTRAL}`), `from ${sent.from ?? '(none)'}`).toBe(false);
}

const spied = vi.spyOn(console, 'log').mockImplementation((...line: unknown[]) => void logged.push(line.map(String).join(' ')));
afterAll(() => spied.mockRestore());

function relayForMail(): { relay: FakeRelay; sent: SendRequest[]; env: Record<string, string>; stop(): void } {
  const relay = createFakeRelay();
  relay.serveAt(RELAY_URL);
  const sent: SendRequest[] = [];
  const provider: SendProvider = {
    send: (request) => {
      sent.push(request);
      return Promise.resolve({ status: 'sent', providerId: `relay-mail-${sent.length}` });
    },
    lookup: () => Promise.resolve(false),
  };
  relay.serve(sendSeam('email'), servedSendProvider(provider));
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (new URL(url).origin === RELAY_URL) return relay.fetch(input instanceof Request ? input : new Request(url, init));
    return realFetch(input, init);
  });
  return { relay, sent, env: { MADOS_RELAY_URL: RELAY_URL, MADOS_RELAY_KEY: `${relay.key.id}.${relay.key.secret}` }, stop: () => void vi.unstubAllGlobals() };
}

describe('with the relay as the install email provider', () => {
  let database: DatabaseTarget;
  let composition: Composition;
  let relayed: ReturnType<typeof relayForMail>;
  let relay: FakeRelay;
  let place: Awaited<ReturnType<typeof seeded>>;
  let sent: SendRequest[] = [];

  beforeAll(async () => {
    database = await cloneTemplate();
    place = await seeded(database);
    relayed = relayForMail();
    ({ relay, sent } = relayed);
    composition = await composed(database, relayed.env);
  }, 5 * 60_000);

  afterAll(async () => {
    await composition?.close();
    relayed?.stop();
    if (database) await dropDatabase(database);
  });

  const to = (address: string) => () => sent.find((s) => s.to === address);

  it('regression: users.invite at Account scope sends the invitation through the email provider, from the Brand, with its link', async () => {
    const email = `invited-${randomBytes(4).toString('hex')}@example.com`;
    ok(await composition.runtime.run('users.invite', { email, role: { builtIn: 'user' }, reach: { subAccountIds: [place.acmeId] } }, { tenant: place.ownerAt(null), surface: 'rest' }), 'inviting at Account scope');
    const mail = await until(to(email));
    expect(mail, `no email to ${email} reached the provider; the relay was asked: ${JSON.stringify(relay.calls.map((c) => [c.seam, c.method, c.status]))}; logged: ${logged.slice(-15).join('\n')}`).toBeDefined();
    if (!mail) return;
    fromTheBrand(mail);
    expect(mail.channel).toBe('email');
    expect(`${mail.body}\n${mail.html ?? ''}`).toContain(`https://${BRAND_HOST}/auth/invitations/open?token=`);
  }, 120_000);

  it('regression: users.invite in a Sub-account sends the invitation through the email provider, from the Brand, with its link', async () => {
    const email = `invited-${randomBytes(4).toString('hex')}@example.com`;
    ok(await composition.runtime.run('users.invite', { email, role: { builtIn: 'user' } }, { tenant: place.ownerAt(place.acmeId), surface: 'rest' }), 'inviting in Acme');
    const mail = await until(to(email));
    expect(mail, `no email to ${email} reached the provider; the relay was asked: ${JSON.stringify(relay.calls.map((c) => [c.seam, c.method, c.status]))}; logged: ${logged.slice(-15).join('\n')}`).toBeDefined();
    if (!mail) return;
    fromTheBrand(mail);
    expect(`${mail.body}\n${mail.html ?? ''}`).toContain(`https://${BRAND_HOST}/auth/invitations/open?token=`);
  }, 120_000);

  it("regression: a password reset asked on the Brand's host sends the User the reset link through the email provider", async () => {
    const answer = await composition.fetch(
      new Request(`https://${BRAND_HOST}/auth/password-reset/request`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: place.sam.email }) }),
    );
    expect(answer.status, await answer.clone().text()).toBe(200);
    const mail = await until(() => sent.find((s) => s.to === place.sam.email && s.body.includes('/auth/password-reset/open?token=')));
    expect(mail, `no reset email to ${place.sam.email} reached the provider; logged: ${logged.slice(-15).join('\n')}`).toBeDefined();
    if (!mail) return;
    fromTheBrand(mail);
    expect(mail.body).toContain(`https://${BRAND_HOST}/auth/password-reset/open?token=`);
  }, 120_000);

  it("regression: a Notification to another User, who keeps the default choices (email on), reaches them through the email provider", async () => {
    const title = `A lead is waiting ${randomBytes(3).toString('hex')}`;
    ok(await composition.runtime.run('notifications.send', { userIds: [place.sam.id], kind: 'workflow', title, body: 'Call Ada back today.' }, { tenant: place.ownerAt(place.acmeId), surface: 'rest' }), 'notifying Sam');
    const mail = await until(() => sent.find((s) => s.to === place.sam.email && (s.subject ?? '').includes(title)));
    expect(mail, `no Notification email to ${place.sam.email} reached the provider; logged: ${logged.slice(-15).join('\n')}`).toBeDefined();
    if (!mail) return;
    fromTheBrand(mail);
    expect(mail.body).toContain('Call Ada back today.');
  }, 120_000);
});

describe("our billing's email, with the relay as the install email provider and as its payment platform", () => {
  let database: DatabaseTarget;
  let composition: Composition;
  let relayed: ReturnType<typeof relayForMail>;
  let place: Awaited<ReturnType<typeof seeded>>;
  const charged: { amountMicros: number; idempotencyKey: string }[] = [];

  beforeAll(async () => {
    database = await cloneTemplate();
    place = await seeded(database);
    relayed = relayForMail();
    const platform = fakeProvider({
      charge: (c) => {
        charged.push({ amountMicros: c.amountMicros, idempotencyKey: c.idempotencyKey });
        return Promise.resolve({ id: `ch_${charged.length}` });
      },
      refund: () => Promise.reject(new Error('nothing here refunds')),
    });
    relayed.relay.serve(paymentsSeam('stripe'), servedPayments(platform));
    const admin = new pg.Pool({ connectionString: database.admin, max: 1 });
    try {
      await admin.query(
        `INSERT INTO platform_objects (account_id, id, kind, data) VALUES (tenancy.install_account_id(), gen_random_uuid(), 'relay-own-payments', $1::jsonb)`,
        [JSON.stringify({ providerAccountId: 'acct_install_own' })],
      );
      await admin.query('UPDATE billing.accounts SET trial_used = true WHERE account_id = $1', [place.accountId]);
    } finally {
      await endPool(admin);
    }
    composition = await composed(database, { ...relayed.env, MADOS_BILLING: 'on' }, 'all');
  }, 5 * 60_000);

  afterAll(async () => {
    await composition?.close();
    relayed?.stop();
    if (database) await dropDatabase(database);
  });

  it('regression: starting a Plan sends the Owner the start invoice and its receipt through the email provider, from our billing address', async () => {
    const started = ok(await composition.runtime.run('billing.subscription.start', { planId: 'agency' }, { tenant: place.ownerAt(null), surface: 'rest' }), 'starting the Agency Plan') as { invoice: { number: string; status: string } | null };
    expect(started.invoice?.status).toBe('paid');
    expect(charged.length, 'the relay platform charged the start invoice').toBeGreaterThan(0);
    const number = started.invoice?.number ?? '';
    const billed = (subject: string) => () => relayed.sent.find((s) => s.to === place.owner.email && s.subject === subject);
    const invoice = await until(billed(`Invoice ${number} from ${BILLING_NAME}`), 150_000);
    const receipt = await until(billed(`Receipt for invoice ${number}`), 30_000);
    const seen = relayed.sent.map((s) => [s.to, s.subject]);
    expect(invoice, `no invoice email to ${place.owner.email} reached the provider; it took ${JSON.stringify(seen)}; logged: ${logged.slice(-15).join('\n')}`).toBeDefined();
    expect(receipt, `no receipt email to ${place.owner.email} reached the provider; it took ${JSON.stringify(seen)}`).toBeDefined();
    for (const mail of [invoice, receipt]) {
      expect(mail?.from).toBe(`billing@send.${ZONE}`);
      expect(mail?.fromName).toBe(BILLING_NAME);
    }
    expect(invoice?.body).toContain(`Invoice ${number}`);
    expect(receipt?.body).toContain(`for invoice ${number}`);
  }, 240_000);
});

describe('with no email provider set up at all (no relay, no SES)', () => {
  let database: DatabaseTarget;
  let composition: Composition;
  let place: Awaited<ReturnType<typeof seeded>>;

  beforeAll(async () => {
    database = await cloneTemplate();
    place = await seeded(database);
    composition = await composed(database, {});
  }, 5 * 60_000);

  afterAll(async () => {
    await composition?.close();
    if (database) await dropDatabase(database);
  });

  it("regression: the platform worker's invitation that cannot go is reported as the composition's failure, not dropped in silence", async () => {
    const email = `invited-${randomBytes(4).toString('hex')}@example.com`;
    const before = composition.failures.count;
    const from = logged.length;
    ok(await composition.runtime.run('users.invite', { email, role: { builtIn: 'user' } }, { tenant: place.ownerAt(place.acmeId), surface: 'rest' }), 'inviting in Acme');
    const reported = await until(() =>
      logged.slice(from).find((line) => {
        try {
          const entry = JSON.parse(line) as { severity?: string; source?: string; error?: string; stack_trace?: string };
          return entry.severity === 'ERROR' && entry.source === 'platform.worker' && /email/i.test(entry.error ?? entry.stack_trace ?? '');
        } catch {
          return false;
        }
      }),
    );
    expect(reported, `nothing reported the invitation's email failing; logged since the call: ${logged.slice(from).slice(-15).join('\n')}`).toBeDefined();
    expect(composition.failures.count).toBeGreaterThan(before);
  }, 120_000);
});
