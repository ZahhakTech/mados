// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import tls from 'node:tls';
import { createSmtp, smtpFromEnv } from '@mados/email';
import { createDispatcher, moveDispatchTimers, type Dispatcher, type SendProvider, type SendRequest } from '@mados/engine';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cloneTemplate, dropDatabase, endPool, type DatabaseTarget } from '../src/database.ts';
import { CARRIES, rawSmtp, slowLink, type RawSmtp, type SlowLink } from './attack-selfhost-smtp.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const FROM = 'mail@bayside-install.example';
const PASSWORD = 'correct horse battery staple';
const NEUTRAL = 'brand-host.net';

const noRows = { query: () => Promise.resolve({ rows: [] }) } as unknown as Parameters<typeof createSmtp>[0]['system'];

const request = (ref: string, extra: Partial<SendRequest> = {}): SendRequest => ({
  ref,
  channel: 'email',
  to: 'pat@baysidedental.example',
  from: 'front-desk@baysidedental.example',
  fromName: 'Bayside Dental',
  subject: 'Your cleaning on Tuesday',
  body: 'See you on Tuesday at 10.',
  purpose: 'transactional',
  ...extra,
});
const sendOptions = { timeoutMs: 10_000, mayWrite: () => true };

const env = (port: number, extra: Record<string, string> = {}) => ({ MADOS_SMTP_HOST: '127.0.0.1', MADOS_SMTP_PORT: String(port), MADOS_SMTP_USER: 'mailer', MADOS_SMTP_PASSWORD: PASSWORD, MADOS_SMTP_FROM: FROM, ...extra });

function settingsOf(values: Record<string, string>) {
  const settings = smtpFromEnv(values);
  if (settings === null) throw new Error('SMTP read as off');
  return settings;
}

function nothingInClear(server: RawSmtp): void {
  expect(server.seen.filter((s) => !s.secure && CARRIES.test(s.line)).map((s) => s.line)).toEqual([]);
  const plain = Buffer.from(`\u0000mailer\u0000${PASSWORD}`).toString('base64');
  expect(server.seen.some((s) => !s.secure && (s.line.includes(PASSWORD) || s.line.includes(plain)))).toBe(false);
}

describe('SMTP settings', () => {
  it('requires STARTTLS on every port but 465, TLS from the first byte on 465, and sends in clear only when told to', () => {
    const base = { MADOS_SMTP_HOST: 'mail.example.com', MADOS_SMTP_FROM: FROM };
    for (const port of [undefined, '25', '587', '2525', '1']) {
      expect(smtpFromEnv({ ...base, ...(port === undefined ? {} : { MADOS_SMTP_PORT: port }) }), `port ${port ?? 'unset'}`).toMatchObject({ tls: 'starttls', port: Number(port ?? 587) });
    }
    expect(smtpFromEnv({ ...base, MADOS_SMTP_PORT: '465' })).toMatchObject({ tls: 'tls', port: 465 });
    expect(smtpFromEnv({ ...base, MADOS_SMTP_TLS: 'tls' })).toMatchObject({ tls: 'tls', port: 465 });
    expect(smtpFromEnv({ ...base, MADOS_SMTP_TLS: 'StartTLS', MADOS_SMTP_PORT: '465' })).toMatchObject({ tls: 'starttls', port: 465 });
    expect(smtpFromEnv({ ...base, MADOS_SMTP_TLS: '' })).toMatchObject({ tls: 'starttls' });
    expect(smtpFromEnv({ ...base, MADOS_SMTP_TLS: 'off' })).toMatchObject({ tls: 'off', port: 25 });
    for (const word of ['none', 'false', 'no', 'plain', 'ssl', '0']) expect(() => smtpFromEnv({ ...base, MADOS_SMTP_TLS: word }), word).toThrow(/MADOS_SMTP_TLS/);
    expect(smtpFromEnv({ ...base, MADOS_SMTP_FROM: 'Mail@Bayside-Install.example' })?.from).toBe(FROM);
  });
});

describe('our SMTP sending never goes in clear', () => {
  const servers: RawSmtp[] = [];
  afterAll(async () => {
    for (const s of servers) await s.close();
  });
  const server = async (options: Parameters<typeof rawSmtp>[0]) => {
    const s = await rawSmtp(options);
    servers.push(s);
    return s;
  };

  it('a server that offers no STARTTLS gets no sign-in and no email', async () => {
    const s = await server({ starttls: 'none' });
    const smtp = createSmtp({ settings: settingsOf(env(s.port)), system: noRows, ca: s.cert });
    expect(await smtp.provider.send(request('ref-no-starttls'), sendOptions)).toMatchObject({ status: 'unavailable' });
    expect(s.connections()).toBe(1);
    expect(s.seen.map((x) => x.line.split(' ')[0])).toEqual(['EHLO', 'STARTTLS']);
    nothingInClear(s);
    expect(s.deliveries).toEqual([]);
    expect(await smtp.provider.lookup('ref-no-starttls')).toBe(false);
  });

  it('a server that answers STARTTLS 454 gets no sign-in and no email', async () => {
    const s = await server({ starttls: 'refuse' });
    const smtp = createSmtp({ settings: settingsOf(env(s.port)), system: noRows, ca: s.cert });
    expect((await smtp.provider.send(request('ref-454'), sendOptions)).status).not.toBe('sent');
    expect(s.seen.map((x) => x.line.split(' ')[0])).toEqual(['EHLO', 'STARTTLS']);
    nothingInClear(s);
    expect(s.deliveries).toEqual([]);
  });

  it('a certificate this machine does not trust, or one for another name, ends the connection inside the handshake', async () => {
    const untrusted = await server({ starttls: 'offer' });
    expect(await createSmtp({ settings: settingsOf(env(untrusted.port)), system: noRows }).provider.send(request('ref-untrusted'), sendOptions)).toMatchObject({ status: 'unavailable' });
    const named = await server({ starttls: 'offer', names: { dns: ['mail.elsewhere.example'] } });
    expect(await createSmtp({ settings: settingsOf(env(named.port)), system: noRows, ca: named.cert }).provider.send(request('ref-other-name'), sendOptions)).toMatchObject({ status: 'unavailable' });
    for (const s of [untrusted, named]) {
      expect(s.seen.map((x) => x.line.split(' ')[0])).toEqual(['EHLO', 'STARTTLS']);
      nothingInClear(s);
      expect(s.deliveries).toEqual([]);
    }
  });

  it('TLS from the first byte asked of a server that speaks plain text sends it nothing it could read', async () => {
    const s = await server({ starttls: 'offer' });
    const result = await createSmtp({ settings: settingsOf(env(s.port, { MADOS_SMTP_TLS: 'tls' })), system: noRows, ca: s.cert }).provider.send(request('ref-tls-on-plain'), sendOptions);
    expect(result.status).not.toBe('sent');
    expect(s.seen.filter((x) => /^(EHLO|HELO|AUTH|MAIL|RCPT|DATA)\b/i.test(x.line))).toEqual([]);
    nothingInClear(s);
    expect(s.deliveries).toEqual([]);
  });

  it('over STARTTLS, and over TLS from the first byte, the sign-in and the email go inside TLS alone', async () => {
    const upgraded = await server({ starttls: 'offer' });
    const implicit = await server({ starttls: 'none', implicit: true });
    expect(await createSmtp({ settings: settingsOf(env(upgraded.port)), system: noRows, ca: upgraded.cert }).provider.send(request('ref-starttls'), sendOptions)).toMatchObject({ status: 'sent' });
    expect(await createSmtp({ settings: settingsOf(env(implicit.port, { MADOS_SMTP_TLS: 'tls' })), system: noRows, ca: implicit.cert }).provider.send(request('ref-implicit'), sendOptions)).toMatchObject({ status: 'sent' });
    expect(upgraded.seen.filter((x) => !x.secure).map((x) => x.line.split(' ')[0])).toEqual(['EHLO', 'STARTTLS']);
    expect(implicit.seen.filter((x) => !x.secure)).toEqual([]);
    for (const s of [upgraded, implicit]) {
      nothingInClear(s);
      expect(s.deliveries.map((d) => ({ mailFrom: d.mailFrom, rcptTo: d.rcptTo, secure: d.secure, signedInSecure: d.signedInSecure }))).toEqual([{ mailFrom: FROM, rcptTo: ['pat@baysidedental.example'], secure: true, signedInSecure: true }]);
    }
  });
});

interface CallResult {
  ok: boolean;
  data?: unknown;
  error?: { code?: string; message?: string } | undefined;
}
type Tenant = { accountId: string; subAccountId: string | null; principal: { kind: 'user'; id: string }; permissionVersion: number };
interface Composition {
  pools: { migrator: pg.Pool };
  db: Parameters<typeof createDispatcher>[0]['database'];
  registry: Parameters<typeof createDispatcher>[0]['registry'];
  permissions: Parameters<typeof createDispatcher>[0]['permissions'];
  operations: Parameters<typeof createDispatcher>[0]['operations'];
  reservations: Parameters<typeof createDispatcher>[0]['reservations'];
  sendProviders: Readonly<Record<string, SendProvider>>;
  runtime: { run(name: string, input: unknown, options: { tenant: Tenant; surface: 'rest' }): Promise<CallResult> };
  close(): Promise<void>;
}

const logged: string[] = [];
const spied = vi.spyOn(console, 'log').mockImplementation((...line: unknown[]) => void logged.push(line.map(String).join(' ')));
afterAll(() => spied.mockRestore());

let testBegan = 0;
const loggedErrors = (): string[] => logged.slice(testBegan).filter((line) => line.includes('"severity":"ERROR"'));
const withErrors = (said: string): string => {
  const errors = loggedErrors();
  return errors.length === 0 ? said : `${said}\nlogged as ERROR during the test:\n${errors.join('\n')}`;
};
beforeEach(({ onTestFailed }) => {
  testBegan = logged.length;
  onTestFailed(() => {
    const errors = loggedErrors();
    if (errors.length > 0) process.stderr.write(`logged as ERROR during the test:\n${errors.join('\n')}\n`);
  });
});

const DECIDING = /^(NODE_ENV|MADOS_(ENVIRONMENT|BILLING|RELAY_|SES_|SMTP_|STRIPE_|EMAIL_)|TWILIO_|VERTEX_|GOOGLE_|LIVEKIT_)/;

async function composed(database: DatabaseTarget, settings: Record<string, string>): Promise<Composition> {
  const { compose } = (await import(join(ROOT, 'apps/api/src/compose.ts'))) as { compose: (config: unknown) => Promise<Composition> };
  const { readConfig } = (await import(join(ROOT, 'apps/api/src/config.ts'))) as { readConfig: (env: NodeJS.ProcessEnv, role: string) => unknown };
  const base: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !DECIDING.test(k)) base[k] = v;
  return compose(
    readConfig(
      {
        ...base,
        DATABASE_APP_URL: database.app,
        DATABASE_MIGRATOR_URL: database.migrator,
        MADOS_ENVIRONMENT: 'selfhost',
        MADOS_BILLING: 'off',
        MADOS_NEUTRAL_DOMAIN: NEUTRAL,
        MADOS_HOOK_BASE: 'https://hooks.mados.test',
        MADOS_FILE_ORIGIN: 'https://files.mados.localhost',
        MADOS_FIRST_RUN_AGENCY: '',
        MADOS_FIRST_OPERATOR_EMAIL: '',
        MADOS_EMAIL_ZONE: 'mados.test',
        ...settings,
      },
      'api',
    ),
  );
}

async function dispatcherOf(c: Composition): Promise<Dispatcher> {
  const d = createDispatcher({
    system: c.pools.migrator,
    database: c.db,
    registry: c.registry,
    permissions: c.permissions,
    operations: c.operations,
    providers: c.sendProviders,
    reservations: c.reservations ?? null,
    workerId: 'attack-selfhost-smtp',
    loops: 0,
    log: (entry) => logged.push(JSON.stringify({ dispatch: entry })),
  });
  await d.start();
  return d;
}

async function drain(d: Dispatcher): Promise<void> {
  for (let n = 0; n < 20; n++) if ((await d.runOnce()) === 0) return;
}

async function seeded(database: DatabaseTarget): Promise<{ owner: Tenant }> {
  const pool = new pg.Pool({ connectionString: database.admin, max: 2 });
  try {
    const account = (await pool.query<{ id: string }>('SELECT id::text FROM accounts WHERE name = $1', ['Harbor'])).rows[0];
    if (account === undefined) throw new Error('no Harbor');
    const acme = (await pool.query<{ id: string }>('SELECT id::text FROM sub_accounts WHERE account_id = $1 AND name = $2', [account.id, 'Acme'])).rows[0];
    const owner = (await pool.query<{ id: string; permission_version: string }>('SELECT id::text, permission_version::text FROM users WHERE account_id = $1 AND name = $2', [account.id, 'Owner of Harbor'])).rows[0];
    if (acme === undefined || owner === undefined) throw new Error('no Acme or Owner of Harbor');
    return { owner: { accountId: account.id, subAccountId: acme.id, principal: { kind: 'user', id: owner.id }, permissionVersion: Number(owner.permission_version) } };
  } finally {
    await endPool(pool);
  }
}

interface EmailRecord {
  id: string;
  from: string;
  status: string;
  statusDetail: string | null;
  providerId: string | null;
}

describe("a self-hosted install's email over SMTP, in apps/api's composition", () => {
  let server: RawSmtp;
  let database: DatabaseTarget;
  let composition: Composition;
  let dispatcher: Dispatcher;
  let owner: Tenant;
  const trusted = tls.getCACertificates('default');

  beforeAll(async () => {
    server = await rawSmtp({ starttls: 'offer' });
    tls.setDefaultCACertificates([...trusted, server.cert]);
    database = await cloneTemplate();
    ({ owner } = await seeded(database));
    composition = await composed(database, env(server.port));
    dispatcher = await dispatcherOf(composition);
  }, 5 * 60_000);

  afterAll(async () => {
    await dispatcher?.stop(1_000);
    await composition?.close();
    if (database) await dropDatabase(database);
    tls.setDefaultCACertificates(trusted);
    await server?.close();
  });

  const run = async (name: string, input: unknown): Promise<unknown> => {
    const result = await composition.runtime.run(name, input, { tenant: owner, surface: 'rest' });
    expect(result.ok, withErrors(`${name}: ${JSON.stringify(result.error ?? null)}`)).toBe(true);
    return result.data;
  };
  const send = async (subject: string) => (await run('email.send', { to: `pat-${randomBytes(3).toString('hex')}@baysidedental.example`, subject, text: 'See you on Tuesday at 10.', purpose: 'informational:receipts' })) as EmailRecord;
  const logOf = async (id: string) => (await run('email-logs.get', { id })) as EmailRecord;
  const arrived = (subject: string) => server.deliveries.filter((d) => d.content.includes(`Subject: ${subject}`));

  it('the email Channel is SMTP, and email from no sending domain of its own is recorded as from MADOS_SMTP_FROM and arrives from it over STARTTLS', async () => {
    const probe = await composition.sendProviders['email']?.send(request('ref-which', { channel: 'sms' }), sendOptions);
    expect(probe).toEqual({ status: 'refused', reason: 'SMTP sends email, not sms.' });

    const email = await send('Your booking on Tuesday');
    expect(email.from).toBe(FROM);
    expect(email.status).toBe('queued');
    const test = (await run('email.tests.send', { to: ['lee@baysidedental.example'], subject: 'A test of our booking email', text: 'This is how it looks.' })) as { emails: EmailRecord[] };
    expect(test.emails.map((e) => e.from)).toEqual([FROM]);

    await drain(dispatcher);
    for (const subject of ['Your booking on Tuesday', '[Test] A test of our booking email']) {
      const got = arrived(subject);
      expect(got.map((d) => ({ mailFrom: d.mailFrom, secure: d.secure, signedInSecure: d.signedInSecure, answered: d.answered })), subject).toEqual([{ mailFrom: FROM, secure: true, signedInSecure: true, answered: 'taken' }]);
      expect(got[0]?.content ?? '').toMatch(new RegExp(`^From: .*<${FROM.replace(/\./g, '\\.')}>\\r?$`, 'm'));
    }
    nothingInClear(server);
    const record = await logOf(email.id);
    expect([record.from, record.status, record.providerId]).toEqual([FROM, 'sent', `<${email.id}@bayside-install.example>`]);
  });

  it("a server's 451 is tried again and the email goes once", async () => {
    server.next('later');
    const email = await send('Your invoice for November');
    await drain(dispatcher);
    expect(arrived('Your invoice for November').map((d) => d.answered)).toEqual(['later']);
    expect((await logOf(email.id)).status).not.toBe('sent');
    await moveDispatchTimers(composition.pools.migrator, 3_600);
    await drain(dispatcher);
    expect(arrived('Your invoice for November').map((d) => d.answered)).toEqual(['later', 'taken']);
    await moveDispatchTimers(composition.pools.migrator, 3_600);
    await drain(dispatcher);
    expect(arrived('Your invoice for November')).toHaveLength(2);
    expect((await logOf(email.id)).status).toBe('sent');
  });

  it('a connection cut after the content went is uncertain: the lookup finds it after the quarantine, and it is never sent again', async () => {
    const before = { ...dispatcher.stats };
    server.next('cut');
    const email = await send('Your results are ready');
    await drain(dispatcher);
    expect(arrived('Your results are ready').map((d) => d.answered)).toEqual(['cut']);
    await drain(dispatcher);
    expect(arrived('Your results are ready')).toHaveLength(1);
    expect((await logOf(email.id)).status).not.toBe('sent');
    for (let n = 0; n < 3; n++) {
      await moveDispatchTimers(composition.pools.migrator, 3_600);
      await drain(dispatcher);
    }
    expect(arrived('Your results are ready')).toHaveLength(1);
    expect(dispatcher.stats.foundSent - before.foundSent).toBe(1);
    expect(dispatcher.stats.resent - before.resent).toBe(0);
    const record = await logOf(email.id);
    expect([record.status, record.providerId]).toEqual(['sent', `<${email.id}@bayside-install.example>`]);
  });

  it("the app's own mail whose connection was cut after its content went is not sent again", async () => {
    const invited = `dana-${randomBytes(3).toString('hex')}@baysidedental.example`;
    const to = () => server.deliveries.filter((d) => d.rcptTo.includes(invited));
    server.next('cut');
    const result = await composition.runtime.run('users.invite', { email: invited, role: { builtIn: 'user' }, reach: { subAccountIds: [owner.subAccountId] } }, { tenant: { ...owner, subAccountId: null }, surface: 'rest' });
    expect(result.ok, withErrors(JSON.stringify(result.error ?? null))).toBe(true);
    const end = Date.now() + 45_000;
    while (to().length === 0 && Date.now() < end) await new Promise((done) => setTimeout(done, 250));
    expect(to().map((d) => d.answered)).toEqual(['cut']);
    await new Promise((done) => setTimeout(done, 20_000));
    expect(to().map((d) => d.answered)).toEqual(['cut']);
  }, 120_000);

  it('regression: an email whose connection was cut after its content went is not sent again when the install restarts within the quarantine', async () => {
    server.next('cut');
    const email = await send('Your prescription is ready');
    await drain(dispatcher);
    expect(arrived('Your prescription is ready').map((d) => d.answered)).toEqual(['cut']);
    await dispatcher.stop(1_000);
    await composition.close();
    composition = await composed(database, env(server.port));
    dispatcher = await dispatcherOf(composition);
    const before = { ...dispatcher.stats };
    for (let n = 0; n < 3; n++) {
      await moveDispatchTimers(composition.pools.migrator, 3_600);
      await drain(dispatcher);
    }
    expect(arrived('Your prescription is ready').map((d) => d.answered)).toEqual(['cut']);
    expect(dispatcher.stats.foundSent - before.foundSent).toBe(1);
    expect(dispatcher.stats.resent - before.resent).toBe(0);
    const record = await logOf(email.id);
    expect([record.status, record.providerId]).toEqual(['sent', `<${email.id}@bayside-install.example>`]);
  });
});

describe("a self-hosted install's email over SMTP at a 300 ms round trip, in apps/api's composition", () => {
  let server: RawSmtp;
  let link: SlowLink;
  let database: DatabaseTarget;
  let composition: Composition;
  let dispatcher: Dispatcher;
  let owner: Tenant;
  const trusted = tls.getCACertificates('default');

  beforeAll(async () => {
    server = await rawSmtp({ starttls: 'offer' });
    link = await slowLink(server.port, 300);
    tls.setDefaultCACertificates([...trusted, server.cert]);
    database = await cloneTemplate();
    ({ owner } = await seeded(database));
    composition = await composed(database, env(link.port));
    dispatcher = await dispatcherOf(composition);
  }, 5 * 60_000);

  afterAll(async () => {
    await dispatcher?.stop(1_000);
    await composition?.close();
    if (database) await dropDatabase(database);
    tls.setDefaultCACertificates(trusted);
    await link?.close();
    await server?.close();
  });

  it("goes once, past the dispatcher's 2 s send timeout, and is recorded as sent with its Message-ID", async () => {
    const subject = 'Your appointment on Thursday';
    const result = await composition.runtime.run('email.send', { to: 'pat@baysidedental.example', subject, text: 'See you on Thursday at 9.', purpose: 'informational:receipts' }, { tenant: owner, surface: 'rest' });
    expect(result.ok, withErrors(`email.send: ${JSON.stringify(result.error ?? null)}`)).toBe(true);
    const email = result.data as EmailRecord;
    const arrived = () => server.deliveries.filter((d) => d.content.includes(`Subject: ${subject}`));
    const began = performance.now();
    await drain(dispatcher);
    const took = performance.now() - began;
    expect(arrived().map((d) => ({ mailFrom: d.mailFrom, secure: d.secure, signedInSecure: d.signedInSecure, answered: d.answered }))).toEqual([{ mailFrom: FROM, secure: true, signedInSecure: true, answered: 'taken' }]);
    expect(took).toBeGreaterThan(2_000);
    const got = await composition.runtime.run('email-logs.get', { id: email.id }, { tenant: owner, surface: 'rest' });
    expect(got.ok, withErrors(`email-logs.get: ${JSON.stringify(got.error ?? null)}`)).toBe(true);
    const record = got.data as EmailRecord;
    expect([record.status, record.providerId]).toEqual(['sent', `<${email.id}@bayside-install.example>`]);
    await moveDispatchTimers(composition.pools.migrator, 3_600);
    await drain(dispatcher);
    expect(arrived()).toHaveLength(1);
    expect(dispatcher.stats.resent).toBe(0);
  });
});

describe('SES and SMTP both set up', () => {
  let database: DatabaseTarget;
  let composition: Composition;
  let owner: Tenant;
  let server: RawSmtp;

  beforeAll(async () => {
    server = await rawSmtp({ starttls: 'offer' });
    database = await cloneTemplate();
    ({ owner } = await seeded(database));
    composition = await composed(database, {
      ...env(server.port),
      MADOS_SES_REGION: 'us-east-1',
      MADOS_SES_ACCESS_KEY_ID: 'stand-in-key-id',
      MADOS_SES_SECRET_ACCESS_KEY: 'stand-in-secret',
      MADOS_SES_DKIM_PRIVATE_KEY: 'MIIBstandin',
    });
  }, 5 * 60_000);

  afterAll(async () => {
    await composition?.close();
    if (database) await dropDatabase(database);
    await server?.close();
  });

  it('SES sends: the email Channel is SES, the email is recorded as from our neutral sending domain, and SMTP is never reached', async () => {
    expect(await composition.sendProviders['email']?.send(request('ref-which', { channel: 'sms' }), sendOptions)).toEqual({ status: 'refused', reason: 'SES sends email, not sms.' });
    const sent = await composition.runtime.run('email.send', { to: 'pat@baysidedental.example', subject: 'Your booking', text: 'See you on Tuesday.', purpose: 'informational:receipts' }, { tenant: owner, surface: 'rest' });
    expect(sent.ok, withErrors(JSON.stringify(sent.error ?? null))).toBe(true);
    expect((sent.data as EmailRecord).from).toBe('no-reply@send.mados.test');
    expect(logged.some((line) => line.includes('SMTP is set up but SES sends here, so SMTP is not used'))).toBe(true);
    expect(server.connections()).toBe(0);
  });
});
