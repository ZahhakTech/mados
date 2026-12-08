// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { settingId as copiedSettingId } from '@mados/copying';
import { linkedCopy, overrideCopyEdited, type ToolContext } from '@mados/tools';
import { placeCountry } from '@mados/record-core';
import { dateOrderOf, type DateOrder } from '@mados/shared/local-time';
import type { ClientBase } from 'pg';
import { create, find, save, type PlatformObject } from './store.ts';
import { dbOf, derivedId, forbidden, same } from './util.ts';

export interface SettingDef {
  key: string;
  name: string;
  aliases: readonly string[];
  area: 'sub-account' | 'account';
  path: string;
  module: string;
  everyTool?: true;
  default?: unknown;
  layered?: true;
}

export const GEMINI_SEARCH_SETTING = 'ai.gemini-web-search';

export const SETTINGS: readonly SettingDef[] = [
  { key: GEMINI_SEARCH_SETTING, name: 'Allow Gemini web search', aliases: ['Google Search', 'grounding', 'AI web search'], area: 'account', path: 'Agency Settings > Privacy', module: 'settings', default: false, everyTool: true },
  { key: 'general.time-zone', name: 'Time zone', aliases: ['timezone', 'clock', 'local time'], area: 'sub-account', path: 'Settings > General', module: 'settings', default: 'UTC', everyTool: true },
  { key: 'general.date-format', name: 'Date format', aliases: ['dates', 'day month year'], area: 'sub-account', path: 'Settings > General', module: 'settings', default: 'month-day-year' },
  { key: 'general.number-format', name: 'Number format', aliases: ['decimal', 'thousands separator'], area: 'sub-account', path: 'Settings > General', module: 'settings', default: 'en' },
  { key: 'general.language', name: 'Language', aliases: ['locale', 'translation'], area: 'sub-account', path: 'Settings > General', module: 'settings', default: 'en', everyTool: true },
  { key: 'general.business-hours', name: 'Business hours', aliases: ['opening hours', 'office hours', 'hours', 'holidays', 'closures', 'closed days'], area: 'sub-account', path: 'Settings > Business profile', module: 'settings', default: null },
  { key: 'general.business-name', name: 'Business name', aliases: ['company name', 'business profile'], area: 'sub-account', path: 'Settings > Business profile', module: 'settings', default: '', everyTool: true },
  { key: 'record-labels', name: 'Record labels', aliases: ['rename objects', 'object names', 'labels', 'rename records'], area: 'sub-account', path: 'Settings > Records', module: 'settings', default: [] },
  { key: 'custom-values', name: 'Custom values', aliases: ['merge fields', 'placeholders', 'variables'], area: 'sub-account', path: 'Settings > Custom values', module: 'settings' },
  { key: 'custom-fields', name: 'Custom fields', aliases: ['fields', 'contact fields', 'extra fields'], area: 'sub-account', path: 'Settings > Custom fields', module: 'contacts' },
  { key: 'contacts.duplicates', name: 'Duplicate Contacts', aliases: ['duplicates', 'merge rules', 'allow duplicates'], area: 'sub-account', path: 'Settings > Contacts', module: 'contacts' },
  { key: 'opportunities.pipelines', name: 'Pipelines for Opportunities', aliases: ['deal stages', 'stages', 'pipeline', 'sales pipeline', 'deals'], area: 'sub-account', path: 'Settings > Opportunities > Pipelines', module: 'opportunities' },
  { key: 'calendars', name: 'Calendars', aliases: ['booking', 'appointments', 'availability'], area: 'sub-account', path: 'Settings > Calendars', module: 'calendars' },
  { key: 'conversations.channel-accounts', name: 'Channel accounts', aliases: ['phone numbers', 'email addresses', 'whatsapp', 'inboxes'], area: 'sub-account', path: 'Settings > Channels', module: 'conversations' },
  { key: 'roles', name: 'Roles', aliases: ['permissions', 'access', 'staff roles', 'rights'], area: 'sub-account', path: 'Settings > Team > Roles', module: 'roles' },
  { key: 'users', name: 'Users', aliases: ['team', 'staff', 'invite', 'seats'], area: 'sub-account', path: 'Settings > Team > Users', module: 'users' },
  { key: 'keys', name: 'API keys', aliases: ['api', 'tokens', 'master key', 'scoped key'], area: 'sub-account', path: 'Settings > Developers > Keys', module: 'keys' },
  { key: 'apps', name: 'Apps', aliases: ['integrations', 'oauth', 'installed apps', 'marketplace'], area: 'sub-account', path: 'Settings > Apps', module: 'apps' },
  { key: 'webhooks', name: 'Webhooks', aliases: ['events', 'subscriptions', 'callbacks'], area: 'sub-account', path: 'Settings > Developers > Webhooks', module: 'apps' },
  { key: 'send-limit', name: 'Send limit', aliases: ['assistant sending', 'agent sends', 'recipient limit'], area: 'sub-account', path: 'Settings > AI > Send limit', module: 'settings', default: 'off' },
  { key: 'notifications.defaults', name: 'Notification defaults', aliases: ['notifications', 'alerts', 'email notifications'], area: 'sub-account', path: 'Settings > Notifications', module: 'settings', layered: true },
  { key: 'retention', name: 'Data retention', aliases: ['privacy', 'keep data', 'delete old data'], area: 'sub-account', path: 'Settings > Privacy > Retention', module: 'settings' },
  { key: 'tracking', name: 'Open and click tracking', aliases: ['call recording', 'transcription', 'email tracking'], area: 'sub-account', path: 'Settings > Privacy > Tracking', module: 'settings', default: { opens: true, clicks: true, callRecording: false, transcription: false, emailRules: [] }, layered: true },
  { key: 'erasure-requests', name: 'Erasure requests', aliases: ['delete my data', 'right to be forgotten', 'gdpr'], area: 'sub-account', path: 'Settings > Privacy > Requests', module: 'settings' },
  { key: 'wallet', name: 'Wallet', aliases: ['credits', 'balance', 'billing', 'top up'], area: 'sub-account', path: 'Settings > Billing > Wallet', module: 'billing' },
  { key: 'two-factor', name: 'Two-factor sign-in', aliases: ['2fa', 'mfa', 'security', 'authenticator'], area: 'account', path: 'Settings > Security', module: 'settings' },
  { key: 'sso', name: 'Single sign-on', aliases: ['saml', 'oidc', 'identity provider'], area: 'account', path: 'Settings > Security > Single sign-on', module: 'settings' },
  { key: 'scripts', name: 'Account scripts', aliases: ['custom javascript', 'custom js', 'scripts'], area: 'account', path: 'Settings > Account scripts', module: 'settings' },
];

export const settingDef = (key: string): SettingDef | undefined => SETTINGS.find((s) => s.key === key);

export const GENERAL_SETTINGS = ['general.time-zone', 'general.date-format', 'general.number-format', 'general.language', 'general.business-name'] as const;

export const SETTING_KIND = 'setting';

export function settingId(accountId: string, subAccountId: string | null, key: string): string {
  return derivedId('setting', accountId, subAccountId ?? '', key);
}

export interface SettingData {
  key: string;
  value: unknown;
  locked?: boolean;
}

export interface SettingRead {
  value: unknown;
  source: 'default' | 'sub-account' | 'account';
  locked: boolean;
  sources?: Record<string, unknown>;
}

export async function readSetting(db: ClientBase, accountId: string, subAccountId: string | null, key: string): Promise<SettingRead> {
  const account = await find<SettingData>(db, SETTING_KIND, settingId(accountId, null, key), { accountId });
  if (key === GEMINI_SEARCH_SETTING) return { value: account?.data.value === true, source: account ? 'account' : 'default', locked: subAccountId !== null };
  const own = subAccountId === null ? null : await find<SettingData>(db, SETTING_KIND, settingId(accountId, subAccountId, key), { accountId });
  const locked = account?.data.locked === true;
  const def = settingDef(key);
  if (def?.layered) {
    const mine = own && !locked ? own.data.value : undefined;
    const value = layer(layer(def.default, account?.data.value), mine) ?? null;
    const sources = sourcesOf([['default', def.default], ['account', account?.data.value], ['sub-account', mine]]);
    return { value, source: mine !== undefined ? 'sub-account' : account ? 'account' : 'default', locked: mine !== undefined ? false : locked, ...(plain(sources) ? { sources } : {}) };
  }
  if (own && !locked) return { value: own.data.value, source: 'sub-account', locked: false };
  if (account) return { value: account.data.value, source: 'account', locked };
  if (key === DATE_FORMAT_SETTING && subAccountId !== null) {
    const order = dateOrderOf(await placeCountry(db, { accountId, subAccountId }));
    if (order !== null) return { value: DATE_FORMATS[order], source: 'default', locked: false };
  }
  return { value: settingDef(key)?.default ?? null, source: 'default', locked: false };
}

const DATE_FORMAT_SETTING = 'general.date-format';
const DATE_FORMATS: Record<DateOrder, string> = { dmy: 'day-month-year', mdy: 'month-day-year', ymd: 'year-month-day' };

const plain = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

function layer(base: unknown, over: unknown): unknown {
  if (over === undefined || over === null) return base;
  if (!plain(base) || !plain(over)) return over;
  const out: Record<string, unknown> = { ...base };
  for (const [field, value] of Object.entries(over)) out[field] = layer(out[field], value);
  return out;
}

function sourcesOf(layers: readonly (readonly [SettingRead['source'], unknown])[]): unknown {
  const set = layers.filter(([, value]) => value !== undefined && value !== null);
  const top = set.at(-1);
  if (!top) return 'default';
  if (!plain(top[1])) return top[0];
  const fields = new Set(set.flatMap(([, value]) => (plain(value) ? Object.keys(value) : [])));
  return Object.fromEntries([...fields].map((field) => [field, sourcesOf(set.map(([source, value]) => [source, plain(value) ? value[field] : undefined] as const))]));
}

const asAccount = (sources: unknown): unknown => (sources === 'sub-account' ? 'account' : plain(sources) ? Object.fromEntries(Object.entries(sources).map(([field, s]) => [field, asAccount(s)])) : sources);

export async function ownSetting(db: ClientBase, accountId: string, subAccountId: string | null, key: string): Promise<unknown> {
  return (await find<SettingData>(db, SETTING_KIND, settingId(accountId, subAccountId, key), { accountId }))?.data.value;
}

export async function settingHere(context: ToolContext, key: string): Promise<SettingRead> {
  const { accountId, subAccountId } = context.tenant;
  const read = await readSetting(dbOf(context), accountId, subAccountId, key);
  if (subAccountId === null || read.source === 'account' || key === GEMINI_SEARCH_SETTING) return read;
  const copy = await linkedCopy(context, copiedSettingId(subAccountId, key));
  if (!copy.linked) return read;
  return copy.following ? { ...read, source: 'account', locked: copy.locked, ...(read.sources ? { sources: asAccount(read.sources) as Record<string, unknown> } : {}) } : { ...read, locked: copy.locked };
}

export async function writeSetting(context: ToolContext, key: string, value: unknown): Promise<PlatformObject<SettingData> | null> {
  const db = dbOf(context);
  const { accountId, subAccountId } = context.tenant;
  if (subAccountId !== null) {
    const account = await find<SettingData>(db, SETTING_KIND, settingId(accountId, null, key));
    if (account?.data.locked === true) {
      throw forbidden('The Account set this and locked it, so it cannot be changed here.');
    }
  }
  const copy = subAccountId === null ? null : await linkedCopy(context, copiedSettingId(subAccountId, key));
  if (copy && !copy.mayEdit) throw forbidden('The Account set this as a locked Shared item, so it cannot be changed here.');
  const id = settingId(accountId, subAccountId, key);
  const existing = await find<SettingData>(db, SETTING_KIND, id, { lock: true, deleted: true });
  if (existing && existing.deletedAt === null && same(existing.data.value, value)) {
    context.activity.keep();
    return existing;
  }
  const written = existing ? await save<SettingData>(context, existing, { ...existing.data, key, value }, { deleted: false }) : await create<SettingData>(context, { kind: SETTING_KIND, id, data: { key, value } });
  if (copy) await overrideCopyEdited(context, copy);
  return written;
}

