// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { addProviderConnection, addPublicToken, findProviderConnection, revokeProviderConnection, rotateProviderSecrets, secrets, secretsWith, type ProviderConnection, type ConnectionGate } from '@mados/db';
import { EXAMPLE_ID, Id, PRINCIPALS, dbOf, invalid, iso, isoOf, kept, notFound, one, placeOf, recordTool, rows, type Place, type RecordUndoTarget } from '@mados/record-core';
import { fixPage, queryBoolean, sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import { releaseLater } from '@mados/engine';
import { handleOf } from '@mados/relay';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import type { Deps } from '../deps.ts';
import { CHANNEL_ACCOUNT, CHANNEL_PROVIDER, changeObject, loadObject, logObject, type Row, str } from '../objects.ts';
import { WEBHOOK_PROVIDER, channelProviderFor, type ChannelProviders, type ChannelProvider } from '../providers.ts';
import { BUILT_IN, appChannel, rulesOf, type ChannelRules } from '../catalogue.ts';
import { ChannelAccount, ChannelAccountDetail, ChannelInfo, ChannelKind, LinkedOffer, WhatsAppStanding } from '../schemas.ts';
import { MODULE } from '../store.ts';
import { widgetOf } from '../widget.ts';
import { WIDGET_TOKEN } from './visitor.ts';
import { WHATSAPP_CALLS, takeWhatsAppCalls } from '../calls.ts';
import { isE164 } from '@mados/shared/phone';
import { actingUserOf } from '@mados/shared';

const CONNECTIONS: ConnectionGate = { add: 'public.conversations_connection_add', change: 'public.conversations_connection_change' };

export const SIGNING_SECRET_PURPOSE = 'conversations.channel-provider-signing';
export const APP_CHANNEL_PREFIX = 'provider:';

const KEYS = { kind: 'keys-permissions-payments' } as const;
const PHONE_CHANNELS = new Set(['sms', 'mms', 'call']);

type Standing = z.infer<typeof WhatsAppStanding>;
type StandingTold = { [K in keyof Omit<Standing, 'checkedAt'>]?: Standing[K] | undefined };

function standingOf(row: Row): Standing | null {
  const kept = row['standing'] as Partial<Standing> | null;
  if (kept === null || kept === undefined) return null;
  return { nameStatus: kept.nameStatus ?? null, nameRejection: kept.nameRejection ?? null, businessVerification: kept.businessVerification ?? null, checkedAt: kept.checkedAt ?? null };
}

function standingAfter(row: Row, told: StandingTold, now: number): Standing | null {
  const before = standingOf(row) ?? { nameStatus: null, nameRejection: null, businessVerification: null, checkedAt: null };
  const next: Standing = { ...before, ...Object.fromEntries(Object.entries(told).filter(([, value]) => value !== undefined)) };
  if (sameValue({ ...next, checkedAt: null }, { ...before, checkedAt: null })) return null;
  return { ...next, checkedAt: new Date(now).toISOString() };
}

export function channelAccountOut(row: Row): z.input<typeof ChannelAccount> {
  const quality = row['quality'] as { rating: 'high' | 'medium' | 'low'; messagingLimit: number | null; changedAt: string | null } | null;
  return {
    id: row.id,
    channel: str(row['channel']),
    name: str(row['name']),
    address: (row['address'] as string | null) ?? null,
    status: row['status'] as 'healthy' | 'failing' | 'revoked' | 'disconnected',
    statusReason: (row['status_reason'] as string | null) ?? null,
    abilities: (row['abilities'] as string[] | null) ?? [],
    displayName: (row['display_name'] as string | null) ?? null,
    quality: quality ? { rating: quality.rating, messagingLimit: quality.messagingLimit ?? null, changedAt: quality.changedAt ?? null } : null,
    standing: standingOf(row),
    connectedAt: isoOf(row['connected_at'] as Date, 'connected_at'),
    disconnectedAt: iso((row['disconnected_at'] as Date | null) ?? null),
    refusedSendAt: row['status'] === 'disconnected' ? iso((row['refused_send_at'] as Date | null) ?? null) : null,
  };
}

export function channelAccountDetail(row: Row, now: number): z.input<typeof ChannelAccountDetail> {
  const until = (row['waiting_until'] as Date | null) ?? null;
  const waiting = until !== null && until.getTime() > now && row['waiting_reason'] ? { reason: str(row['waiting_reason']), until: until.toISOString() } : null;
  return { ...channelAccountOut(row), businessApp: row['business_app'] === true, waiting, widget: row['channel'] === 'live-chat' ? widgetOf(row) : null };
}

export async function channelAccountRow(db: ClientBase, place: Place, id: string, lock = false): Promise<Row> {
  const row = await loadObject(db, place, CHANNEL_ACCOUNT, id, lock);
  if (!row || row['deleted_at'] !== null) throw notFound();
  return row;
}

export const ACCOUNT_KEY_PURPOSE = 'conversations.channel-account-key';

async function keepKey(db: ClientBase, place: Place, row: Row, key: string | null | undefined): Promise<void> {
  if (key === null || key === undefined || key === '') return;
  const before = (row['key_secret_id'] as string | null) ?? null;
  const id = await secrets.put(db, { purpose: ACCOUNT_KEY_PURPOSE, value: key });
  await db.query('UPDATE channel_accounts SET key_secret_id = $4, webhook_fields = NULL WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.id, id]);
  if (before !== null) await secrets.delete(db, before);
}

export async function accountKey(db: ClientBase, row: Row): Promise<string | null> {
  const id = (row['key_secret_id'] as string | null) ?? null;
  return id === null ? null : secrets.get(db, id, ACCOUNT_KEY_PURPOSE);
}

const NO_ACCOUNT = '00000000-0000-0000-0000-000000000000';

async function heldElsewhere(db: ClientBase, place: Place, key: string, except: string): Promise<boolean> {
  const others = await rows<Row>(
    db,
    `SELECT * FROM channel_accounts WHERE sub_account_id = $1 AND account_id = $2 AND id <> $3 AND key_secret_id IS NOT NULL AND status <> 'disconnected' AND deleted_at IS NULL`,
    [place.subAccountId, place.accountId, except],
  );
  for (const other of others) if ((await accountKey(db, other)) === key) return true;
  return false;
}

async function dropKey(db: ClientBase, place: Place, row: Row): Promise<void> {
  const before = (row['key_secret_id'] as string | null) ?? null;
  if (before === null) return;
  await db.query('UPDATE channel_accounts SET key_secret_id = NULL WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.id]);
  await secrets.delete(db, before);
}

async function insertAccount(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  values: {
    id?: string;
    channel: string;
    name: string;
    address: string | null;
    externalId: string | null;
    displayName: string | null;
    abilities: string[];
    providerId?: string;
    businessApp?: boolean;
    ownAccount?: boolean;
    quality?: { rating: 'high' | 'medium' | 'low'; messagingLimit: number | null };
    standing?: Omit<Standing, 'checkedAt'>;
  },
  now: number,
): Promise<{ row: Row; changed: boolean; created: boolean }> {
  const quality = values.quality === undefined ? null : { ...values.quality, changedAt: new Date(now).toISOString() };
  if (values.externalId !== null) {
    const same = await one<Row>(
      db,
      `SELECT * FROM channel_accounts WHERE sub_account_id = $1 AND account_id = $2 AND channel = $3 AND external_id = $4 AND deleted_at IS NULL AND status <> 'disconnected' FOR UPDATE`,
      [place.subAccountId, place.accountId, values.channel, values.externalId],
    );
    if (same) {
      const businessApp = values.businessApp ?? same['business_app'] === true;
      const standing = values.standing === undefined ? null : standingAfter(same, values.standing, now);
      const kept = same['quality'] as { rating?: string; messagingLimit?: number | null } | null;
      const newQuality = quality !== null && !sameValue({ rating: kept?.rating ?? null, limit: kept?.messagingLimit ?? null }, { rating: quality.rating, limit: quality.messagingLimit }) ? quality : null;
      if (same['status'] === 'healthy' && same['name'] === values.name && (same['business_app'] === true) === businessApp && standing === null && newQuality === null) return { row: same, changed: false, created: false };
      if ((same['business_app'] === true) !== businessApp) {
        await db.query('UPDATE channel_accounts SET business_app = $4 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, same.id, businessApp]);
      }
      const after = await changeObject(context, db, place, CHANNEL_ACCOUNT, same, {
        status: 'healthy',
        status_reason: null,
        name: values.name,
        ...(standing === null ? {} : { standing }),
        ...(newQuality === null ? {} : { quality: newQuality }),
      });
      return { row: { ...after, business_app: businessApp }, changed: true, created: false };
    }
  }
  await db.query(
    `UPDATE channel_accounts SET refused_send_at = NULL WHERE sub_account_id = $1 AND account_id = $2 AND channel = $3 AND status = 'disconnected'
       AND refused_send_at IS NOT NULL AND (name = $4 OR external_id = $5)`,
    [place.subAccountId, place.accountId, values.channel, values.name, values.externalId],
  );
  const row = await one<Row>(
    db,
    `INSERT INTO channel_accounts (sub_account_id, account_id, id, channel, name, address, external_id, display_name, abilities, provider_id, business_app, own_account, quality, standing)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text[], $10, $11, $12, $13::jsonb, $14::jsonb) RETURNING *`,
    [
      place.subAccountId,
      place.accountId,
      values.id ?? uuidv7(),
      values.channel,
      values.name,
      values.address,
      values.externalId,
      values.displayName,
      values.abilities,
      values.providerId ?? null,
      values.businessApp === true,
      values.ownAccount === true,
      quality === null ? null : JSON.stringify(quality),
      values.standing === undefined ? null : JSON.stringify({ ...values.standing, checkedAt: new Date(now).toISOString() }),
    ],
  );
  if (!row) throw new Error('a new Channel account came back empty');
  logObject(context, CHANNEL_ACCOUNT, null, row);
  return { row, changed: true, created: true };
}

async function keepConnection(db: ClientBase, place: Place, account: Row, secret: string | null | undefined, again: boolean | 'if-taken' = false): Promise<void> {
  const provider = WEBHOOK_PROVIDER[str(account['channel'])];
  const ref = account['external_id'] as string | null;
  if (provider === undefined || ref === null || secret === null || secret === undefined || secret === '') return;
  const live = await findProviderConnection(db, provider, ref);
  if (live) {
    if (!isHere(live, place)) throw invalid('credentials', 'This account is already connected in another Sub-account; disconnect it there first.');
    if (live.secrets[0] !== secret) await rotateProviderSecrets(db, live.id, secretsWith(secret, live.secrets), CONNECTIONS);
    return;
  }
  if (again === true) {
    await addProviderConnection(db, { provider, ref, secrets: [secret] }, CONNECTIONS);
    return;
  }
  if (again === false) {
    await addProviderConnection(db, { id: account.id, provider, ref, secrets: [secret] }, CONNECTIONS);
    return;
  }
  await db.query('SAVEPOINT keep_connection');
  try {
    await addProviderConnection(db, { id: account.id, provider, ref, secrets: [secret] }, CONNECTIONS);
    await db.query('RELEASE SAVEPOINT keep_connection');
  } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT keep_connection');
    if (!(error instanceof Error && /cannot be added/.test(error.message))) throw error;
    await addProviderConnection(db, { provider, ref, secrets: [secret] }, CONNECTIONS);
  }
}

async function connectionOf(db: ClientBase, row: Row): Promise<ProviderConnection | null> {
  const provider = WEBHOOK_PROVIDER[str(row['channel'])];
  const ref = row['external_id'] as string | null;
  if (provider === undefined || ref === null) return null;
  return findProviderConnection(db, provider, ref);
}

export const givenUpRef = (ref: string): string => `given-up:${ref}`;

async function keepGivenUp(db: ClientBase, place: Place, row: Row, secrets: readonly string[]): Promise<void> {
  const provider = WEBHOOK_PROVIDER[str(row['channel'])];
  const ref = row['external_id'] as string | null;
  if (provider === undefined || ref === null || secrets.length === 0) return;
  const kept = await findProviderConnection(db, provider, givenUpRef(ref));
  if (kept) {
    if (isHere(kept, place) && kept.secrets[0] !== secrets[0]) await rotateProviderSecrets(db, kept.id, [...secrets], CONNECTIONS);
    return;
  }
  await db.query('SAVEPOINT keep_given_up');
  try {
    await addProviderConnection(db, { provider, ref: givenUpRef(ref), secrets: [...secrets] }, CONNECTIONS);
    await db.query('RELEASE SAVEPOINT keep_given_up');
  } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT keep_given_up');
    if (!(error instanceof Error && (/cannot be added/.test(error.message) || (error as { code?: unknown }).code === '42501'))) throw error;
  }
}

const isHere = (connection: ProviderConnection, place: Place): boolean => connection.subAccountId === place.subAccountId && connection.accountId === place.accountId;

const isLive = (row: Row): boolean => row['deleted_at'] === null && row['status'] !== 'disconnected';

async function matchConnection(db: ClientBase, place: Place, row: Row, providers: ChannelProviders, numberSecret?: (number: string) => string | null): Promise<void> {
  const live = await connectionOf(db, row);
  if (!isLive(row)) {
    if (live && isHere(live, place)) {
      const provider = channelProviderFor(providers, str(row['channel']), place.subAccountId);
      if (provider?.webhook) {
        const key = await accountKey(db, row);
        if (key) await provider.webhook(key, row.id, null).catch((error: Error) => { throw invalid('id', error.message); });
      }
      await revokeProviderConnection(db, live.id, CONNECTIONS);
      await keepGivenUp(db, place, row, live.secrets);
    }
    return;
  }
  if (WEBHOOK_PROVIDER[str(row['channel'])] === undefined || row['external_id'] === null || (live && isHere(live, place))) return;
  const secret = live || row['channel'] !== 'sms' || numberSecret === undefined ? null : numberSecret(str(row['external_id']));
  if (secret) {
    await keepConnection(db, place, row, secret, true);
    return;
  }
  throw invalid(
    'entryId',
    live
      ? `${str(row['name'])} is connected in another Sub-account now; disconnect it there first.`
      : `${str(row['name'])} gave up its provider's access when it was disconnected; connect it again through channel-accounts.connect.`,
  );
}

export function channelAccountUndoTarget(base: RecordUndoTarget, providers: ChannelProviders, numberSecret?: (number: string) => string | null): RecordUndoTarget {
  return {
    ...base,
    async afterUndo(context, place, items) {
      const db = dbOf(context);
      for (const item of items) {
        const row = await loadObject(db, place, CHANNEL_ACCOUNT, item.recordId);
        if (row) await matchConnection(db, place, row, providers, numberSecret);
      }
    },
  };
}

const E164 = /^\+[1-9]\d{6,14}$/;

async function connectNumber(
  deps: Deps,
  context: ToolContext,
  input: { number: string; numberId?: string | undefined; name?: string | undefined; abilities: string[]; ownAccount?: boolean },
): Promise<z.input<typeof ChannelAccount>> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const again = input.numberId === undefined ? null : await loadObject(db, place, CHANNEL_ACCOUNT, input.numberId, true);
  const secret = context.tenant.principal.kind === 'provider' ? null : deps.numbers?.secret(input.number);
  const abilityChange = again?.['own_account'] === true && input.ownAccount && again['external_id'] === input.number &&
    !sameValue(again['abilities'], input.abilities) ? { abilities: input.abilities } : {};
  const updated = again && again['deleted_at'] === null && again['status'] !== 'disconnected' && 'abilities' in abilityChange;
  if (updated) {
    await changeObject(context, db, place, CHANNEL_ACCOUNT, again, abilityChange);
  }
  if (again && (again['deleted_at'] !== null || again['status'] === 'disconnected') && again['external_id'] === input.number) {
    const row = await changeObject(context, db, place, CHANNEL_ACCOUNT, again, { deleted_at: null, status: 'healthy', status_reason: null, disconnected_at: null, name: input.name ?? input.number, ...abilityChange });
    await keepConnection(db, place, row, secret, true);
    context.activity.event({ type: 'channel-accounts.reconnected', schemaVersion: 1, recordKind: CHANNEL_ACCOUNT.kind, recordId: row.id, data: { channelAccountId: row.id } });
    return channelAccountOut(row);
  }
  const made = await insertAccount(context, db, place, {
    ...(input.numberId === undefined ? {} : { id: input.numberId }),
    channel: 'sms',
    name: input.name ?? input.number,
    address: input.number,
    externalId: input.number,
    displayName: null,
    abilities: input.abilities,
    ownAccount: input.ownAccount === true,
  }, deps.now());
  await keepConnection(db, place, made.row, secret, input.numberId !== undefined ? 'if-taken' : false);
  return made.changed || updated ? channelAccountOut(made.row) : kept(context, channelAccountOut(made.row));
}

const HELD_NUMBERS = 'phone-numbers.list';

const HELD_SENDER_NAME = 'sender-names.get';

export const senderNameRef = (id: string): string => `sender-name:${id}`;

async function connectSenderName(deps: Deps, context: ToolContext, input: { id: string; name: string }): Promise<z.input<typeof ChannelAccount>> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  if (!z.uuid().safeParse(input.id).success) throw invalid('credentials', 'senderNameId must be the id the phone module gave the sender name.');
  const listed = await context.tools.call(HELD_SENDER_NAME, {});
  const held = listed.ok ? (listed.data as { senderName: { id: string; name: string } | null }).senderName : null;
  if (held === null || held.id !== input.id || held.name !== input.name) throw invalid('credentials', 'This Sub-account has no such sender name. Set it in Phone (sender-names.set): that connects it.');
  const ref = senderNameRef(input.id);
  const secret = deps.numbers?.secret(ref);
  const again = await loadObject(db, place, CHANNEL_ACCOUNT, input.id, true);
  if (again && again['deleted_at'] === null && again['external_id'] === ref) {
    if (again['status'] === 'healthy' && again['name'] === input.name && again['address'] === input.name) return kept(context, channelAccountOut(again));
    const row = await changeObject(context, db, place, CHANNEL_ACCOUNT, again, { status: 'healthy', status_reason: null, disconnected_at: null, name: input.name, address: input.name });
    await keepConnection(db, place, row, secret, true);
    return channelAccountOut(row);
  }
  const made = await insertAccount(context, db, place, { id: input.id, channel: 'sms', name: input.name, address: input.name, externalId: ref, displayName: null, abilities: ['sms'] }, deps.now());
  await keepConnection(db, place, made.row, secret, false);
  return channelAccountOut(made.row);
}

type HeldNumber = { id: string; number: string; source?: string; abilities?: string[] };
async function requireHeld(context: ToolContext, number: string, numberId: string | undefined): Promise<HeldNumber> {
  const listed = await context.tools.call(HELD_NUMBERS, { number });
  const held = listed.ok && (listed.data as { numbers: HeldNumber[] }).numbers.find((n) => n.number === number && (numberId === undefined || n.id === numberId));
  if (!held) throw invalid('credentials', 'This Sub-account does not hold that number. Buy it, port it in or add it from your own carrier account in Phone first: that connects it.');
  return held;
}

export function channelTools(deps: Deps): AnyTool[] {
  const connect = recordTool({
    name: 'channel-accounts.connect',
    title: 'Connect a Channel account',
    description:
      "Connects a number, page, bot, account or chat widget for a Channel through the provider's own sign-in (credentials { code }) or key (a Telegram bot's { token }). A Sub-account can hold several per Channel. A number the phone module bought connects with { numberId, number }, keeping the number's id (ownAccount \"true\" for one on the Sub-account's own carrier account, whose bill carries its texts); its sender name with { senderNameId, senderName }, an SMS account that sends only. The Sub-account's own email is its one email Channel account (credentials {}), which adding its first sending domain connects. includeLinked also connects the linked accounts the provider offers in the same sign-in, such as a page's Instagram account.",
    input: z.object({
      channel: ChannelKind,
      name: z.string().trim().min(1).max(200).optional(),
      credentials: z.record(z.string(), z.string()),
      includeLinked: z.boolean().default(false),
    }),
    output: z.object({ connected: z.array(ChannelAccount).min(1), offered: z.array(LinkedOffer) }),
    tables: ['channel_accounts'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    sensitive: KEYS,
    includes: [WHATSAPP_CALLS, HELD_NUMBERS, HELD_SENDER_NAME],
    examples: [{ channel: 'live-chat', name: 'Website chat', credentials: {} }, { channel: 'telegram', name: 'Support bot', credentials: { token: '123456:ABC' } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.channel.startsWith('provider:')) throw invalid('channel', "An App's Channel connects through channel-providers.register, which makes its account.");
      if (PHONE_CHANNELS.has(input.channel)) {
        const senderNameId = input.credentials['senderNameId'];
        if (senderNameId !== undefined) {
          if (input.channel !== 'sms') throw invalid('channel', 'A sender name connects on the sms Channel.');
          return { connected: [await connectSenderName(deps, context, { id: senderNameId, name: input.credentials['senderName'] ?? '' })], offered: [] };
        }
        const number = input.credentials['number'];
        const numberId = input.credentials['numberId'];
        if (!number || !E164.test(number)) throw invalid('credentials', 'A number connects with { numberId, number }, the number in E.164, as the phone module bought it.');
        if (numberId !== undefined && !z.uuid().safeParse(numberId).success) throw invalid('credentials', 'numberId must be the id the phone module gave the number.');
        const held = await requireHeld(context, number, numberId);
        const abilities = held.source === 'own-provider' && held.abilities ? held.abilities : (input.credentials['abilities'] ?? 'sms,mms,voice').split(',').map((a) => a.trim()).filter(Boolean);
        const ownAccount = held.source === 'own-provider' || (held.source === undefined && input.credentials['ownAccount'] === 'true');
        return { connected: [await connectNumber(deps, context, { number, numberId, name: input.name, abilities, ownAccount })], offered: [] };
      }
      if (input.channel === 'live-chat') {
        const key = `wdg_${randomBytes(12).toString('hex')}`;
        const { row } = await insertAccount(context, db, place, { channel: 'live-chat', name: input.name ?? 'Chat widget', address: key, externalId: key, displayName: null, abilities: ['messages'] }, deps.now());
        await addPublicToken(db, { kind: WIDGET_TOKEN, value: key });
        return { connected: [channelAccountOut(row)], offered: [] };
      }
      if (input.channel === 'email') {
        const ref = `email:${place.subAccountId}`;
        const live = await one<Row>(
          db,
          `SELECT * FROM channel_accounts WHERE sub_account_id = $1 AND account_id = $2 AND channel = 'email' AND external_id = $3 AND deleted_at IS NULL AND status <> 'disconnected'`,
          [place.subAccountId, place.accountId, ref],
        );
        const name = input.name ?? (live ? str(live['name']) : 'Email');
        const made = await insertAccount(context, db, place, { channel: 'email', name, address: null, externalId: ref, displayName: null, abilities: [...(rulesOf('email')?.abilities ?? [])] }, deps.now());
        const out = { connected: [channelAccountOut(made.row)], offered: [] };
        return made.changed ? out : kept(context, out);
      }
      const provider = channelProviderFor(deps.providers, input.channel, place.subAccountId);
      if (!provider?.connect) throw invalid('credentials', `${input.channel} cannot be connected here: no provider for it is set up.`);
      if (provider.signIn) {
        const state = input.credentials['state'];
        if (state === undefined ? provider.signIn.required : !provider.signIn.checkState(state, signedBy(context, place))) {
          await spendRefused(context, provider, input.credentials['code']);
          throw invalid('credentials', `The ${rulesOf(input.channel)?.name ?? input.channel} sign-in's state is missing, expired or not from this sign-in; start connecting again from its link.`);
        }
      }
      const result = await provider.connect(input.credentials, { name: input.name ?? null, includeLinked: input.includeLinked, place });
      if (!result.ok) {
        const reason = result.reason;
        if (input.name !== undefined) {
          const name = input.name;
          context.keep(async (kept) => {
            await kept.query(
              `UPDATE channel_accounts SET status_reason = $5 WHERE sub_account_id = $1 AND account_id = $2 AND channel = $3 AND name = $4 AND deleted_at IS NULL AND status NOT IN ('healthy', 'disconnected')`,
              [place.subAccountId, place.accountId, input.channel, name, reason],
            );
          });
        }
        const where = rulesOf(input.channel)?.whereUnavailable ?? null;
        throw invalid('credentials', `The provider refused: ${reason}${where === null ? '' : ` ${where}`}`);
      }
      const accounts = result.accounts.filter((account, index) => input.includeLinked || index === 0 || account.channel === input.channel);
      if (accounts.length === 0) throw invalid('credentials', 'The provider gave no account to connect.');
      const made: { row: Row; changed: boolean }[] = [];
      const replaced = new Set<string>();
      for (const [index, account] of accounts.entries()) {
        const got = await insertAccount(
          context,
          db,
          place,
          {
            channel: account.channel,
            name: index === 0 && input.name !== undefined ? input.name : account.name,
            address: account.address,
            externalId: account.externalId,
            displayName: account.displayName,
            abilities: account.abilities,
            ...(account.businessApp === undefined ? {} : { businessApp: account.businessApp }),
            ...(account.quality === undefined ? {} : { quality: account.quality }),
            ...(account.standing === undefined ? {} : { standing: account.standing }),
          },
          deps.now(),
        );
        await keepConnection(db, place, got.row, account.webhookSecret);
        const before = provider.release ? await accountKey(db, got.row) : null;
        const key = account.key ?? (index === 0 ? input.credentials['token'] : undefined);
        await keepKey(db, place, got.row, key);
        if (provider.webhook && key && account.webhookSecret) {
          await provider.webhook(key, got.row.id, account.webhookSecret, got.created).catch((error: Error) => { throw invalid('credentials', error.message); });
        }
        if (before !== null) replaced.add(before);
        if (account.direction) {
          context.activity.event({ type: 'channel-accounts.direction.recorded', schemaVersion: 1, recordKind: CHANNEL_ACCOUNT.kind, recordId: got.row.id, data: { channelAccountId: got.row.id, version: account.direction.version, givenAt: account.direction.givenAt, by: context.tenant.principal.id } });
        }
        if (got.changed && account.channel === 'whatsapp' && account.address !== null && isE164(account.address)) {
          await takeWhatsAppCalls(context, { id: got.row.id, number: account.address, name: str(got.row['name']) });
        }
        made.push(got);
      }
      for (const old of replaced) {
        if (provider.release === undefined || (await heldElsewhere(db, place, old, NO_ACCOUNT))) continue;
        const told = await provider.release(old).then(() => true, () => false);
        const handle = handleOf(old);
        if (!told && handle !== null) await releaseLater(db, { handle, name: made[0] ? str(made[0].row['name']) : null, now: deps.now() });
      }
      const taken = new Set(accounts.map((a) => a.externalId));
      const out = { connected: made.map((m) => channelAccountOut(m.row)), offered: input.includeLinked ? [] : result.offered.filter((o) => !taken.has(o.externalId)) };
      return made.some((m) => m.changed) || accounts.some((account) => account.direction !== undefined) ? out : kept(context, out);
    },
  });

  const numbers = recordTool({
    name: 'channel-accounts.numbers.connect',
    title: 'Connect a ported number',
    description:
      "Connects a number the phone module now holds (a port that completed, as the carrier's signed event reports it) as a Channel account in its Sub-account, keeping the number's id. Only the phone module's signed carrier events call it; people connect numbers through channel-accounts.connect.",
    input: z.object({
      numberId: Id,
      number: z.string().regex(E164, 'The number in E.164, such as +14155550100.'),
      name: z.string().trim().min(1).max(200).optional(),
      abilities: z.array(z.enum(['sms', 'mms', 'voice'])).min(1).default(['sms', 'mms', 'voice']),
    }),
    output: ChannelAccount,
    tables: ['channel_accounts'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    principals: ['provider'],
    examples: [{ numberId: EXAMPLE_ID, number: '+14155550100' }],
    handler: async (input, context) => connectNumber(deps, context, input),
  });

  const close = recordTool({
    name: 'channel-accounts.numbers.close',
    title: 'Close a ported-out number',
    description:
      "Closes the Channel account of a number another carrier took (a port out, as the carrier's signed event reports it): it is disconnected, its conversations stay readable, and nothing sends on it again. Only the phone module's signed carrier events call it; people disconnect accounts through channel-accounts.disconnect.",
    input: z.object({ id: Id, reason: z.string().trim().min(1).max(500).optional() }),
    output: ChannelAccount,
    tables: ['channel_accounts'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    principals: ['provider'],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => closeAccount(context, input.id, input.reason ?? 'The number was ported out to another carrier.'),
  });

  const releasedNumber = recordTool({
    name: 'channel-accounts.numbers.disconnect',
    title: 'Disconnect a number released for unpaid fees',
    description:
      "Disconnects the Channel account of a number the phone module released because its Wallet owed its carrier fees: its conversations stay readable, and nothing sends on it until the number is restored. Only the platform's arrears check (phone.arrears.check) calls it; people disconnect accounts through channel-accounts.disconnect.",
    input: z.object({ id: Id }),
    output: ChannelAccount,
    tables: ['channel_accounts'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    principals: ['system'],
    settles: true,
    nestedIn: ['phone.arrears.check'],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => closeAccount(context, input.id, 'The number was released for unpaid carrier fees.'),
  });

  function signedBy(context: ToolContext, place: Place): Place & { userId?: string } {
    const user = actingUserOf(context.tenant.principal);
    return user === null ? place : { ...place, userId: user };
  }

  async function spendRefused(context: ToolContext, provider: ChannelProvider, code: string | undefined): Promise<void> {
    const spend = provider.spend?.bind(provider);
    if (spend && code !== undefined && code !== '') await context.outside(() => spend(code), { again: 'checks-first' });
  }

  async function closeAccount(context: ToolContext, id: string, reason: string) {
    let db = dbOf(context);
    const place = placeOf(context.tenant);
    let row = await channelAccountRow(db, place, id, true);
    if (row['status'] === 'disconnected') return kept(context, channelAccountOut(row));
    const provider = channelProviderFor(deps.providers, str(row['channel']), place.subAccountId);
    const key = provider?.release ? await accountKey(db, row) : null;
    if (provider?.release && key !== null && !(await heldElsewhere(db, place, key, row.id))) {
      const release = provider.release.bind(provider);
      const told = await context.outside(() => release(key), { again: 'checks-first' }).then(() => true, () => false);
      db = dbOf(context);
      if (!told) {
        const handle = handleOf(key);
        if (handle === null) throw invalid('id', 'Its sign-in could not be given back just now, so the account stays connected. Try again in a moment.');
        await releaseLater(db, { handle, name: str(row['name']), now: deps.now() });
      }
      row = await channelAccountRow(db, place, id, true);
      if (row['status'] === 'disconnected') return kept(context, channelAccountOut(row));
    }
    const after = await changeObject(context, db, place, CHANNEL_ACCOUNT, row, { status: 'disconnected', status_reason: reason, disconnected_at: new Date(deps.now()).toISOString() });
    if (context.tenant.principal.kind !== 'provider' && context.tenant.principal.kind !== 'system') await matchConnection(db, place, after, deps.providers);
    await dropKey(db, place, row);
    context.activity.event({ type: 'channel-accounts.disconnected', schemaVersion: 1, recordKind: CHANNEL_ACCOUNT.kind, recordId: row.id, data: { channelAccountId: row.id, reason } });
    return channelAccountOut(after);
  }

  const disconnect = recordTool({
    name: 'channel-accounts.disconnect',
    title: 'Disconnect a Channel account',
    description: "Disconnects a Channel account. Its conversations stay readable; new replies on it are refused, and the provider's events for it are refused from now on, so it can be connected in another Sub-account.",
    input: z.object({ id: Id }),
    output: ChannelAccount,
    tables: ['channel_accounts'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    sensitive: KEYS,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => closeAccount(context, input.id, 'Disconnected by a person.'),
  });

  const list = recordTool({
    name: 'channel-accounts.list',
    title: 'List Channel accounts',
    description: "The Sub-account's Channel accounts with their health, optionally of one Channel. Disconnected ones only when asked.",
    input: z.object({ channel: ChannelKind.optional(), includeDisconnected: queryBoolean().optional() }),
    output: z.object({ channelAccounts: z.array(ChannelAccount) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}, { channel: 'sms' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await rows<Row>(
        db,
        `SELECT * FROM channel_accounts WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL
           AND ($3::text IS NULL OR channel = $3) AND ($4 OR status <> 'disconnected') ORDER BY created_at, id`,
        [place.subAccountId, place.accountId, input.channel ?? null, input.includeDisconnected === true],
      );
      return { channelAccounts: found.map(channelAccountOut) };
    },
  });

  const get = recordTool({
    name: 'channel-accounts.get',
    title: 'Get a Channel account',
    description:
      "One Channel account as its page shows it: its health, whether a WhatsApp number stays on the WhatsApp Business app (businessApp), and a wait the network imposes on it, such as its rate limit (waiting). Never its token, key or webhook secret.",
    input: z.object({ id: Id }),
    output: ChannelAccountDetail,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    principals: [...PRINCIPALS, 'provider'],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await channelAccountRow(dbOf(context), placeOf(context.tenant), input.id);
      return channelAccountDetail(row, deps.now());
    },
  });

  const channels = recordTool({
    name: 'channels.list',
    title: 'List the Channels',
    description:
      "Every Channel this Sub-account can use, built in or added by an App: what it can send, its reply window, whether the person must write first, where the network does not offer it, its rules in plain words (the same ones conversations.send refuses by), and how many Channel accounts are connected for it.",
    input: z.object({ channel: z.string().trim().min(1).optional() }),
    output: z.object({ channels: z.array(ChannelInfo) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}, { channel: 'whatsapp' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const apps = await rows<{ id: string; name: string; abilities: string[] }>(
        db,
        'SELECT id, name, abilities FROM channel_providers WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL ORDER BY created_at, id',
        [place.subAccountId, place.accountId],
      );
      const all: ChannelRules[] = [...BUILT_IN, ...apps.map((a) => appChannel(`provider:${a.id}`, a.name, a.abilities))];
      const wanted = input.channel === undefined ? all : all.filter((c) => c.channel === input.channel);
      if (input.channel !== undefined && wanted.length === 0) {
        throw invalid('channel', `"${input.channel}" is not a Channel here. The Channels are ${all.map((c) => c.channel).join(', ')}.`);
      }
      const counts = await rows<{ channel: string; n: string }>(
        db,
        `SELECT CASE WHEN channel = 'mms' THEN 'sms' ELSE channel END AS channel, count(*) AS n FROM channel_accounts
          WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND status <> 'disconnected' GROUP BY 1`,
        [place.subAccountId, place.accountId],
      );
      const connected = new Map(counts.map((c) => [c.channel, Number(c.n)]));
      return {
        channels: wanted.map((c) => ({
          channel: c.channel,
          name: c.name,
          tier: c.tier,
          abilities: c.abilities,
          replyWindowHours: c.replyWindowHours,
          personWritesFirst: c.personWritesFirst,
          unavailableIn: c.unavailableIn,
          rules: c.rules,
          connectedAccounts: connected.get(c.channel) ?? 0,
        })),
      };
    },
  });

  const register = recordTool({
    name: 'channel-providers.register',
    title: "Register an App's Channel",
    description:
      "Adds a new Channel through the published provider interface: we send its outbound messages as signed webhooks to webhookUrl (headers webhook-id, the message id; webhook-timestamp, Unix seconds; webhook-signature, \"v1,\" and the base64 HMAC-SHA256 of '<id>.<timestamp>.<body>' with signingSecret), and it reports inbound messages and delivery states through conversations.inbound.add and conversations.status.report. Makes the Channel's first Channel account. signingSecret is shown once.",
    input: z.object({ name: z.string().trim().min(1).max(200), webhookUrl: z.url(), abilities: z.array(z.string()).default(['messages']) }),
    output: z.object({ id: Id, channel: ChannelKind, name: z.string(), webhookUrl: z.url(), channelAccount: ChannelAccount, signingSecret: z.string().min(16) }),
    shownOnce: ['signingSecret'],
    tables: ['channel_providers', 'channel_accounts'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    examples: [{ name: 'Acme pager', webhookUrl: 'https://pager.example.com/hooks/mados' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const url = new URL(input.webhookUrl);
      if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') throw invalid('webhookUrl', 'The webhook URL must use https.');
      const id = uuidv7();
      const channel = `provider:${id}`;
      const { row: account } = await insertAccount(context, db, place, { channel, name: input.name, address: null, externalId: null, displayName: null, abilities: input.abilities, providerId: id }, deps.now());
      const secret = randomBytes(24).toString('base64url');
      const secretId = await secrets.put(db, { purpose: SIGNING_SECRET_PURPOSE, value: secret });
      const row = await one<Row>(
        db,
        `INSERT INTO channel_providers (sub_account_id, account_id, id, name, webhook_url, abilities, app_id, channel_account_id, signing_secret_id)
         VALUES ($1, $2, $3, $4, $5, $6::text[], $7, $8, $9) RETURNING *`,
        [place.subAccountId, place.accountId, id, input.name, input.webhookUrl, input.abilities, `${context.tenant.principal.kind}:${context.tenant.principal.id}`, account.id, secretId],
      );
      if (!row) throw new Error('a new Channel provider came back empty');
      logObject(context, CHANNEL_PROVIDER, null, row);
      return { id, channel, name: input.name, webhookUrl: input.webhookUrl, channelAccount: channelAccountOut(account), signingSecret: secret };
    },
  });

  const report = recordTool({
    name: 'channel-accounts.status.report',
    title: "Report a Channel account's state",
    description:
      "A provider's change to a Channel account, as its signed event or an App's Channel reports it: it revoked our access, a check failed or passed again, or (WhatsApp) its quality rating and messaging limit changed, or Meta reviewed its display name (standing). A revoke stops sends on the account with the provider's reason and raises a Needs attention item.",
    input: z.object({
      channelAccountId: Id,
      status: z.enum(['healthy', 'failing', 'revoked']),
      reason: z.string().trim().min(1).optional(),
      quality: z.object({ rating: z.enum(['high', 'medium', 'low']), messagingLimit: z.number().int().nullable() }).optional(),
      standing: z
        .object({ nameStatus: WhatsAppStanding.shape.nameStatus.optional(), nameRejection: z.string().trim().min(1).nullable().optional(), businessVerification: WhatsAppStanding.shape.businessVerification.optional() })
        .optional(),
    }),
    output: ChannelAccount,
    tables: ['channel_accounts'],
    actionClass: 'compensatable',
    undo: { none: "An account's state is what its provider reported; a later report changes it." },
    permission: { module: MODULE, action: 'edit' },
    principals: ['app', 'provider'],
    examples: [{ channelAccountId: EXAMPLE_ID, status: 'revoked', reason: 'The page removed our access.' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const row = await channelAccountRow(db, placeOf(context.tenant), input.channelAccountId, true);
      if (!(await reportsFor(db, placeOf(context.tenant), context, row))) throw notFound();
      return applyAccountReport(context, deps.now(), row, input);
    },
  });

  const health = recordTool({
    name: 'channel-accounts.health.report',
    title: "Report an own number's health",
    description:
      "For the own provider's health check only: what the Account's own carrier answered for a number it connected here (healthy, or failing with its reason, such as a suspended account), so sends from it stop with that reason until it is healthy again.",
    input: z.object({ channelAccountId: Id, status: z.enum(['healthy', 'failing']), reason: z.string().trim().min(1).optional() }),
    output: ChannelAccount,
    tables: ['channel_accounts'],
    actionClass: 'compensatable',
    undo: { none: "An account's state is what its provider reported; a later report changes it." },
    permission: { module: MODULE, action: 'edit' },
    nestedIn: ['own-providers.check', 'own-providers.recheck', 'own-providers.account-recheck'],
    examples: [{ channelAccountId: EXAMPLE_ID, status: 'failing', reason: 'The account is suspended.' }],
    handler: async (input, context) => {
      const row = await channelAccountRow(dbOf(context), placeOf(context.tenant), input.channelAccountId, true);
      return applyAccountReport(context, deps.now(), row, input);
    },
  });

  const signInLink = recordTool({
    name: 'channel-accounts.sign-in-link',
    title: "Get a Channel's sign-in link",
    description:
      "The link a person opens to connect an account of a Channel whose provider signs in on a page of its own (WhatsApp, Facebook Messenger and Instagram through Meta's sign-in): signed for this Sub-account, the Channel and the page that asked, good for an hour. The page hands the code and its state back to that page, or shows them to copy; channel-accounts.connect takes them as credentials { code, state }. available is false, with no link, where the Channel's sign-in is not set up on this server.",
    input: z.object({ channel: ChannelKind }),
    output: z.object({ available: z.boolean(), url: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'manage-settings' },
    examples: [{ channel: 'whatsapp' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const signIn = deps.providers[input.channel]?.signIn;
      if (!signIn) return { available: false, url: null };
      const host = await one<{ host: string | null }>(db, "SELECT current_setting('mados.request_host', true) AS host");
      const url = await signIn.authorize(signedBy(context, place), host?.host ? `https://${host.host}` : null);
      return { available: url !== null, url };
    },
  });

  return [connect, numbers, close, releasedNumber, disconnect, list, get, channels, register, report, health, signInLink];
}

const QUALITY_ITEM = 'whatsapp-quality';

export async function applyAccountReport(
  context: ToolContext,
  now: number,
  row: Row,
  input: { status: 'healthy' | 'failing' | 'revoked'; reason?: string | undefined; quality?: { rating: 'high' | 'medium' | 'low'; messagingLimit: number | null } | undefined; standing?: StandingTold | undefined },
) {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  if (input.status !== 'healthy' && input.reason === undefined) throw invalid('reason', `A ${input.status} report needs the provider's reason.`);
  if (row['status'] === 'disconnected') throw invalid('status', `${str(row['name'])} is disconnected; the provider's report is not applied.`);
  const set: Record<string, unknown> = { status: input.status, status_reason: input.status === 'healthy' ? null : (input.reason ?? null) };
  if (input.quality !== undefined) set['quality'] = { ...input.quality, changedAt: new Date(now).toISOString() };
  const sameQuality = input.quality === undefined || sameValue({ rating: (row['quality'] as { rating?: string } | null)?.rating, limit: (row['quality'] as { messagingLimit?: number | null } | null)?.messagingLimit }, { rating: input.quality.rating, limit: input.quality.messagingLimit });
  const standing = input.standing === undefined || row['channel'] !== 'whatsapp' ? null : standingAfter(row, input.standing, now);
  if (standing !== null) set['standing'] = standing;
  if (row['status'] === set['status'] && (row['status_reason'] ?? null) === set['status_reason'] && sameQuality && standing === null) return channelAccountOut(row);
  const after = await changeObject(context, db, place, CHANNEL_ACCOUNT, row, set);
  if (input.status !== 'healthy' && row['status'] !== input.status) {
    context.activity.event({
      type: 'needs-attention.raised',
      schemaVersion: 1,
      data: {
        kind: 'channel-account-disconnected',
        title: `${str(row['name'])} ${input.status === 'revoked' ? 'lost its connection' : 'is failing'}`,
        detail: `${input.reason === undefined ? '' : /[.!?]$/.test(input.reason) ? input.reason : `${input.reason}.`} Reconnect ${str(row['name'])} to send and receive on it again.`.trim(),
        about: { kind: 'channel-account', id: row.id },
        fix: { label: `Reconnect ${str(row['name'])}`, tool: 'channel-accounts.connect', input: { channel: str(row['channel']), name: str(row['name']) }, url: fixPage(context.tenant.subAccountId, 'settings/channels') },
        right: { module: MODULE, action: 'manage-settings' },
      },
    });
  }
  if (input.quality !== undefined && !sameQuality) qualityAttention(context, row, input.quality);
  context.activity.event({ type: 'channel-accounts.status', schemaVersion: 1, data: { channelAccountId: row.id, status: input.status, reason: input.reason ?? null, quality: input.quality ?? null } });
  return channelAccountOut(after);
}

function qualityAttention(context: ToolContext, row: Row, quality: { rating: 'high' | 'medium' | 'low'; messagingLimit: number | null }) {
  const key = `${QUALITY_ITEM}:channel-account:${row.id}`;
  if (quality.rating === 'high') {
    context.activity.event({ type: 'channel-accounts.quality-restored', schemaVersion: 1, data: { channelAccountId: row.id, attentionResolved: key } });
    return;
  }
  const before = row['quality'] as { rating?: 'high' | 'medium' | 'low'; messagingLimit?: number | null } | null;
  const rank = { high: 2, medium: 1, low: 0 } as const;
  const fell = rank[quality.rating] < rank[before?.rating ?? 'high'] || (quality.messagingLimit !== null && typeof before?.messagingLimit === 'number' && quality.messagingLimit < before.messagingLimit);
  if (!fell) return;
  const name = str(row['name']);
  const limit = quality.messagingLimit === null ? '' : ` It may now start conversations with ${quality.messagingLimit} people a day.`;
  context.activity.event({
    type: 'needs-attention.raised',
    schemaVersion: 1,
    data: {
      kind: QUALITY_ITEM,
      title: `${name}'s WhatsApp quality rating fell to ${quality.rating}`,
      detail: `People who got its recent messages blocked or reported them.${limit} Send only to people who asked to hear from you, make templates useful to them and act on opt-outs at once; the rating recovers as their responses improve.`,
      about: { kind: 'channel-account', id: row.id },
      fix: { label: 'Review the templates', tool: null, input: null, url: fixPage(context.tenant.subAccountId, 'settings/channels') },
      right: { module: MODULE, action: 'view' },
    },
  });
}

export async function reportsFor(db: ClientBase, place: Place, context: ToolContext, row: Row): Promise<boolean> {
  const principal = context.tenant.principal;
  const app = await one<{ app_id: string }>(
    db,
    'SELECT app_id FROM channel_providers WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND deleted_at IS NULL',
    [place.subAccountId, place.accountId, row.id],
  );
  if (app) return app.app_id === `${principal.kind}:${principal.id}`;
  if (principal.kind !== 'provider') return false;
  return (await connectionOf(db, row))?.id === principal.id;
}
