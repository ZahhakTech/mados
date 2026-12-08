// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { derivedId, type RecordUndoTarget } from '@mados/record-core';
import type { ClientBase } from 'pg';
import type { ConsentSettings } from './schemas.ts';
import { one, type Scope } from './scope.ts';

export const SETTINGS_KIND = 'consent-settings';

export const FLOOR = {
  evidenceRetentionYears: 6,
  recordingNoticeCore: '',
  aiDisclosureCore: '',
} as const;

export const DEFAULTS = {
  'doubleOptIn.sms': false,
  'doubleOptIn.email': false,
  'doubleOptIn.whatsapp': false,
  informationalOptOutsSpanChannels: false,
  recordingNotice: '',
  aiDisclosure: '',
  confirmationRequest: '{business}: reply YES to confirm you want to hear from us here. Reply STOP to opt out.',
  evidenceRetentionYears: FLOOR.evidenceRetentionYears,
} as const;

export type SettingName = keyof typeof DEFAULTS;
export const SETTING_NAMES = Object.keys(DEFAULTS) as SettingName[];

export type Stored = Partial<Record<SettingName, { value: unknown; locked?: boolean }>>;

export interface SettingsRow {
  id: string;
  settings: Stored;
  version: number;
  stored: boolean;
}

export function settingsId(accountId: string, subAccountId: string | null): string {
  return derivedId('consent-settings', accountId, subAccountId ?? 'account');
}

export async function loadSettings(db: ClientBase, accountId: string, subAccountId: string | null, lock = false): Promise<SettingsRow> {
  const row = await one<{ id: string; settings: Stored; version: string }>(
    db,
    `SELECT id, settings, version FROM consent_settings WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2 ${lock ? 'FOR UPDATE' : ''}`,
    [accountId, subAccountId],
  );
  return row ? { id: row.id, settings: row.settings, version: Number(row.version), stored: true } : { id: settingsId(accountId, subAccountId), settings: {}, version: 1, stored: false };
}

export async function writeSettings(db: ClientBase, accountId: string, subAccountId: string | null, settings: Stored): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `INSERT INTO consent_settings (account_id, id, sub_account_id, settings) VALUES ($1, $2, $3, $4)
     ON CONFLICT (account_id, id) DO UPDATE SET settings = EXCLUDED.settings, version = consent_settings.version + 1
     RETURNING version`,
    [accountId, settingsId(accountId, subAccountId), subAccountId, JSON.stringify(settings)],
  );
  return Number(row?.version ?? 1);
}

export interface Effective {
  value: unknown;
  setBy: 'default' | 'account' | 'sub-account';
  locked: boolean;
}

export function effective(name: SettingName, account: Stored, sub: Stored | null): Effective {
  const a = account[name];
  if (sub === null) return a ? { value: a.value, setBy: 'account', locked: a.locked === true } : { value: DEFAULTS[name], setBy: 'default', locked: false };
  if (a?.locked) return { value: a.value, setBy: 'account', locked: true };
  const s = sub[name];
  if (s) return { value: s.value, setBy: 'sub-account', locked: false };
  if (a) return { value: a.value, setBy: 'account', locked: false };
  return { value: DEFAULTS[name], setBy: 'default', locked: false };
}

export interface Loaded {
  account: SettingsRow;
  sub: SettingsRow | null;
}

export async function loadScope(db: ClientBase, scope: Scope, lock = false): Promise<Loaded> {
  const account = await loadSettings(db, scope.accountId, null, lock && scope.subAccountId === null);
  const sub = scope.subAccountId === null ? null : await loadSettings(db, scope.accountId, scope.subAccountId, lock);
  return { account, sub };
}

export function valueOf<T>(loaded: Loaded, name: SettingName): T {
  return effective(name, loaded.account.settings, loaded.sub?.settings ?? null).value as T;
}

export function settingsOut(loaded: Loaded): ConsentSettings {
  const own = loaded.sub ?? loaded.account;
  const get = (name: SettingName) => effective(name, loaded.account.settings, loaded.sub?.settings ?? null);
  const bool = (name: SettingName) => {
    const e = get(name);
    return { value: e.value === true, setBy: e.setBy, locked: e.locked };
  };
  const text = (name: SettingName) => {
    const e = get(name);
    return { value: String(e.value), setBy: e.setBy, locked: e.locked };
  };
  const years = get('evidenceRetentionYears');
  return {
    id: own.id,
    scope: loaded.sub ? 'sub-account' : 'account',
    doubleOptIn: { sms: bool('doubleOptIn.sms'), email: bool('doubleOptIn.email'), whatsapp: bool('doubleOptIn.whatsapp') },
    informationalOptOutsSpanChannels: bool('informationalOptOutsSpanChannels'),
    recordingNotice: text('recordingNotice'),
    aiDisclosure: text('aiDisclosure'),
    confirmationRequest: text('confirmationRequest'),
    evidenceRetentionYears: { value: Number(years.value), setBy: years.setBy, locked: years.locked },
    floor: { ...FLOOR },
  };
}

export const settingsUndoTarget: RecordUndoTarget = {
  account: { module: 'conversations', action: 'manage-settings' },
  async lockVersion(db, place, id) {
    const row = await one<{ version: string }>(db, 'SELECT version FROM consent_settings WHERE account_id = $1 AND id = $2 FOR UPDATE', [place.accountId, id]);
    return row ? Number(row.version) : null;
  },
  async restore(db, place, id, state) {
    const settings = state !== null && typeof state === 'object' ? ((state as { settings?: Stored }).settings ?? {}) : {};
    const row = await one<{ version: string }>(
      db,
      'UPDATE consent_settings SET settings = $3, version = version + 1 WHERE account_id = $1 AND id = $2 RETURNING version',
      [place.accountId, id, JSON.stringify(settings)],
    );
    if (!row) throw new Error(`no consent settings ${id}`);
    return { version: Number(row.version) };
  },
};
