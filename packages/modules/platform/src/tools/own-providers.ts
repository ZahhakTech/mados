// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { databaseNow, secrets } from '@mados/db';
import { DueEvent, scheduleEvent, takeDue } from '@mados/engine';
import { ACCOUNT_PLAN_LIMIT, accountPlanLimit, accountPlanRefusal } from '@mados/record-core';
import { EventJobInput, ToolError, kept, sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { create, findHere, list, save, saveScheduledProviderHealth, type PlatformObject } from '../store.ts';
import { EXAMPLE_ID, Id, Instant, dbOf, invalid, notFound, platformTool, requireUser } from '../util.ts';

export const OWN_PROVIDER = 'own-provider';
const KEYS_PURPOSE = 'platform.own-provider-keys';

export type OwnProviderName = 'twilio' | 'telnyx' | 'sip' | 'amazon-ses' | 'mailgun' | 'sendgrid';

export interface OwnCarrierLine {
  number: string;
  abilities: ('sms' | 'mms' | 'voice')[];
  messagingProfileId?: string;
  voiceConnectionId?: string;
}

export type OwnProviderVerdict = { ok: true; numbers: string[]; lines?: OwnCarrierLine[]; events?: { provider: string; account: string; secret: string }; host?: string } | { ok: false; reason: string };

const NUMBERS_ADD = 'phone.own-numbers.add';
const NUMBERS_REMOVE = 'phone.own-numbers.remove';

export interface OwnProviderService {
  verify(kind: 'email' | 'phone', provider: OwnProviderName, keys: Readonly<Record<string, string>>, subAccountId: string | null): Promise<OwnProviderVerdict>;
  forget?(provider: OwnProviderName, subAccountId: string | null): Promise<void>;
}

const PROVIDERS = { email: ['amazon-ses', 'mailgun', 'sendgrid'], phone: ['twilio', 'telnyx', 'sip'] } as const;
const TITLES: Record<OwnProviderName, string> = { twilio: 'Twilio', telnyx: 'Telnyx', sip: 'SIP carrier', 'amazon-ses': 'Amazon SES', mailgun: 'Mailgun', sendgrid: 'SendGrid' };

export interface OwnProviderData {
  kind: 'email' | 'phone';
  provider: OwnProviderName;
  lastFour: string;
  secretId: string | null;
  domainIds: string[];
  numbers: string[];
  channelAccountIds: string[];
  status: 'healthy' | 'failing' | 'disconnected';
  problem: string | null;
  accepted: { by: string; at: string; wordingVersion: string };
  checkedAt: string;
  accountHash?: string | null;
  host?: string;
}

const OwnProvider = z.object({
  id: Id,
  kind: z.enum(['email', 'phone']),
  provider: z.enum(['twilio', 'telnyx', 'sip', 'amazon-ses', 'mailgun', 'sendgrid']),
  lastFour: z.string(),
  domainIds: z.array(Id),
  numbers: z.array(z.string()),
  status: z.enum(['healthy', 'failing', 'disconnected']),
  accepted: z.object({ by: Id, at: Instant, wordingVersion: z.string() }),
  host: z.string().optional(),
});
const providerOut = (p: PlatformObject<OwnProviderData>) => ({
  id: p.id,
  kind: p.data.kind,
  provider: p.data.provider,
  lastFour: p.data.lastFour,
  domainIds: p.data.domainIds,
  numbers: p.data.numbers ?? [],
  status: p.data.status,
  accepted: p.data.accepted,
  ...(p.data.host === undefined ? {} : { host: p.data.host }),
});

const NEEDED: Record<OwnProviderName, string[]> = {
  twilio: ['accountSid', 'authToken'],
  telnyx: ['apiKey'],
  sip: ['numbers'],
  'amazon-ses': ['accessKeyId', 'secretAccessKey'],
  mailgun: ['apiKey'],
  sendgrid: ['apiKey'],
};

const accountHash = (account: string | null | undefined): string | null => (account ? createHash('sha256').update(account, 'utf8').digest('hex') : null);

const accountNamedBy = (provider: OwnProviderName, keys: Readonly<Record<string, string>>): string | null => (provider === 'twilio' ? accountHash((keys['accountSid'] ?? '').trim()) : null);

export async function liveOwnProviders(context: ToolContext): Promise<PlatformObject<OwnProviderData>[]> {
  return (await list<OwnProviderData>(dbOf(context), OWN_PROVIDER, `o.data->>'status' <> 'disconnected'`)).filter((p) => p.subAccountId === context.tenant.subAccountId);
}

async function callOrFail(context: ToolContext, name: string, input: unknown): Promise<unknown> {
  const out = await context.tools.call(name, input);
  if (!out.ok) throw new ToolError(out.error);
  return out.data;
}

export function ownProviderTools(deps: { service?: OwnProviderService; sipAccounts?: readonly string[] } = {}): AnyTool[] {
  const sipAccounts = new Set(deps.sipAccounts ?? []);
  const carrierLimit = (context: ToolContext, provider: string) =>
    provider === 'sip' && sipAccounts.has(context.tenant.accountId) ? Promise.resolve({ limit: null, message: '' }) : accountPlanLimit(context, 'own-carrier');
  const verify = (kind: 'email' | 'phone', provider: OwnProviderName, keys: Readonly<Record<string, string>>, subAccountId: string | null): Promise<OwnProviderVerdict> =>
    deps.service ? deps.service.verify(kind, provider, keys, subAccountId) : Promise.resolve({ ok: true, numbers: [] });
  async function trunkKept<T>(connect: (putBack: (undo: () => Promise<unknown>) => void) => Promise<T>): Promise<T> {
    const trunk: { undo?: () => Promise<unknown> } = {};
    try {
      return await connect((undo) => (trunk.undo = undo));
    } catch (error) {
      await trunk.undo?.().catch(() => undefined);
      throw error;
    }
  }

  const connect = platformTool({
    name: 'own-providers.connect',
    title: "Connect the Account's own provider",
    description:
      "Connects your own email or phone provider by its keys, once you accept the wording that you are responsible for it. The provider checks the keys first; they are kept sealed and only their last four characters are ever shown again. An own carrier's numbers become Channel accounts here. A SIP carrier (provider sip) takes keys carrier, one of those we take calls from (zadarma, didww, flynumber, twilio-sip; we add others on request), numbers (E.164, by commas), and for didww, which signs its calls, username and password (12 characters at least) set at the carrier too; calls are taken only from that carrier's own addresses. The answer's host is where the carrier sends each number's calls, as sip:<number>@<host>, and an AI agent put on a number answers them (calls come in only). Your own carrier (Twilio, Telnyx or a SIP carrier) is an Agency Plan feature, and a SIP carrier also for an Account the install lists: on a Plan without it (Free, Studio) a new one is refused, naming the Plan that has it, and texts and calls go through ours, paid from the Wallet; one already connected here keeps working and takes new keys for the same carrier account (its Twilio account SID, its Telnyx organization). Connecting a provider already connected here with the same keys changes nothing; with other keys it updates its credentials. Keys are a Sensitive action for an internal agent.",
    input: z.object({
      kind: z.enum(['email', 'phone']),
      provider: z.enum(['twilio', 'telnyx', 'sip', 'amazon-ses', 'mailgun', 'sendgrid']),
      keys: z.record(z.string(), z.string()),
      accepted: z.object({ wordingVersion: z.string().min(1) }),
      domainIds: z.array(Id).optional(),
    }),
    output: OwnProvider,
    tables: ['platform_objects'],
    actionClass: 'reversible',
    sensitive: { kind: 'keys-permissions-payments' },
    permission: { module: 'settings', action: 'manage-settings' },
    includes: [NUMBERS_ADD, 'channel-accounts.connect', ACCOUNT_PLAN_LIMIT],
    examples: [{ kind: 'email', provider: 'mailgun', keys: { apiKey: 'key-0123456789abcdef' }, accepted: { wordingVersion: '2026-11' } }],
    handler: (input, context) => trunkKept(async (putBack) => {
      const title = TITLES[input.provider];
      if (!(PROVIDERS[input.kind] as readonly string[]).includes(input.provider)) throw invalid('provider', `${title} is not a ${input.kind} provider.`);
      const missing = NEEDED[input.provider].filter((name) => (input.keys[name] ?? '').trim().length < 8);
      if (missing.length > 0) throw invalid('keys', `${title} rejected the keys: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} missing or too short.`);
      const domainIds = input.domainIds ?? [];
      const connected = async () => {
        const existing = (await liveOwnProviders(context)).find((p) => p.data.kind === input.kind && p.data.provider === input.provider) ?? null;
        return existing === null ? null : await findHere<OwnProviderData>(context, OWN_PROVIDER, existing.id, { lock: true });
      };
      const held = await connected();
      const sealed = held?.data.secretId ? await secrets.get(dbOf(context), held.data.secretId, KEYS_PURPOSE) : null;
      const heldKeys = sealed === null ? null : (JSON.parse(sealed) as Record<string, string>);
      if (held && heldKeys !== null && sameValue(heldKeys, input.keys) && sameValue(held.data.domainIds, domainIds)) {
        const again = input.provider === 'sip' ? await context.outside(() => verify(input.kind, input.provider, input.keys, context.tenant.subAccountId), { again: 'reads' }) : null;
        if (again !== null && !again.ok) throw invalid('keys', `${title} rejected the keys: ${again.reason}`);
        return kept(context, providerOut(held));
      }
      const carrier = input.kind === 'phone' ? await carrierLimit(context, input.provider) : null;
      const limited = carrier !== null && carrier.limit !== null;
      let heldAccount = held === null ? null : (held.data.accountHash ?? (heldKeys === null ? null : accountNamedBy(held.data.provider, heldKeys)));
      const named = accountNamedBy(input.provider, input.keys);
      if (limited && (held === null || (named !== null && named !== heldAccount))) throw accountPlanRefusal('provider', carrier.message);
      const oldKeys = limited && heldAccount === null ? heldKeys : null;
      const sub = context.tenant.subAccountId;
      if (input.provider === 'sip') putBack(() => (held === null ? deps.service?.forget?.('sip', sub) : heldKeys === null ? undefined : verify(input.kind, 'sip', heldKeys, sub)) ?? Promise.resolve());
      const [verdict, old] = await context.outside(
        () => Promise.all([verify(input.kind, input.provider, input.keys, context.tenant.subAccountId), oldKeys === null ? null : verify(input.kind, input.provider, oldKeys, context.tenant.subAccountId)]),
        { again: 'reads' },
      );
      if (old !== null) heldAccount = old.ok ? accountHash(old.events?.account) : null;
      if (!verdict.ok) throw invalid('keys', `${title} rejected the keys: ${verdict.reason}`);
      const account = input.kind === 'phone' ? (accountHash(verdict.events?.account) ?? named) : null;
      const db = dbOf(context);
      const before = await connected();
      if (limited && (before?.id !== held?.id || account === null || account !== heldAccount)) throw accountPlanRefusal('provider', carrier.message);
      const secretId = await secrets.put(db, { purpose: KEYS_PURPOSE, value: JSON.stringify(input.keys) });
      const id = before?.id ?? uuidv7();
      const numbers = input.kind === 'phone' ? verdict.numbers : [];
      const channelAccountIds: string[] = verdict.lines === undefined ? [...(before?.data.channelAccountIds ?? [])] : [];
      if (input.kind === 'phone') {
        const added = await context.tools.call(NUMBERS_ADD, { ownProviderId: id, provider: input.provider, numbers, ...(verdict.lines ? { lines: verdict.lines } : {}), ...(verdict.events === undefined ? {} : { events: verdict.events }) });
        if (added.ok) {
          for (const n of (added.data as { numbers: { id: string }[] }).numbers) if (!channelAccountIds.includes(n.id)) channelAccountIds.push(n.id);
        } else if (added.error.code === 'unknown_tool') {
          for (const number of numbers.filter((n) => !(before?.data.numbers ?? []).includes(n))) {
            const made = (await callOrFail(context, 'channel-accounts.connect', { channel: 'sms', name: number, credentials: { number, abilities: 'sms,mms,voice' } })) as { connected: { id: string }[] };
            const connected = made.connected[0]?.id;
            if (connected !== undefined) channelAccountIds.push(connected);
          }
        } else {
          throw new ToolError(added.error);
        }
      }
      const all = NEEDED[input.provider].map((key) => input.keys[key]).join('');
      const now = new Date(context.now()).toISOString();
      const checkedAt = (await databaseNow(db)).toISOString();
      const accepted = { by: requireUser(context.tenant), at: now, wordingVersion: input.accepted.wordingVersion };
      if (before) {
        return providerOut(
          await save(context, before, {
            ...before.data,
            lastFour: all.slice(-4),
            secretId,
            domainIds,
            numbers: verdict.lines === undefined ? [...new Set([...(before.data.numbers ?? []), ...numbers])] : numbers,
            channelAccountIds,
            status: 'healthy',
            problem: null,
            accepted,
            checkedAt,
            accountHash: account,
            ...(verdict.host === undefined ? {} : { host: verdict.host }),
          }),
        );
      }
      return providerOut(
        await create<OwnProviderData>(context, {
          id,
          kind: OWN_PROVIDER,
          data: {
            kind: input.kind,
            provider: input.provider,
            lastFour: all.slice(-4),
            secretId,
            domainIds,
            numbers,
            channelAccountIds,
            status: 'healthy',
            problem: null,
            accepted,
            checkedAt,
            accountHash: account,
            ...(verdict.host === undefined ? {} : { host: verdict.host }),
          },
        }),
      );
    }),
  });

  async function checkHealth(context: ToolContext, id: string) {
    const first = await findHere<OwnProviderData>(context, OWN_PROVIDER, id);
    if (!first) throw notFound();
    if (first.data.status === 'disconnected' || first.data.secretId === null) return kept(context, { ...providerOut(first), checkedAt: first.data.checkedAt, problem: first.data.problem });
    const sealed = await secrets.get(dbOf(context), first.data.secretId, KEYS_PURPOSE);
    const keys = sealed === null ? {} : (JSON.parse(sealed) as Record<string, string>);
    const verdict = await context.outside(() => verify(first.data.kind, first.data.provider, keys, context.tenant.subAccountId), { again: 'reads' });
    const p = await findHere<OwnProviderData>(context, OWN_PROVIDER, id, { lock: true });
    if (!p) throw notFound();
    if (p.data.status === 'disconnected' || p.data.secretId !== first.data.secretId) return kept(context, { ...providerOut(p), checkedAt: p.data.checkedAt, problem: p.data.problem });
    const observation = await dbOf(context).query<{ checked_at: Date | null }>('SELECT platform_note_own_provider_check($1) AS checked_at', [id]);
    const now = observation.rows[0]?.checked_at?.toISOString();
    if (!now) throw notFound();
    const status = verdict.ok ? ('healthy' as const) : ('failing' as const);
    const problem = verdict.ok ? null : `${TITLES[p.data.provider]} says: ${verdict.reason}`;
    if (status === p.data.status && problem === p.data.problem) return kept(context, { ...providerOut(p), checkedAt: now, problem });
    for (const channelAccountId of p.data.channelAccountIds ?? []) {
      const reported = await context.tools.call('channel-accounts.health.report', { channelAccountId, status, ...(problem === null ? {} : { reason: problem }) });
      if (!reported.ok && reported.error.code !== 'not_found' && reported.error.code !== 'invalid_input') throw new ToolError(reported.error);
    }
    const saved = context.tenant.principal.kind === 'system'
      ? await saveScheduledProviderHealth(context, p, status, problem)
      : await save(context, p, { ...p.data, status, problem, checkedAt: now });
    return { ...providerOut(saved), checkedAt: now, problem };
  }

  const check = platformTool({
    name: 'own-providers.check',
    title: "Check an own provider's health",
    description:
      "Asks your own provider again whether its keys work, and answers whether it is healthy, when it was checked and what is wrong when it is not. What the provider answers stands: a failing provider's numbers stop sending with its reason until it is healthy again.",
    input: z.object({ id: Id }),
    output: OwnProvider.extend({ checkedAt: Instant, problem: z.string().nullable() }),
    tables: ['platform_objects'],
    actionClass: 'compensatable',
    undo: { none: "A provider's health is what it answered; the next check changes it." },
    permission: { module: 'settings', action: 'view' },
    includes: ['channel-accounts.health.report'],
    examples: [{ id: EXAMPLE_ID }],
    handler: (input, context) => checkHealth(context, input.id),
  });

  const recheck = (scope: 'account' | 'sub-account') => {
    const tool = scope === 'account' ? 'own-providers.account-recheck' : 'own-providers.recheck';
    return platformTool({
      name: tool,
      scope,
      title: "Recheck a connected provider",
      description: "Use this to check a business's connected provider after a failure or when its regular health check is due.",
      input: DueEvent,
      output: z.object({ checked: z.boolean() }),
      tables: ['platform_objects'],
      principals: ['system'],
      actionClass: 'compensatable',
      undo: { none: "The provider's current health is observed again at the next check." },
      permission: { module: 'settings', action: 'view' },
      ...(scope === 'sub-account' ? { platformCalls: ['channel-accounts.health.report'] } : {}),
      examples: [{ eventId: EXAMPLE_ID, type: 'own-providers.health-due', recordKind: OWN_PROVIDER, recordId: EXAMPLE_ID, data: {}, activityId: null, occurredAt: '2026-11-24T00:00:00.000Z' }],
      handler: async (input, context) => {
        const id = input.recordId;
        const db = dbOf(context);
        if (input.type !== 'own-providers.health-due' || input.recordKind !== OWN_PROVIDER || id === null || !(await takeDue(db, input.eventId))) return kept(context, { checked: false });
        const p = await findHere<OwnProviderData>(context, OWN_PROVIDER, id);
        if (!p || p.subAccountId !== context.tenant.subAccountId || p.data.status === 'disconnected' || !p.data.secretId) return kept(context, { checked: false });
        if (input.data['failure'] !== true) {
          await scheduleEvent(db, {
            key: `own-provider-health:${id}`,
            type: 'own-providers.health-due',
            recordKind: OWN_PROVIDER,
            recordId: id,
            data: {},
            at: new Date(context.now() + 24 * 60 * 60_000),
            now: context.now(),
            tool,
          });
        }
        await checkHealth(context, id);
        return { checked: true };
      },
    });
  };

  const failure = platformTool({
    name: 'own-providers.failure.check',
    title: 'Check rejected provider credentials',
    description: 'Use this to queue a credential check after an own provider rejects authentication for a delivery.',
    scope: 'sub-account',
    input: EventJobInput,
    output: z.object({ queued: z.boolean() }),
    principals: ['system'],
    onEvents: ['provider.credentials-refused'],
    permission: { module: 'settings', action: 'view' },
    actionClass: 'compensatable',
    undo: { none: 'The next health check observes the provider again.' },
    tables: ['platform_objects'],
    examples: [{ eventId: EXAMPLE_ID, type: 'provider.credentials-refused', recordKind: OWN_PROVIDER, recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const id = input.recordId;
      if (input.type !== 'provider.credentials-refused' || !id) return kept(context, { queued: false });
      const p = (await liveOwnProviders(context)).find((provider) => input.recordKind === OWN_PROVIDER
        ? provider.id === id
        : input.recordKind === 'channel-account' && provider.data.kind === 'phone' && (provider.data.channelAccountIds ?? []).includes(id));
      if (!p) return kept(context, { queued: false });
      await scheduleEvent(dbOf(context), {
        key: `own-provider-failure:${p.id}`,
        type: 'own-providers.health-due',
        recordKind: OWN_PROVIDER,
        recordId: p.id,
        data: { failure: true },
        at: new Date(context.now()),
        now: context.now(),
        tool: 'own-providers.recheck',
      });
      return kept(context, { queued: true });
    },
  });

  const disconnect = platformTool({
    name: 'own-providers.disconnect',
    title: 'Disconnect an own provider',
    description: "Disconnects your own provider and deletes its keys; messages go through ours again, and an own carrier's numbers are closed here, their conversations kept. Connect it again with its keys to bring them back.",
    input: z.object({ id: Id }),
    output: OwnProvider,
    tables: ['platform_objects'],
    actionClass: 'irreversible',
    sensitive: { kind: 'keys-permissions-payments' },
    permission: { module: 'settings', action: 'manage-settings' },
    includes: [NUMBERS_REMOVE, 'channel-accounts.disconnect'],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const p = await findHere<OwnProviderData>(context, OWN_PROVIDER, input.id, { lock: true });
      if (!p) throw notFound();
      if (p.data.status === 'disconnected') return kept(context, providerOut(p));
      const service = deps.service;
      if (p.data.provider === 'sip' && service?.forget) await context.outside(async () => service.forget?.('sip', context.tenant.subAccountId), { again: 'reads' });
      if (p.data.secretId !== null) await secrets.delete(dbOf(context), p.data.secretId);
      const removed = p.data.kind === 'phone' ? await context.tools.call(NUMBERS_REMOVE, { ownProviderId: p.id }) : null;
      if (removed !== null && !removed.ok && removed.error.code !== 'unknown_tool') throw new ToolError(removed.error);
      if (removed === null || !removed.ok) {
        for (const id of p.data.channelAccountIds ?? []) {
          const out = await context.tools.call('channel-accounts.disconnect', { id });
          if (!out.ok && out.error.code !== 'not_found' && out.error.code !== 'unknown_tool') throw new ToolError(out.error);
        }
      }
      const saved = await save(context, p, { ...p.data, status: 'disconnected', secretId: null });
      return providerOut(saved);
    },
  });

  const listTool = platformTool({
    name: 'own-providers.list',
    title: "List the Account's own providers",
    description: "The own email and phone providers connected here, healthy or not (disconnected ones too with includeDisconnected): which provider, the domains or numbers it serves, its health and who accepted it. Never their keys. Email from a domain an own email provider serves goes through it. With them, whether a new own carrier (Twilio or Telnyx) may be connected here: the Account's Plan has it (Agency), or nothing limits it; when not, the refusal naming the Plan that has it. sipCarrier says the same for a SIP carrier, which an Account the install lists may connect on any Plan.",
    input: z.object({ kind: z.enum(['email', 'phone']).optional(), includeDisconnected: z.boolean().optional() }),
    output: z.object({
      providers: z.array(OwnProvider.extend({ checkedAt: Instant, problem: z.string().nullable() })),
      ownCarrier: z.object({ allowed: z.boolean(), message: z.string().nullable() }),
      sipCarrier: z.object({ allowed: z.boolean(), message: z.string().nullable() }),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'settings', action: 'view' },
    includes: [ACCOUNT_PLAN_LIMIT],
    examples: [{}, { kind: 'email' }],
    handler: async (input, context) => {
      const all = (await list<OwnProviderData>(dbOf(context), OWN_PROVIDER, 'true')).filter((p) => p.subAccountId === context.tenant.subAccountId);
      const shown = all.filter((p) => (input.kind === undefined || p.data.kind === input.kind) && (input.includeDisconnected === true || p.data.status !== 'disconnected'));
      const seen = shown.length ? (await dbOf(context).query<{ provider_id: string; checked_at: Date }>(
        'SELECT provider_id, checked_at FROM platform_own_provider_observations WHERE provider_id = ANY($1::uuid[]) AND account_id = $2',
        [shown.map((p) => p.id), context.tenant.accountId])).rows : [];
      const last = new Map(seen.map((row) => [row.provider_id, row.checked_at.toISOString()]));
      const carrier = await accountPlanLimit(context, 'own-carrier');
      const sip = await carrierLimit(context, 'sip');
      const allowed = (limit: { limit: number | null; message: string }) => (limit.limit === null ? { allowed: true, message: null } : { allowed: false, message: limit.message });
      return {
        providers: shown.map((p) => {
          const observed = last.get(p.id);
          return { ...providerOut(p), checkedAt: observed && observed > p.data.checkedAt ? observed : p.data.checkedAt, problem: p.data.problem };
        }),
        ownCarrier: allowed(carrier),
        sipCarrier: allowed(sip),
      };
    },
  });

  return [connect, check, recheck('sub-account'), recheck('account'), failure, disconnect, listTool];
}
