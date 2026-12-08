// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { notFound, requireStaff, type Place } from '@mados/record-core';
import { textCountryOf } from '@mados/shared';
import { fixPage, ToolError, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { callTool, invalid, missingTool, money, nowIso, numberAt, SETTINGS, shownPrice, type Deps, type Money } from './common.ts';
import type { Ability, Forwarding, NumberType, RecordingSettings, Routing, Target } from './schemas.ts';
import { CARRIER_AGAIN, byKey, insert, list, load, numberService, save, type Obj, type Where } from './store.ts';

export const NUMBER = 'number';
export const RELEASE_DAYS = 30;
export const RECOVER_DAYS = 10;

export const EMERGENCY_ADDRESS_COUNTRIES: ReadonlySet<string> = new Set(['US', 'CA', 'GB']);
const DAY = 86_400_000;

export interface Address {
  lines: string[];
  city: string;
  region: string | null;
  postalCode: string | null;
  country: string;
}

export interface NumberData {
  number: string;
  name: string;
  country: string;
  type: NumberType;
  abilities: Ability[];
  source: 'bought' | 'ported' | 'own-provider';
  ownProviderId: string | null;
  messagingProfileId?: string;
  voiceConnectionId?: string;
  status: 'active' | 'released' | 'closed';
  releasedAt: string | null;
  releasedFor?: 'unpaid';
  monthlyPriceMicros: number;
  emergencyAddress: { address: Address; status: 'draft' | 'pending' | 'approved' | 'rejected'; rejectionReason: string | null } | null;
  routing: Routing;
  forwarding: Forwarding | null;
  recording: RecordingSettings;
  campaignId: string | null;
  registration?: { campaignId: string; status: 'pending' | 'registered' | 'failed'; reason: string | null; at?: number | null };
  displayName: { name: string; status: 'draft' | 'pending' | 'approved' | 'rejected'; ref: string | null } | null;
  userIds: string[];
  default: boolean;
  region: string | null;
  bundleId: string | null;
  carrierRef: string;
  tollFree: { ref: string; status: 'pending' | 'verified' | 'rejected'; rejectionReason: string | null; rejectedField: string | null } | null;
  lastRang: string | null;
  monthsFrom?: string;
  channel?: 'whatsapp';
}

export type NumberObj = Obj<NumberData>;

export const DEFAULT_RECORDING: RecordingSettings = { record: false, transcribe: false, notice: true };

export function defaultRouting(userId: string | null): Routing {
  return {
    ring: userId === null ? { kind: 'voicemail' } : { kind: 'users', userIds: [userId], mode: 'all-at-once' },
    ringSeconds: 20,
    unanswered: { kind: 'voicemail' },
    hours: null,
    outsideHours: null,
  };
}

export const restoreDays = (data: Pick<NumberData, 'releasedFor'>): number => (data.releasedFor === 'unpaid' ? RECOVER_DAYS : RELEASE_DAYS);

export function gone(data: NumberData, now: number): boolean {
  return data.status === 'released' && data.releasedAt !== null && now - Date.parse(data.releasedAt) > restoreDays(data) * DAY;
}

export function canCall(data: NumberData, now: number): boolean {
  return data.status === 'active' && !gone(data, now) && data.abilities.includes('voice') && !data.carrierRef.startsWith('sip:');
}

export async function callingNumber(db: ClientBase, where: Where, id: string, deps: Deps, path = 'channelAccountId'): Promise<NumberObj> {
  const chosen = await numberOf(db, where, id);
  if (!canCall(chosen.data, deps.now())) {
    const why = chosen.data.status !== 'active' || gone(chosen.data, deps.now()) ? chosen.data.status : chosen.data.carrierRef.startsWith('sip:') ? 'on a SIP carrier, which only sends its calls in' : 'not a voice number';
    throw invalid(path, `${chosen.data.name} cannot place calls: it is ${why}.`);
  }
  return chosen;
}

export interface TextStop {
  reason: string;
  attention: { kind: string; title: string; detail: string; about: { kind: string; id: string }; fix: { label: string; tool: string | null; input: unknown; url: string | null }; right?: { module: string; action: string } };
}

export async function textStop(db: ClientBase, where: Where, number: NumberObj, to: string): Promise<TextStop | null> {
  const d = number.data;
  const destination = textCountryOf(to);
  if ((destination === 'US' || destination === 'CA') && !d.number.startsWith('+1')) {
    const reason = `Not sent: US and Canadian phones only take texts from a US or Canadian number, which ${d.name} is not. Text from a US or Canadian number.`;
    return {
      reason,
      attention: {
        kind: 'no-texting-route',
        title: `${d.name} cannot text ${destination === 'US' ? 'the US' : 'Canada'}`,
        detail: reason,
        about: { kind: 'phone-number', id: number.id },
        fix: { label: `Buy a number in ${destination === 'US' ? 'the US' : 'Canada'}`, tool: null, input: null, url: fixPage(where.subAccountId, 'settings/phone-numbers') },
        right: SETTINGS,
      },
    };
  }
  const applies = d.type === 'toll-free' ? d.country === 'US' && (destination === 'US' || destination === 'CA') : d.number.startsWith('+1') && destination === 'US';
  if (d.source === 'own-provider' || !applies) return null;
  const about = { kind: 'phone-number', id: number.id };
  if (d.type === 'toll-free') {
    if (d.tollFree?.status === 'verified') return null;
    const state = d.tollFree === null ? 'has not been submitted for' : d.tollFree.status === 'pending' ? 'is still waiting for' : 'failed';
    return {
      reason: `Not sent: ${d.name} ${state} the carrier's toll-free verification, and US carriers refuse texts from an unverified toll-free number. Submit its verification; texts go once it is verified.`,
      attention: {
        kind: 'toll-free-unverified',
        title: `${d.name} needs toll-free verification to text`,
        detail: `Texts from ${d.name} to US numbers stop before the carrier until the carrier verifies it.`,
        about,
        fix: { label: `Verify ${d.name}`, tool: 'toll-free.verify', input: { id: number.id }, url: fixPage(where.subAccountId, 'settings/phone-registration') },
        right: SETTINGS,
      },
    };
  }
  const campaign = d.campaignId === null ? null : await load<{ status: string; brandId?: string }>(db, where, 'campaign', d.campaignId);
  if (campaign?.data.status === 'approved') {
    const brand = campaign.data.brandId === undefined ? null : await load<{ status: string; legalName: string }>(db, where, 'brand', campaign.data.brandId);
    if (brand !== null && (brand.data.status === 'suspended' || brand.data.status === 'deleted')) {
      const suspended = brand.data.status === 'suspended';
      return {
        reason: `Not sent: the carriers ${suspended ? 'suspended' : 'deleted'} the A2P brand ${brand.data.legalName}, so its campaigns send nothing. ${suspended ? 'Only the carrier’s support lifts a suspension: contact support.' : 'Register a brand and campaign again.'}`,
        attention: {
          kind: 'brand-cannot-text',
          title: `${brand.data.legalName} cannot text US numbers`,
          detail: `The carriers ${suspended ? 'suspended' : 'deleted'} its A2P brand, so texts from ${d.name} to US numbers stop before the carrier.`,
          about,
          fix: { label: 'Open texting registration', tool: null, input: {}, url: fixPage(where.subAccountId, 'settings/phone-registration') },
          right: SETTINGS,
        },
      };
    }
    const r = d.registration;
    if (r === undefined || (r.campaignId === campaign.id && r.status === 'registered')) return null;
    const failed = r.campaignId === campaign.id && r.status === 'failed';
    return {
      reason: failed
        ? `Not sent: the carriers did not register ${d.name} in its A2P campaign${r.reason === null ? '' : ` (${r.reason})`}. Add it to the campaign again, then send again.`
        : `Not sent: the carriers are still registering ${d.name} in its A2P campaign, which usually takes minutes and can take a day or two. Its texts go once they have.`,
      attention: {
        kind: failed ? 'number-registration-failed' : 'number-registering',
        title: failed ? `The carriers did not register ${d.name} in its campaign` : `${d.name} is waiting for the carriers to register it`,
        detail: failed ? `Texts from ${d.name} to US numbers stop before the carrier until it is registered in an approved A2P campaign.` : `Texts from ${d.name} to US numbers wait until the carriers have registered it in its A2P campaign.`,
        about,
        fix: failed
          ? { label: `Add ${d.name} to the campaign again`, tool: 'phone-numbers.link-campaign', input: { id: number.id, campaignId: campaign.id }, url: null }
          : { label: 'Open texting registration', tool: null, input: null, url: fixPage(where.subAccountId, 'settings/phone-registration') },
        right: SETTINGS,
      },
    };
  }
  const approved = (await list<{ status: string }>(db, where, 'campaign')).find((c) => c.data.status === 'approved') ?? null;
  return {
    reason: `Not sent: ${d.name} is in no approved A2P campaign, and US carriers refuse texts from a local number outside one. Add it to ${approved ? "the Sending business's approved campaign" : 'an approved campaign of the Sending business'}, then send again.`,
    attention: {
      kind: 'number-not-in-campaign',
      title: `Add ${d.name} to an A2P campaign`,
      detail: `Texts from ${d.name} to US numbers stop before the carrier until it is in an approved A2P campaign of the Sending business.`,
      about,
      fix: approved
        ? { label: `Add ${d.name} to the campaign`, tool: 'phone-numbers.link-campaign', input: { id: number.id, campaignId: approved.id }, url: null }
        :
          { label: 'Register an A2P campaign', tool: 'a2p-campaigns.create', input: {}, url: fixPage(where.subAccountId, 'settings/phone-registration') },
      right: SETTINGS,
    },
  };
}

export interface UsedBy {
  kind: 'ivr' | 'pool' | 'workflow';
  id: string;
  name: string;
}

export async function usedBy(db: ClientBase, where: Where, numberId: string): Promise<UsedBy[]> {
  const out: UsedBy[] = [];
  for (const ivr of await list<{ numberId: string; name: string }>(db, where, 'ivr')) {
    if (ivr.data.numberId === numberId) out.push({ kind: 'ivr', id: ivr.id, name: ivr.data.name });
  }
  for (const pool of await list<{ numberIds: string[]; name: string }>(db, where, 'pool')) {
    if (pool.data.numberIds.includes(numberId)) out.push({ kind: 'pool', id: pool.id, name: pool.data.name });
  }
  return out;
}

export function numberOut(obj: NumberObj, uses: UsedBy[], deps: Deps, monthlyPrice: Money | null) {
  const d = obj.data;
  const now = deps.now();
  return {
    id: obj.id,
    number: d.number,
    name: d.name,
    country: d.country,
    type: d.type,
    abilities: d.abilities,
    source: d.source,
    ownProviderId: d.ownProviderId,
    status: gone(d, now) ? ('gone' as const) : d.status,
    releasedAt: d.releasedAt,
    monthlyPrice,
    emergencyAddress: d.emergencyAddress,
    canCall: canCall(d, now),
    routing: d.routing,
    forwarding: d.forwarding,
    recording: d.recording,
    campaignId: d.campaignId,
    displayName: d.displayName === null ? null : { name: d.displayName.name, status: d.displayName.status },
    userIds: d.userIds,
    default: d.default,
    usedBy: uses,
    serviceLocation: { country: d.country, region: d.region },
    tollFree: d.tollFree === null || d.tollFree === undefined ? null : { status: d.tollFree.status, rejectionReason: d.tollFree.rejectionReason, rejectedField: d.tollFree.rejectedField },
  };
}

async function monthlyPriceOf(obj: NumberObj, deps: Deps, prices: Map<string, Money | null>): Promise<Money | null> {
  const d = obj.data;
  if ((d.source !== 'bought' && d.source !== 'ported') || isWhatsApp(d)) return money(d.monthlyPriceMicros);
  const key = `${d.type}:${d.country}`;
  const price = prices.has(key) ? (prices.get(key) ?? null) : await shownPrice(deps, { accountId: obj.accountId, subAccountId: obj.subAccountId }, d);
  prices.set(key, price);
  return price;
}

export async function answer(db: ClientBase, obj: NumberObj, deps: Deps, prices = new Map<string, Money | null>()) {
  return numberOut(obj, await usedBy(db, { accountId: obj.accountId, subAccountId: obj.subAccountId }, obj.id), deps, await monthlyPriceOf(obj, deps, prices));
}

export async function numberOf(db: ClientBase, where: Where, id: string, lock = false, whatsApp = false): Promise<NumberObj> {
  const found = await load<NumberData>(db, where, NUMBER, id, { lock });
  if (!found || (isWhatsApp(found.data) && !whatsApp)) throw notFound();
  return found;
}

export const isWhatsApp = (data: NumberData): boolean => data.channel === 'whatsapp';

export const onOwnCarrier = (data: NumberData): boolean => data.source === 'own-provider' && data.ownProviderId !== null && !isWhatsApp(data);

export function ourCarrierOnly(number: NumberObj, what: string): void {
  if (onOwnCarrier(number.data)) throw invalid('id', `${number.data.name} is on your own carrier account, so ${what} is done there, not here.`);
}

export async function numbersOf(db: ClientBase, where: Where, number?: string): Promise<NumberObj[]> {
  const found = number === undefined ? await list<NumberData>(db, where, NUMBER) : [await byKey<NumberData>(db, where, NUMBER, number)];
  return found.filter((n): n is NumberObj => n !== null && !isWhatsApp(n.data));
}

export async function checkTarget(db: ClientBase, place: Place, where: Where, target: Target, path: string): Promise<Target> {
  switch (target.kind) {
    case 'user':
      await requireStaff(db, place, target.userId, `${path}.userId`);
      return target;
    case 'users':
      for (const [i, userId] of target.userIds.entries()) await requireStaff(db, place, userId, `${path}.userIds.${i}`);
      return target;
    case 'number':
      return { kind: 'number', number: await numberAt(db, place, `${path}.number`, target.number) };
    case 'menu':
      if (!(await load(db, where, 'ivr', target.ivrId))) throw invalid(`${path}.ivrId`, `There is no phone menu ${target.ivrId} here.`);
      return target;
    default:
      return target;
  }
}

export async function notHeldHere(db: ClientBase, where: Where, number: string, options: { lock?: boolean } = {}): Promise<NumberObj | null> {
  const found = await byKey<NumberData>(db, where, NUMBER, number, options);
  if (found?.data.status === 'active') throw invalid('number', `${number} is already one of this Sub-account's numbers.`);
  return found;
}

export async function addNumber(context: ToolContext, db: ClientBase, where: Where, data: NumberData, deps: Deps): Promise<NumberObj> {
  const released = await notHeldHere(db, where, data.number, { lock: true });
  if (released) await save(context, db, released, { ...released.data, status: 'closed' }, { deletedAt: nowIso(deps) });
  const made = await insert(context, db, where, NUMBER, data, { key: data.number, taken: () => invalid('number', `${data.number} is already held by another number.`) });
  await connectChannel(context, made);
  return made;
}

export const CONNECT_NUMBER = 'channel-accounts.connect';

export const DISCONNECT_NUMBER = 'channel-accounts.disconnect';

export const DISCONNECT_UNPAID = 'channel-accounts.numbers.disconnect';

export async function connectChannel(context: ToolContext, number: NumberObj, options: { subAccountId?: string } = {}): Promise<void> {
  const connected =
    context.tenant.principal.kind === 'provider'
      ? await callTool(context, 'channel-accounts.numbers.connect', { numberId: number.id, number: number.data.number, name: number.data.name, abilities: number.data.abilities })
      : await context.tools.call(CONNECT_NUMBER, {
          channel: 'sms',
          name: number.data.name,
          credentials: {
            numberId: number.id,
            number: number.data.number,
            abilities: number.data.abilities.join(','),
            ...(onOwnCarrier(number.data) ? { ownAccount: 'true' } : {}),
          },
        }, options);
  if (!connected.ok && !missingTool(connected)) throw new ToolError(connected.error);
}

export async function closeChannel(context: ToolContext, number: NumberObj): Promise<void> {
  const closed = await callTool(context, 'channel-accounts.numbers.close', { id: number.id, reason: `${number.data.number} was ported out to another carrier.` });
  if (!closed.ok && !missingTool(closed) && closed.error.code !== 'not_found') throw new ToolError(closed.error);
}

export async function releaseAtCarrier(context: ToolContext, deps: Deps, numbers: readonly NumberObj[]): Promise<void> {
  const refs = numbers.filter((n) => !onOwnCarrier(n.data)).map((n) => n.data.carrierRef);
  if (refs.length > 0) await context.outside(async () => {
    for (const ref of refs) await deps.carrier.release(ref);
  }, CARRIER_AGAIN);
}

export async function releaseNumber(context: ToolContext, db: ClientBase, number: NumberObj, deps: Deps, options: { unpaid?: boolean } = {}): Promise<NumberObj> {
  const data: NumberData = onOwnCarrier(number.data) ? { ...number.data } : { ...number.data, campaignId: null };
  if (!onOwnCarrier(number.data)) delete data.registration;
  delete data.releasedFor;
  const saved = await save(context, db, number, { ...data, status: 'released', releasedAt: nowIso(deps), ...(options.unpaid ? { releasedFor: 'unpaid' as const } : {}) });
  await numberService(db, number.id, false);
  const disconnected = await callTool(context, options.unpaid ? DISCONNECT_UNPAID : DISCONNECT_NUMBER, { id: number.id });
  if (!disconnected.ok && !missingTool(disconnected) && disconnected.error.code !== 'not_found') throw new ToolError(disconnected.error);
  return saved;
}
