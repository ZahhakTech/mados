// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { postgresError } from '@mados/db';
import { PLAN_ROOM_CHECK, PLAN_SEAT_ADD, StaffSeatPrice, placeCountry, placeCurrency, planRoom, planSeatAdd, type RecordUndoTarget } from '@mados/record-core';
import { SignInRefusal, type PasswordService } from '@mados/identity';
import {
  ADMINISTRATION_MODULES,
  allows,
  builtInRole,
  createRole,
  deleteRole,
  findRole,
  listRoles,
  roleHolders,
  roleOfUser,
  updateRole,
  wideningReason,
  assignRole,
  isBuiltInRole,
  type Role,
} from '@mados/roles';
import { appLink, kept, NeedsPerson, notAGuess, notByAPerson, queryBoolean, readClaims, ROLE_ACTIONS, signClaims, ToolError, type AnyTool, type ToolContext } from '@mados/tools';
import { NEVER_HIDDEN, own } from '@mados/shared';
import { clockOf, isNamedTimeZone, type Clock as ClockKind } from '@mados/shared/local-time';
import { normalisePhone } from '@mados/shared/phone';
import type { ClientBase, Pool } from 'pg';
import * as z from 'zod';
import { acceptInvitation, acceptOwnerInvitation, checkInvitation, create, find, findHere, list, objectUndoTarget, save, type PlatformObject } from '../store.ts';
import { EMAIL_CONFIRM_REQUESTED, EMAIL_UNCONFIRMED, EMAIL_UNCONFIRMED_KIND, PASSKEY_CHALLENGE_ADDRESS, PASSWORD_UNCHOSEN } from '../sign-in.ts';
import { OPERATOR_KEY, operatorKeyInvitation } from './operators.ts';
import {
  EXAMPLE_ID,
  INVITATION_LINK,
  Id,
  Instant,
  PEOPLE,
  SETUP,
  dbNow,
  dbOf,
  derivedId,
  forbidden,
  hash,
  invalid,
  iso,
  notFound,
  one,
  platformTool,
  requestHost,
  actingUser,
  requireUser,
  roleHere,
  rows,
  same,
  txOf,
} from '../util.ts';

const PERMISSIONS = { kind: 'keys-permissions-payments' } as const;

const Action = z.enum(ROLE_ACTIONS);
const Rights = z.record(z.string(), z.array(Action));
const RoleRef = z.union([z.object({ builtIn: z.enum(['owner', 'admin', 'user']) }), z.object({ roleId: Id })]);
const Reach = z.union([z.object({ all: z.literal(true) }), z.object({ subAccountIds: z.array(Id) }), z.object({ none: z.literal(true) })]);
type ReachT = z.infer<typeof Reach>;

export const KNOWN_MODULES = [
  'settings', 'users', 'roles', 'keys', 'apps', 'operator-access', 'approvals', 'integrations', 'shared-items', 'snapshots', 'contacts', 'notes',
  'companies', 'tasks', 'opportunities', 'custom-objects', 'calendars', 'workflows', 'conversations', 'email', 'phone', 'payments', 'billing',
  'wallet', 'brands', 'sites', 'memberships', 'reporting', 'marketing', 'reputation', 'consent', 'ai',
] as const;

function rightsOf(role: Role): Record<string, string[]> {
  if (role.rights !== null) return Object.fromEntries(Object.entries(role.rights).map(([m, a]) => [m, [...a]]));
  const out: Record<string, string[]> = {};
  for (const module of KNOWN_MODULES) {
    const actions = ROLE_ACTIONS.filter((action) => allows(role, module, action));
    if (actions.length) out[module] = [...actions];
  }
  return out;
}

const RoleOut = z.object({
  id: Id,
  name: z.string(),
  builtIn: z.enum(['owner', 'admin', 'user']).nullable(),
  rights: Rights,
  onlyAssigned: z.boolean(),
  hiddenFields: z.array(z.string()),
});

const builtInId = (builtIn: string) => derivedId('built-in-role', builtIn);

function roleOut(role: Role) {
  return {
    id: role.id ?? builtInId(role.builtIn ?? 'user'),
    name: role.name,
    builtIn: role.builtIn,
    rights: rightsOf(role) as Record<string, z.infer<typeof Action>[]>,
    onlyAssigned: role.onlyAssigned,
    hiddenFields: [...role.hiddenFields],
  };
}

function roleState(role: Role, now: number) {
  return {
    name: role.name,
    rights: (role.rights === null ? [] : Object.entries(role.rights).flatMap(([m, actions]) => actions.map((a) => `${m}:${a}`))).sort(),
    onlyAssigned: role.onlyAssigned,
    hiddenFields: [...role.hiddenFields],
    subAccountId: role.subAccountId,
    deletedAt: role.deleted ? new Date(now).toISOString() : null,
  };
}

async function roleVersion(db: ClientBase, roleId: string): Promise<number> {
  const row = await one<{ version: string }>(db, 'SELECT version FROM roles WHERE account_id = tenancy.account_id() AND id = $1', [roleId]);
  return Number(row?.version ?? 0);
}

function logRole(context: ToolContext, before: Role | null, beforeVersion: number | null, after: Role, afterVersion: number): void {
  context.activity.change({
    recordKind: 'platform.role',
    recordId: after.id ?? '',
    before: before === null ? null : roleState(before, context.now()),
    after: roleState(after, context.now()),
    versionBefore: beforeVersion,
    versionAfter: afterVersion,
  });
}

export const roleUndoTarget: RecordUndoTarget = {
  account: { module: 'roles', action: 'manage-settings' },
  async lockVersion(db, _place, id) {
    const row = await one<{ version: string | null }>(db, 'SELECT staff_role_lock($1) AS version', [id]);
    return row?.version === null || row?.version === undefined ? null : Number(row.version);
  },
  async restore(db, _place, id, state) {
    const s = state as { name?: string; rights?: string[]; onlyAssigned?: boolean; hiddenFields?: string[]; deletedAt?: string | null } | null;
    const row = await asCaller(
      s === null
        ? one<{ version: string }>(db, 'SELECT version FROM staff_role_put($1, NULL, NULL, NULL, NULL, true)', [id])
        : one<{ version: string }>(db, 'SELECT version FROM staff_role_put($1, $2, $3::text[], $4, $5::text[], $6)', [
            id,
            s.name,
            s.rights ?? [],
            s.onlyAssigned ?? false,
            (s.hiddenFields ?? []).filter((key) => own(NEVER_HIDDEN, key) === undefined),
            s.deletedAt !== null && s.deletedAt !== undefined,
          ]),
    );
    return { version: Number(row?.version ?? 0) };
  },
};

interface UserRow {
  id: string;
  email: string;
  name: string;
  reach: 'all' | 'chosen' | 'none';
  deactivated_at: Date | null;
  moved_away_at: Date | null;
  permission_version: string;
}

async function userRow(db: ClientBase, userId: string, lock = false): Promise<UserRow | undefined> {
  return one<UserRow>(
    db,
    `SELECT id, email, name, reach, deactivated_at, moved_away_at, permission_version FROM users WHERE account_id = tenancy.account_id() AND id = $1 ${lock ? 'FOR UPDATE' : ''}`,
    [userId],
  );
}

async function managedUser(context: ToolContext, userId: string, lock = false): Promise<UserRow> {
  const db = dbOf(context);
  const user = await userRow(db, userId, lock);
  if (!user) throw notFound();
  const subAccountId = context.tenant.subAccountId;
  if (subAccountId !== null) {
    const reaches = user.reach === 'all' || (user.reach === 'chosen' && (await one(db, 'SELECT 1 FROM user_reach WHERE sub_account_id = $1 AND user_id = $2', [subAccountId, userId])));
    if (!reaches) throw notFound();
    if (await one(db, 'SELECT 1 FROM account_user_roles WHERE account_id = tenancy.account_id() AND user_id = $1', [userId])) {
      throw forbidden(`${user.name} is Account staff, so only the Account can change them.`);
    }
  }
  return user;
}

async function usableRole(context: ToolContext, ref: z.infer<typeof RoleRef>, field: string) {
  const role = await findRole(txOf(context), ref);
  if (!role || role.deleted || (role.subAccountId !== null && role.subAccountId !== context.tenant.subAccountId)) throw invalid(field, 'That Role does not exist here.');
  return role;
}

async function refuseOnlyOwner(db: ClientBase, user: UserRow): Promise<void> {
  const owners = await rows<{ user_id: string }>(
    db,
    `SELECT r.user_id FROM account_user_roles r JOIN users u ON u.account_id = r.account_id AND u.id = r.user_id
     WHERE r.account_id = tenancy.account_id() AND r.built_in = 'owner' AND u.deactivated_at IS NULL`,
  );
  if (owners.some((o) => o.user_id === user.id) && owners.length === 1) {
    throw invalid('userId', `${user.name} is the Account's only Owner, and an Account needs at least one Owner. Make another User an Owner first.`);
  }
}

async function refuseWiderUser(context: ToolContext, userId: string): Promise<void> {
  const manager = await roleHere(context);
  if (!manager) throw forbidden('Only a User with a Role here manages Users.');
  const tx = txOf(context);
  const held = [await roleOfUser(tx, context.tenant.subAccountId, userId)];
  if (context.tenant.subAccountId !== null) held.push(await roleOfUser(tx, null, userId));
  for (const role of held) {
    const reason = role === null ? null : wideningReason(role, manager);
    if (reason !== null) throw forbidden(`You cannot change someone whose Role is wider than yours: ${reason}.`);
  }
}

function logUser(context: ToolContext, kind: string, userId: string, before: unknown, after: unknown, versionBefore: number, versionAfter: number): void {
  context.activity.change({
    recordKind: kind,
    recordId: userId,
    before: before === null ? null : (JSON.parse(JSON.stringify(before)) as Record<string, never>),
    after: JSON.parse(JSON.stringify(after)) as Record<string, never>,
    versionBefore,
    versionAfter,
  });
}

async function asCaller<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    const pg = postgresError(err);
    if (pg?.code === '42501') throw forbidden(`${pg.message.charAt(0).toUpperCase()}${pg.message.slice(1)}.`);
    throw err;
  }
}

async function setRemoved(db: ClientBase, userId: string, removed: boolean): Promise<{ removedAt: Date | null; version: number }> {
  const row = await asCaller(one<{ removed_at: Date | null; permission_version: string }>(db, 'SELECT removed_at, permission_version FROM staff_user_remove($1, $2)', [userId, removed]));
  return { removedAt: row?.removed_at ?? null, version: Number(row?.permission_version ?? 0) };
}

async function versionOf(db: ClientBase, userId: string): Promise<number> {
  return Number((await userRow(db, userId))?.permission_version ?? 0);
}

interface UserState {
  status: 'active' | 'removed';
  removedAt: string | null;
}

async function lockUserVersion(db: ClientBase, accountId: string, id: string): Promise<number | null> {
  const row = await one<{ v: string }>(db, 'SELECT permission_version AS v FROM users WHERE account_id = $1 AND id = $2 FOR UPDATE', [accountId, id]);
  return row ? Number(row.v) : null;
}


export const userUndoTarget: RecordUndoTarget = {
  account: { module: 'users', action: 'manage-settings' },
  lockVersion: (db, place, id) => lockUserVersion(db, place.accountId, id),
  async restore(db, _place, id, state) {
    const s = state as UserState | null;
    return { version: (await setRemoved(db, id, s?.status === 'removed')).version };
  },
};

interface AssignmentState {
  subAccountId: string | null;
  builtIn: string | null;
  roleId: string | null;
}

async function assignmentIn(db: ClientBase, subAccountId: string | null, userId: string): Promise<AssignmentState | null> {
  const row =
    subAccountId === null
      ? await one<{ built_in: string | null; role_id: string | null }>(db, 'SELECT built_in, role_id FROM account_user_roles WHERE account_id = tenancy.account_id() AND user_id = $1', [userId])
      : await one<{ built_in: string | null; role_id: string | null }>(
          db,
          'SELECT built_in, role_id FROM sub_account_user_roles WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND user_id = $2',
          [subAccountId, userId],
        );
  return row ? { subAccountId, builtIn: row.built_in, roleId: row.role_id } : null;
}

export const userRoleUndoTarget: RecordUndoTarget = {
  account: { module: 'users', action: 'manage-settings' },
  lockVersion: (db, place, id) => lockUserVersion(db, place.accountId, id),
  async restore(db, place, id, state) {
    const s = state as (AssignmentState & { none?: boolean }) | null;
    if (s === null || s.none === true) {
      const where = s?.subAccountId ?? place.subAccountId;
      if (where !== null) await asCaller(db.query('SELECT staff_assignment_set($1, $2, NULL, NULL, true)', [id, where]));
    } else {
      await asCaller(db.query('SELECT staff_assignment_set($1, $2, $3, $4, false)', [id, s.subAccountId, s.builtIn, s.roleId]));
    }
    return { version: (await lockUserVersion(db, place.accountId, id)) ?? 0 };
  },
};

async function reachOf(db: ClientBase, userId: string): Promise<ReachT> {
  const user = await userRow(db, userId);
  if (!user || user.reach === 'none') return { none: true };
  if (user.reach === 'all') return { all: true };
  const chosen = await rows<{ id: string }>(db, 'SELECT sub_account_id AS id FROM user_reach WHERE account_id = tenancy.account_id() AND user_id = $1 ORDER BY sub_account_id', [userId]);
  return { subAccountIds: chosen.map((r) => r.id) };
}

async function writeReach(db: ClientBase, userId: string, reach: ReachT): Promise<number> {
  const kind = 'all' in reach ? 'all' : 'none' in reach ? 'none' : 'chosen';
  const subAccountIds = 'subAccountIds' in reach ? [...new Set(reach.subAccountIds)] : [];
  const row = await asCaller(one<{ v: string }>(db, 'SELECT staff_user_reach($1, $2, $3::uuid[]) AS v', [userId, kind, subAccountIds]));
  return Number(row?.v ?? 0);
}

export const userReachUndoTarget: RecordUndoTarget = {
  account: { module: 'users', action: 'manage-settings' },
  lockVersion: (db, place, id) => lockUserVersion(db, place.accountId, id),
  async restore(db, _place, id, state) {
    return { version: await writeReach(db, id, (state ?? { none: true }) as ReachT) };
  },
};

interface NamesState {
  userId: string;
  firstName: string;
  lastName: string;
}

async function writeNames(db: ClientBase, userId: string, firstName: string, lastName: string): Promise<{ firstName: string; lastName: string; name: string; version: number }> {
  try {
    const row = await one<{ o_first: string; o_last: string; o_name: string; o_version: string }>(db, 'SELECT o_first, o_last, o_name, o_version FROM platform_user_names_set($1, $2, $3)', [userId, firstName, lastName]);
    if (!row) throw notFound();
    return { firstName: row.o_first, lastName: row.o_last, name: row.o_name, version: Number(row.o_version) };
  } catch (err) {
    const pg = postgresError(err);
    if (pg?.code === '42501') throw forbidden(`${pg.message.charAt(0).toUpperCase()}${pg.message.slice(1)}.`);
    if (pg?.code === '22023') throw invalid('firstName', `${pg.message.charAt(0).toUpperCase()}${pg.message.slice(1)}.`);
    if (pg?.code === 'P0002') throw notFound();
    throw err;
  }
}

async function lockNameVersion(db: ClientBase, accountId: string, id: string): Promise<number | null> {
  const row = await one<{ v: string }>(db, 'SELECT name_version AS v FROM users WHERE account_id = $1 AND id = $2 FOR UPDATE', [accountId, id]);
  return row ? Number(row.v) : null;
}

async function mayChangeUser(context: ToolContext, userId: string): Promise<void> {
  if (actingUser(context.tenant) === userId) return;
  if (!(await managesStaff(context))) throw forbidden("You may change only your own profile; changing another User's needs manage settings in Users.");
  const user = await managedUser(context, userId);
  const here = context.tenant.subAccountId;
  if (here === null) return;
  await refuseWiderUser(context, userId);
  const me = actingUser(context.tenant);
  const accountRole = me === null ? null : await roleOfUser(txOf(context), null, me);
  const elsewhere = await one(dbOf(context), 'SELECT 1 FROM user_reach WHERE account_id = tenancy.account_id() AND user_id = $1 AND sub_account_id <> $2', [userId, here]);
  if (elsewhere && !(accountRole !== null && allows(accountRole, 'users', 'manage-settings'))) {
    throw forbidden(`${user.name} works in other Sub-accounts too, so only they or the Account's Owners and Admins change their name and phone.`);
  }
}

export const userNameUndoTarget: RecordUndoTarget = {
  account: { module: 'users', action: 'manage-settings' },
  ownerOf: (state) => (state !== null && typeof state === 'object' && typeof (state as { userId?: unknown }).userId === 'string' ? (state as NamesState).userId : null),
  lockVersion: (db, place, id) => lockNameVersion(db, place.accountId, id),
  mayUndo: (context, _place, id) => mayChangeUser(context, id),
  async restore(db, place, id, state) {
    const s = state as NamesState | null;
    if (s === null) return { version: (await lockNameVersion(db, place.accountId, id)) ?? 0 };
    return { version: (await writeNames(db, id, s.firstName, s.lastName)).version };
  },
};

const INVITATION = 'invitation';
interface InvitationData {
  email: string;
  role: z.infer<typeof RoleRef>;
  reach: ReachT | null;
  brandId: string;
  status: 'waiting' | 'accepted' | 'cancelled';
  expiresAt: string;
  userId?: string;
  linkHash?: string;
  operator?: boolean;
}

function sameHash(given: string, kept: string | undefined): boolean {
  return kept !== undefined && given.length === kept.length && timingSafeEqual(Buffer.from(given), Buffer.from(kept));
}
const Invitation = z.object({
  id: Id,
  email: z.string(),
  subAccountId: Id.nullable(),
  role: RoleRef,
  reach: Reach.nullable(),
  brandId: Id,
  status: z.enum(['waiting', 'accepted', 'cancelled', 'expired']),
  expiresAt: Instant,
});

function invitationOut(object: PlatformObject<InvitationData>, now: number) {
  const expired = object.data.status === 'waiting' && Date.parse(object.data.expiresAt) <= now;
  return {
    id: object.id,
    email: object.data.email,
    subAccountId: object.subAccountId,
    role: object.data.role,
    reach: object.data.reach,
    brandId: object.data.brandId,
    status: expired ? ('expired' as const) : object.data.status,
    expiresAt: object.data.expiresAt,
  };
}

const PREFERENCES = 'preferences';
const LANGUAGES = ['en', 'es', 'fr', 'de', 'pt', 'it', 'nl', 'pl', 'sv', 'da', 'fi', 'nb', 'tr', 'ja', 'ko', 'zh', 'ar', 'he', 'fa', 'ur'] as const;
const RTL = new Set(['ar', 'he', 'fa', 'ur']);
const DateFormat = z.enum(['month-day-year', 'day-month-year', 'year-month-day']);
const Clock = z.enum(['12h', '24h']);
const Locale = z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/);
const TimeZone = z.string().refine(isNamedTimeZone, 'not a time zone');
interface PreferencesData {
  language: string;
  timeZone: string;
  dateFormat: z.infer<typeof DateFormat>;
  numberFormat: string;
  clock?: z.infer<typeof Clock>;
}
type StoredPreferences = Partial<PreferencesData>;
const PREFERENCE_KEYS = ['language', 'timeZone', 'dateFormat', 'numberFormat', 'clock'] as const;
const DEFAULT_PREFERENCES: PreferencesData = { language: 'en', timeZone: 'UTC', dateFormat: 'month-day-year', numberFormat: 'en' };
const Preferences = z.object({
  userId: Id,
  language: z.string(),
  direction: z.enum(['ltr', 'rtl']),
  timeZone: z.string(),
  dateFormat: DateFormat,
  numberFormat: z.string(),
  clock: Clock,
  saved: z
    .object({ language: z.boolean(), timeZone: z.boolean(), dateFormat: z.boolean(), numberFormat: z.boolean(), clock: z.boolean() })
    .describe("Which of these you set yourself; the others are defaults (UTC, English, 12 hours or your business country's clock), which an app may show its own way."),
});

function preferencesAnswer(userId: string, stored: StoredPreferences, business: ClockKind): z.input<typeof Preferences> {
  const shown = { ...DEFAULT_PREFERENCES, ...stored, clock: stored.clock ?? business };
  const saved = { language: false, timeZone: false, dateFormat: false, numberFormat: false, clock: false };
  for (const key of PREFERENCE_KEYS) saved[key] = stored[key] !== undefined;
  return { userId, ...shown, direction: RTL.has(baseLanguage(shown.language)) ? 'rtl' : 'ltr', saved };
}

export const preferencesId = (accountId: string, userId: string): string => derivedId('preferences', accountId, userId);

export const PROFILE = 'user-profile';
interface ProfileData {
  phone: string | null;
}
export const profileId = (accountId: string, userId: string): string => derivedId('user-profile', accountId, userId);

export async function phonesOf(db: ClientBase, userIds: readonly string[]): Promise<Map<string, string>> {
  if (userIds.length === 0) return new Map();
  const found = await list<ProfileData>(db, PROFILE, 'o.user_id = ANY ($2::uuid[])', [userIds]);
  return new Map(found.flatMap((o) => (o.data.phone && o.userId ? [[o.userId, o.data.phone] as const] : [])));
}

async function managesStaff(context: ToolContext): Promise<boolean> {
  const role = await roleHere(context);
  return role !== null && allows(role, 'users', 'manage-settings');
}

async function phoneSight(context: ToolContext): Promise<(userId: string | null) => boolean> {
  const me = context.tenant.principal.kind === 'user' ? context.tenant.principal.id : null;
  const all = await managesStaff(context);
  return (userId) => all || (userId !== null && userId === me);
}

export async function seesPhoneObjects(context: ToolContext, ids: readonly string[]): Promise<Set<string>> {
  const sees = await phoneSight(context);
  const found = await rows<{ id: string; user_id: string | null }>(
    dbOf(context),
    `SELECT x.id, coalesce(o.user_id::text, (
         SELECT coalesce(l.after ->> 'userId', l.before ->> 'userId') FROM activity_log_lines l
          WHERE l.account_id = tenancy.account_id() AND l.record_id = x.id AND coalesce(l.after ->> 'userId', l.before ->> 'userId') IS NOT NULL LIMIT 1)) AS user_id
       FROM unnest($1::uuid[]) AS x(id) LEFT JOIN platform_objects o ON o.account_id = tenancy.account_id() AND o.id = x.id`,
    [[...ids]],
  );
  return new Set(found.filter((o) => sees(o.user_id)).map((o) => o.id));
}

async function storedPreferences(db: ClientBase, accountId: string, userId: string): Promise<StoredPreferences> {
  return (await find<StoredPreferences>(db, PREFERENCES, preferencesId(accountId, userId), { accountId }))?.data ?? {};
}

export async function preferencesOf(db: ClientBase, accountId: string, userId: string): Promise<PreferencesData> {
  return { ...DEFAULT_PREFERENCES, ...(await storedPreferences(db, accountId, userId)) };
}

async function businessClock(db: ClientBase, accountId: string, subAccountId: string | null): Promise<ClockKind> {
  return (subAccountId === null ? null : clockOf(await placeCountry(db, { accountId, subAccountId }))) ?? '12h';
}

export async function clockFor(db: ClientBase, accountId: string, userId: string, subAccountId: string | null): Promise<ClockKind> {
  return (await preferencesOf(db, accountId, userId)).clock ?? (await businessClock(db, accountId, subAccountId));
}

export async function timeZoneFor(db: ClientBase, accountId: string, userId: string, subAccountId: string | null): Promise<string> {
  const chosen = (await storedPreferences(db, accountId, userId)).timeZone;
  if (chosen !== undefined) return chosen;
  const place = subAccountId === null ? null : await one<{ time_zone: string }>(db, 'SELECT time_zone FROM client_settings WHERE sub_account_id = $1 AND account_id = $2', [subAccountId, accountId]);
  return place?.time_zone ?? DEFAULT_PREFERENCES.timeZone;
}

const baseLanguage = (locale: string) => locale.split('-')[0] ?? locale;

export interface PeopleOptions {
  migrator: Pool;
  workspaceAppHost?: (place: { accountId: string; subAccountId: string }) => Promise<string | null>;
  linkKey?: string | Buffer;
  passwords?: PasswordService;
}

const Named = z.object({ id: Id, name: z.string() });

export const SessionOut = z.object({
  principal: z.object({ kind: z.string(), id: z.string() }),
  user: z.object({ id: Id, name: z.string(), email: z.string(), language: z.string() }).nullable(),
  account: Named.extend({ kind: z.enum(['agency', 'single-business']), createdAt: Instant }),
  brand: Named.nullable(),
  subAccountId: Id.nullable(),
  country: z.string().nullable(),
  currency: z.string().nullable(),
  subAccounts: z.array(z.object({ id: Id, name: z.string(), roleName: z.string(), otherBrand: z.boolean().describe("Opening this business needs its own Brand's app host.") })),
  grant: z.object({ access: z.enum(['full', 'read-draft']), wholeAccount: z.boolean() }).nullable(),
});

export function peopleTools(options: PeopleOptions): AnyTool[] {
  const invite = platformTool({
    name: 'users.invite',
    title: 'Invite a staff User',
    description: "Invites someone by email to work in this Sub-account, or, from Account scope, as Account staff in the businesses you select. They get an email in the Brand's name with a link that works for 7 days; inviting them again replaces the invitation waiting, whose link stops working. Inviting changes who may do what, so an internal agent needs a person's approval.",
    input: z.object({ email: z.string(), role: RoleRef, reach: Reach.optional().describe('At Account scope, choose at least one Sub-account or every Sub-account. A business-scoped invitation uses the current Sub-account.'), expectedSeatPrice: StaffSeatPrice.optional().describe('The recurring seat price shown before inviting, or null for an included seat. A newly chargeable or more expensive seat requires confirmation.') }),
    output: Invitation,
    tables: ['platform_objects'],
    actionClass: 'reversible',
    sensitive: { ...PERMISSIONS, agentsAtRunTime: true },
    permission: { module: 'users', action: 'manage-settings' },
    includes: [PLAN_ROOM_CHECK, PLAN_SEAT_ADD],
    examples: [{ email: 'pat@example.com', role: { builtIn: 'user' } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const email = input.email.trim().toLowerCase();
      if (!z.email().safeParse(email).success) throw invalid('email', `"${input.email}" is not an email address.`);
      const reach = context.tenant.subAccountId === null ? input.reach ?? null : null;
      const named = reach && 'subAccountIds' in reach ? reach.subAccountIds : [];
      if (context.tenant.subAccountId === null && !(reach && 'all' in reach) && named.length === 0) {
        throw invalid('reach', 'Choose at least one Sub-account or select Every Sub-account for this invitation.');
      }
      const room = context.tenant.subAccountId === null ? null : await planRoom(context, 'user');
      if (room && room.left !== null && room.left <= 0) throw invalid('email', room.message);
      if (notByAPerson(context) && context.approved !== true) {
        const seat = room?.seatPrice ?? null;
        throw new NeedsPerson(
          PERMISSIONS.kind,
          'Inviting someone changes who may do what, so a person must approve it.',
          undefined,
          seat === null ? undefined : { ...seat, description: 'A new seat on the Client plan, each month' },
        );
      }
      if (await one(db, 'SELECT 1 FROM users WHERE account_id = tenancy.account_id() AND email = $1', [email])) {
        throw invalid('email', `${email} is already a User of this Account.`);
      }
      const role = await usableRole(context, input.role, 'role');
      const manager = await roleHere(context);
      const wider = manager === null ? 'you hold no Role here' : wideningReason(role, manager);
      if (wider !== null) throw forbidden(`You cannot invite someone with a Role wider than your own: ${wider}.`);
      const brand = context.tenant.subAccountId === null
        ? await one<{ id: string }>(
            db,
            `SELECT b.id FROM brands b
              WHERE b.account_id = tenancy.account_id()
              ORDER BY EXISTS (
                SELECT 1 FROM sub_accounts s WHERE s.account_id = b.account_id AND s.brand_id = b.id
                  AND s.id = ANY($2::uuid[]) AND tenancy.sub_account_live(s.account_id, s.id)
              ) DESC, b.id = $1 DESC, b.is_default DESC, b.created_at, b.id LIMIT 1`,
            [context.tenant.brandId ?? null, named],
          )
        : await one<{ id: string }>(db, 'SELECT brand_id AS id FROM sub_accounts WHERE id = $1', [context.tenant.subAccountId]);
      if (!brand) throw notFound();
      const waiting = await list<InvitationData>(
        db,
        INVITATION,
        "o.data ->> 'status' = 'waiting' AND lower(o.data ->> 'email') = $2 AND o.sub_account_id IS NOT DISTINCT FROM $3::uuid AND (o.data ->> 'expiresAt')::timestamptz > now()",
        [email, context.tenant.subAccountId],
      );
      for (const before of waiting) await save(context, before, { ...before.data, status: 'cancelled' });
      if (context.tenant.subAccountId !== null) await planSeatAdd(context, input.expectedSeatPrice);
      const made = await create<Omit<InvitationData, 'expiresAt'>>(context, {
        kind: INVITATION,
        data: {
          email,
          role: input.role,
          reach,
          brandId: brand.id,
          status: 'waiting',
        },
      });
      const host = context.tenant.brandId === brand.id ? await requestHost(context) : null;
      context.activity.event({ type: 'users.invited', schemaVersion: 1, data: { invitationId: made.id, email, brandId: brand.id, host } });
      return invitationOut(made as PlatformObject<InvitationData>, await dbNow(context));
    },
  });

  const ownerInvite = platformTool({
    name: 'users.owner.invite',
    title: "Invite a new Account's Owner",
    description:
      "Part of creating an Account: invites its Owner, reaching all of it, on its default Brand's app host, by email, with the link answered once to whoever created it, or accepted at once with the password a signing-up Owner chose. Anywhere else there is no such tool.",
    input: z.object({
      email: z.string(),
      brandId: Id,
      host: z.string().min(1).max(253),
      answerLink: z.boolean().optional(),
      password: notAGuess(z.string().min(8, 'A password has at least 8 characters.').max(200)).optional(),
      name: z.string().max(200).optional(),
      emailUnconfirmed: z.literal(true).optional(),
      passwordUnchosen: z.literal(true).optional(),
      handover: notAGuess(z.string().length(47).regex(/^pho_[A-Za-z0-9_-]{43}$/)).optional(),
    }),
    output: z.object({
      id: Id,
      email: z.string(),
      expiresAt: Instant,
      link: z.string().nullable(),
      userId: Id.nullable(),
      handover: z.string().nullable().optional(),
    }),
    shownOnce: ['link', 'handover'],
    tables: ['platform_objects'],
    actionClass: 'reversible',
    scope: 'account',
    permission: { module: 'users', action: 'manage-settings' },
    nestedIn: ['accounts.create', 'accounts.first-run', 'accounts.signup.create'],
    examples: [{ email: 'owner@dunmore.example', brandId: EXAMPLE_ID, host: 'dunmore-digital.brand-host.net' }],
    handler: async (input, context) => {
      const email = input.email.trim().toLowerCase();
      if (!z.email().safeParse(email).success) throw invalid('email', `"${input.email}" is not an email address.`);
      const linkKey = input.answerLink === true ? options.linkKey : undefined;
      if (input.answerLink === true && linkKey === undefined) throw new ToolError({ code: 'internal', message: 'Invitation links are not set up on this server.' });
      const secret = linkKey === undefined ? null : randomBytes(32).toString('base64url');
      const made = await create<Omit<InvitationData, 'expiresAt'>>(context, {
        kind: INVITATION,
        data: {
          email,
          role: { builtIn: 'owner' },
          reach: { all: true },
          brandId: input.brandId,
          status: 'waiting',
          ...(secret === null ? {} : { linkHash: hash(secret) }),
        },
      });
      const expiresAt = (made as PlatformObject<InvitationData>).data.expiresAt;
      if (secret !== null && linkKey !== undefined) {
        const token = signClaims(linkKey, { k: INVITATION_LINK, i: made.id, h: input.host, b: input.brandId, s: secret });
        return { id: made.id, email, expiresAt, link: appLink(input.host, `/auth/invitations/open?token=${token}`), userId: null };
      }
      if (input.password !== undefined) {
        const passwords = options.passwords;
        if (passwords?.addPersonOf === undefined) throw new ToolError({ code: 'internal', message: 'Choosing a password as an Account is created is not set up on this server.' });
        let subject: string;
        try {
          ({ subject } = await passwords.addPersonOf(context.tenant.accountId, email, input.password));
        } catch (error) {
          if (error instanceof SignInRefusal) throw invalid('password', `The sign-in service refused this password: ${error.message}.`);
          throw error;
        }
        const accepted = await acceptOwnerInvitation(context, made as PlatformObject<InvitationData>, subject, input.name ?? null);
        const userId = accepted.data.userId ?? null;
        context.activity.event({ type: 'users.joined', schemaVersion: 1, data: { invitationId: made.id, userId, brandId: input.brandId } });
        if (input.emailUnconfirmed === true && userId !== null) {
          await create(context, { kind: EMAIL_UNCONFIRMED_KIND, subAccountId: null, data: { what: EMAIL_UNCONFIRMED, userId } });
          context.activity.event({ type: EMAIL_CONFIRM_REQUESTED, schemaVersion: 1, data: { userId, host: input.host, brandId: input.brandId } });
        }
        if (input.passwordUnchosen === true && userId !== null) await create(context, { kind: EMAIL_UNCONFIRMED_KIND, subAccountId: null, data: { what: PASSWORD_UNCHOSEN, userId } });
        let handover: string | null = null;
        if (userId !== null && input.emailUnconfirmed !== true) {
          const code = input.handover ?? `pho_${randomBytes(32).toString('base64url')}`;
          const accountId = context.tenant.accountId;
          context.keep(async () => {
            await options.migrator.query(
              `INSERT INTO identity.handover_tickets (account_id, ticket_sha256, user_id, brand_id, host, expires_at)
               SELECT u.account_id, $3, u.id, $4, lower($5), now() + interval '10 minutes'
                 FROM public.users u WHERE u.account_id = $1 AND u.id = $2 AND u.deactivated_at IS NULL`,
              [accountId, userId, hash(code), input.brandId, input.host],
            );
          });
          handover = code;
        }
        return { id: made.id, email, expiresAt, link: null, userId, handover };
      }
      context.activity.event({ type: 'users.invited', schemaVersion: 1, data: { invitationId: made.id, email, brandId: input.brandId, host: input.host } });
      return { id: made.id, email, expiresAt, link: null, userId: null };
    },
  });

  const cancel = platformTool({
    name: 'users.invitations.cancel',
    title: 'Cancel an invitation',
    description: 'Cancels a waiting invitation, so its link stops working.',
    input: z.object({ id: Id }),
    output: Invitation,
    tables: ['platform_objects'],
    actionClass: 'reversible',
    permission: { module: 'users', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const found = await findHere<InvitationData>(context, INVITATION, input.id, { lock: true });
      if (!found) throw notFound();
      const shown = invitationOut(found, await dbNow(context));
      if (shown.status === 'cancelled' || shown.status === 'expired') return kept(context, shown);
      if (shown.status !== 'waiting') throw invalid('id', `This invitation is already ${shown.status}.`);
      return invitationOut(await save(context, found, { ...found.data, status: 'cancelled' }), await dbNow(context));
    },
  });

  const invitationList = platformTool({
    name: 'users.invitations.list',
    title: 'List waiting invitations',
    description: 'Lists the invitations made here that still wait to be accepted, newest first, so a team shows who is invited before they join. Accepted, cancelled and expired ones are left out.',
    input: z.object({}),
    output: z.object({ invitations: z.array(Invitation) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'users', action: 'manage-settings' },
    examples: [{}],
    handler: async (_input, context) => {
      const now = await dbNow(context);
      const found = await list<InvitationData>(dbOf(context), INVITATION, "o.sub_account_id IS NOT DISTINCT FROM $2::uuid AND o.data->>'status' = 'waiting' AND o.data->'operator' IS DISTINCT FROM 'true'::jsonb", [context.tenant.subAccountId]);
      return { invitations: found.map((object) => invitationOut(object, now)).filter((shown) => shown.status === 'waiting').reverse() };
    },
  });

  async function linkedInvitation(context: ToolContext, token: string): Promise<{ found: PlatformObject<InvitationData>; secret: string }> {
    const read = options.linkKey === undefined ? null : readClaims(options.linkKey, token);
    if (read === null && OPERATOR_KEY.test(token)) {
      const id = await operatorKeyInvitation(options.migrator, context, token);
      const found = id === null ? undefined : await find<InvitationData>(options.migrator as unknown as ClientBase, INVITATION, id, { accountId: context.tenant.accountId });
      if (!found || found.data.operator !== true || !sameHash(hash(token), found.data.linkHash)) throw notFound();
      if (invitationOut(found, await dbNow(context)).status === 'expired') throw invalid('token', 'This invitation expired. Ask whoever invited you to send a new one.');
      return { found, secret: token };
    }
    const claims = (read?.claims ?? {}) as { k?: unknown; i?: unknown; h?: unknown; b?: unknown; s?: unknown };
    const host = await requestHost(context);
    if (claims.k !== INVITATION_LINK || typeof claims.i !== 'string' || typeof claims.s !== 'string' || host === null || claims.h !== host || claims.b !== (context.tenant.brandId ?? null)) throw notFound();
    const found = await find<InvitationData>(options.migrator as unknown as ClientBase, INVITATION, claims.i, { accountId: context.tenant.accountId });
    if (!found || found.data.brandId !== claims.b || found.data.status !== 'waiting' || !sameHash(hash(claims.s), found.data.linkHash)) throw notFound();
    if (invitationOut(found, await dbNow(context)).status === 'expired') throw invalid('token', 'This invitation expired. Ask whoever invited you to send a new one.');
    return { found, secret: claims.s };
  }

  const InvitationPage = z.object({
    email: z.string(),
    brandName: z.string(),
    expiresAt: Instant,
    passkey: z.boolean(),
  });

  const invitationOpen = platformTool({
    name: 'auth.invitations.open',
    title: 'Open an invitation link',
    description: "Opens the link an invitation email gave, on the sign-in pages of the Brand's host it was sent for: who it invites, until when. An expired one says so.",
    input: z.object({ token: z.string().min(1).max(2000) }),
    output: InvitationPage,
    tables: [],
    actionClass: 'read',
    principals: ['visitor', 'user'],
    permission: { module: 'contacts', action: 'view' },
    visitor: { host: true, token: () => null },
    examples: [{ token: 'token-from-the-email' }],
    handler: async (input, context) => {
      const { found } = await linkedInvitation(context, input.token);
      const brand = await one<{ name: string }>(options.migrator as unknown as ClientBase, 'SELECT name FROM brands WHERE account_id = $1 AND id = $2', [context.tenant.accountId, found.data.brandId]);
      return { email: found.data.email, brandName: brand?.name ?? '', expiresAt: found.data.expiresAt, passkey: found.data.operator === true };
    },
  });

  async function operatorPerson(host: string, email: string): Promise<{ subject: string }> {
    if (options.passwords === undefined) throw new ToolError({ code: 'internal', message: 'Sign-in is not set up on this host.' });
    return options.passwords.addPerson(host, email, randomBytes(48).toString('base64url'));
  }

  const invitationPasskey = platformTool({
    name: 'auth.invitations.passkey-options',
    title: 'Start registering a passkey for an invitation',
    description:
      "For one of our Operators' invitations, on the sign-in pages: the passkey registration the browser's authenticator answers, which auth.invitations.accept then takes with the link. Operators sign in with a passkey only.",
    input: z.object({ token: z.string().min(1).max(2000) }),
    output: z.object({ passkeyId: z.string(), options: z.unknown() }),
    tables: ['tool_attempts'],
    actionClass: 'irreversible',
    undo: { none: 'A passkey registration that is never answered changes nothing.' },
    principals: ['visitor'],
    permission: { module: 'users', action: 'create' },
    visitor: { host: true, token: () => null },
    attemptLimits: [PASSKEY_CHALLENGE_ADDRESS],
    examples: [{ token: 'token-from-the-link' }],
    handler: async (input, context) => {
      context.activity.keep();
      const address = context.clientAddress ?? null;
      if (address !== null) await context.attempts.count(PASSKEY_CHALLENGE_ADDRESS, address);
      const { found, secret } = await linkedInvitation(context, input.token);
      const host = await requestHost(context);
      if (found.data.operator !== true) throw invalid('token', 'This invitation is accepted with a password.');
      if (host === null || options.passwords?.startPasskey === undefined) throw new ToolError({ code: 'internal', message: 'Passkeys are not set up on this host.' });
      await checkInvitation(context, found, secret);
      await operatorPerson(host, found.data.email);
      const started = await options.passwords.startPasskey(host, found.data.email);
      if (started === null) throw new ToolError({ code: 'internal', message: 'The sign-in service could not start a passkey here.' });
      return started;
    },
  });

  const invitationAccept = platformTool({
    name: 'auth.invitations.accept',
    title: 'Accept an invitation',
    description:
      "Accepts an invitation on the sign-in pages, choosing a password: its person becomes a User with the Role and reach it gives, signing in with that password on the Brand's hosts. Its own User of this Account, whatever other Accounts they work for. One of our Operators' invitations takes the passkey registered for it (auth.invitations.passkey-options) instead, and no password.",
    input: z.object({
      token: z.string().min(1).max(2000),
      password: notAGuess(z.string().min(8, 'A password has at least 8 characters.').max(200)).optional(),
      passkey: notAGuess(z.object({ passkeyId: z.string().min(1).max(200), credential: z.unknown() })).optional(),
    }),
    output: z.object({ userId: Id, email: z.string() }),
    tables: ['platform_objects', 'users'],
    actionClass: 'irreversible',
    principals: ['visitor'],
    permission: { module: 'users', action: 'create' },
    visitor: { host: true, token: () => null, formOn: 'auth.invitations.open' },
    examples: [{ token: 'token-from-the-email', password: 'correct horse battery staple' }],
    handler: async (input, context) => {
      const { found, secret } = await linkedInvitation(context, input.token);
      const host = await requestHost(context);
      if (options.passwords === undefined || host === null) throw new ToolError({ code: 'internal', message: 'Sign-in is not set up on this host.' });
      await checkInvitation(context, found, secret);
      let subject: string;
      if (found.data.operator === true) {
        if (input.password !== undefined) throw invalid('password', 'Our Operators sign in with a passkey, never a password: register one instead.');
        if (input.passkey === undefined) throw invalid('passkey', 'Register a passkey to accept this invitation.');
        ({ subject } = await operatorPerson(host, found.data.email));
        if (!(await options.passwords.addPasskey(host, found.data.email, input.passkey))) throw invalid('passkey', 'The passkey was not registered; try again.');
      } else {
        if (input.password === undefined) throw invalid('password', 'Choose a password.');
        ({ subject } = await options.passwords.addPerson(host, found.data.email, input.password));
      }
      const accepted = await acceptInvitation(context, found, secret, subject);
      const userId = accepted.data.userId ?? '';
      context.activity.event({ type: 'users.joined', schemaVersion: 1, data: { invitationId: found.id, userId, brandId: found.data.brandId } });
      return { userId, email: found.data.email };
    },
  });

  const RemovedUser = z.object({ userId: Id, status: z.enum(['active', 'removed']), removedAt: Instant.nullable(), restorableUntil: Instant.nullable() });
  const removedOut = (userId: string, removedAt: Date | null) => ({
    userId,
    status: removedAt === null ? ('active' as const) : ('removed' as const),
    removedAt: iso(removedAt),
    restorableUntil: removedAt === null ? null : iso(new Date(removedAt.getTime() + 30 * 86_400_000)),
  });

  const remove = platformTool({
    name: 'users.remove',
    endsAccess: { journaled: 'users.removed' },
    title: 'Remove a staff User',
    description: "Removes a staff User: their next request is refused, their assistants' Grants end, and the keys and Apps they made keep working because they belong to the Account. Records they own keep them as owner until reassigned. Restore within 30 days. An Account always keeps one Owner.",
    input: z.object({ userId: Id }),
    output: RemovedUser,
    tables: ['users', 'platform_objects'],
    actionClass: 'reversible',
    sensitive: PERMISSIONS,
    permission: { module: 'users', action: 'manage-settings' },
    examples: [{ userId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const user = await managedUser(context, input.userId, true);
      const awayByMove = user.deactivated_at !== null && user.moved_away_at !== null && user.moved_away_at.getTime() === user.deactivated_at.getTime();
      if (user.deactivated_at !== null && !awayByMove) return kept(context, removedOut(user.id, user.deactivated_at));
      await refuseOnlyOwner(db, user);
      await refuseWiderUser(context, user.id);
      const versionBefore = Number(user.permission_version);
      const { removedAt: at, version: versionAfter } = await setRemoved(db, user.id, true);
      const removedAt = at ?? new Date(context.now());
      const before: UserState = user.deactivated_at === null ? { status: 'active', removedAt: null } : { status: 'removed', removedAt: user.deactivated_at.toISOString() };
      logUser(context, 'platform.user', user.id, before, { status: 'removed', removedAt: removedAt.toISOString() }, versionBefore, versionAfter);
      for (const grant of await list<{ status: string; sponsorId: string }>(db, 'grant', `o.data->>'sponsorId' = $2 AND o.data->>'status' = 'active'`, [user.id])) {
        await save(context, grant, { ...grant.data, status: 'ended' });
      }
      context.activity.event({ type: 'users.removed', schemaVersion: 1, data: { userId: user.id, removedAt: removedAt.toISOString() } });
      return removedOut(user.id, removedAt);
    },
  });

  const restore = platformTool({
    name: 'users.restore',
    title: 'Restore a removed User',
    description: 'Brings back a User removed in the last 30 days, with the Role they had. Grants that ended stay ended.',
    input: z.object({ userId: Id }),
    output: RemovedUser,
    tables: ['users'],
    actionClass: 'reversible',
    permission: { module: 'users', action: 'manage-settings' },
    examples: [{ userId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const user = await managedUser(context, input.userId, true);
      if (user.deactivated_at === null) return kept(context, removedOut(user.id, null));
      if (context.now() - user.deactivated_at.getTime() > 30 * 86_400_000) throw invalid('userId', `${user.name} was removed more than 30 days ago and cannot be restored.`);
      const { version: versionAfter } = await setRemoved(db, user.id, false);
      logUser(context, 'platform.user', user.id, { status: 'removed', removedAt: iso(user.deactivated_at) }, { status: 'active', removedAt: null }, Number(user.permission_version), versionAfter);
      if (options.passwords?.setActive) {
        const host = await options.migrator.query<{ host: string }>("SELECT host FROM identity.hosts WHERE account_id = $1 AND kind = 'app' AND removed_at IS NULL ORDER BY created_at LIMIT 1", [context.tenant.accountId]);
        const at = host.rows[0]?.host;
        if (at !== undefined) await options.passwords.setActive(at, user.email, true);
      }
      return removedOut(user.id, null);
    },
  });

  const roleSet = platformTool({
    name: 'users.role.set',
    title: "Change a User's Role",
    description: "Gives a User a Role here: in this Sub-account, or as Account staff from Account scope. Never wider than your own Role. Their next request uses it. A Role change is a Sensitive action for an internal agent.",
    input: z.object({ userId: Id, role: RoleRef }),
    output: z.object({ userId: Id, role: RoleRef, permissionVersion: z.number().int() }),
    tables: ['sub_account_user_roles', 'account_user_roles'],
    actionClass: 'reversible',
    sensitive: PERMISSIONS,
    permission: { module: 'users', action: 'manage-settings' },
    examples: [{ userId: EXAMPLE_ID, role: { builtIn: 'admin' } }, { userId: EXAMPLE_ID, role: { builtIn: 'user' } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      await usableRole(context, input.role, 'roleId' in input.role ? 'role.roleId' : 'role');
      const user = await managedUser(context, input.userId, true);
      const before = await assignmentIn(db, context.tenant.subAccountId, user.id);
      const next: AssignmentState = { subAccountId: context.tenant.subAccountId, builtIn: 'builtIn' in input.role ? input.role.builtIn : null, roleId: 'roleId' in input.role ? input.role.roleId : null };
      if (before && before.builtIn === next.builtIn && before.roleId === next.roleId) return kept(context, { userId: user.id, role: input.role, permissionVersion: Number(user.permission_version) });
      if (context.tenant.subAccountId === null && next.builtIn !== 'owner') await refuseOnlyOwner(db, user);
      try {
        await assignRole(txOf(context), context.tenant, user.id, input.role);
      } catch (err) {
        if (err instanceof ToolError && err.body.code === 'invalid_input') throw invalid('roleId' in input.role ? 'role.roleId' : 'role', 'That Role does not exist here.');
        throw err;
      }
      const versionAfter = await versionOf(db, user.id);
      logUser(context, 'platform.user-role', user.id, before ?? { ...next, none: true, builtIn: null, roleId: null }, next, Number(user.permission_version), versionAfter);
      return { userId: user.id, role: input.role, permissionVersion: versionAfter };
    },
  });

  const reachSet = platformTool({
    name: 'users.reach.set',
    title: 'Change which Sub-accounts a User reaches',
    description: "Sets the Sub-accounts an Account staff User reaches: all, chosen ones, or none. Only the Account changes reach. Their next request in a Sub-account they no longer reach is refused, without signing them out.",
    input: z.object({ userId: Id, reach: Reach }),
    output: z.object({ userId: Id, reach: Reach, permissionVersion: z.number().int() }),
    tables: ['users', 'user_reach'],
    actionClass: 'reversible',
    scope: 'account',
    sensitive: PERMISSIONS,
    permission: { module: 'users', action: 'manage-settings' },
    examples: [{ userId: EXAMPLE_ID, reach: { all: true } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      if (context.tenant.subAccountId !== null) throw forbidden("Only the Account changes a User's reach; a Sub-account's own staff cannot.");
      const user = await managedUser(context, input.userId, true);
      await refuseWiderUser(context, user.id);
      if ('subAccountIds' in input.reach) {
        const known = await rows<{ id: string }>(db, 'SELECT id FROM sub_accounts WHERE account_id = tenancy.account_id() AND id = ANY ($1::uuid[])', [input.reach.subAccountIds]);
        const missing = input.reach.subAccountIds.findIndex((id) => !known.some((k) => k.id === id));
        if (missing >= 0) throw invalid(`reach.subAccountIds.${missing}`, 'No such Sub-account in this Account.');
      }
      const before = await reachOf(db, user.id);
      const sorted = 'subAccountIds' in input.reach ? { subAccountIds: [...new Set(input.reach.subAccountIds)].sort() } : input.reach;
      if (same(before, sorted)) {
        return kept(context, { userId: user.id, reach: sorted, permissionVersion: Number(user.permission_version) });
      }
      const versionAfter = await writeReach(db, user.id, sorted);
      logUser(context, 'platform.user-reach', user.id, before, sorted, Number(user.permission_version), versionAfter);
      return { userId: user.id, reach: sorted, permissionVersion: versionAfter };
    },
  });

  const preferences = platformTool({
    name: 'users.preferences.set',
    title: 'Set your language, time zone and formats',
    description: "Sets your own language (right-to-left languages mirror the layout), time zone, date and number formats and clock. Notifications and emails to you follow them. Nobody changes another User's.",
    input: z.object({
      userId: Id.optional(),
      language: Locale.optional(),
      timeZone: TimeZone.optional(),
      dateFormat: DateFormat.optional(),
      numberFormat: Locale.optional(),
      clock: Clock.optional(),
    }),
    output: Preferences,
    tables: ['platform_objects'],
    actionClass: 'reversible',
    principals: PEOPLE,
    permission: { module: 'settings', action: 'view' },
    examples: [{ language: 'es' }, { language: 'fr' }, { clock: '24h' }, { language: 'de' }],
    handler: async (input, context) => {
      const me = requireUser(context.tenant);
      if (input.userId !== undefined && input.userId !== me) throw forbidden("You may change only your own preferences, not another User's.");
      if (input.language !== undefined && !(LANGUAGES as readonly string[]).includes(baseLanguage(input.language))) {
        throw invalid('language', `That language is not supported. Choose one of: ${LANGUAGES.join(', ')}.`);
      }
      const db = dbOf(context);
      const id = preferencesId(context.tenant.accountId, me);
      const found = await find<StoredPreferences>(db, PREFERENCES, id, { lock: true, deleted: true });
      const stored: StoredPreferences = found?.deletedAt === null ? found.data : {};
      const next: StoredPreferences = { ...stored };
      for (const key of PREFERENCE_KEYS) if (input[key] !== undefined) Object.assign(next, { [key]: input[key] });
      const business = await businessClock(db, context.tenant.accountId, context.tenant.subAccountId);
      const shown = (p: StoredPreferences) => ({ ...DEFAULT_PREFERENCES, ...p, clock: p.clock ?? business });
      if (same(shown(next), shown(stored))) return kept(context, preferencesAnswer(me, stored, business));
      if (!found) await create<StoredPreferences>(context, { kind: PREFERENCES, id, data: next, subAccountId: null, userId: me });
      else await save(context, found, next, { deleted: false });
      return preferencesAnswer(me, next, business);
    },
  });

  const preferencesGet = platformTool({
    name: 'users.preferences.get',
    title: 'Read your language, time zone and formats',
    description: "Your own language, time zone, date and number formats and clock, as you last set them, or the defaults; a clock you never chose is your business's country's (12 hours when it names none). `saved` says which you set. Times other tools show you follow them.",
    input: z.object({}),
    output: Preferences,
    tables: [],
    actionClass: 'read',
    principals: PEOPLE,
    permission: { module: 'settings', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const me = requireUser(context.tenant);
      const db = dbOf(context);
      const stored = await storedPreferences(db, context.tenant.accountId, me);
      return preferencesAnswer(me, stored, await businessClock(db, context.tenant.accountId, context.tenant.subAccountId));
    },
  });

  const RoleInput ={ name: z.string().trim().min(1), rights: Rights, onlyAssigned: z.boolean().optional(), hiddenFields: z.array(z.string()).optional() };

  function refuseBuiltIn(id: string, what: string): void {
    const builtIn = (['owner', 'admin', 'user'] as const).find((name) => builtInId(name) === id);
    if (builtIn) throw invalid('id', `${builtInRole(builtIn).name} is a built-in Role; built-in Roles cannot be ${what}.`);
  }

  function refuseUnknownModules(rights: Record<string, unknown>): void {
    for (const module of Object.keys(rights)) {
      if (!/^[a-z][a-z0-9-]{0,62}$/.test(module)) throw invalid(`rights.${module}`, `"${module}" is not a module.`);
    }
  }

  const roleCreate = platformTool({
    name: 'roles.create',
    title: 'Create a custom Role',
    description: 'Creates a custom Role here with rights per module, "assigned to me only" and hidden fields. It never allows more than you may do yourself. Roles are permissions, so an internal agent needs a person’s approval.',
    input: z.object(RoleInput),
    output: RoleOut,
    tables: ['roles'],
    actionClass: 'reversible',
    sensitive: PERMISSIONS,
    copy: SETUP,
    permission: { module: 'roles', action: 'manage-settings' },
    examples: [{ name: 'Front desk', rights: { contacts: ['view', 'create'] } }],
    handler: async (input, context) => {
      refuseUnknownModules(input.rights);
      const role = await createRole(txOf(context), context.tenant, {
        name: input.name,
        rights: input.rights,
        ...(input.onlyAssigned === undefined ? {} : { onlyAssigned: input.onlyAssigned }),
        ...(input.hiddenFields === undefined ? {} : { hiddenFields: input.hiddenFields }),
      });
      logRole(context, null, null, role, await roleVersion(dbOf(context), role.id ?? ''));
      return roleOut(role);
    },
  });

  const roleUpdate = platformTool({
    name: 'roles.update',
    title: 'Change a custom Role',
    description: "Changes a custom Role's name, rights, \"assigned to me only\" or hidden fields. Its Users' next requests use the new rights. Built-in Roles cannot be changed.",
    input: z.object({ id: Id, name: RoleInput.name.optional(), rights: Rights.optional(), onlyAssigned: z.boolean().optional(), hiddenFields: z.array(z.string()).optional() }),
    output: RoleOut,
    tables: ['roles'],
    actionClass: 'reversible',
    sensitive: PERMISSIONS,
    copy: SETUP,
    permission: { module: 'roles', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID, rights: { contacts: ['view'] } }],
    handler: async (input, context) => {
      refuseBuiltIn(input.id, 'changed');
      if (input.rights) refuseUnknownModules(input.rights);
      const db = dbOf(context);
      const version = await roleVersion(db, input.id);
      const { before, after } = await updateRole(txOf(context), context.tenant, input.id, {
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.rights === undefined ? {} : { rights: input.rights }),
        ...(input.onlyAssigned === undefined ? {} : { onlyAssigned: input.onlyAssigned }),
        ...(input.hiddenFields === undefined ? {} : { hiddenFields: input.hiddenFields }),
      });
      if (same({ ...roleState(before, context.now()), deletedAt: null }, { ...roleState(after, context.now()), deletedAt: null })) {
        return kept(context, roleOut(after));
      }
      logRole(context, before, version, after, await roleVersion(db, input.id));
      return roleOut(after);
    },
  });

  const roleDelete = platformTool({
    name: 'roles.delete',
    title: 'Delete a custom Role',
    description: 'Deletes a custom Role nobody holds; the error names whoever still has it. Built-in Roles cannot be deleted. Undo brings it back.',
    input: z.object({ id: Id }),
    output: RoleOut,
    tables: ['roles'],
    actionClass: 'reversible',
    sensitive: PERMISSIONS,
    copy: SETUP,
    permission: { module: 'roles', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      refuseBuiltIn(input.id, 'deleted');
      const db = dbOf(context);
      const tx = txOf(context);
      const before = await findRole(tx, { roleId: input.id });
      if (!before || before.deleted || (before.subAccountId !== null && before.subAccountId !== context.tenant.subAccountId)) throw notFound();
      const holders = await roleHolders(tx, input.id);
      if (holders.length > 0) throw invalid('id', `"${before.name}" is held by ${holders.map((h) => h.name).join(', ')}, so it cannot be deleted. Give them another Role first.`);
      const version = await roleVersion(db, input.id);
      const after = await deleteRole(tx, context.tenant, input.id);
      logRole(context, before, version, after, await roleVersion(db, input.id));
      return roleOut(after);
    },
  });

  const roleList = platformTool({
    name: 'roles.list',
    title: 'List Roles',
    description: 'Lists the built-in Roles and the custom Roles usable here, with what each allows.',
    input: z.object({}),
    output: z.object({ roles: z.array(RoleOut) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'roles', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => ({ roles: (await listRoles(txOf(context), context.tenant)).map(roleOut) }),
  });

  const StaffUser = z.object({
    id: Id,
    name: z.string(),
    firstName: z.string(),
    lastName: z.string(),
    email: z.string(),
    status: z.enum(['active', 'removed']),
    role: RoleRef.nullable(),
    phone: z.string().nullable(),
    reach: Reach.nullable(),
  });
  interface StaffRow {
    id: string;
    name: string;
    first_name: string;
    last_name: string;
    email: string;
    reach: 'all' | 'chosen' | 'none';
    deactivated_at: Date | null;
    sub_built_in: string | null;
    sub_role_id: string | null;
    acc_built_in: string | null;
    acc_role_id: string | null;
  }
  const staffOut = (row: StaffRow) => {
    const builtIn = row.sub_built_in ?? (row.sub_role_id === null ? row.acc_built_in : null);
    const roleId = row.sub_role_id ?? (row.sub_built_in === null ? row.acc_role_id : null);
    const role: z.infer<typeof RoleRef> | null = isBuiltInRole(builtIn) ? { builtIn } : roleId !== null ? { roleId } : null;
    return { id: row.id, name: row.name, firstName: row.first_name, lastName: row.last_name, email: row.email, status: row.deactivated_at === null ? ('active' as const) : ('removed' as const), role, phone: null as string | null, reachKind: row.reach };
  };
  const withPhones = async (context: ToolContext, users: ReturnType<typeof staffOut>[]) => {
    const sees = await phoneSight(context);
    const shown = users.filter((u) => sees(u.id)).map((u) => u.id);
    const phones = await phonesOf(dbOf(context), shown);
    const reaches = context.tenant.subAccountId === null && (await managesStaff(context));
    const chosen = new Map<string, string[]>();
    const asking = reaches ? users.filter((u) => u.reachKind === 'chosen').map((u) => u.id) : [];
    if (asking.length) {
      const found = await rows<{ user_id: string; sub_account_id: string }>(
        dbOf(context),
        'SELECT user_id, sub_account_id FROM user_reach WHERE account_id = tenancy.account_id() AND user_id = ANY($1::uuid[]) ORDER BY sub_account_id',
        [asking],
      );
      for (const r of found) chosen.set(r.user_id, [...(chosen.get(r.user_id) ?? []), r.sub_account_id]);
    }
    const mine = asking.length ? new Set((await rows<{ id: string }>(dbOf(context), 'SELECT unnest(tenancy.sub_account_ids())::text AS id')).map((r) => r.id)) : new Set<string>();
    const hidden = new Set([...chosen].filter(([, ids]) => !ids.every((id) => mine.has(id))).map(([userId]) => userId));
    const chosenOf = (id: string) => (hidden.has(id) ? null : { subAccountIds: chosen.get(id) ?? [] });
    return users.map(({ reachKind, ...u }) => ({
      ...u,
      phone: phones.get(u.id) ?? null,
      reach: !reaches ? null : reachKind === 'all' ? { all: true as const } : reachKind === 'none' ? { none: true as const } : chosenOf(u.id),
    }));
  };
  const STAFF_SQL = `SELECT u.id, u.name, u.first_name, u.last_name, u.email, u.reach, u.deactivated_at, s.built_in AS sub_built_in, s.role_id AS sub_role_id, a.built_in AS acc_built_in, a.role_id AS acc_role_id
    FROM users u
    LEFT JOIN sub_account_user_roles s ON s.account_id = u.account_id AND s.user_id = u.id AND s.sub_account_id = $1::uuid
    LEFT JOIN account_user_roles a ON a.account_id = u.account_id AND a.user_id = u.id
    WHERE u.account_id = tenancy.account_id()
      AND ($1::uuid IS NULL OR u.reach = 'all' OR EXISTS (SELECT 1 FROM user_reach r WHERE r.account_id = u.account_id AND r.user_id = u.id AND r.sub_account_id = $1::uuid))`;

  const userList = platformTool({
    name: 'users.list',
    title: 'List staff Users',
    mcp: { core: true },
    description: 'Use this to find staff Users by name or email (query), with their Role here. Their ids are what owners, assignees, followers and mentions take.',
    input: z.object({ query: z.string().optional(), removed: queryBoolean().optional(), cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).optional() }),
    output: z.object({ users: z.array(StaffUser), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{}],
    handler: async (input, context) => {
      const limit = input.limit ?? 100;
      const offset = Number(input.cursor ?? 0) || 0;
      const found = await rows<StaffRow>(
        dbOf(context),
        `${STAFF_SQL} AND ($2::boolean IS TRUE OR u.deactivated_at IS NULL)
           AND ($3::text IS NULL OR strpos(lower(u.name || ' ' || u.email), lower($3)) > 0)
         ORDER BY lower(u.name), u.id LIMIT $4 OFFSET $5`,
        [context.tenant.subAccountId, input.removed ?? false, input.query?.trim() || null, limit + 1, offset],
      );
      return { users: await withPhones(context, found.slice(0, limit).map(staffOut)), cursor: found.length > limit ? String(offset + limit) : null };
    },
  });

  const userGet = platformTool({
    name: 'users.get',
    title: 'Read a staff User',
    description: 'Reads one staff User who works here: their name, email, status and Role here.',
    input: z.object({ id: Id }),
    output: StaffUser,
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await one<StaffRow>(dbOf(context), `${STAFF_SQL} AND u.id = $2::uuid`, [context.tenant.subAccountId, input.id]);
      if (!row) throw notFound();
      const [out] = await withPhones(context, [staffOut(row)]);
      if (!out) throw notFound();
      return out;
    },
  });

  const userUpdate = platformTool({
    name: 'users.update',
    title: "Change a User's profile",
    description:
      "Sets a User's first and last name (what every screen, card, signature and history line shows them as, \"First Last\"; at least one of the two, each up to 100 characters; an empty one clears it) and their phone, where internal texts to them go (null clears it), read as a phone number in E.164, with the US for a number written without its country code. What is left out stays as it is. Each User sets their own; those who manage staff (manage settings in Users) set anyone's here, but from a Sub-account not someone who works in another one too (only they or an Account Role that manages staff do). The phone stays private to the User and to those who manage staff; the name goes to the sign-in service too.",
    input: z.object({ userId: Id.optional(), firstName: z.string().optional(), lastName: z.string().optional(), phone: z.string().nullable().optional() }),
    output: StaffUser,
    tables: ['platform_objects', 'users'],
    actionClass: 'reversible',
    principals: PEOPLE,
    permission: { module: 'settings', action: 'view' },
    examples: [{ phone: '+12025550143' }, { phone: null }, { firstName: 'Dana', lastName: 'Whitfield' }],
    handler: async (input, context) => {
      const me = requireUser(context.tenant);
      const userId = input.userId ?? me;
      if (userId !== me) await mayChangeUser(context, userId);
      const db = dbOf(context);
      const named = (field: 'firstName' | 'lastName'): string | undefined => {
        const given = input[field];
        if (given === undefined) return undefined;
        const value = given.trim();
        if (value.length > 100) throw invalid(field, `A ${field === 'firstName' ? 'first' : 'last'} name holds at most 100 characters.`);
        if (/\p{Cc}/u.test(value)) throw invalid(field, `A ${field === 'firstName' ? 'first' : 'last'} name is one line of text.`);
        return value;
      };
      const firstName = named('firstName');
      const lastName = named('lastName');
      let phone: string | null | undefined = input.phone === undefined ? undefined : null;
      if (input.phone !== undefined && input.phone !== null && input.phone.trim() !== '') {
        phone = normalisePhone(input.phone);
        if (phone === null) throw invalid('phone', `"${input.phone}" is not a phone number. Write it with its country code, such as +12025550143.`);
      }
      const names = await one<{ first_name: string; last_name: string; name_version: string }>(
        db,
        'SELECT first_name, last_name, name_version FROM users WHERE account_id = tenancy.account_id() AND id = $1 FOR UPDATE',
        [userId],
      );
      const row = await one<StaffRow>(db, `${STAFF_SQL} AND u.id = $2::uuid`, [context.tenant.subAccountId, userId]);
      if (!row || !names) throw notFound();
      const [shown] = await withPhones(context, [staffOut(row)]);
      if (!shown) throw notFound();
      let out = { ...shown };
      let changed = false;

      const nextFirst = firstName ?? names.first_name;
      const nextLast = lastName ?? names.last_name;
      if (nextFirst !== names.first_name || nextLast !== names.last_name) {
        if (nextFirst === '' && nextLast === '') throw invalid(firstName === '' ? 'firstName' : 'lastName', 'Give a first or a last name.');
        const after = await writeNames(db, userId, nextFirst, nextLast);
        logUser(
          context,
          'platform.user-name',
          userId,
          { userId, firstName: names.first_name, lastName: names.last_name },
          { userId, firstName: after.firstName, lastName: after.lastName },
          Number(names.name_version),
          after.version,
        );
        out = { ...out, firstName: after.firstName, lastName: after.lastName, name: after.name };
        changed = true;
      }

      if (phone !== undefined) {
        const id = profileId(context.tenant.accountId, userId);
        const found = await find<ProfileData>(db, PROFILE, id, { lock: true, deleted: true });
        const current = found?.deletedAt === null ? found.data.phone : null;
        out = { ...out, phone };
        if (current !== phone) {
          if (!found) await create<ProfileData>(context, { kind: PROFILE, id, data: { phone }, subAccountId: null, userId });
          else await save(context, found, { phone }, { deleted: false });
          changed = true;
        }
      }
      return changed ? out : kept(context, out);
    },
  });

  const session = platformTool({
    name: 'session.get',
    title: 'Read the signed-in session',
    mcp: { core: true },
    askedAs: ['whoami', 'who am i', 'my account', 'who am i signed in as'],
    description:
      'Use this to see who you are signed in as, and which Sub-account and Brand you are acting in: the User, Account, Brand and the Sub-accounts you may work in (the ids sub_account takes), and whether your access is full or read and draft. Given tool names, it says which of them you may call here.',
    input: z.object({ tools: z.array(z.string().max(200)).max(200).optional(), openSubAccountId: Id.optional().describe("A reached business to open from the current Brand's Account scope.") }),
    output: SessionOut.extend({
      appHost: z.string().optional().describe("The active app host for opening the named business when it belongs to another Brand."),
      may: z.array(z.string()),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    callerOwn: true,
    examples: [{}],
    handler: async (input, context) => {
      const may: string[] = [];
      const callable = input.tools?.length ? ((await context.callable?.(input.tools)) ?? new Set<string>()) : new Set<string>();
      for (const tool of new Set(input.tools ?? [])) if (callable.has(tool)) may.push(tool);
      const current = await sessionOf(context, options.migrator);
      if (input.openSubAccountId !== undefined) {
        const target = current.subAccounts.find((sub) => sub.id === input.openSubAccountId);
        if (!target || context.tenant.principal.kind !== 'user' || context.tenant.subAccountId !== null) throw notFound();
        if (target.otherBrand) {
          const appHost = await options.workspaceAppHost?.({ accountId: context.tenant.accountId, subAccountId: target.id });
          if (!appHost) throw notFound();
          return { ...current, may, appHost };
        }
      }
      return { ...current, may };
    },
  });

  return [invite, ownerInvite, cancel, invitationList, invitationOpen, invitationPasskey, invitationAccept, remove, restore, roleSet, reachSet, preferences, preferencesGet, roleCreate, roleUpdate, roleDelete, roleList, userList, userGet, userUpdate, session];
}

export async function sessionOf(context: ToolContext, migrator: Pool): Promise<z.input<typeof SessionOut>> {
  const db = dbOf(context);
  const { accountId, subAccountId, principal } = context.tenant;
  const userId = actingUser(context.tenant);
  const row = await one<{ id: string; name: string; kind: 'agency' | 'single-business'; created_at: Date }>(db, 'SELECT id, name, kind, created_at FROM accounts WHERE id = tenancy.account_id()');
  if (!row) throw notFound();
  const account = { id: row.id, name: row.name, kind: row.kind, createdAt: row.created_at.toISOString() };
  const userRow =
    userId === null ? undefined : await one<{ id: string; name: string; email: string }>(db, 'SELECT id, name, email FROM users WHERE account_id = tenancy.account_id() AND id = $1', [userId]);
  const language = userId === null ? 'en' : (await preferencesOf(db, accountId, userId)).language;
  const reached =
    userId === null
      ? []
      : (
          await migrator.query<{ id: string; name: string; brand_id: string; sub_built_in: string | null; sub_role: string | null; acc_built_in: string | null; acc_role: string | null }>(
            `SELECT s.id, s.name, s.brand_id, sr.built_in AS sub_built_in, srr.name AS sub_role, ar.built_in AS acc_built_in, arr.name AS acc_role
             FROM sub_accounts s JOIN users u ON u.account_id = s.account_id AND u.id = $2
             LEFT JOIN sub_account_user_roles sr ON sr.sub_account_id = s.id AND sr.account_id = s.account_id AND sr.user_id = u.id
             LEFT JOIN roles srr ON srr.account_id = s.account_id AND srr.id = sr.role_id AND srr.deleted_at IS NULL
             LEFT JOIN account_user_roles ar ON ar.account_id = s.account_id AND ar.user_id = u.id
             LEFT JOIN roles arr ON arr.account_id = s.account_id AND arr.id = ar.role_id AND arr.deleted_at IS NULL
             WHERE s.account_id = $1 AND s.deleted_at IS NULL AND u.deactivated_at IS NULL
               AND (u.reach = 'all' OR EXISTS (SELECT 1 FROM user_reach r WHERE r.account_id = s.account_id AND r.user_id = u.id AND r.sub_account_id = s.id))
             ORDER BY lower(s.name), s.id`,
            [accountId, userId],
          )
        ).rows;
  let reachable = reached;
  let grant: { access: 'full' | 'read-draft'; wholeAccount: boolean } | null = null;
  if (principal.kind !== 'user' && /^[0-9a-f-]{36}$/i.test(principal.id)) {
    const found = await find<{ subAccountIds: string[]; access?: 'full' | 'read-draft'; accountScope?: boolean }>(db, 'grant', principal.id);
    if (found) {
      const wholeAccount = found.data.accountScope === true;
      if (!wholeAccount) reachable = reached.filter((s) => found.data.subAccountIds.includes(s.id));
      grant = { access: found.data.access === 'full' ? 'full' : 'read-draft', wholeAccount };
    }
  }
  const roleName = (s: (typeof reached)[number]): string => {
    const builtIn = s.sub_built_in ?? (s.sub_role === null ? s.acc_built_in : null);
    if (isBuiltInRole(builtIn)) return builtInRole(builtIn).name;
    return s.sub_role ?? s.acc_role ?? '';
  };
  const here = subAccountId === null ? undefined : reached.find((s) => s.id === subAccountId);
  const brand = await one<{ id: string; name: string }>(
    db,
    'SELECT id, name FROM brands WHERE account_id = tenancy.account_id() AND ($1::uuid IS NULL OR id = $1) ORDER BY is_default DESC, created_at LIMIT 1',
    [here?.brand_id ?? (principal.kind === 'user' ? null : (context.tenant.brandId ?? null))],
  );
  return {
    principal: { kind: principal.kind, id: principal.id },
    user: userRow ? { ...userRow, language } : null,
    account,
    brand: brand ?? null,
    subAccountId,
    country: subAccountId === null ? null : await placeCountry(db, { accountId, subAccountId }),
    currency: subAccountId === null ? null : await placeCurrency(db, { accountId, subAccountId }),
    subAccounts: reachable.map((s) => ({ id: s.id, name: s.name, roleName: roleName(s), otherBrand: context.tenant.brandId !== undefined && s.brand_id !== context.tenant.brandId })),
    grant,
  };
}

export const peopleUndoTargets: Readonly<Record<string, RecordUndoTarget>> = {
  'platform.invitation': {
    ...objectUndoTarget(INVITATION),
    async restore(db, place, id, state, was, context) {
      const to = state as Partial<InvitationData> & { deletedAt?: string | null } | null;
      if (to?.status === 'waiting' && !to.deletedAt && to.role) {
        if (!context) throw forbidden('Only whoever may invite with its Role can put this invitation back.');
        const there = { ...context, tenant: { ...context.tenant, subAccountId: place.subAccountId } };
        const manager = await roleHere(there);
        const wider = manager === null ? 'you hold no Role here' : wideningReason(await usableRole(there, to.role, 'entryId'), manager);
        if (wider !== null) throw forbidden(`You cannot invite someone with a Role wider than your own: ${wider}.`);
      }
      return objectUndoTarget(INVITATION).restore(db, place, id, state, was, context);
    },
  },
  'platform.role': roleUndoTarget,
  'platform.user': userUndoTarget,
  'platform.user-role': userRoleUndoTarget,
  'platform.user-reach': userReachUndoTarget,
  'platform.user-name': userNameUndoTarget,
  'platform.user-profile': {
    ...objectUndoTarget(PROFILE),
    async restore(db, place, id, state, was, context) {
      const userId = (state as { userId?: string } | null)?.userId ?? (await find(db, PROFILE, id, { deleted: true }))?.userId;
      if (userId) {
        if (!context) throw forbidden("Only whoever may change this User's profile can put it back.");
        await mayChangeUser(context, userId);
      }
      return objectUndoTarget(PROFILE).restore(db, place, id, state, was, context);
    },
  },
};

export { ADMINISTRATION_MODULES, builtInRole };
