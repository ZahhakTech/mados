// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { addProviderConnection, secrets, type ConnectionGate } from '@mados/db';
import { DUE_EVENTS } from '@mados/engine';
import { EXAMPLE_ID, requireStaff } from '@mados/record-core';
import { phoneCountry } from '@mados/shared/phone';
import { ToolError, kept, queryBoolean, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { askOf, CONFIGURATION, SETTINGS, charge, dbOf, event, given, here, invalid, json, missingTool, money, monthItem, monthOf, notFound, nowIso, numberAt, keptPrice, phoneTool, placeOf, pricedAt, pricedBy, pricedWith, shownPrice, userOf, type Deps } from '../common.ts';
import {
  CONNECT_NUMBER,
  DISCONNECT_NUMBER,
  DEFAULT_RECORDING,
  NUMBER,
  RECOVER_DAYS,
  RELEASE_DAYS,
  addNumber,
  answer,
  connectChannel,
  releaseAtCarrier,
  releaseNumber,
  checkTarget,
  defaultRouting,
  gone,
  isWhatsApp,
  notHeldHere,
  numberOf,
  numbersOf,
  onOwnCarrier,
  ourCarrierOnly,
  type NumberData,
  type NumberObj,
} from '../numbers.ts';
import { campaignStatus, numbersAllowed, type CampaignStanding } from '../campaigns.ts';
import { countryOf, numberTypeOf, type CarrierGroup, type SoftphoneKey } from '../carrier.ts';
import { OWN_CARRIER, type OwnCarrierData } from './own-carrier.ts';
import { boughtKey, feeOwedKey, feeReleasedKey, planTransfer, transferOf } from '../months.ts';
import { monthPrice, offered } from '../prices.ts';
import { areaCodePlaces, containsPattern, inTown, keptTowns, localityPlaces, refusedField, searchBy, searchProblem, tollFreePlaces, type KeptTown } from '../places.ts';
import { Ability, Forwarding, Id, NumberType, PhoneNumber, PhoneNumberRecord, PostalAddress, RecordingSettings, Routing, CountryCode } from '../schemas.ts';
import { CARRIER_AGAIN, bundleRefOf, byKey, insert, lineKind, list, load, moveNumber, reachNumber, resetCarrierState, same, numberService, save, withinNumberCap, type Obj, type Where } from '../store.ts';

export const CONNECTIONS: ConnectionGate = { add: 'public.phone_connection_add', change: 'public.phone_connection_change' };

const planCountry = (number: string): string | null => phoneCountry(number) ?? countryOf(number);
const priceOf = (deps: Pick<Deps, 'guidePrice'>, number: string) => pricedAt(deps, monthItem(numberTypeOf(number), planCountry(number), pricedBy(deps)), 1) ?? monthPrice(numberTypeOf(number));

export async function carrierAccountOf(db: ClientBase, where: Where, deps: Deps): Promise<string | null> {
  return (await byKey<{ account: string }>(db, where, 'carrier-account', deps.carrier.provider))?.data.account ?? null;
}

export type Opened = { account: string; secret: string; softphoneKey?: SoftphoneKey };

export const SOFTPHONE_KEY_PURPOSE = 'phone.softphone-key';

export interface CarrierAccountData {
  account: string;
  provider: string;
  connectionId: string;
  softphoneKey?: { id: string; secretId?: string };
}

export async function keepCarrierAccount(context: ToolContext, db: ClientBase, where: Where, deps: Deps, opened: Opened, options: { log?: boolean } = {}): Promise<string> {
  const found = await byKey<{ account: string }>(db, where, 'carrier-account', deps.carrier.provider, { lock: true });
  if (found) return found.data.account;
  const connectionId = await addProviderConnection(db, { provider: deps.carrier.provider, ref: opened.account, secrets: [opened.secret] }, CONNECTIONS);
  const key = opened.softphoneKey;
  const softphoneKey = key === undefined ? undefined : key.secret === undefined || key.secret === '' ? { id: key.id } : { id: key.id, secretId: await secrets.put(db, { purpose: SOFTPHONE_KEY_PURPOSE, value: key.secret }) };
  const data: CarrierAccountData = { account: opened.account, provider: deps.carrier.provider, connectionId, ...(softphoneKey ? { softphoneKey } : {}) };
  await insert(context, db, where, 'carrier-account', data, { key: deps.carrier.provider, ...(options.log === undefined ? {} : { log: options.log }) });
  return opened.account;
}

export async function fromCarrierAccount<T>(context: ToolContext, deps: Deps, ask: (account: string) => Promise<T>, options: { group?: CarrierGroup; keepFirst?: boolean } = {}): Promise<T> {
  const { db, where } = here(context);
  const subAccountId = where.subAccountId;
  if (subAccountId === null) throw new Error('a carrier account belongs to a Sub-account');
  const known = await carrierAccountOf(db, where, deps);
  const got = await context.outside(async () => {
    const opened = known === null ? await deps.carrier.openAccount(subAccountId, options.group === undefined ? {} : { group: options.group }) : null;
    if (opened !== null && options.keepFirst === true) await keepApart(context, deps, subAccountId, opened);
    return { opened, answer: await ask(known ?? (opened as Opened).account) };
  }, CARRIER_AGAIN);
  if (got.opened !== null) await keepCarrierAccount(context, here(context).db, where, deps, got.opened);
  return got.answer;
}


export const CARRIER_OPEN = 'phone.carrier-accounts.open';

/** @outside */
async function keepApart(context: ToolContext, deps: Deps, subAccountId: string, opened: Opened): Promise<string> {
  const tenant = { ...context.tenant, subAccountId };
  return deps.db.withTenantClient(tenant, async (tx) => {
    await context.claimIn?.(tx);
    return keepCarrierAccount(context, tx, { accountId: tenant.accountId, subAccountId }, deps, opened, { log: false });
  });
}

const Search = z.object({
  country: CountryCode,
  areaCode: z.string().optional(),
  locality: z.string().optional(),
  contains: z.string().optional(),
  type: NumberType.optional(),
  abilities: z.preprocess((v) => (v === undefined || Array.isArray(v) ? v : [v]), z.array(Ability)).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

const NumberRecordOut = PhoneNumberRecord;

const PLACES_ASK_MS = 60 * 60 * 1000;
const PLACES_KEPT_MS = 6 * 60 * 60 * 1000;
const PLACES_MOST = 300;
const PLACES_ASKED = 1000;

export function numberTools(deps: Deps): AnyTool[] {
  const listNumbers = phoneTool({
    name: 'phone-numbers.list',
    title: 'List phone numbers',
    description:
      "The Sub-account's numbers, oldest first, each with its routing, recording, forwarding, emergency address, A2P campaign, default Users and what still uses it. Released numbers show with includeReleased, until they go back to the carrier.",
    input: z.object({ includeReleased: queryBoolean().optional(), number: PhoneNumber.optional().describe('Only this E.164 number.') }),
    output: z.object({ numbers: z.array(NumberRecordOut.extend({ voiceMode: z.literal('telnyx-call-control').optional() })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'phone', action: 'view' },
    examples: [{}, { includeReleased: true }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const numbers = (await numbersOf(db, where, input.number)).filter((n) => input.includeReleased === true || n.data.status === 'active');
      const owners = numbers.some((n) => n.data.ownProviderId) ? await list<OwnCarrierData>(db, where, OWN_CARRIER) : [];
      const telnyx = new Set(owners.filter((owner) => owner.data.provider === 'telnyx').map((owner) => owner.data.ownProviderId));
      const out = [];
      const prices = new Map<string, Awaited<ReturnType<typeof shownPrice>>>();
      for (const n of numbers) {
        const record = await answer(db, n, deps, prices);
        out.push(n.data.ownProviderId && telnyx.has(n.data.ownProviderId) && record.abilities.includes('voice')
          ? { ...record, voiceMode: 'telnyx-call-control' as const } : record);
      }
      return { numbers: out };
    },
  });

  const towns = new Map<string, { at: number; towns: KeptTown[] }>();

  const places = phoneTool({
    name: 'phone-numbers.places',
    title: 'List places to search numbers in',
    description:
      'The places phone-numbers.search takes for a country and type, so none is guessed: for US and Canadian numbers, the area codes in service (NANPA) with their cities and state or province, or for toll-free numbers the toll-free prefixes (800, 833...), given as areaCode; elsewhere, the towns and cities the carrier offers local numbers in now, given as locality. searchBy says which; mobile numbers, and toll-free numbers outside the US and Canada, have no place (searchBy null).',
    input: z.object({ country: CountryCode, type: NumberType.optional() }),
    output: z.object({ searchBy: z.enum(['areaCode', 'locality']).nullable(), places: z.array(z.object({ value: z.string(), name: z.string() })) }),
    tables: [],
    actionClass: 'read',
    permission: SETTINGS,
    examples: [{ country: 'US' }, { country: 'GB', type: 'local' }, { country: 'GB', type: 'mobile' }],
    handler: async (input, context) => {
      if (!offered(input.country)) throw invalid('country', `Numbers in ${input.country} are not offered yet.`);
      if (input.type !== undefined && !offered(input.country, input.type)) throw invalid('type', `${input.type} numbers in ${input.country} are not offered yet.`);
      const by = searchBy(input.country, input.type);
      if (by === null) return { searchBy: null, places: [] };
      if (by === 'areaCode') return { searchBy: by, places: input.type === 'toll-free' ? tollFreePlaces() : areaCodePlaces(input.country) };
      const key = `${input.country}:${input.type ?? 'local'}`;
      const listed = (kept: readonly KeptTown[]) => kept.map((t) => t.place).sort((a, b) => a.name.localeCompare(b.name));
      const kept = towns.get(key);
      if (kept !== undefined && deps.now() - kept.at < PLACES_ASK_MS) return { searchBy: by, places: listed(kept.towns) };
      const found = await context.outside(() => deps.carrier.search({ country: input.country, type: input.type ?? 'local', limit: PLACES_ASKED }), CARRIER_AGAIN);
      if (!Array.isArray(found)) throw invalid('country', `The carrier could not list places in ${input.country}: ${found.reason}`);
      const now = deps.now();
      const fresh = keptTowns(kept?.towns ?? [], localityPlaces(found), now, PLACES_KEPT_MS, PLACES_MOST);
      if (fresh.length > 0) towns.set(key, { at: now, towns: fresh });
      else towns.delete(key);
      return { searchBy: by, places: listed(fresh) };
    },
  });

  const search = phoneTool({
    name: 'phone-numbers.search',
    title: 'Search numbers to buy',
    description:
      'Numbers the carrier offers, by country, type (local, mobile or toll-free), place (a US or Canadian areaCode, or a locality elsewhere, each from phone-numbers.places; mobile and toll-free numbers take none), digits it contains and abilities (SMS, MMS, voice), each with its monthly price and town.',
    input: Search,
    output: z.object({
      numbers: z.array(z.object({ number: PhoneNumber, country: CountryCode, type: NumberType, abilities: z.array(Ability), region: z.string().nullable(), locality: z.string().nullable(), monthlyPrice: z.object({ amountMicros: z.number().int(), currency: z.string() }).nullable() })),
    }),
    tables: [],
    actionClass: 'read',
    permission: SETTINGS,
    examples: [{ country: 'US', areaCode: '202', abilities: ['sms', 'voice'] }, { country: 'US', type: 'toll-free' }, { country: 'GB', type: 'local', locality: 'London' }, { country: 'US', contains: '2024' }],
    handler: async (input, context) => {
      if (!offered(input.country)) throw invalid('country', `Numbers in ${input.country} are not offered yet.`);
      if (input.type !== undefined && !offered(input.country, input.type)) throw invalid('type', `${input.type} numbers in ${input.country} are not offered yet.`);
      const problem = searchProblem(input);
      if (problem !== null) throw invalid(problem.field, problem.message);
      const contains = input.contains === undefined ? null : containsPattern(input.contains);
      const found = await context.outside(() => deps.carrier.search({
        country: input.country,
        ...(input.areaCode === undefined ? {} : { areaCode: input.areaCode.trim() }),
        ...(input.locality === undefined ? {} : { locality: input.locality.trim() }),
        ...(contains === null ? {} : { contains }),
        ...(input.type === undefined ? {} : { type: input.type }),
        ...(input.abilities === undefined ? {} : { abilities: input.abilities }),
        limit: input.limit ?? 20,
      }), CARRIER_AGAIN);
      if (!Array.isArray(found)) throw invalid(refusedField(found.reason), `The carrier could not search for that: ${found.reason}`);
      const offers = input.locality === undefined ? found : inTown(found, input.locality);
      if (offers === null) throw invalid('locality', `Searching by town or city is not available from the carrier here: its numbers do not say which town they are in. Search without a town, or by digits.`);
      const prices = new Map<string, Awaited<ReturnType<typeof shownPrice>>>();
      const numbers = [];
      for (const n of offers.filter((f) => offered(f.country, f.type))) {
        const item = monthItem(n.type, n.country, pricedBy(deps));
        const monthlyPrice = prices.has(item) ? (prices.get(item) ?? null) : await shownPrice(deps, context.tenant, n);
        prices.set(item, monthlyPrice);
        numbers.push({ number: n.number, country: n.country, type: n.type, abilities: n.abilities, region: n.region, locality: n.locality ?? null, monthlyPrice });
      }
      return { numbers };
    },
  });

  const buy = phoneTool({
    name: 'phone-numbers.buy',
    title: 'Buy a number',
    description:
      "Buys a number the carrier offers. It becomes a Channel account at once, and its first month is charged to the Wallet. A voice number calls at once; its emergency address, for calls to emergency services, is saved with the carrier now or later. A country with registration rules needs the Sending business's approved regulatory bundle first.",
    input: z.object({ number: PhoneNumber, name: z.string().trim().min(1).optional(), emergencyAddress: PostalAddress.optional(), bundleId: Id.optional() }),
    output: NumberRecordOut,
    tables: ['phone.objects'],
    actionClass: 'compensatable',
    permission: SETTINGS,
    includes: [CONNECT_NUMBER],
    spends: {
      estimate: (input, price) => ({ ...money(priceOf(pricedWith(deps, price), input.number)), description: `The first month of ${input.number}` }),
      reserve: (input) => ({ item: monthItem(numberTypeOf(input.number), planCountry(input.number), pricedBy(deps)), units: 1 }),
    },
    examples: [
      { number: '+18335550100', name: 'Toll-free line' },
      { number: '+12025550123', name: 'Main line', emergencyAddress: { lines: ['1 Main Street'], city: 'Washington', region: 'DC', postalCode: '20001', country: 'US' } },
      { number: '+12025550124' },
      { number: '+13125550125', name: 'Sales' },
      { number: '+14155550126' },
      { number: '+16465550127' },
      { number: '+17185550128' },
      { number: '+12125550129' },
      { number: '+13105550130' },
      { number: '+16175550131' },
      { number: '+12065550132' },
      { number: '+15125550133' },
      { number: '+13035550134' },
      { number: '+14045550135' },
    ],
    handler: async (input, context) => {
      const { db, place, where } = here(context);
      type Bundle = { status: string; country: string; numberType: string; ref?: string | null };
      let named: Obj<Bundle> | null = null;
      if (input.bundleId !== undefined) {
        named = await load<Bundle>(db, where, 'bundle', input.bundleId);
        if (!named) throw notFound();
        if (named.data.status !== 'approved') {
          const why =
            named.data.status === 'rejected'
              ? 'the carrier rejected it: regulatory-bundles.get says why, and regulatory-bundles.update corrects it and sends it again'
              : 'the carrier is still reviewing it: regulatory-bundles.get shows its status';
          throw invalid('bundleId', `That regulatory bundle is not approved yet; ${why}. Buy the number once it is approved.`);
        }
      }
      const approved = named === null ? (await list<Bundle>(db, where, 'bundle')).filter((b) => b.data.status === 'approved') : [];
      await notHeldHere(db, where, input.number);
      await withinNumberCap(db, 1);
      const subAccountId = where.subAccountId;
      if (subAccountId === null) throw new Error('a number is bought for a Sub-account');
      const known = await carrierAccountOf(db, where, deps);
      const asked = await context.outside(async () => {
        const offer = await deps.carrier.offered(input.number);
        if (!offer) return { refused: { field: 'number', message: `The carrier does not offer ${input.number}. Search for numbers it offers with phone-numbers.search.` } } as const;
        if (!offered(offer.country, offer.type)) return { refused: { field: 'number', message: `${offer.type} numbers in ${offer.country} are not offered yet.` } } as const;
        let bundle: Obj<Bundle> | null = named;
        if (named !== null && named.data.country !== offer.country) return { refused: { field: 'bundleId', message: `That bundle is for ${named.data.country}, not ${offer.country}.` } } as const;
        if (named === null && (await deps.carrier.requirements({ country: offer.country, numberType: offer.type })) !== null) {
          bundle = approved.find((b) => b.data.country === offer.country && b.data.numberType === offer.type) ?? null;
          if (bundle === null) return { refused: { field: 'bundleId', message: `${offer.country} needs an approved regulatory bundle for ${offer.type} numbers first. Start one with regulatory-bundles.create, then buy the number with its bundleId.` } } as const;
        }
        const opened = known === null ? await deps.carrier.openAccount(subAccountId) : null;
        const bought = await deps.carrier.buy(input.number, { account: known ?? (opened as Opened).account, bundleRef: bundle?.data.ref ?? null, ...askOf(context) });
        if (!bought.ok) return { opened, refused: { field: 'number', message: bought.reason } } as const;
        const emergency = input.emergencyAddress && offer.abilities.includes('voice') ? await deps.carrier.emergencyAddress(bought.ref, input.emergencyAddress) : null;
        return { opened, offer, bundleId: bundle?.id ?? null, ref: bought.ref, emergency, refused: null } as const;
      }, CARRIER_AGAIN);
      const after = here(context).db;
      if ('opened' in asked && asked.opened !== null) await keepCarrierAccount(context, after, where, deps, asked.opened);
      if (asked.refused !== null) throw invalid(asked.refused.field, asked.refused.message);
      const { offer } = asked;
      await withinNumberCap(after, 1);
      const emergency: NumberData['emergencyAddress'] =
        asked.emergency === null || !input.emergencyAddress
          ? null
          : asked.emergency.ok
            ? { address: input.emergencyAddress, status: 'approved', rejectionReason: null }
            : { address: input.emergencyAddress, status: 'rejected', rejectionReason: asked.emergency.reason };
      const first = (await numbersOf(after, where)).length === 0;
      const made = await addNumber(context, after, where, {
        number: input.number,
        name: input.name ?? input.number,
        country: offer.country,
        type: offer.type,
        abilities: offer.abilities,
        source: 'bought',
        ownProviderId: null,
        status: 'active',
        releasedAt: null,
        monthlyPriceMicros: await keptPrice(deps, context.tenant.accountId, offer),
        emergencyAddress: emergency,
        routing: defaultRouting(userOf(context)),
        forwarding: null,
        recording: DEFAULT_RECORDING,
        campaignId: null,
        displayName: null,
        userIds: [],
        default: first,
        region: offer.region,
        bundleId: asked.bundleId,
        carrierRef: asked.ref,
        tollFree: null,
        lastRang: null,
        monthsFrom: nowIso(deps),
      }, deps);
      charge(context, `number-month:${made.id}:${monthOf(deps)}`, { item: monthItem(offer.type, offer.country, pricedBy(deps)), quantity: 1, serviceLocation: offer.country });
      event(context, 'phone.number.bought', { numberId: made.id, number: input.number, serviceLocation: { country: offer.country, region: offer.region }, subAccountId: place.subAccountId }, made.id);
      return answer(after, made, deps);
    },
  });

  async function loopsBack(db: ClientBase, where: Where, self: NumberObj, target: string): Promise<boolean> {
    if (target === self.data.number) return true;
    const other = await byKey<NumberData>(db, where, NUMBER, target);
    if (!other) return false;
    const sends = [other.data.forwarding?.to, other.data.routing.ring.kind === 'number' ? other.data.routing.ring.number : undefined, other.data.routing.unanswered.kind === 'number' ? other.data.routing.unanswered.number : undefined];
    return sends.includes(self.data.number);
  }

  const update = phoneTool({
    name: 'phone-numbers.update',
    title: 'Change a number',
    description:
      "A number's name, how its calls are routed (who rings, for how long, working hours and what happens outside them), its call forwarding and its recording; a WhatsApp account's too, for its WhatsApp calls. Forwarding that would loop back to one of our numbers is refused, and the recording notice stays on while recording or transcription is on.",
    input: z.object({
      id: Id,
      name: z.string().trim().min(1).optional(),
      routing: Routing.partial().optional(),
      forwarding: Forwarding.partial({ afterSeconds: true }).nullable().optional(),
      recording: RecordingSettings.partial().optional(),
    }),
    output: NumberRecordOut,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, name: 'Front desk' }, { id: EXAMPLE_ID, recording: { record: true } }, { id: EXAMPLE_ID, forwarding: { to: '+12025550188', when: 'unanswered', afterSeconds: 20 } }],
    handler: async (input, context) => {
      const { db, place, where } = here(context);
      const obj = await numberOf(db, where, input.id, true, true);
      const next: NumberData = { ...obj.data };
      if (input.name !== undefined) next.name = input.name;
      if (input.routing !== undefined) {
        const routing: NumberData['routing'] = { ...obj.data.routing, ...given(input.routing) };
        routing.ring = await checkTarget(db, place, where, routing.ring, 'routing.ring');
        routing.unanswered = await checkTarget(db, place, where, routing.unanswered, 'routing.unanswered');
        if (routing.outsideHours) routing.outsideHours = await checkTarget(db, place, where, routing.outsideHours, 'routing.outsideHours');
        for (const [path, target] of [['routing.ring', routing.ring], ['routing.unanswered', routing.unanswered], ['routing.outsideHours', routing.outsideHours]] as const) {
          if (target?.kind === 'number' && (await loopsBack(db, where, obj, target.number))) {
            throw invalid(`${path}.number`, `Sending calls to ${target.number} would loop back to ${obj.data.number}.`);
          }
        }
        next.routing = routing;
      }
      if (input.forwarding !== undefined) {
        if (input.forwarding === null) next.forwarding = null;
        else {
          const merged = { ...(obj.data.forwarding ?? { when: 'unanswered', afterSeconds: 20 }), ...input.forwarding };
          if (merged.to === undefined) throw invalid('forwarding.to', 'Say where calls forward to.');
          const to = await numberAt(db, placeOf(context.tenant), 'forwarding.to', merged.to);
          if (await loopsBack(db, where, obj, to)) throw invalid('forwarding.to', `Forwarding to ${to} would loop: it is one of our numbers that sends its calls back to ${obj.data.number}.`);
          next.forwarding = { to, when: merged.when ?? 'unanswered', afterSeconds: merged.afterSeconds ?? null };
        }
      }
      if (input.recording !== undefined) {
        const recording = { ...obj.data.recording, ...given(input.recording) };
        if ((recording.record || recording.transcribe) && !recording.notice) {
          throw invalid('recording.notice', 'The recording notice is required whenever recording or transcription is on, so it cannot be turned off.');
        }
        next.recording = recording;
      }
      if (same(next, obj.data)) {
        context.activity.keep();
        return answer(db, obj, deps);
      }
      return answer(db, await save(context, db, obj, next), deps);
    },
  });

  const release = phoneTool({
    name: 'phone-numbers.release',
    title: 'Release a number',
    description:
      'Stops a number\'s calls and texts at once and moves it to the trash for 30 days with its settings kept, so it can be restored; it leaves its A2P campaign, which a number restored is added to again. After 30 days it goes back to the carrier for good. A phone menu, pool or workflow that still uses it stops reaching it until it is restored.',
    input: z.object({ id: Id }),
    output: NumberRecordOut,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SETTINGS,
    includes: [DISCONNECT_NUMBER],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const obj = await numberOf(db, where, input.id, true);
      if (obj.data.status === 'released') return kept(context, await answer(db, obj, deps));
      if (obj.data.status !== 'active') throw invalid('id', `${obj.data.name} is ${obj.data.status}, so it cannot be released.`);
      await releaseAtCarrier(context, deps, [obj]);
      const after = here(context).db;
      const now = await numberOf(after, where, input.id, true);
      if (now.data.status === 'released') return kept(context, await answer(after, now, deps));
      const saved = await releaseNumber(context, after, now, deps);
      event(context, 'phone.number.released', { numberId: obj.id, number: obj.data.number, attentionResolved: feeOwedKey('number', obj.id) }, obj.id);
      return answer(after, saved, deps);
    },
  });

  const restore = phoneTool({
    name: 'phone-numbers.restore',
    title: 'Restore a released number',
    description: `Brings back a number released in the last ${RELEASE_DAYS} days (${RECOVER_DAYS} for one released for unpaid carrier fees, as long as the carrier keeps it), with its routing unchanged. The carrier sells it to us again, so a new month of it is held in the Wallet first and charged, and its months count from today; it comes back out of its A2P campaign, which it must be added to again, with its toll-free verification and business name on calls to submit again, and its emergency address, which the release took off it at the carrier, is filed again once it is saved again.`,
    input: z.object({ id: Id }),
    output: NumberRecordOut,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SETTINGS,
    includes: [CONNECT_NUMBER],
    spends: { estimate: (_input, price) => ({ ...money(pricedAt(pricedWith(deps, price), monthItem('local'), 1) ?? monthPrice('local')), description: 'A month of the number bought back' }) },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const obj = await numberOf(db, where, input.id, true);
      if (obj.data.status === 'active') return kept(context, await answer(db, obj, deps));
      if (obj.data.status !== 'released') throw invalid('id', `${obj.data.name} is not released.`);
      if (gone(obj.data, deps.now())) {
        throw invalid(
          'id',
          obj.data.releasedFor === 'unpaid'
            ? `${obj.data.name} was released for unpaid carrier fees more than ${RECOVER_DAYS} days ago, and the carrier keeps a released number only ${RECOVER_DAYS} days, so it can no longer be restored. Buy a new number instead.`
            : `${obj.data.name} was released more than ${RELEASE_DAYS} days ago, so it has gone back to the carrier.`,
        );
      }
      if (obj.data.source === 'bought') await withinNumberCap(db, 1);
      const item = monthItem(obj.data.type, obj.data.country, pricedBy(deps));
      const held = onOwnCarrier(obj.data) ? null : await context.reserve({ item, units: 1 });
      if (held?.status === 'refused') {
        throw new ToolError({ code: 'quota_exceeded', message: `${obj.data.name} is bought back from the carrier with a month charged at once, and ${held.message}` });
      }
      const ref = obj.data.carrierRef;
      const bundleRef = await bundleRefOf(db, where, obj.data.bundleId);
      if (!onOwnCarrier(obj.data) && !(await context.outside(() => deps.carrier.restore(ref, { bundleRef }), CARRIER_AGAIN))) throw invalid('id', 'The carrier no longer holds this number for us.');
      const after = here(context).db;
      const now = await numberOf(after, where, input.id, true);
      if (now.data.status === 'active') return kept(context, await answer(after, now, deps));
      await numberService(after, obj.id, true);
      const data: NumberData = { ...(onOwnCarrier(now.data) ? now.data : resetCarrierState(now.data)), status: 'active', releasedAt: null };
      delete data.releasedFor;
      const monthsFrom = nowIso(deps);
      const saved = await save(context, after, now, onOwnCarrier(now.data) ? data : { ...data, monthsFrom }, { taken: () => invalid('id', `${obj.data.number} has been bought again since it was released, so this release cannot be restored.`) });
      if (held) charge(context, boughtKey(obj.id, monthsFrom), { item, quantity: 1, reservationId: held.id, serviceLocation: obj.data.country });
      await connectChannel(context, saved);
      event(context, 'phone.number.restored', { numberId: obj.id, number: obj.data.number, attentionResolved: feeReleasedKey(obj.id) }, obj.id);
      return answer(after, saved, deps);
    },
  });

  const move = phoneTool({
    name: 'phone-numbers.move',
    title: 'Move a number to another Sub-account',
    description:
      "From the Account, as an agency moves numbers: moves a number to another Sub-account of the Account, when you reach both. It keeps its routing; its past conversations stay where they were. Its Channel account moves with it: the old Sub-account's is disconnected and one with the number's id connects in the new one. Its A2P campaign link, toll-free verification and business name on calls are removed and its emergency address is to be saved again, because the new Sub-account's carrier account files them for its own Sending business. The new Sub-account's carrier account is opened if it has none yet. A move to a Sub-account registered with the other carrier group is refused, and a number on a Sub-account's own carrier account stays there.",
    input: z.object({ id: Id, toSubAccountId: Id }),
    output: NumberRecordOut,
    scope: 'account',
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SETTINGS,
    includes: [CONNECT_NUMBER, DISCONNECT_NUMBER],
    calls: [CARRIER_OPEN],
    examples: [{ id: EXAMPLE_ID, toSubAccountId: EXAMPLE_ID }],
    handler: async (input, context) => {
      let db = dbOf(context);
      const accountId = context.tenant.accountId;
      const movable = async (): Promise<{ obj: NumberObj; from: string } | { kept: NumberObj }> => {
        const reached = await reachNumber<NumberData>(db, accountId, input.id);
        if (!reached || reached.deletedAt !== null || reached.subAccountId === null || isWhatsApp(reached.data)) throw notFound();
        const from = reached.subAccountId;
        const obj = await numberOf(db, { accountId, subAccountId: from }, input.id, true);
        if (input.toSubAccountId === from) return { kept: obj };
        if (onOwnCarrier(obj.data)) throw invalid('id', `${obj.data.name} is on its Sub-account's own carrier account, so it stays in that Sub-account.`);
        const reach = await db.query<{ ok: boolean }>('SELECT phone.reaches($1) AS ok', [input.toSubAccountId]);
        if (reach.rows[0]?.ok !== true) throw notFound();
        const groups = await db.query<{ from: string | null; to: string | null }>('SELECT phone.carrier_group($1) AS from, phone.carrier_group($2) AS to', [from, input.toSubAccountId]);
        const fromGroup = groups.rows[0]?.from ?? null;
        const toGroup = groups.rows[0]?.to ?? null;
        if (fromGroup !== null && toGroup !== null && fromGroup !== toGroup) {
          throw invalid('toSubAccountId', 'That Sub-account is registered with the other carrier group, and the carrier cannot move numbers between groups.');
        }
        return { obj, from };
      };
      const accountOf = async (subAccountId: string) =>
        (await db.query<{ account: string | null }>('SELECT phone.carrier_account($1, $2) AS account', [subAccountId, deps.carrier.provider])).rows[0]?.account ?? null;
      const first = await movable();
      if ('kept' in first) return kept(context, await answer(db, first.kept, deps));
      const transfer = transferOf(first.obj);
      const movedAt = nowIso(deps);
      const known = await accountOf(input.toSubAccountId);
      const ref = first.obj.data.carrierRef;
      const carried = await context.outside(async (tools) => {
        let account = known;
        if (account === null) {
          const opened = await tools.call(CARRIER_OPEN, { besideSubAccountId: first.from }, { subAccountId: input.toSubAccountId });
          if (!opened.ok) {
            if (opened.error.code !== 'forbidden' && opened.error.code !== 'not_found') throw new ToolError(opened.error);
            return {
              ok: false as const,
              reason: 'That Sub-account has no carrier account yet, so the carrier has nowhere to move the number. Buy its first number there, then move this one.',
              next: 'Someone who may change phone settings in that Sub-account can open its carrier account (phone.carrier-accounts.open) or buy its first number there; then move this one.',
            };
          }
          account = (opened.data as { account: string }).account;
        }
        const moved = await deps.carrier.move(ref, account);
        if (!moved.ok) return { ok: false as const, reason: `The carrier could not move the number: ${moved.reason}` };
        if (transfer !== null) await deps.db.withTenantClient({ accountId, subAccountId: input.toSubAccountId, principal: DUE_EVENTS, permissionVersion: 1 }, (tx) => planTransfer(context, tx, transfer, movedAt, first.obj.version));
        return moved;
      }, CARRIER_AGAIN);
      if (!carried.ok) throw new ToolError({ code: 'invalid_input', message: carried.reason, fields: [{ path: 'toSubAccountId', message: carried.reason }], ...('next' in carried ? { next: carried.next } : {}) });
      db = dbOf(context);
      const found = await movable();
      if ('kept' in found) return kept(context, await answer(db, found.kept, deps));
      const { obj, from } = found;
      const next: NumberData = { ...resetCarrierState(obj.data), userIds: [], default: false, ...(transfer !== null ? { monthsFrom: movedAt } : {}) };
      const version = await moveNumber(db, obj.id, input.toSubAccountId, next).catch((error: unknown) => {
        if ((error as { code?: unknown }).code === '23505') throw invalid('toSubAccountId', `That Sub-account already has ${obj.data.number}.`);
        throw error;
      });
      if (version === null) throw notFound();
      context.activity.change({
        recordKind: lineKind(NUMBER),
        recordId: obj.id,
        subAccountId: from,
        before: json({ subAccountId: from, key: obj.key, deletedAt: null, data: obj.data }),
        after: json({ subAccountId: input.toSubAccountId, key: obj.key, deletedAt: null, data: next }),
        versionBefore: obj.version,
        versionAfter: version,
      });
      const moved: NumberObj = { ...obj, subAccountId: input.toSubAccountId, data: next, version };
      const left = await context.tools.call(DISCONNECT_NUMBER, { id: obj.id }, { subAccountId: from });
      if (!left.ok && !missingTool(left) && left.error.code !== 'not_found') throw new ToolError(left.error);
      await connectChannel(context, moved, { subAccountId: input.toSubAccountId });
      event(context, 'phone.number.moved', { numberId: obj.id, number: obj.data.number, from, to: input.toSubAccountId }, obj.id);
      return answer(db, moved, deps);
    },
  });

  const openAccount = phoneTool({
    name: CARRIER_OPEN,
    title: "Open the Sub-account's carrier account",
    description:
      "Opens the Sub-account's account at the phone carrier, where its numbers live, when it has none yet; one it has already stands. besideSubAccountId names another Sub-account you reach whose carrier account's group it takes, so the carrier can move numbers between them. The carrier keeps an account once opened, so this cannot be undone.",
    input: z.object({ besideSubAccountId: Id.optional() }),
    output: z.object({ account: z.string() }),
    tables: ['phone.objects'],
    actionClass: 'irreversible',
    permission: SETTINGS,
    examples: [{}, { besideSubAccountId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const subAccountId = where.subAccountId;
      if (subAccountId === null) throw new Error('a carrier account belongs to a Sub-account');
      const known = await carrierAccountOf(db, where, deps);
      if (known !== null) return kept(context, { account: known });
      const beside =
        input.besideSubAccountId === undefined
          ? null
          : ((await db.query<{ account: string | null }>('SELECT phone.carrier_account($1, $2) AS account', [input.besideSubAccountId, deps.carrier.provider])).rows[0]?.account ?? null);
      const opened = await context.outside(() => deps.carrier.openAccount(subAccountId, beside === null ? {} : { beside }), CARRIER_AGAIN);
      const account = await keepCarrierAccount(context, here(context).db, where, deps, opened);
      if (!context.activity.recorded) context.activity.keep();
      return { account };
    },
  });

  const assign = phoneTool({
    name: 'phone-numbers.assign',
    title: 'Assign a number',
    description: "Who texts and calls from a number by default (each User must work in the Sub-account), and whether it is the Sub-account's default number.",
    input: z.object({ id: Id, userIds: z.array(Id).optional(), default: z.boolean().optional() }),
    output: NumberRecordOut,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SETTINGS,
    examples: [{ id: EXAMPLE_ID, default: true }, { id: EXAMPLE_ID, userIds: [] }],
    handler: async (input, context) => {
      const { db, place, where } = here(context);
      const obj = await numberOf(db, where, input.id, true, true);
      const next: NumberData = { ...obj.data };
      if (input.userIds !== undefined) {
        for (const [i, userId] of input.userIds.entries()) await requireStaff(db, place, userId, `userIds.${i}`);
        next.userIds = [...new Set(input.userIds)];
      }
      if (input.default !== undefined) next.default = input.default;
      if (same(next, obj.data)) {
        context.activity.keep();
        return answer(db, obj, deps);
      }
      if (input.default === true) {
        for (const other of await numbersOf(db, where)) {
          if (other.id !== obj.id && other.data.default) await save(context, db, await numberOf(db, where, other.id, true), { ...other.data, default: false });
        }
      }
      return answer(db, await save(context, db, obj, next), deps);
    },
  });

  const displayName = phoneTool({
    name: 'phone-numbers.display-name.set',
    title: 'Show a business name on calls',
    description: "Registers the Sending business's name, up to 15 characters, to show on outbound calls from a number where carriers support it. It shows as pending until the carrier confirms it.",
    input: z.object({ id: Id, name: z.string().trim().min(1).max(15, 'A business name on calls is at most 15 characters.') }),
    output: NumberRecordOut,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SETTINGS,
    examples: [{ id: EXAMPLE_ID, name: 'Acme Plumbing' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const obj = await numberOf(db, where, input.id, true);
      ourCarrierOnly(obj, 'its business name on calls');
      if (obj.data.displayName?.name === input.name && obj.data.displayName.status !== 'rejected') {
        context.activity.keep();
        return answer(db, obj, deps);
      }
      const review = await fromCarrierAccount(context, deps, (account) => deps.carrier.submit('display-name', obj.data.number, { name: input.name, number: obj.data.number }, { account, id: obj.id }));
      const status = review.status === 'approved' ? 'approved' : review.status === 'rejected' ? 'rejected' : 'pending';
      const after = here(context).db;
      const now = await numberOf(after, where, input.id, true);
      return answer(after, await save(context, after, now, { ...now.data, displayName: { name: input.name, status, ref: review.ref } }), deps);
    },
  });

  const emergency = phoneTool({
    name: 'phone-numbers.emergency-address.set',
    title: "Save a number's emergency address",
    description: 'The address emergency services receive when this number calls them, saved with the carrier, which validates it.',
    input: z.object({ id: Id, address: PostalAddress }),
    output: NumberRecordOut,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SETTINGS,
    examples: [{ id: EXAMPLE_ID, address: { lines: ['1 Main Street'], city: 'Washington', region: 'DC', postalCode: '20001', country: 'US' } }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const obj = await numberOf(db, where, input.id, true);
      ourCarrierOnly(obj, 'its emergency address');
      if (!obj.data.abilities.includes('voice')) throw invalid('id', `${obj.data.name} has no voice, so it needs no emergency address.`);
      if (obj.data.emergencyAddress?.status === 'approved' && same(obj.data.emergencyAddress.address, input.address)) {
        context.activity.keep();
        return answer(db, obj, deps);
      }
      const ref = obj.data.carrierRef;
      const saved = await context.outside(() => deps.carrier.emergencyAddress(ref, input.address), CARRIER_AGAIN);
      if (!saved.ok) throw invalid('address', saved.reason);
      const after = here(context).db;
      const now = await numberOf(after, where, input.id, true);
      return answer(after, await save(context, after, now, { ...now.data, emergencyAddress: { address: input.address, status: 'approved', rejectionReason: null } }), deps);
    },
  });

  const linkCampaign = phoneTool({
    name: 'phone-numbers.link-campaign',
    title: 'Add a number to an A2P campaign',
    description:
      "Puts a number in an approved A2P campaign of the Sending business, so it may text US numbers once the carriers registered it there. A number is in one campaign at a time. A sole proprietor's campaign takes one number (a2p-campaigns.get maxNumbers); any other as many as the carrier lets it hold, and the carrier's refusal says when it is full.",
    input: z.object({ id: Id, campaignId: Id }),
    output: NumberRecordOut,
    tables: ['phone.objects'],
    actionClass: 'compensatable',
    undo: { none: 'The carrier moved the number into the campaign: add it to the campaign it was in to move it back.' },
    permission: SETTINGS,
    examples: [{ id: EXAMPLE_ID, campaignId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const obj = await numberOf(db, where, input.id, true);
      const campaign = await load<CampaignStanding & { ref?: string | null; brandId: string; useCase: string }>(db, where, 'campaign', input.campaignId);
      if (!campaign) throw notFound();
      const status = campaignStatus(campaign.data);
      if (status !== 'approved') throw invalid('campaignId', status === 'suspended' ? 'The carriers suspended that campaign, so numbers cannot join it.' : 'That campaign is not approved yet, so numbers cannot join it.');
      if (!obj.data.abilities.includes('sms')) throw invalid('id', `${obj.data.name} cannot text, so it needs no campaign.`);
      if (obj.data.campaignId === campaign.id && !(obj.data.registration?.campaignId === campaign.id && obj.data.registration.status === 'failed')) {
        context.activity.keep();
        return answer(db, obj, deps);
      }
      const brand = await load<{ type: string }>(db, where, 'brand', campaign.data.brandId, { trash: true });
      const most = numbersAllowed(brand?.data.type ?? 'standard');
      const inIt = (await numbersOf(db, where)).filter((n) => n.data.campaignId === campaign.id && n.id !== obj.id).length;
      if (most !== null && inIt >= most) throw invalid('campaignId', most === 1 ? 'That campaign takes one number, and it has one: take that number out of it first, or register another campaign.' : `That campaign takes ${most} numbers, and it has ${inIt}.`);
      const join = deps.carrier.joinCampaign?.bind(deps.carrier);
      const campaignRef = campaign.data.ref ?? null;
      const numberRef = obj.data.carrierRef;
      let registered = true;
      if (join !== undefined && campaignRef !== null && !onOwnCarrier(obj.data)) {
        const joined = await context.outside(() => join(numberRef, campaignRef), CARRIER_AGAIN);
        if (!joined.ok) throw invalid('campaignId', `The carrier could not add ${obj.data.name} to the campaign. ${joined.reason}`);
        registered = joined.registered !== false;
      }
      const after = here(context).db;
      const now = await numberOf(after, where, input.id, true);
      const early = now.data.registration?.campaignId === campaign.id && now.data.registration.status === 'registered' ? now.data.registration : null;
      const registration = { campaignId: campaign.id, status: registered || early !== null ? ('registered' as const) : ('pending' as const), reason: null, ...(early?.at === undefined || early.at === null ? {} : { at: early.at }) };
      const saved = await save(context, after, now, { ...now.data, campaignId: campaign.id, registration });
      event(
        context,
        'phone.number.campaign-linked',
        { numberId: obj.id, campaignId: campaign.id, registered, attentionResolved: `number-not-in-campaign:phone-number:${obj.id}` },
        obj.id,
      );
      if (obj.data.registration?.campaignId === campaign.id && obj.data.registration.status === 'failed') event(context, 'phone.number.registration-retried', { numberId: obj.id, attentionResolved: `number-registration-failed:phone-number:${obj.id}` }, obj.id);
      return answer(after, saved, deps);
    },
  });

  const portOutPin = phoneTool({
    name: 'phone-numbers.port-out-pin',
    title: "Read a number's port-out PIN",
    description: 'The PIN another carrier asks for to port this number out. It lets the number leave, so an agent needs a person\'s approval.',
    input: z.object({ id: Id }),
    output: z.object({ id: Id, pin: z.string().min(4) }),
    tables: [],
    actionClass: 'read',
    bearer: { paths: ['pin'], right: 'manage-settings' },
    permission: SETTINGS,
    sensitive: { kind: 'keys-permissions-payments' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const obj = await numberOf(db, where, input.id);
      ourCarrierOnly(obj, 'its port-out PIN');
      const ref = obj.data.carrierRef;
      const pin = await context.outside(() => deps.carrier.portOutPin(ref), CARRIER_AGAIN);
      if (typeof pin !== 'string') throw invalid('id', pin.reason);
      return { id: obj.id, pin };
    },
  });

  return [listNumbers, places, search, buy, update, release, restore, move, openAccount, assign, displayName, emergency, linkCampaign, portOutPin];
}
