// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { canSee, derivedId, findRecords, invalid, lockContactValues as lockValues, json, one, rows, type Place, type RecordUndoTarget } from '@mados/record-core';
import { actingUserOf, INTERNAL_AGENTS, NeedsPerson, notByAPerson, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { loadRows, nameOf } from './store.ts';
import type { ValueKind } from './values.ts';

export { lockAllContactValues as lockAllValues, lockContactValues as lockValues } from '@mados/record-core';

export interface Settings {
  id: string;
  duplicates: 'allowed' | 'not-allowed';
  matchFirst: 'email' | 'phone';
  version: number;
}

export const SETTINGS_KIND = 'contact-settings';

export function settingsId(place: Place): string {
  return derivedId('contact-settings', place.accountId, place.subAccountId);
}

export async function loadSettings(db: ClientBase, place: Place, lock = false): Promise<Settings> {
  if (lock) {
    await db.query(`INSERT INTO contact_settings (sub_account_id, account_id, id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [
      place.subAccountId,
      place.accountId,
      settingsId(place),
    ]);
  }
  const row = await one<{ id: string; duplicates: Settings['duplicates']; match_first: Settings['matchFirst']; version: string }>(
    db,
    `SELECT id, duplicates, match_first, version FROM contact_settings WHERE sub_account_id = $1 AND account_id = $2 ${lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId],
  );
  return row
    ? { id: row.id, duplicates: row.duplicates, matchFirst: row.match_first, version: Number(row.version) }
    : { id: settingsId(place), duplicates: 'allowed', matchFirst: 'email', version: 0 };
}

export const settingsOut = (s: Settings) => ({ duplicates: s.duplicates, matchFirst: s.matchFirst });

export async function writeSettings(db: ClientBase, place: Place, next: Pick<Settings, 'duplicates' | 'matchFirst'>): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `UPDATE contact_settings SET duplicates = $3, match_first = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 RETURNING version`,
    [place.subAccountId, place.accountId, next.duplicates, next.matchFirst],
  );
  return Number(row?.version ?? 0);
}

export const settingsUndoTarget: RecordUndoTarget = {
  right: { module: 'contacts', action: 'manage-settings' },
  async lockVersion(db, place) {
    const settings = await loadSettings(db, place, true);
    return settings.version;
  },
  async restore(db, place, _id, state) {
    const s = (state ?? {}) as Partial<Settings>;
    return { version: await writeSettings(db, place, { duplicates: s.duplicates ?? 'allowed', matchFirst: s.matchFirst ?? 'email' }) };
  },
};

export function logSettings(context: ToolContext, before: Settings, after: Settings): void {
  context.activity.change({
    recordKind: SETTINGS_KIND,
    recordId: before.id,
    before: json(settingsOut(before)),
    after: json(settingsOut(after)),
    versionBefore: before.version,
    versionAfter: after.version,
  });
}

export async function holders(
  db: ClientBase,
  place: Place,
  values: readonly { kind: ValueKind | 'handle'; value: string }[],
  except: readonly string[] = [],
  options: { before?: 'call' } = {},
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (values.length === 0) return out;
  const found = await rows<{ kind: string; value: string; contact_id: string }>(
    db,
    `SELECT v.kind, v.value, v.contact_id FROM contact_values v
     JOIN records r ON r.sub_account_id = v.sub_account_id AND r.account_id = v.account_id AND r.id = v.contact_id AND r.deleted_at IS NULL
     JOIN jsonb_to_recordset($3::jsonb) AS x(kind text, value text) ON x.kind = v.kind AND x.value = v.value
     WHERE v.sub_account_id = $1 AND v.account_id = $2 AND NOT (v.contact_id = ANY ($4::uuid[]))${options.before === 'call' ? ' AND r.created_at < now()' : ''}
     ORDER BY r.created_at, v.contact_id`,
    [place.subAccountId, place.accountId, JSON.stringify(values), [...except]],
  );
  for (const row of found) {
    const key = `${row.kind}:${row.value}`;
    out.set(key, [...(out.get(key) ?? []), row.contact_id]);
  }
  return out;
}

const WORD: Record<ValueKind, string> = { email: 'email', phone: 'phone number' };

export async function heldMessage(context: ToolContext, db: ClientBase, place: Place, kind: ValueKind, value: string, holderId: string): Promise<string> {
  const record = (await findRecords(db, place, [holderId])).get(holderId);
  if (record && canSee(context, record)) {
    const row = (await loadRows(db, place, [holderId])).get(holderId);
    return `${row ? nameOf(row) : 'Another Contact'} (${holderId}) already has the ${WORD[kind]} ${value}, and this Sub-account does not allow duplicates.`;
  }
  return `A Contact with this ${WORD[kind]} already exists, and this Sub-account does not allow duplicates.`;
}

export async function refuseDuplicates(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  values: readonly { kind: ValueKind; value: string; path: string }[],
  self: readonly string[],
  settings?: Settings,
): Promise<void> {
  const rules = settings ?? (await loadSettings(db, place));
  if (rules.duplicates === 'allowed' || values.length === 0) return;
  await lockValues(db, place, values);
  const held = await holders(db, place, values, self);
  for (const v of values) {
    const holder = held.get(`${v.kind}:${v.value}`)?.[0];
    if (holder) throw invalid(v.path, await heldMessage(context, db, place, v.kind, v.value, holder));
  }
}

export const AGENT_DELETE_LIMIT = 100;

export async function limitAgentDeletes(context: ToolContext, db: ClientBase, place: Place): Promise<void> {
  const sponsor = actingUserOf(context.tenant.principal);
  if (!notByAPerson(context) || sponsor === null || context.approved === true) return;
  const [counted] = await rows<{ n: string }>(
    db,
    `SELECT count(*) AS n FROM activity_log
     WHERE account_id = $1 AND action = ANY ($4::text[]) AND on_behalf_of = $2 AND principal_kind = ANY ($3::text[])
       AND at > now() - interval '30 days' AND undo_of IS NULL`,
    [place.accountId, sponsor, [...INTERNAL_AGENTS], ['contacts.delete', 'contacts.merge.apply']],
  );
  const done = Number(counted?.n ?? 0);
  if (done >= AGENT_DELETE_LIMIT) {
    throw new NeedsPerson('bulk-delete', `Agents acting for this User removed ${done} Contacts in the last 30 days, deleting or merging them away, more than ${AGENT_DELETE_LIMIT}, so a person must approve each further one.`);
  }
}
