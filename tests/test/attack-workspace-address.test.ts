// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes, randomUUID } from 'node:crypto';
import { newId, type TenantContext } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NEUTRAL_HOST, boot, restDriver, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { NEUTRAL_DOMAIN } from '../src/modules/brands.ts';
import { subject } from '../src/seed.ts';

const MINUTE = 60_000;
const CHECK = 'accounts.workspace-address.check';
const OWNER = 'Owner of Harbor';
const JUNIPER_OWNER = 'Owner of Juniper';

const ELSEWHERE = "forbidden: An Operator takes this only in the install's own Account.";
const NOT_LISTED = (who: string): string => `forbidden: ${who} may not call ${CHECK}.`;
const NO_SIGNUP = "unauthenticated: Sign-up isn't open here.";

const said = (o: Outcome): string => (o.ok ? `ok ${JSON.stringify(o.data)}` : `${o.error.code}: ${o.error.message}`);
function ok<T = Record<string, unknown>>(o: Outcome, what: string): T {
  if (!o.ok) throw new Error(`${what}: ${JSON.stringify(o.error)}`);
  return o.data as T;
}
type Call = (tool: string, input: unknown) => Promise<Outcome>;
const by = (driver: Driver): Call => (tool, input) => driver.call(tool, input);
const fresh = (): string => `cedar-ridge-${randomBytes(3).toString('hex')}`;

describe(`${CHECK}: who is told whether a workspace address is free`, () => {
  let h: Harness;
  beforeAll(async () => {
    h = await boot();
  }, 10 * MINUTE);
  afterAll(async () => {
    await h?.close();
  });

  function install() {
    const found = h.world.install;
    if (!found) throw new Error("this database holds no install's own Account");
    return found;
  }
  const as =
    (tenant: TenantContext, surface: 'web' | 'mcp' | 'in-app-assistant' = 'web'): Call =>
    async (tool, input) =>
      (await h.runtime.run(tool, input, { tenant, surface, operationId: randomUUID() })) as Outcome;
  const visitorOn = (host: string): Call =>
    by(restDriver({ registry: h.registry, client: h.client, fetch: (url, init) => h.fetch(url, { ...init, headers: { ...init.headers, 'x-forwarded-for': '203.0.113.41' } }), host, subAccountId: null, token: () => Promise.resolve(null) }));
  async function installUser(role: 'owner' | 'user'): Promise<{ id: string; version: number; sub: string }> {
    const at = install();
    const id = newId();
    const sub = subject();
    await h.pools.migrator.query('INSERT INTO users (account_id, id, email, name, reach) VALUES ($1, $2, $3, $4, $5)', [at.accountId, id, `staff-${randomBytes(4).toString('hex')}@mados.example`, `A staff ${role}`, 'all']);
    await h.pools.migrator.query('INSERT INTO identity.subjects (account_id, subject, user_id) VALUES ($1, $2, $3)', [at.accountId, sub, id]);
    await h.pools.migrator.query('INSERT INTO account_user_roles (account_id, user_id, built_in) VALUES ($1, $2, $3)', [at.accountId, id, role]);
    const { rows } = await h.pools.migrator.query<{ v: string }>('SELECT permission_version AS v FROM users WHERE account_id = $1 AND id = $2', [at.accountId, id]);
    return { id, version: Number(rows[0]?.v ?? 1), sub };
  }
  async function staffOnItsHost(): Promise<Call> {
    const at = install();
    const user = await installUser('owner');
    const token = async () => (await h.provider.issue({ host: at.host, clientId: at.clients.web, subject: user.sub, audience: [at.clients.web, at.audience] })).accessToken;
    return by(restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: at.host, subAccountId: null, token }));
  }

  it("an Operator in the install's own Account, and a visitor on the install's sign-up host, are told the workspace domain and whether a label is free", async () => {
    expect(install().host, "guard: the install's own host is a sign-up host").toBe(NEUTRAL_HOST);
    const operator = h.staffOperator().driver('internal');
    const signedIn = await staffOnItsHost();
    const visitor = visitorOn(NEUTRAL_HOST);
    const [one, two, three] = [fresh(), fresh(), fresh()];
    const answered = {
      'the Operator, asking nothing': said(await operator.call(CHECK, {})),
      'the Operator, a free label': said(await operator.call(CHECK, { workspaceAddress: one })),
      "the Operator, the platform's own label": said(await operator.call(CHECK, { workspaceAddress: 'www' })),
      "a staff User on the install's host, a free label": said(await signedIn(CHECK, { workspaceAddress: two })),
      'a visitor on the sign-up host, a free label': said(await visitor(CHECK, { workspaceAddress: three })),
      "a visitor on the sign-up host, the platform's own label": said(await visitor(CHECK, { workspaceAddress: 'www' })),
    };
    const told = (available: boolean | null): string => `ok ${JSON.stringify({ domain: NEUTRAL_DOMAIN, available })}`;
    expect(answered).toEqual({
      'the Operator, asking nothing': told(null),
      'the Operator, a free label': told(true),
      "the Operator, the platform's own label": told(false),
      "a staff User on the install's host, a free label": told(true),
      'a visitor on the sign-up host, a free label': told(true),
      "a visitor on the sign-up host, the platform's own label": told(false),
    });
  }, 5 * MINUTE);

  it("is refused, telling nothing, to an Operator in a customer's Account with no approval or with change access, every User (in the install's own Account with users: create and without, and in a customer's), every assistant, a key and a visitor on a Brand's host that takes no sign-ups", async () => {
    const at = install();
    const harbor = h.world.account('Harbor').id;
    const juniper = h.world.account('Juniper').id;
    const operatorAt = (accountId: string, id: string): Call => as({ accountId, subAccountId: null, principal: { kind: 'operator', id }, permissionVersion: 1 });
    const withOwner = await installUser('owner');
    const withUser = await installUser('user');
    const asUser = (user: { id: string; version: number }): Call => as({ accountId: at.accountId, subAccountId: null, principal: { kind: 'user', id: user.id }, permissionVersion: user.version });
    const grant = h.grants.add({ accountId: at.accountId, brandId: at.id, sponsorId: withOwner.id, subAccountId: null });
    const staffAgent = (kind: 'connected-assistant' | 'in-app-assistant'): Call =>
      as({ accountId: at.accountId, subAccountId: null, principal: { kind, id: grant.id, onBehalfOf: withOwner.id }, permissionVersion: withOwner.version }, kind === 'in-app-assistant' ? 'in-app-assistant' : 'mcp');
    const key = ok<{ key: { id: string }; secret: string }>(await h.as(OWNER).driver('rest').call('keys.create', { name: `address checker ${randomBytes(3).toString('hex')}`, kind: 'master' }), "the Owner's master key");
    const [inApp] = h.inAppAssistant(OWNER).drivers;
    if (!inApp) throw new Error('the in-app assistant has no driver');
    const harborHost = h.world.brand('Harbor Digital').host;
    expect(harborHost, "guard: Harbor Digital's host is not a sign-up host").not.toBe(NEUTRAL_HOST);

    const callers: [string, Call][] = [
      ["an Operator with no approval, at Juniper's Account scope", by(h.operator('Juniper', { approved: false }).driver('internal'))],
      ["an Operator with change access, at Juniper's Account scope", operatorAt(juniper, h.operator('Juniper', { subAccount: 'Juniper', mode: 'change' }).access.id)],
      ["an Operator with no approval, at Harbor's Account scope", by(h.operator('Harbor', { approved: false }).driver('internal'))],
      ["an Operator with change access, at Harbor's Account scope", operatorAt(harbor, h.operator('Harbor', { subAccount: 'Acme', mode: 'change' }).access.id)],
      ['an Operator with change access to Acme, in Acme', by(h.operator('Harbor', { subAccount: 'Acme', mode: 'change' }).driver('internal'))],
      ["a User of the install's own Account whose Role holds users: create", asUser(withOwner)],
      ["a User of the install's own Account whose Role does not", asUser(withUser)],
      ["a staff User's Connected assistant, in the install's own Account", staffAgent('connected-assistant')],
      ["a staff User's in-app assistant, in the install's own Account", staffAgent('in-app-assistant')],
      ['the Owner of Harbor, at Account scope', by(h.as(OWNER).driver('rest'))],
      ['the Owner of Harbor, in Acme', by(h.as(OWNER, { subAccount: 'Acme' }).driver('rest'))],
      ['the Owner of Juniper, at Account scope', by(h.as(JUNIPER_OWNER).driver('rest'))],
      ['Acme Admin', by(h.as('Acme Admin', { subAccount: 'Acme' }).driver('rest'))],
      ['Sam', by(h.as('Sam', { subAccount: 'Acme' }).driver('rest'))],
      ["the Owner of Harbor's Connected assistant", by(h.assistant(OWNER).driver('mcp'))],
      ["the Owner of Harbor's in-app assistant", by(inApp)],
      ["the Owner of Harbor's master key", by(h.app({ id: key.key.id, secret: key.secret }, { subAccount: null, brand: 'Harbor Digital' }).driver('rest'))],
      ["a visitor on Harbor Digital's host", visitorOn(harborHost)],
    ];
    const answered: Record<string, string> = {};
    for (const [who, call] of callers) answered[who] = said(await call(CHECK, { workspaceAddress: fresh() }));
    expect(Object.entries(answered).filter(([, answer]) => answer.startsWith('ok')), 'told whether a label is free').toEqual([]);
    expect(answered).toEqual({
      "an Operator with no approval, at Juniper's Account scope": ELSEWHERE,
      "an Operator with change access, at Juniper's Account scope": ELSEWHERE,
      "an Operator with no approval, at Harbor's Account scope": ELSEWHERE,
      "an Operator with change access, at Harbor's Account scope": ELSEWHERE,
      'an Operator with change access to Acme, in Acme': `forbidden: ${CHECK} is an Account-level action; a Sub-account session cannot take it.`,
      "a User of the install's own Account whose Role holds users: create": NOT_LISTED('A user'),
      "a User of the install's own Account whose Role does not": NOT_LISTED('A user'),
      "a staff User's Connected assistant, in the install's own Account": NOT_LISTED('A connected assistant'),
      "a staff User's in-app assistant, in the install's own Account": NOT_LISTED('An in app assistant'),
      'the Owner of Harbor, at Account scope': NOT_LISTED('A user'),
      'the Owner of Harbor, in Acme': NOT_LISTED('A user'),
      'the Owner of Juniper, at Account scope': NOT_LISTED('A user'),
      'Acme Admin': NOT_LISTED('A user'),
      Sam: NOT_LISTED('A user'),
      "the Owner of Harbor's Connected assistant": NOT_LISTED('A connected assistant'),
      "the Owner of Harbor's in-app assistant": NOT_LISTED('An in app assistant'),
      "the Owner of Harbor's master key": NOT_LISTED('An app'),
      "a visitor on Harbor Digital's host": NO_SIGNUP,
    });
  }, 5 * MINUTE);
});
