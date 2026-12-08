// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Wallet, defaultConfig, makePool } from '@mados/wallet';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { cloneTemplate, dropDatabase, endPool, type DatabaseTarget } from '../src/database.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const NEUTRAL = 'brand-host.net';
const PRICE_LIST = join(ROOT, 'tests/src/price-list.json');

const FREE_ON_OWN: ReadonlySet<string> = new Set(['twilio', 'ses', 'vertex', 'search', 'browser', 'code-runtime', 'livekit']);
const FREE_THROUGH_RELAY: ReadonlySet<string> = new Set(['code-runtime', 'livekit']);
const INBOUND: ReadonlySet<string> = new Set(['voice.in', 'voice.tollfree.in']);

const SES = { MADOS_SES_REGION: 'us-east-1', MADOS_SES_ACCESS_KEY_ID: 'stand-in-key-id', MADOS_SES_SECRET_ACCESS_KEY: 'stand-in-secret', MADOS_SES_DKIM_PRIVATE_KEY: 'MIIBstandin' };
const TWILIO = { TWILIO_ACCOUNT_SID: `AC${'0'.repeat(32)}`, TWILIO_AUTH_TOKEN: 'stand-in-token' };
const VERTEX = { VERTEX_PROJECT: 'stand-in-project', VERTEX_REGIONS: 'global' };
const SMTP = { MADOS_SMTP_HOST: '127.0.0.1', MADOS_SMTP_PORT: '1', MADOS_SMTP_FROM: 'mail@bayside-install.example' };
const PRODUCTION = {
  NODE_ENV: 'production',
  MADOS_KEY_SEED: randomBytes(32).toString('base64'),
  MADOS_SITES_DOMAIN: `pages.sites.${NEUTRAL}`,
  MADOS_PREVIEW_ORIGIN: `https://p.preview.${NEUTRAL}`,
  MADOS_WEB_SITES_DOMAIN: `sites.${NEUTRAL}`,
  MADOS_WEB_PREVIEW_DOMAIN: `preview.${NEUTRAL}`,
  MADOS_EDITOR_DOMAIN: `editor.${NEUTRAL}`,
};
const CLOUD_PROVIDERS = { ...SES, ...TWILIO, ...VERTEX };

type Kind = 'cloud' | 'selfhost' | 'relayed';
interface Case {
  name: string;
  env: Record<string, string>;
  kind: Kind;
  expect: { environment: string; billingOff: boolean; selfHosted: boolean };
}

const CASES: Case[] = [
  { name: 'production, MADOS_BILLING unset', env: { ...PRODUCTION, MADOS_ENVIRONMENT: 'production', ...CLOUD_PROVIDERS }, kind: 'cloud', expect: { environment: 'production', billingOff: true, selfHosted: false } },
  { name: 'production, MADOS_BILLING=off', env: { ...PRODUCTION, MADOS_ENVIRONMENT: 'production', MADOS_BILLING: 'off', ...CLOUD_PROVIDERS }, kind: 'cloud', expect: { environment: 'production', billingOff: true, selfHosted: false } },
  { name: 'staging, MADOS_BILLING unset', env: { ...PRODUCTION, MADOS_ENVIRONMENT: 'staging', ...CLOUD_PROVIDERS }, kind: 'cloud', expect: { environment: 'staging', billingOff: true, selfHosted: false } },
  { name: 'staging, MADOS_BILLING=off', env: { ...PRODUCTION, MADOS_ENVIRONMENT: 'staging', MADOS_BILLING: 'off', ...CLOUD_PROVIDERS }, kind: 'cloud', expect: { environment: 'staging', billingOff: true, selfHosted: false } },
  { name: 'a preview, MADOS_BILLING=off', env: { MADOS_ENVIRONMENT: 'preview', MADOS_BILLING: 'off', ...CLOUD_PROVIDERS }, kind: 'cloud', expect: { environment: 'preview', billingOff: true, selfHosted: false } },
  { name: 'MADOS_ENVIRONMENT unset, MADOS_BILLING unset', env: { ...CLOUD_PROVIDERS }, kind: 'cloud', expect: { environment: 'local', billingOff: true, selfHosted: false } },
  {
    name: 'self-hosted (selfhost/compose.yaml), its own SMTP',
    env: { ...PRODUCTION, MADOS_ENVIRONMENT: 'selfhost', MADOS_BILLING: 'off', ...SMTP },
    kind: 'selfhost',
    expect: { environment: 'selfhost', billingOff: true, selfHosted: true },
  },
  {
    name: 'self-hosted with a relay in its settings',
    env: { ...PRODUCTION, MADOS_ENVIRONMENT: 'selfhost', MADOS_BILLING: 'off', ...SMTP, MADOS_RELAY_URL: 'https://relay.mados.test', MADOS_RELAY_KEY: 'rk_bayside.stand-in-relay-secret' },
    kind: 'relayed',
    expect: { environment: 'selfhost', billingOff: true, selfHosted: true },
  },
];

interface CallResult {
  ok: boolean;
  data?: unknown;
  error?: { code?: string; message?: string } | undefined;
}
type Tenant = { accountId: string; subAccountId: string | null; principal: { kind: 'user'; id: string }; permissionVersion: number };
interface Composition {
  config: { environment: string; billingOff: boolean; selfHosted: boolean };
  runtime: { run(name: string, input: unknown, options: { tenant: Tenant; surface: 'rest' }): Promise<CallResult> };
  reservations: {
    reserve(r: { tenant: Tenant; subAccountId: string | null; key: string; item: string; units: number }): Promise<{ status: 'reserved'; id: string } | { status: 'refused'; reason: string; message?: string }>;
    estimate?(r: { tenant: Tenant; subAccountId: string | null; item: string; units: number }): Promise<{ amountMicros: number; currency: string } | null>;
  } | null;
  close(): Promise<void>;
}

const DECIDING = /^(NODE_ENV|MADOS_(ENVIRONMENT|BILLING|PRICE_LIST|RELAY_|SES_|SMTP_|STRIPE_|EMAIL_|KEY_SEED|SITES_DOMAIN|PREVIEW_ORIGIN|WEB_SITES_DOMAIN|WEB_PREVIEW_DOMAIN|EDITOR_DOMAIN)|TWILIO_|VERTEX_|GOOGLE_|LIVEKIT_)/;

async function composed(database: DatabaseTarget, env: Record<string, string>): Promise<Composition> {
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
        MADOS_NEUTRAL_DOMAIN: NEUTRAL,
        MADOS_HOOK_BASE: 'https://hooks.mados.test',
        MADOS_FILE_ORIGIN: 'https://files.mados.localhost',
        MADOS_FIRST_RUN_AGENCY: '',
        MADOS_FIRST_OPERATOR_EMAIL: '',
        MADOS_EMAIL_ZONE: 'mados.test',
        MADOS_PRICE_LIST: PRICE_LIST,
        ...env,
      },
      'api',
    ),
  );
}

interface Place {
  accountId: string;
  acmeId: string;
  owner: Tenant;
}

async function seeded(database: DatabaseTarget): Promise<Place> {
  const pool = new pg.Pool({ connectionString: database.admin, max: 2 });
  try {
    const one = async <T extends pg.QueryResultRow>(text: string, values: unknown[]): Promise<T> => {
      const row = (await pool.query<T>(text, values)).rows[0];
      if (row === undefined) throw new Error(`the seed holds nothing for ${text} ${JSON.stringify(values)}`);
      return row;
    };
    const account = await one<{ id: string }>('SELECT id::text FROM accounts WHERE name = $1', ['Harbor']);
    const acme = await one<{ id: string }>('SELECT id::text FROM sub_accounts WHERE account_id = $1 AND name = $2', [account.id, 'Acme']);
    const owner = await one<{ id: string; permission_version: string }>('SELECT id::text, permission_version::text FROM users WHERE account_id = $1 AND name = $2', [account.id, 'Owner of Harbor']);
    return {
      accountId: account.id,
      acmeId: acme.id,
      owner: { accountId: account.id, subAccountId: acme.id, principal: { kind: 'user', id: owner.id }, permissionVersion: Number(owner.permission_version) },
    };
  } finally {
    await endPool(pool);
  }
}

interface Line {
  item: string;
  per: number;
  price: number;
  provider: string;
}

async function priceBook(admin: pg.Pool): Promise<Line[]> {
  const { rows } = await admin.query<{ item: string; per_units: number; price: string; provider: string }>(
    `SELECT DISTINCT ON (item) item, per_units, price::text, provider FROM wallet.price_book WHERE valid_from <= now() ORDER BY item, version DESC`,
  );
  return rows.map((r) => ({ item: r.item, per: Number(r.per_units), price: Number(r.price), provider: r.provider }));
}

function charged(kind: Kind, provider: string): boolean {
  if (kind === 'cloud') return true;
  if (kind === 'selfhost') return !FREE_ON_OWN.has(provider);
  return !FREE_THROUGH_RELAY.has(provider);
}

const logged: string[] = [];
const spied = vi.spyOn(console, 'log').mockImplementation((...line: unknown[]) => void logged.push(line.map(String).join(' ')));
afterAll(() => spied.mockRestore());

const WALLET_WORDS = /wallet/i;

describe.each(CASES)('$name', (c) => {
  let database: DatabaseTarget;
  let admin: pg.Pool;
  let composition: Composition;
  let place: Place;
  let lines: Line[];
  let contactId: string;

  beforeAll(async () => {
    database = await cloneTemplate();
    admin = new pg.Pool({ connectionString: database.admin, max: 3 });
    place = await seeded(database);
    composition = await composed(database, c.env);
    const PRICE_BOOK = (JSON.parse(readFileSync(PRICE_LIST, 'utf8')) as { book: { version: number; items: Record<string, unknown> } }).book;
    const all = Object.keys(PRICE_BOOK.items).length;
    const end = Date.now() + 60_000;
    for (;;) {
      const { rows } = await admin.query<{ n: number }>('SELECT count(*)::int AS n FROM wallet.price_book WHERE version = $1', [PRICE_BOOK.version]);
      if ((rows[0]?.n ?? 0) >= all) break;
      if (Date.now() > end) throw new Error(`the composition never published price book version ${PRICE_BOOK.version} whole`);
      await new Promise((done) => setTimeout(done, 250));
    }
    lines = await priceBook(admin);
    const made = await composition.runtime.run('contacts.create', { firstName: 'Ada', lastName: 'Lovelace', phone: '+12025550143' }, { tenant: place.owner, surface: 'rest' });
    if (!made.ok) throw new Error(`contacts.create: ${JSON.stringify(made.error)}`);
    contactId = (made.data as { id: string }).id;
  }, 5 * 60_000);

  afterAll(async () => {
    await composition?.close();
    await admin?.end();
    if (database) await dropDatabase(database);
  });

  const at = () => ({ tenant: place.owner, subAccountId: place.acmeId });
  const reservations = () => {
    const r = composition.reservations;
    if (r === null || r.estimate === undefined) throw new Error('the composition gives no Wallet reservations');
    return r as Required<NonNullable<Composition['reservations']>>;
  };
  const key = (what: string) => `attack-selfhost-wallet:${what}:${randomBytes(6).toString('hex')}`;
  const holdOf = async (id: string) => {
    const { rows } = await admin.query<{ slice_amount: string; item: string; units: string }>('SELECT slice_amount::text, item, units::text FROM wallet.reservation WHERE id = $1', [id]);
    const row = rows[0];
    if (row === undefined) throw new Error(`no reservation ${id}`);
    return { item: row.item, units: Number(row.units), slice: Number(row.slice_amount) };
  };

  it('reads its settings as the case says', () => {
    const { environment, billingOff, selfHosted } = composition.config;
    expect({ environment, billingOff, selfHosted }).toEqual(c.expect);
    expect(lines.length, 'the price book is loaded').toBeGreaterThan(30);
    expect([...new Set(lines.map((l) => l.provider))].sort()).toEqual(['browser', 'code-runtime', 'listings', 'livekit', 'prospects', 'search', 'ses', 'twilio', 'vertex']);
  });

  it('prices every item of the price book at our price, or at nothing only for what the install pays itself', async () => {
    const r = reservations();
    const seen: Record<string, number | null> = {};
    const want: Record<string, number> = {};
    for (const line of lines) {
      seen[line.item] = (await r.estimate({ ...at(), item: line.item, units: line.per }))?.amountMicros ?? null;
      want[line.item] = charged(c.kind, line.provider) ? line.price : 0;
    }
    expect(seen).toEqual(want);
    for (const line of lines) if (charged(c.kind, line.provider)) expect(line.price, line.item).toBeGreaterThan(0);
  });

  it('on the empty Wallet, refuses every outgoing item it charges for and holds nothing for the rest', async () => {
    const r = reservations();
    const seen: Record<string, string> = {};
    const want: Record<string, string> = {};
    for (const line of lines) {
      if (INBOUND.has(line.item)) continue;
      const got = await r.reserve({ ...at(), key: key(line.item), item: line.item, units: line.per });
      seen[line.item] = got.status === 'refused' ? `refused ${got.reason}` : `held ${(await holdOf(got.id)).slice}`;
      want[line.item] = charged(c.kind, line.provider) ? 'refused wallet_empty' : 'held 0';
    }
    expect(seen).toEqual(want);
  });

  it("a business's email, an AI draft, a carrier lookup and a prospect search on the empty Wallet", async () => {
    const run = (name: string, input: unknown) => composition.runtime.run(name, input, { tenant: place.owner, surface: 'rest' });

    const sent = await run('email.send', { to: `pat-${randomBytes(3).toString('hex')}@example.com`, subject: 'Your order', text: 'It is on its way.', purpose: 'informational:receipts' });
    expect(sent.ok, JSON.stringify(sent.error ?? null)).toBe(true);
    const email = sent.data as { status: string; statusDetail: string | null; via: string };
    expect(email.via).toBe('ours');

    const draft = await run('ai.text.draft', { action: 'shorter', text: 'Thank you for joining us today. We are so glad you are here, and we hope you enjoy every part of it.' });
    const lookup = await run('phone-lookups.run', { contactId, phone: '+12025550143' });
    const prospects = await run('prospects.search', { category: 'bakery', city: 'Lyon' });
    expect(prospects.ok).toBe(false);
    expect(prospects.error?.code).toBe('quota_exceeded');
    expect(prospects.error?.message ?? '').toMatch(WALLET_WORDS);

    const refusedForWallet = (result: CallResult) => result.ok === false && result.error?.code === 'quota_exceeded' && WALLET_WORDS.test(result.error.message ?? '');
    if (c.kind === 'selfhost') {
      expect([email.status, email.statusDetail ?? '']).not.toEqual(['blocked', expect.stringMatching(WALLET_WORDS)]);
      expect(email.status).not.toBe('blocked');
      expect(refusedForWallet(draft), JSON.stringify(draft.error ?? draft.data)).toBe(false);
      expect(draft.ok).toBe(false);
      expect(lookup.ok, JSON.stringify(lookup.error ?? null)).toBe(true);
      expect(lookup.data).toMatchObject({ lineType: 'unknown' });
      const held = await admin.query<{ slice_amount: string }>(`SELECT slice_amount::text FROM wallet.reservation WHERE sub_account_id = $1 AND item = 'lookup' AND op_id NOT LIKE 'attack-selfhost-wallet:%'`, [place.acmeId]);
      expect(held.rows.map((x) => Number(x.slice_amount))).toEqual([0]);
    } else {
      expect([email.status, email.statusDetail ?? '']).toEqual(['blocked', expect.stringMatching(WALLET_WORDS)]);
      expect(refusedForWallet(draft), JSON.stringify(draft.error ?? draft.data)).toBe(true);
      expect(refusedForWallet(lookup), JSON.stringify(lookup.error ?? lookup.data)).toBe(true);
    }
  });

  it('funded, each hold takes our full price from the Budget slice, or nothing for what the install pays itself', async () => {
    const pool = makePool(database.migrator, 2);
    try {
      const w = new Wallet(pool, defaultConfig());
      await w.openAccount({ accountId: place.accountId });
      expect(await w.promoGrant({ accountId: place.accountId, amount: 20_000_000n, opId: key('promo'), actor: { kind: 'operator', id: 'attack-selfhost-wallet' } })).toBe(true);
    } finally {
      await pool.end();
    }
    const r = reservations();
    const asked: { item: string; units: number }[] = [
      { item: 'email.out', units: 3 },
      { item: 'sms.out', units: 2 },
      { item: 'voice.out', units: 5 },
      { item: 'number.local.month', units: 1 },
      { item: 'ai.in', units: 8_000 },
      { item: 'ai.image', units: 1 },
      { item: 'ai.search', units: 1 },
      { item: 'ai.computer', units: 1 },
      { item: 'code.run', units: 4_000 },
      { item: 'prospects.search', units: 1 },
      { item: 'prospects.audit', units: 1 },
      { item: 'reputation.competitor-lookup', units: 1 },
    ];
    const seen: Record<string, number | string> = {};
    const want: Record<string, number> = {};
    for (const { item, units } of asked) {
      const line = lines.find((l) => l.item === item);
      if (line === undefined) throw new Error(`the price book has no ${item}`);
      const got = await r.reserve({ ...at(), key: key(item), item, units });
      seen[item] = got.status === 'reserved' ? (await holdOf(got.id)).slice : `refused ${got.reason}`;
      want[item] = charged(c.kind, line.provider) ? Math.ceil((units * line.price) / line.per) : 0;
    }
    expect(seen).toEqual(want);

    const before = (await admin.query<{ now: Date }>('SELECT now() AS now')).rows[0]?.now;
    const sent = await composition.runtime.run('email.send', { to: `lee-${randomBytes(3).toString('hex')}@example.com`, subject: 'Your order', text: 'It is on its way.', purpose: 'informational:receipts' }, { tenant: place.owner, surface: 'rest' });
    expect(sent.ok, JSON.stringify(sent.error ?? null)).toBe(true);
    const email = sent.data as { id: string; status: string };
    expect(email.status).not.toBe('blocked');
    const { rows } = await admin.query<{ slice_amount: string }>(`SELECT slice_amount::text FROM wallet.reservation WHERE sub_account_id = $1 AND item = 'email.out' AND priced_at >= $2 AND op_id NOT LIKE 'attack-selfhost-wallet:%'`, [place.acmeId, before]);
    const emailOut = lines.find((l) => l.item === 'email.out');
    expect(rows.map((x) => Number(x.slice_amount))).toEqual([c.kind === 'selfhost' ? 0 : (emailOut?.price ?? -1)]);
  });
});
