// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { workspaceRoot } from '@mados/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { NEUTRAL_HOST, boot, restDriver, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { signIn } from '../src/sign-in.ts';
import { signUpWithCard } from '../src/sign-up.ts';

const SIGN_IN = 'auth.sessions.create';
const APPROVE = 'auth.connect.approve';
const MAKE_SUB_ACCOUNT = 'clients.create';
const SIGN_IN_GET = 'auth.sign-in.get';
const MCP_CREATE_CONTACT = 'contacts_create';
const MCP_SUB_ACCOUNT_FIELD = 'sub_account';
const ACCOUNT_KIND = 'accountKind';
const GRANT_KIND = 'grant';

const ACME_ADMIN = 'Acme Admin';
const HARBOR_OWNER = 'Owner of Harbor';
const LOOPBACK = 'http://127.0.0.1/callback';
const PASSWORD = 'correct horse battery staple 2026';

let h: Harness;
let HOST = '';
const passwords = new Map<string, string>();

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate() });
  HOST = h.world.brand('Harbor Digital').host;
  for (const user of [ACME_ADMIN, HARBOR_OWNER]) passwords.set(user, signIn(h).setPassword(user));
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const said = (outcome: Outcome): string => (outcome.ok ? 'ok' : `${outcome.error.code}: ${outcome.error.message}`);
function ok<T = Record<string, unknown>>(outcome: Outcome, what: string): T {
  if (!outcome.ok) throw new Error(`${what}: ${said(outcome)}`);
  return outcome.data as T;
}
const sub = (name: string): string => h.world.subAccount(name).id;

interface Started {
  clientId: string;
  authRequest: string;
}

async function started(host: string): Promise<Started> {
  const { clientId } = await signIn(h).registerClient(host, [LOOPBACK]);
  const challenge = createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url');
  const query = new URLSearchParams({ client_id: clientId, redirect_uri: LOOPBACK, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: randomBytes(8).toString('hex'), scope: 'openid' });
  const answer = await signIn(h).authorize(new Request(`https://${host}/oauth/v2/authorize?${query.toString()}`, { headers: { host } }), host);
  const location = answer.headers.get('location');
  const authRequest = location === null ? null : new URL(location, `https://${host}`).searchParams.get('authRequest');
  if (authRequest === null) throw new Error(`authorize on ${host} answered ${answer.status} with no sign-in page`);
  return { clientId, authRequest };
}

interface Consent {
  needs: string;
  connectTicket?: string;
  subAccounts?: { id: string; name: string }[];
  accountScope?: boolean;
  [key: string]: unknown;
}

async function consentFor(host: string, email: string, password: string, authRequest: string): Promise<Consent & { connectTicket: string }> {
  const answer = ok<Consent>(await signIn(h).page(host).call(SIGN_IN, { email, password, authRequest }), `${email} signing in`);
  if (answer.connectTicket === undefined) throw new Error(`no consent step: ${JSON.stringify(answer)}`);
  return { ...answer, connectTicket: answer.connectTicket };
}

const approve = (host: string, choice: Record<string, unknown>): Promise<Outcome> => signIn(h).page(host).call(APPROVE, choice);

async function grantsOf(clientId: string): Promise<{ subAccountIds: string[]; accountScope: boolean }[]> {
  const { rows } = await h.pools.migrator.query<{ data: { subAccountIds?: string[]; accountScope?: boolean } }>(
    "SELECT data FROM platform_objects WHERE kind = $1 AND deleted_at IS NULL AND data->>'clientId' = $2",
    [GRANT_KIND, clientId],
  );
  return rows.map((r) => ({ subAccountIds: [...(r.data.subAccountIds ?? [])].sort(), accountScope: r.data.accountScope === true }));
}

const stillWaits = async (host: string, authRequest: string): Promise<boolean> => (await signIn(h).authRequest(host, authRequest)) !== null;

async function mcpCall(host: string, clientId: string, subject: string, name: string, args: Record<string, unknown>): Promise<string> {
  const token = (await h.provider.issue({ host, clientId, subject, audience: ['shared-dcr-project'] })).accessToken;
  const response = await h.fetch(`https://${host}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (response.status !== 200) return `http ${response.status}: ${JSON.stringify(body).slice(0, 200)}`;
  const error = body['error'] as { message?: string } | undefined;
  if (error !== undefined) return `rpc: ${error.message ?? ''}`;
  const result = (body['result'] ?? {}) as { isError?: boolean; structuredContent?: Record<string, unknown> };
  if (result.isError === true) {
    const e = (result.structuredContent?.['error'] ?? {}) as { code?: string; message?: string };
    return `${e.code ?? 'none'}: ${e.message ?? ''}`;
  }
  return 'ok';
}

const person = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ firstName: 'Assistant', email: `${randomUUID()}@example.com`, ...extra });

describe('staff whose only Role is in a Sub-account', () => {
  it('regression: Acme Admin, whose only Role is in Acme, connects an assistant to Acme: approving Acme on the consent step makes a Grant for Acme alone, and the assistant then works in Acme over MCP and not in Birch', async () => {
    const flow = await started(HOST);
    const consent = await consentFor(HOST, h.world.user(ACME_ADMIN).email, passwords.get(ACME_ADMIN) ?? '', flow.authRequest);
    const approved = await approve(HOST, { ticket: consent.connectTicket, subAccountIds: [sub('Acme')], access: 'full' });
    const subject = h.world.user(ACME_ADMIN).subject;
    const works = approved.ok
      ? {
          inAcme: await mcpCall(HOST, flow.clientId, subject, MCP_CREATE_CONTACT, person({ [MCP_SUB_ACCOUNT_FIELD]: sub('Acme') })),
          inBirch: (await mcpCall(HOST, flow.clientId, subject, MCP_CREATE_CONTACT, person({ [MCP_SUB_ACCOUNT_FIELD]: sub('Birch') }))) === 'ok' ? 'made in Birch' : 'refused',
        }
      : null;
    const seen = {
      offered: { needs: consent.needs, subAccounts: (consent.subAccounts ?? []).map((s) => s.name), accountScope: consent.accountScope ?? null },
      approved: approved.ok ? 'ok' : said(approved),
      grants: await grantsOf(flow.clientId),
      works,
    };
    expect(seen, JSON.stringify(seen)).toEqual({
      offered: { needs: 'consent', subAccounts: ['Acme'], accountScope: false },
      approved: 'ok',
      grants: [{ subAccountIds: [sub('Acme')], accountScope: false }],
      works: { inAcme: 'ok', inBirch: 'refused' },
    });
  });

  it('regression: Acme Admin asking for more than Acme (Birch, Acme and Birch, or the whole Account) is refused, makes no Grant and gives no code, the request still waits, and the whole Account is refused in plain words', async () => {
    const asks: [string, Record<string, unknown>][] = [
      ['Birch', { subAccountIds: [sub('Birch')] }],
      ['Acme and Birch', { subAccountIds: [sub('Acme'), sub('Birch')] }],
      ['the whole Account', { accountScope: true }],
    ];
    const seen: Record<string, { refused: boolean; grants: number; waits: boolean }> = {};
    const words: Record<string, string> = {};
    for (const [what, choice] of asks) {
      const flow = await started(HOST);
      const consent = await consentFor(HOST, h.world.user(ACME_ADMIN).email, passwords.get(ACME_ADMIN) ?? '', flow.authRequest);
      const out = await approve(HOST, { ticket: consent.connectTicket, access: 'full', ...choice });
      words[what] = said(out);
      seen[what] = { refused: !out.ok, grants: (await grantsOf(flow.clientId)).length, waits: await stillWaits(HOST, flow.authRequest) };
    }
    const each = { refused: true, grants: 0, waits: true };
    expect(seen, JSON.stringify(words)).toEqual({ Birch: each, 'Acme and Birch': each, 'the whole Account': each });
    expect(words['the whole Account'], 'the whole Account refused in words the consent page shows').toMatch(/^forbidden: .*whole Account/);
  });
});

let n = 0;
const neutral = (): Driver => restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: NEUTRAL_HOST, subAccountId: null, token: () => Promise.resolve(null) });

interface Business {
  host: string;
  email: string;
  subject: string;
  subAccountId: string;
}

async function business(): Promise<Business> {
  const email = `owner${++n}.${Date.now().toString(36)}@consent-bakery.example`;
  const made = await signUpWithCard(h, neutral(), { name: 'Tess', accountName: `Consent Bakery ${n} ${randomBytes(3).toString('hex')}`, email, kind: 'single-business' });
  signIn(h).setPasswordFor(made.id, email, PASSWORD);
  const session = await h.signedIn(email);
  const owner = restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: session.host, subAccountId: null, token: () => session.token('rest') });
  const sa = ok<{ id: string }>(await owner.call(MAKE_SUB_ACCOUNT, { name: 'Consent Bakery', timeZone: 'Europe/London' }), "making the business's Sub-account");
  for (const end = Date.now() + 60_000; ; await h.clock.advance(0)) {
    const read = await signIn(h).page(session.host).call(SIGN_IN_GET, {});
    if (read.ok && (read.data as { clients: { web: string | null } }).clients.web !== null) break;
    if (Date.now() > end) throw new Error(`${session.host} never answered its sign-in: ${said(read)}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const { rows } = await h.pools.migrator.query<{ subject: string }>(
    'SELECT s.subject FROM identity.subjects s JOIN users u ON u.account_id = s.account_id AND u.id = s.user_id WHERE u.account_id = $1 AND lower(u.email) = $2',
    [made.id, email],
  );
  const subject = rows[0]?.subject;
  if (subject === undefined) throw new Error(`the sign-up made no sign-in subject for ${email}`);
  return { host: session.host, email, subject, subAccountId: sa.id };
}

function consentWordsWithoutSingleForm(): string[] {
  const words = JSON.parse(readFileSync(path.join(workspaceRoot(), 'apps', 'web', 'src', 'locales', 'en', 'account.json'), 'utf8')) as Record<string, string>;
  const agencyWords = /sub-account|agency/i;
  return Object.keys(words)
    .filter((key) => key.startsWith('signIn.consent.') && !key.endsWith('.single') && agencyWords.test(words[key] ?? ''))
    .filter((key) => {
      const single = words[`${key}.single`];
      return single === undefined || agencyWords.test(single);
    })
    .sort();
}

describe("a single business's consent step", () => {
  it(`regression: a single business's consent answer names its kind (${ACCOUNT_KIND}: single-business, where Harbor's says agency), so the page reads "your business" with no Sub-account choice, and every consent word naming Sub-accounts or the agency has its single-business form`, async () => {
    const shop = await business();
    const flow = await started(shop.host);
    const consent = await consentFor(shop.host, shop.email, PASSWORD, flow.authRequest);
    const agencyFlow = await started(HOST);
    const agency = await consentFor(HOST, h.world.user(HARBOR_OWNER).email, passwords.get(HARBOR_OWNER) ?? '', agencyFlow.authRequest);
    const seen = {
      business: { needs: consent.needs, kind: consent[ACCOUNT_KIND] ?? null, offeredToday: { subAccounts: (consent.subAccounts ?? []).map((s) => s.name), accountScope: consent.accountScope ?? null } },
      agency: { kind: agency[ACCOUNT_KIND] ?? null },
      wordsWithoutSingleForm: consentWordsWithoutSingleForm(),
    };
    expect(seen, JSON.stringify(seen)).toEqual({
      business: { needs: 'consent', kind: 'single-business', offeredToday: seen.business.offeredToday },
      agency: { kind: 'agency' },
      wordsWithoutSingleForm: [],
    });
  });

  it("regression: a single business's Owner approving with the ticket alone, as a page with no Sub-account choice sends it, gets a Grant for the business's one Sub-account, and the assistant works there over MCP", async () => {
    const shop = await business();
    const flow = await started(shop.host);
    const consent = await consentFor(shop.host, shop.email, PASSWORD, flow.authRequest);
    const approved = await approve(shop.host, { ticket: consent.connectTicket, access: 'full' });
    const seen = {
      approved: approved.ok ? 'ok' : said(approved),
      grants: (await grantsOf(flow.clientId)).map((g) => g.subAccountIds),
      works: approved.ok ? await mcpCall(shop.host, flow.clientId, shop.subject, MCP_CREATE_CONTACT, person()) : null,
    };
    expect(seen, JSON.stringify(seen)).toEqual({ approved: 'ok', grants: [[shop.subAccountId]], works: 'ok' });
  });
});
