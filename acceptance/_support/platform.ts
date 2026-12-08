// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import { mcpDriver, restDriver, type Driver, type Outcome } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as P from '../contracts/platform.ts';
import type { In, Out } from '../contracts/shared.ts';
import { done, entries, withRole, type RoleSpec } from './steps.ts';

export { P };
export type Act = (typeof ACTIONS)[number];

export const ADMIN = 'Acme Admin';
export const USER = 'Sam';
export const OWNER = 'Owner of Harbor';
export const HARBOR_ADMIN = 'Admin of Harbor';
export const JUNIPER_OWNER = 'Owner of Juniper';
export const KESTREL_OWNER = 'Owner of Kestrel';
export const BIRCH_ADMIN = 'Birch Admin';

export const sub = (h: Harness, name: string): string => h.world.subAccount(name).id;
export const uid = (h: Harness, who: string): string => h.world.user(who).id;

export function as(h: Harness, who: string, subAccount: string | null = 'Acme'): Driver {
  return h.as(who, { subAccount }).driver('rest');
}
export const account = (h: Harness, who = OWNER): Driver => as(h, who, null);

export const staffManager = (h: Harness): Driver => account(h, HARBOR_ADMIN);
export async function seenNotManagedFromAcme(h: Harness, expect: Expect, who: string, attempt: (d: Driver) => Promise<Outcome>, what: string, removed = false): Promise<void> {
  const team = await done(expect, as(h, ADMIN), P.UsersList, { query: who, limit: 200, ...(removed ? { removed: true } : {}) }, "Acme's Admin reading Acme's team");
  expect.ok(team.users.some((u) => u.id === uid(h, who)), `${who} is listed in Acme's team`);
  const outcome = await attempt(as(h, ADMIN));
  expect.ok(!outcome.ok && outcome.error.code === 'forbidden', `Acme's Admin ${what}: expected forbidden, got ${JSON.stringify(outcome)}`);
}

export const ACTIONS = ['view', 'create', 'edit', 'delete', 'export', 'send', 'publish', 'refund', 'manage-settings'] as const;
export const MODULES = [
  'settings', 'users', 'roles', 'apps', 'approvals', 'integrations', 'shared-items', 'snapshots', 'contacts', 'notes', 'tasks',
  'opportunities', 'calendars', 'workflows', 'conversations', 'payments', 'billing', 'brands', 'sites', 'ai',
] as const;

export function lacking(module: string, actions: readonly string[], extra: Partial<RoleSpec> = {}): RoleSpec {
  const rights: Record<string, readonly string[]> = {};
  for (const m of new Set<string>([...MODULES, module])) rights[m] = ACTIONS.filter((a) => !(m === module && actions.includes(a)));
  return { rights, ...extra };
}

export function only(rights: Record<string, readonly string[]>): RoleSpec {
  return { rights };
}

export function without<T>(h: Harness, who: string, module: string, actions: readonly string[], fn: () => Promise<T>): Promise<T> {
  return withRole(h, who, lacking(module, actions), fn);
}

export function bearer(h: Harness, token: string, subAccount: string | null = 'Acme', brand = 'Harbor Digital'): Driver {
  const host = h.world.brand(brand).host;
  return restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host, subAccountId: subAccount === null ? null : sub(h, subAccount), token: () => Promise.resolve(token) });
}

export function mcpFor(h: Harness, who: string, clientId: string, subAccount: string | null = 'Acme', brand = 'Harbor Digital'): Driver {
  const b = h.world.brand(brand);
  const user = h.world.user(who);
  const token = async () => (await h.provider.issue({ host: b.host, clientId, subject: user.subject, audience: ['shared-dcr-project'] })).accessToken;
  return mcpDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: b.host, subAccountId: subAccount === null ? null : sub(h, subAccount), token });
}

export type KeyMade = Out<typeof P.KeyCreate> & { driver: Driver };

export async function scopedKey(
  h: Harness,
  expect: Expect,
  rights: Record<string, Act[]>,
  options: { who?: string; subAccount?: string; expiresAt?: string; name?: string } = {},
): Promise<KeyMade> {
  const subAccount = options.subAccount ?? 'Acme';
  const maker = options.who ?? (subAccount === 'Acme' ? ADMIN : `${subAccount} Admin`);
  const input: In<typeof P.KeyCreate> = { name: options.name ?? `key ${randomUUID().slice(0, 8)}`, kind: 'scoped', rights, ...(options.expiresAt ? { expiresAt: options.expiresAt } : {}) };
  const made = await done(expect, as(h, maker, subAccount), P.KeyCreate, input, `${maker} creating a scoped key for ${subAccount}`);
  return { ...made, driver: bearer(h, made.secret, subAccount) };
}

export const CONTACT_RIGHTS: Record<string, Act[]> = { contacts: ['view', 'create', 'edit'] };

const devApps = new WeakMap<Harness, Map<string, Out<typeof P.DeveloperAppCreate>>>();
export async function developerApp(h: Harness, expect: Expect, name: string, scopes: string[], extra: Partial<In<typeof P.DeveloperAppCreate>> = {}) {
  const known = devApps.get(h) ?? new Map<string, Out<typeof P.DeveloperAppCreate>>();
  devApps.set(h, known);
  const found = known.get(name);
  if (found) return found;
  const made = await done(
    expect,
    account(h),
    P.DeveloperAppCreate,
    { name, redirectUris: ['https://apps.example/callback'], scopes, uninstallUrl: hookUrl(h, `${name}-uninstall`), ...extra },
    `registering '${name}'`,
  );
  known.set(name, made);
  return made;
}

export async function install(h: Harness, expect: Expect, d: Driver, developerAppId: string, input: Partial<In<typeof P.AppInstall>> = {}, subAccount: string | null = 'Acme') {
  const out = await done(expect, d, P.AppInstall, { developerAppId, ...input }, 'installing the app');
  expect.ok(out.app && out.credential, 'the install makes an App and its credential');
  return { app: out.app!, driver: bearer(h, out.credential!.token, subAccount), token: out.credential!.token };
}

export async function loggedAs(h: Harness, expect: Expect, recordId: string, kind: string, id: string | null, what: string): Promise<void> {
  const last = (await entries(h, recordId)).at(-1);
  expect.ok(last, `${what}: an Activity log entry exists`);
  expect.equal(last?.principalKind, kind, `${what}: the entry names a ${kind}`);
  if (id !== null) expect.equal(last?.principalId, id, `${what}: the entry names that ${kind}`);
}

export function operatorIn(h: Harness, subAccount: string | null, approved: readonly string[] = [], options: { mode?: 'read' | 'change'; expiresAt?: Date } = {}) {
  const session = h.operator('Harbor', { ...(subAccount === null ? {} : { subAccount }), subAccounts: approved, ...options });
  const driver = session.drivers[0];
  if (!driver) throw new Error('the Operator session has no driver');
  return { session, driver, id: session.access.id };
}

export function operatorAsks(h: Harness, expect: Expect, d: Driver, subAccounts: readonly string[], scope: 'read' | 'read-write' = 'read', hours = 4) {
  return done(expect, d, P.OperatorRequest, { subAccountIds: subAccounts.map((name) => sub(h, name)), scope, hours, reason: 'Looking into a failed import.' }, `the Operator asking for ${hours} hours of ${scope} access`);
}

export async function connect(h: Harness, expect: Expect, who: string, input: Partial<In<typeof P.GrantCreate>> = {}, subAccount = 'Acme') {
  const clientId = `https://assistant.example/${randomUUID()}/client-metadata.json`;
  const grant = await done(expect, as(h, who, subAccount), P.GrantCreate, { clientId, ...input }, `${who} connecting an assistant`);
  return { grant, driver: mcpFor(h, who, clientId, subAccount) };
}

export type OperatorSession = ReturnType<Harness['operator']>;

export function unapprovedOperator(h: Harness, account: string, subAccount: string): OperatorSession {
  return h.operator(account, { subAccount, approved: false });
}

export async function approvedOperator(
  h: Harness,
  expect: Expect,
  options: { account?: string; subAccount?: string; scope?: 'read' | 'read-write'; hours?: number; approver?: string; operator?: OperatorSession } = {},
): Promise<{ operator: OperatorSession; access: Out<typeof P.OperatorDecide> }> {
  const subAccount = options.subAccount ?? 'Acme';
  const accountName = options.account ?? h.world.accounts.find((a) => a.id === h.world.subAccount(subAccount).accountId)?.name ?? 'Harbor';
  const operator = options.operator ?? unapprovedOperator(h, accountName, subAccount);
  const asked = await done(
    expect,
    operator.driver('internal'),
    P.OperatorRequest,
    { subAccountIds: [sub(h, subAccount)], scope: options.scope ?? 'read', hours: options.hours ?? 4, reason: 'Looking into a support request.' },
    `the Operator asking for access to ${subAccount}`,
  );
  const approver = options.approver ?? (subAccount === 'Acme' ? ADMIN : `${subAccount} Admin`);
  const access = await done(expect, as(h, approver, subAccount), P.OperatorDecide, { id: asked.id, decision: 'approve' }, `${approver} approving the Operator's access`);
  return { operator, access };
}

export async function attention(h: Harness, expect: Expect, who: string, subAccount: string | null = 'Acme', wholeAccount = false): Promise<AttentionItemT[]> {
  const input = wholeAccount ? { wholeAccount: true } : {};
  return (await done(expect, as(h, who, subAccount), P.NeedsAttentionList, input, `reading ${who}'s Needs attention`)).items;
}

export function about(items: readonly AttentionItemT[], words: readonly string[]): AttentionItemT[] {
  return items.filter((item) => {
    const text = `${item.kind} ${item.title} ${item.detail} ${item.fix.label}`.toLowerCase();
    return words.every((w) => text.includes(w.toLowerCase()));
  });
}

export function waits(expect: Expect, outcome: Outcome, what: string): string {
  expect.refused(outcome, 'approval_required', what);
  const id = outcome.ok ? undefined : outcome.error.approval?.id;
  if (!id) throw new Error(`${what}: no approval id in ${JSON.stringify(outcome)}`);
  return id;
}

export async function listedForApproval(h: Harness, expect: Expect, approvalId: string, who = ADMIN, subAccount: string | null = 'Acme'): Promise<void> {
  const listed = await done(expect, as(h, who, subAccount), P.ApprovalList, { status: 'waiting' }, 'reading the Approvals list');
  expect.ok(listed.approvals.some((a) => a.id === approvalId), 'the request waits in the Approvals list');
}

const once = new WeakMap<Harness, Map<string, unknown>>();
export async function memo<T>(h: Harness, key: string, make: () => Promise<T>): Promise<T> {
  const map = once.get(h) ?? new Map<string, unknown>();
  once.set(h, map);
  if (map.has(key)) return map.get(key) as T;
  const value = await make();
  map.set(key, value);
  return value;
}
export function forget(h: Harness, key: string): void {
  once.get(h)?.delete(key);
}

export const fresh = (name: string): string => `${name} ${randomUUID().slice(0, 6)}`;

export interface Received {
  at: string;
  headers: Record<string, string>;
  body: string;
}

export interface HooksFake {
  url(name: string): string;
  received(name: string): Received[];
  respond(name: string, answer: number | 'timeout-after-receive'): void;
  verify(received: Received, signingSecret: string): boolean;
}

export interface SlackFake {
  approve(workspace: string): { code: string };
  cancel(): { error: string };
  post(workspace: string, channel: string, text: string, from?: string): Promise<{ status: number }>;
  readonly posted: { workspace: string; channel: string; text: string; link: string }[];
  revoke(workspace: string): void;
}

export interface IdentityFake {
  issuer(name: string): { issuer: string; clientId: string; clientSecret: string };
}

export interface PlatformFakes {
  hooks: HooksFake;
  slack: SlackFake;
  identity: IdentityFake;
}

export function platformFake<K extends keyof PlatformFakes>(h: Harness, key: K): PlatformFakes[K] {
  const target = (h.fakes as unknown as Record<string, object | undefined>)[key as string];
  return new Proxy(target ?? {}, {
    get(object, property) {
      const value: unknown = Reflect.get(object, property, object);
      if (value === undefined && typeof property === 'string') {
        throw new Error(`the harness's fake ${String(key)} service has no "${property}" yet`);
      }
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(object) : value;
    },
  }) as PlatformFakes[K];
}

export const hookUrl = (h: Harness, name: string): string => platformFake(h, 'hooks').url(name);

export function jsonOf(received: Received): ReturnType<typeof P.WebhookEvent.parse> {
  return P.WebhookEvent.parse(JSON.parse(received.body));
}

export async function receivedAt(h: Harness, name: string, n: number, ms = 10_000): Promise<Received[]> {
  const until = Date.now() + ms;
  for (;;) {
    const got = platformFake(h, 'hooks').received(name);
    if (got.length >= n || Date.now() > until) return got;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export function mailTo(h: Harness, who: string, mark: number) {
  const email = h.world.user(who).email.toLowerCase();
  return h.fakes.email.sent.slice(mark).filter((m) => m.to.map((t) => t.toLowerCase()).includes(email));
}

export const NO_MOBILE = 'needs the team app on a phone, and the harness drives no mobile app';
export const NO_OAUTH_CLIENT = "needs an app's own OAuth client flow (the redirect and the token endpoint, which are not tools), and the harness has no OAuth client";
export const NO_BACKUP = 'needs a restore from a backup, which runs with the restore drills on a large test machine, not in the local harness';
export const NO_OLD_VERSION = 'needs an older dated API version whose Contact shape differs, and none exists until the first breaking change';
export const STAGE = (stage: number, what: string) => `needs ${what}, which Stage ${stage} builds; bind it then`;

export type AttentionItemT = Out<typeof P.NeedsAttentionList>['items'][number];
