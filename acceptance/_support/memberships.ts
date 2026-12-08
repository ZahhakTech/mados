// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Harness, PortalHost } from '../../tests/src/boot.ts';
import { restDriver, type Driver, type Outcome } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as M from '../contracts/memberships.ts';
import * as PL from '../contracts/platform.ts';
import type { In, Out } from '../contracts/shared.ts';
import { connect, lacking } from './platform.ts';
import { paymentAccount } from './payments.ts';
import * as P from '../contracts/payments.ts';
import { ADMIN, BIRCH_ADMIN, MISSING, OWNER, call, cast, done, entries, lastEntry, refused, rest, userId, withRole, type Contact, type RoleSpec } from './crm.ts';

export { approvalOf, approve, call, cast, done, entries, forbidden, lastEntry, loggedBy, mentions, refused, rest, shaped, userId, withRole } from './crm.ts';

export { M, P, PL };
export { ADMIN, BIRCH_ADMIN, MISSING, OWNER };

export const USER = 'Sam';
export const KIM = 'Kim';
export const LEE = 'Lee';
export const BRAND = 'Harbor Digital';
export const PASSWORD = 'correct horse battery 42';

export type Portal = Out<typeof M.PortalGet>;
export type Offer = Out<typeof M.OffersGet>;
export type Course = Out<typeof M.CoursesGet>;
export type Home = Out<typeof M.PortalHome>;

export const without = (...actions: string[]): RoleSpec => lacking('memberships', actions);
export const lackingIn = (module: string, ...actions: string[]): RoleSpec => {
  const spec = lacking(module, actions);
  return { ...spec, rights: { ...lacking('memberships', []).rights, ...spec.rights } };
};

export const ASSIGNED: RoleSpec = lacking('memberships', [], { onlyAssigned: true });

export function asKim<T>(h: Harness, spec: RoleSpec | 'assigned', fn: (d: Driver) => Promise<T>, who = KIM): Promise<T> {
  return withRole(h, who, spec, () => fn(rest(h, who)));
}

export const surfaces = (h: Harness, who = USER, subAccount = 'Acme'): readonly Driver[] => h.as(who, { subAccount }).drivers;

export const adminOf = (subAccount: string): string => (subAccount === 'Birch' ? BIRCH_ADMIN : subAccount === 'Acme' ? ADMIN : OWNER);

export async function portalOf(h: Harness, expect: Expect, subAccount = 'Acme', who = adminOf(subAccount)): Promise<Portal> {
  return done(expect, rest(h, who, subAccount), M.PortalGet, {}, `reading ${subAccount}'s portal`);
}

export async function openPortal(h: Harness, expect: Expect, parts: Partial<Record<(typeof M.PARTS)[number], boolean>> = {}, subAccount = 'Acme'): Promise<Portal> {
  const d = rest(h, adminOf(subAccount), subAccount);
  await done(expect, d, M.PortalUpdate, { enabled: true, parts: { courses: true, communities: true, pages: true, events: true, invoices: true, files: true, tickets: true, catalogue: true, ...parts } }, `opening ${subAccount}'s portal`);
  return done(expect, d, M.PortalPublish, {}, `publishing ${subAccount}'s portal`);
}

export const portalHost = (h: Harness, brand = BRAND): Promise<PortalHost> => h.portal(brand);

export interface SignedIn {
  contact: Contact;
  d: Driver;
  subject: string;
  token: () => Promise<string>;
}

export function visitor(h: Harness, subAccount = 'Acme'): Driver {
  return h.anonymous(BRAND, subAccount).driver('rest');
}

export async function portalDriver(h: Harness, subject: string, brand = BRAND): Promise<{ d: Driver; token: () => Promise<string> }> {
  const portal = await portalHost(h, brand);
  const token = async () => (await h.provider.issue({ host: portal.host, clientId: portal.clientId, subject, audience: [portal.clientId, portal.audience] })).accessToken;
  return { d: restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: portal.host, subAccountId: null, token }), token };
}

export function emailedLink(h: Harness, email: string, mark = 0): string | null {
  const mail = [...h.fakes.email.sent.slice(mark)].reverse().find((m) => m.to.map((t) => t.toLowerCase()).includes(email.toLowerCase()));
  const found = /[?&]link=([A-Za-z0-9_-]+)/.exec(`${mail?.text ?? ''} ${mail?.html ?? ''}`);
  return found?.[1] ?? null;
}

export const mailsTo = (h: Harness, email: string, mark = 0) => h.fakes.email.sent.slice(mark).filter((m) => m.to.map((t) => t.toLowerCase()).includes(email.toLowerCase()));

export async function settle(h: Harness): Promise<void> {
  await h.engine?.settle();
  await h.dispatch?.settle();
  await h.engine?.settle();
}

export async function acceptInvite(h: Harness, expect: Expect, contact: Contact, mark: number, subAccount = 'Acme', password = PASSWORD): Promise<SignedIn> {
  await settle(h);
  const email = contact.email ?? '';
  const link = emailedLink(h, email, mark);
  if (link === null) throw new Error(`no invite link was emailed to ${email} (${mailsTo(h, email, mark).length} emails)`);
  const portal = await portalOf(h, expect, subAccount);
  const signed = await done(expect, visitor(h, subAccount), M.AuthSignIn, { portal: portal.slug, link, newPassword: password }, `${contact.firstName ?? 'the Member'} opening the invite`);
  const { d, token } = await portalDriver(h, signed.subject);
  return { contact, d, subject: signed.subject, token };
}

export function signInWith(h: Harness, portalSlug: string, email: string, password: string, subAccount = 'Acme'): Promise<Outcome> {
  return call(visitor(h, subAccount), M.AuthSignIn, { portal: portalSlug, email, password });
}

export async function member(h: Harness, expect: Expect, name = 'Ada Lovelace', options: { offers?: readonly string[]; subAccount?: string; extra?: Parameters<typeof cast>[3]; open?: boolean } = {}): Promise<SignedIn> {
  const subAccount = options.subAccount ?? (name === 'Zygmunt' ? 'Birch' : 'Acme');
  const contact = await cast(h, expect, name, options.extra ?? {});
  if (options.open !== false) await openPortal(h, expect, {}, subAccount);
  const mark = h.fakes.email.sent.length;
  await done(expect, rest(h, adminOf(subAccount), subAccount), M.MembersInvite, { contactIds: [contact.id], ...(options.offers?.length ? { offerIds: [...options.offers] } : {}) }, `inviting ${name}`);
  return acceptInvite(h, expect, contact, mark, subAccount);
}

export const ada = (h: Harness, expect: Expect, offers: readonly string[] = []) => member(h, expect, 'Ada Lovelace', { offers });
export const bob = (h: Harness, expect: Expect, offers: readonly string[] = []) => member(h, expect, 'Bob', { offers });

export async function invited(h: Harness, expect: Expect, name = 'Ada Lovelace', offers: readonly string[] = [], who = USER): Promise<{ contact: Contact; mark: number }> {
  const contact = await cast(h, expect, name);
  const mark = h.fakes.email.sent.length;
  await done(expect, rest(h, who), M.MembersInvite, { contactIds: [contact.id], ...(offers.length ? { offerIds: [...offers] } : {}) }, `inviting ${name}`);
  return { contact, mark };
}

export async function home(expect: Expect, m: SignedIn, what = 'opening the portal home'): Promise<Home> {
  return done(expect, m.d, M.PortalHome, {}, what);
}

export async function membersOf(h: Harness, expect: Expect, input: In<typeof M.MembersList> = {}, who = USER, subAccount = 'Acme') {
  return (await done(expect, rest(h, who, subAccount), M.MembersList, input, 'listing the Members')).members;
}

let made = 0;
export const named = (name: string): string => `${name} ${(++made).toString(36)}${randomUUID().slice(0, 4)}`;

export type LessonSpec = In<typeof M.CoursesCreate>['modules'] extends (infer T)[] | undefined ? T : never;

export async function course(h: Harness, expect: Expect, name = 'Yoga basics', lessons: readonly string[] = ['Welcome', 'Breathing', 'Balance'], options: { publish?: boolean; who?: string; modules?: In<typeof M.CoursesCreate>['modules']; subAccount?: string } = {}): Promise<Course> {
  const subAccount = options.subAccount ?? 'Acme';
  const d = rest(h, options.who ?? (subAccount === 'Acme' ? USER : adminOf(subAccount)), subAccount);
  const made = await done(expect, d, M.CoursesCreate, { name, modules: options.modules ?? [{ name: 'Start here', lessons: lessons.map((l) => ({ name: l, kind: 'text', body: `${l}: the lesson's text.` })) }] }, `the course '${name}'`);
  if (options.publish === false) return made;
  return done(expect, d, M.CoursesPublish, { id: made.id }, `publishing '${name}'`);
}

export const lessonsOf = (c: Course) => c.modules.flatMap((m) => m.lessons);

export async function offer(h: Harness, expect: Expect, name: string, items: In<typeof M.OffersCreate>['items'] = [], extra: Partial<In<typeof M.OffersCreate>> = {}, options: { publish?: boolean; who?: string; subAccount?: string } = {}): Promise<Offer> {
  const subAccount = options.subAccount ?? 'Acme';
  const d = rest(h, options.who ?? (subAccount === 'Acme' ? USER : adminOf(subAccount)), subAccount);
  if (extra.plans?.length) await paymentAccount(h, expect, subAccount);
  const made = await done(expect, d, M.OffersCreate, { name, items, ...extra }, `the Offer '${name}'`);
  if (options.publish === false) return made;
  return done(expect, d, M.OffersPublish, { id: made.id }, `publishing '${name}'`);
}

export async function freeOffer(h: Harness, expect: Expect, name = 'Welcome', subAccount = 'Acme'): Promise<Offer> {
  const c = await course(h, expect, named(`${name} course`), ['Hello'], { subAccount });
  return offer(h, expect, named(name), [{ kind: 'course', id: c.id }], {}, { subAccount });
}

export async function gold(h: Harness, expect: Expect, more: In<typeof M.OffersCreate>['items'] = []): Promise<{ offer: Offer; course: Course }> {
  const c = await course(h, expect, 'Yoga basics');
  return { offer: await offer(h, expect, named('Gold'), [{ kind: 'course', id: c.id }, ...(more ?? [])]), course: c };
}

export const usd = (n: number) => ({ amountMicros: Math.round(n * 1_000_000), currency: 'USD' });
export const monthly = (n: number) => ({ plans: [{ amount: usd(n), recurring: { interval: 'month' as const, every: 1 } }] });

export async function buyOffer(h: Harness, expect: Expect, m: SignedIn, offerId: string, planId?: string) {
  const started = await done(expect, m.d, M.CheckoutStart, { offerId, ...(planId ? { planId } : {}) }, `${m.contact.firstName ?? 'the Member'} starting the checkout`);
  const paid = await done(expect, visitor(h), P.CheckoutComplete, { id: started.checkoutId, card: P.FAKE_CARD }, 'paying the checkout');
  await settle(h);
  return { started, paid };
}

export async function grant(h: Harness, expect: Expect, offerId: string, contactIds: readonly string[], extra: Partial<In<typeof M.EntitlementsGrant>> = {}, who = USER) {
  return done(expect, rest(h, who), M.EntitlementsGrant, { offerId, contactIds: [...contactIds], ...extra }, 'granting the Offer');
}

export async function entitlementsOf(h: Harness, expect: Expect, contactId: string, includeEnded = false, who = USER) {
  return (await done(expect, rest(h, who), M.EntitlementsList, { contactId, includeEnded }, 'listing the entitlements')).entitlements;
}

export async function community(h: Harness, expect: Expect, name = 'Studio', extra: Partial<In<typeof M.CommunitiesCreate>> = {}, who = USER) {
  return done(expect, rest(h, who), M.CommunitiesCreate, { name: named(name), ...extra }, `the community '${name}'`);
}

export async function assistant(h: Harness, expect: Expect, input: Partial<In<typeof PL.GrantCreate>> = {}, who = USER) {
  return connect(h, expect, who, { access: 'full', ...input });
}

export async function loggedByAssistant(h: Harness, expect: Expect, id: string, grantId: string, sponsor: string, what: string): Promise<void> {
  const last = await lastEntry(h, id);
  expect.equal([last.principalKind, last.principalId, last.onBehalfOf], ['connected-assistant', grantId, userId(h, sponsor)], `${what}: the Activity log names the assistant and ${sponsor}`);
}

export async function loggedAs(h: Harness, expect: Expect, id: string, kind: string, principalId: string, what: string): Promise<void> {
  const last = await lastEntry(h, id);
  expect.equal([last.principalKind, last.principalId], [kind, principalId], `${what}: the Activity log names the ${kind}`);
}

export async function viewsLogged(h: Harness, contactId: string): Promise<{ principalKind: string; principalId: string }[]> {
  const { rows } = await h.pools.migrator.query<{ principalKind: string; principalId: string }>(
    `SELECT e.principal_kind AS "principalKind", e.principal_id AS "principalId" FROM activity_log_lines l JOIN activity_log e ON e.account_id = l.account_id AND e.id = l.entry_id
      WHERE l.record_kind = 'membership-view' AND l.after->>'contactId' = $1 ORDER BY e.at, e.id`,
    [contactId],
  );
  return rows;
}

export async function entryCount(h: Harness, id: string): Promise<number> {
  return (await entries(h, id)).length;
}

export async function undo(h: Harness, expect: Expect, id: string, who = USER, subAccount = 'Acme') {
  const last = await lastEntry(h, id);
  const undone = await done(expect, rest(h, who, subAccount), PL.ActivityUndo, { entryId: last.id }, 'undoing the change');
  const after = await lastEntry(h, id);
  expect.equal(after.undoOf, last.id, 'the undo is its own Activity log entry');
  return undone;
}

export function asMissing(expect: Expect, theirs: Outcome, missing: Outcome, what: string): void {
  refused(expect, theirs, 'not_found', what);
  expect.equal(theirs, missing, `${what}: exactly as for an id that never existed`);
}

export const HOUR = 60 * 60_000;
export const DAY = 24 * HOUR;
export const nowIso = (h: Harness, offsetMs = 0): string => new Date(h.clock.now() + offsetMs).toISOString();
