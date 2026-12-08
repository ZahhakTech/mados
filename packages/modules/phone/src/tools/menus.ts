// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { addPublicToken } from '@mados/db';
import { EXAMPLE_ID, PRINCIPALS, addOwnedFile, userInSubAccount } from '@mados/record-core';
import { kept, uuidv7, type AnyTool, type GuidePrice, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { SOURCE, type SourceData } from '../calls.ts';
import { askOf, CONFIGURATION, GREETING_AUDIO_TYPES, SETTINGS, charge, event, monthItem, monthOf, given, here, invalid, money, notFound, nowIso, keptPrice, phoneTool, pricedAt, pricedBy, pricedWith, releaseHeld, type Deps } from '../common.ts';
import { CONNECT_NUMBER, DEFAULT_RECORDING, DISCONNECT_NUMBER, NUMBER, addNumber, checkTarget, defaultRouting, numberOf, numbersOf, releaseAtCarrier, releaseNumber, type NumberData } from '../numbers.ts';
import { Id, Ivr, ListPage, Menu, Pool, Target, TrackingSource, type Menu as MenuShape, type Target as TargetShape } from '../schemas.ts';
import { CARRIER_AGAIN, byKey, insert, list, listWhere, load, newestPage, same, save, withinNumberCap, type Obj, type Where } from '../store.ts';
import { carrierAccountOf, keepCarrierAccount, type Opened } from './numbers.ts';
import type { OfferedNumber } from '../carrier.ts';
import { searchProblem } from '../places.ts';

const REPORTING_SETTINGS = { module: 'reporting', action: 'manage-settings' } as const;
const PHONE_VIEW = { module: 'phone', action: 'view' } as const;
const REPORTING_VIEW = { module: 'reporting', action: 'view' } as const;

export interface IvrData {
  numberId: string;
  name: string;
  draft: MenuShape;
  live: MenuShape | null;
  liveVersion: number | null;
  versions: { version: number; publishedAt: string; menu: MenuShape }[];
}

export async function menuRecording(deps: Deps, context: ToolContext, ivrId: string, audio: MenuShape['greeting']['audio']): Promise<string | null> {
  if (!audio || !deps.files || !deps.links || !GREETING_AUDIO_TYPES.includes(audio.contentType.toLowerCase())) return null;
  const { db, place } = here(context);
  const bytes = Buffer.from(audio.contentBase64, 'base64');
  if (!bytes.length) return null;
  const mp3 = ['audio/mpeg', 'audio/mp3'].includes(audio.contentType.toLowerCase());
  const name = `greeting-${createHash('sha256').update(bytes).digest('hex')}.${mp3 ? 'mp3' : 'wav'}`;
  const find = async () => (await db.query<{ id: string }>(
    `SELECT id FROM owned_files WHERE account_id=$1 AND sub_account_id=$2 AND owner_kind='phone-menu-greeting' AND owner_id=$3 AND name=$4 AND deleted_at IS NULL`,
    [place.accountId, place.subAccountId, ivrId, name],
  )).rows[0];
  let file = await find();
  if (!file) {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [[place.accountId, place.subAccountId, ivrId, name].join('/')]);
    file = await find() ?? await addOwnedFile(db, place, deps.files, { ownerKind: 'phone-menu-greeting', ownerId: ivrId, name,
      contentType: mp3 ? 'audio/mpeg' : 'audio/wav', content: bytes,
      createdBy: { kind: context.tenant.principal.kind, id: context.tenant.principal.id },
    });
  }
  return deps.links.publicUrl(place, file.id);
}

const DEFAULT_MENU: MenuShape = { greeting: {}, options: [], holdMusic: true, retries: 2, noInput: { kind: 'voicemail' }, hours: null, outsideHours: null };

const ivrOut = (ivr: Obj<IvrData>) => ({
  id: ivr.id,
  numberId: ivr.data.numberId,
  name: ivr.data.name,
  draft: ivr.data.draft,
  live: ivr.data.live,
  liveVersion: ivr.data.liveVersion,
  versions: ivr.data.versions.map((v) => ({ version: v.version, publishedAt: v.publishedAt })),
});

export interface PoolData {
  name: string;
  numberIds: string[];
  ring: TargetShape;
  areaCode: string | null;
  shown: Record<string, PoolShown>;
}

export interface PoolShown {
  at: string;
  source: string | null;
  page: string | null;
  visitor?: string | null;
  uncertain?: boolean;
}

export const POOL_TOKEN = 'phone.pool';
export const POOL_HOLD_MS = 30 * 60_000;

export async function poolSourceOf(db: ClientBase, where: Where, numberId: string): Promise<{ pool: Obj<PoolData>; source: { poolId: string; source: string | null; page: string | null; uncertain: boolean } } | null> {
  const pool = (await list<PoolData>(db, where, 'pool')).find((p) => p.data.numberIds.includes(numberId));
  if (!pool) return null;
  const shown = pool.data.shown[numberId];
  if (!shown) return { pool, source: { poolId: pool.id, source: null, page: null, uncertain: true } };
  return { pool, source: { poolId: pool.id, source: shown.source, page: shown.page, uncertain: shown.uncertain === true } };
}

export function menuTools(deps: Deps, options: { scriptOrigin: string }): AnyTool[] {
  async function checkMenu(db: ClientBase, place: { accountId: string; subAccountId: string }, where: Where, menu: MenuShape): Promise<MenuShape> {
    const audio = menu.greeting.audio;
    if (audio && (!GREETING_AUDIO_TYPES.includes(audio.contentType.toLowerCase()) || !Buffer.from(audio.contentBase64, 'base64').length)) {
      throw invalid('menu.greeting.audio', 'Give the menu a nonempty MP3 or WAV recording.');
    }
    const options: MenuShape['options'] = [];
    const keys = new Set<string>();
    for (const [i, option] of menu.options.entries()) {
      if (keys.has(option.key)) throw invalid(`menu.options.${i}.key`, `Option ${option.key} is set twice.`);
      keys.add(option.key);
      const target = option.target;
      if (target.kind === 'user') {
        const user = await userInSubAccount(db, place, target.userId);
        if (!user.ok) throw invalid(`menu.options.${i}`, `Option ${option.key} goes to ${user.name}, who no longer works in this Sub-account. Point it elsewhere before publishing.`);
      } else if (target.kind === 'users') {
        for (const userId of target.userIds) {
          const user = await userInSubAccount(db, place, userId);
          if (!user.ok) throw invalid(`menu.options.${i}`, `Option ${option.key} rings ${user.name}, who no longer works in this Sub-account. Point it elsewhere before publishing.`);
        }
      }
      try {
        options.push({ key: option.key, target: await checkTarget(db, place, where, target, `menu.options.${i}.target`) });
      } catch (error) {
        throw error instanceof Error && 'body' in error ? invalid(`menu.options.${i}`, `Option ${option.key}: ${(error as Error).message}`) : error;
      }
    }
    const noInput = await checkTarget(db, place, where, menu.noInput, 'menu.noInput');
    const outsideHours = menu.outsideHours ? await checkTarget(db, place, where, menu.outsideHours, 'menu.outsideHours') : null;
    return { ...menu, options, noInput, outsideHours };
  }

  async function ivrOf(db: ClientBase, where: Where, id: string): Promise<Obj<IvrData>> {
    const found = await load<IvrData>(db, where, 'ivr', id, { lock: true });
    if (!found) throw notFound();
    return found;
  }

  const ivrCreate = phoneTool({
    name: 'ivr.create',
    title: 'Draft a phone menu',
    description: "Drafts a phone menu for a number: a greeting (text read aloud or a recording), key presses that lead to Users, round-robin groups, voicemail, an outside number or another menu, hold music, retries and what happens on no input, and working hours. It answers the number's calls once published.",
    input: z.object({ numberId: Id, name: z.string().trim().min(1), menu: Menu.partial().optional() }),
    output: Ivr,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: CONFIGURATION,
    examples: [{ numberId: EXAMPLE_ID, name: 'Main menu', menu: { greeting: { text: 'Press 1 for sales.' }, options: [] } }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const number = await numberOf(db, where, input.numberId);
      if (!number.data.abilities.includes('voice')) throw invalid('numberId', `${number.data.name} has no voice, so it takes no calls.`);
      const made = await insert<IvrData>(context, db, where, 'ivr', { numberId: number.id, name: input.name, draft: { ...DEFAULT_MENU, ...given(input.menu ?? {}) }, live: null, liveVersion: null, versions: [] });
      return ivrOut(made);
    },
  });

  const ivrUpdate = phoneTool({
    name: 'ivr.update',
    title: 'Change a phone menu draft',
    description: 'Changes the draft of a phone menu. Calls keep following the live version until the draft is published.',
    input: z.object({ id: Id, menu: Menu.partial() }),
    output: Ivr,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, menu: { holdMusic: false } }, { id: EXAMPLE_ID, menu: { retries: 1 } }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const ivr = await ivrOf(db, where, input.id);
      const draft: MenuShape = { ...ivr.data.draft, ...given(input.menu) };
      if (same(draft, ivr.data.draft)) {
        context.activity.keep();
        return ivrOut(ivr);
      }
      return ivrOut(await save(context, db, ivr, { ...ivr.data, draft }));
    },
  });

  const ivrPublish = phoneTool({
    name: 'ivr.publish',
    title: 'Publish a phone menu',
    description: "Makes the draft the live menu as a new version; the number's calls follow it at once. An option whose target no longer exists, such as a User who has left, is refused by name, and the live version stays. A draft that is already live is kept as it is.",
    input: z.object({ id: Id }),
    output: Ivr,
    tables: ['phone.objects', 'owned_files'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, place, where } = here(context);
      const ivr = await ivrOf(db, where, input.id);
      const menu = await checkMenu(db, place, where, ivr.data.draft);
      if (ivr.data.live !== null && same(menu, ivr.data.live)) {
        context.activity.keep();
        return ivrOut(ivr);
      }
      await menuRecording(deps, context, ivr.id, menu.greeting.audio);
      const version = (ivr.data.versions.at(-1)?.version ?? 0) + 1;
      const saved = await save(context, db, ivr, { ...ivr.data, live: menu, liveVersion: version, versions: [...ivr.data.versions, { version, publishedAt: nowIso(deps), menu }] });
      event(context, 'phone.ivr.published', { ivrId: ivr.id, numberId: ivr.data.numberId, version }, ivr.id);
      return ivrOut(saved);
    },
  });

  const ivrRestore = phoneTool({
    name: 'ivr.versions.restore',
    title: 'Restore an earlier phone menu',
    description:
      "Makes an earlier published version live again, and the draft; calls follow it at once. It is checked as publishing checks a menu: an option whose target no longer exists, such as a User who has left, is refused by name, and the live version stays.",
    input: z.object({ id: Id, version: z.number().int().positive() }),
    output: Ivr,
    tables: ['phone.objects', 'owned_files'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, version: 1 }],
    handler: async (input, context) => {
      const { db, place, where } = here(context);
      const ivr = await ivrOf(db, where, input.id);
      const found = ivr.data.versions.find((v) => v.version === input.version);
      if (!found) throw invalid('version', `This menu has no version ${input.version}.`);
      if (ivr.data.liveVersion === input.version && same(ivr.data.draft, found.menu)) {
        context.activity.keep();
        return ivrOut(ivr);
      }
      const menu = await checkMenu(db, place, where, found.menu);
      await menuRecording(deps, context, ivr.id, menu.greeting.audio);
      return ivrOut(await save(context, db, ivr, { ...ivr.data, live: menu, liveVersion: found.version, draft: menu }));
    },
  });

  const ivrList = phoneTool({
    name: 'ivr.list',
    title: 'List phone menus',
    description: "The Sub-account's phone menus, newest first, or one number's (numberId): each with its draft, the live menu calls follow and its published versions. At most 100 a page.",
    input: z.object({ ...ListPage, numberId: Id.optional() }),
    output: z.object({ menus: z.array(Ivr), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: PHONE_VIEW,
    examples: [{}, { numberId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const page = await newestPage<IvrData>(db, where, 'ivr', input, input.numberId === undefined ? undefined : { field: 'numberId', value: input.numberId });
      return { menus: page.items.map(ivrOut), cursor: page.cursor };
    },
  });

  const poolOut = (pool: Obj<PoolData>) => ({
    id: pool.id,
    name: pool.data.name,
    numberIds: pool.data.numberIds,
    ring: pool.data.ring,
    script: `<script async src="${options.scriptOrigin}/phone/pools/${pool.id}.js" data-pool="${pool.id}"></script>`,
  });

  async function buyFor(context: Parameters<typeof here>[0], where: Where, poolName: string, count: number, areaCode: string | null): Promise<string[]> {
    const { db } = here(context);
    const subAccountId = where.subAccountId;
    if (subAccountId === null) throw new Error('a pool buys numbers for a Sub-account');
    await withinNumberCap(db, count);
    const known = await carrierAccountOf(db, where, deps);
    const held = new Set((await numbersOf(db, where)).map((n) => n.data.number));
    type Sold = { offer: OfferedNumber; ref: string }[];
    const asked: { opened: Opened | null; sold: Sold; refused: string | null } = await context.outside(async () => {
      const found = await deps.carrier.search({ country: 'US', ...(areaCode === null ? {} : { areaCode }), abilities: ['voice'], limit: count + held.size + 10 });
      if (!Array.isArray(found)) return { opened: null, sold: [], refused: `The carrier could not search for numbers${areaCode === null ? '' : ` in area code ${areaCode}`}: ${found.reason}` };
      const offered = found.filter((n) => !held.has(n.number));
      if (offered.length < count) return { opened: null, sold: [], refused: `The carrier offers only ${offered.length} numbers${areaCode === null ? '' : ` in area code ${areaCode}`} right now.` };
      const opened = known === null ? await deps.carrier.openAccount(subAccountId) : null;
      const account = known ?? (opened as Opened).account;
      const sold: Sold = [];
      let refused: string | null = null;
      for (const offer of offered) {
        if (sold.length === count) break;
        const bought = await deps.carrier.buy(offer.number, { account, bundleRef: null, ...askOf(context) });
        if (bought.ok) sold.push({ offer, ref: bought.ref });
        else refused = bought.reason;
      }
      if (sold.length < count) {
        for (const one of sold) await deps.carrier.release(one.ref);
        return { opened, sold: [], refused: `The carrier could sell only ${sold.length} of the ${count} numbers${areaCode === null ? '' : ` in area code ${areaCode}`} right now${refused === null ? '' : `: ${refused}`}.` };
      }
      return { opened, sold, refused: null };
    }, CARRIER_AGAIN);
    const after = here(context).db;
    if (asked.opened !== null) await keepCarrierAccount(context, after, where, deps, asked.opened);
    if (asked.refused !== null) throw invalid('size', asked.refused);
    await withinNumberCap(after, count);
    const ids: string[] = [];
    const months = new Map<string, number>();
    for (const { offer, ref } of asked.sold) {
      const data: NumberData = {
        number: offer.number,
        name: `${poolName} ${ids.length + 1}`,
        country: offer.country,
        type: offer.type,
        abilities: offer.abilities,
        source: 'bought',
        ownProviderId: null,
        status: 'active',
        releasedAt: null,
        monthlyPriceMicros: await keptPrice(deps, context.tenant.accountId, offer),
        emergencyAddress: null,
        routing: defaultRouting(null),
        forwarding: null,
        recording: DEFAULT_RECORDING,
        campaignId: null,
        displayName: null,
        userIds: [],
        default: false,
        region: offer.region,
        bundleId: null,
        carrierRef: ref,
        tollFree: null,
        lastRang: null,
        monthsFrom: nowIso(deps),
      };
      const made = await addNumber(context, after, where, data, deps);
      months.set(monthItem(offer.type, offer.country, pricedBy(deps)), (months.get(monthItem(offer.type, offer.country, pricedBy(deps))) ?? 0) + 1);
      event(context, 'phone.number.bought', { numberId: made.id, number: offer.number }, made.id);
      ids.push(made.id);
    }
    const charged = context.operationId ?? uuidv7();
    for (const [item, quantity] of months) charge(context, `pool-months:${charged}:${item}:${monthOf(deps)}`, { item, quantity });
    releaseHeld(context, `pool-months:${charged}:unbought`);
    return ids;
  }

  const poolPrice = (size: number, price: GuidePrice | undefined) => (size === 0 ? 0 : (pricedAt(pricedWith(deps, price), monthItem('local'), size) ?? size * 1_150_000));

  const poolCreate = phoneTool({
    name: 'number-pools.create',
    title: 'Create a number pool',
    description: "Buys a pool of numbers for call tracking. A small script on the Sub-account's pages shows each visitor a pool number by their source; a call to it is tied to that source and page. Each number's first month is charged to the Wallet.",
    input: z.object({ name: z.string().trim().min(1), size: z.number().int().min(1).max(50), areaCode: z.string().trim().optional(), ring: Target }),
    output: Pool,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SETTINGS,
    includes: [CONNECT_NUMBER],
    spends: {
      estimate: (input, price) => ({ ...money(poolPrice(input.size, price)), description: `The first month of ${input.size} pool numbers` }),
      reserve: (input) => ({ item: monthItem('local'), units: input.size }),
    },
    examples: [{ name: 'Ads pool', size: 2, ring: { kind: 'voicemail' } }],
    handler: async (input, context) => {
      const problem = input.areaCode === undefined ? null : searchProblem({ country: 'US', type: 'local', areaCode: input.areaCode });
      if (problem !== null) throw invalid(problem.field, problem.message);
      const { db, place, where } = here(context);
      const ring = await checkTarget(db, place, where, input.ring, 'ring');
      const numberIds = await buyFor(context, where, input.name, input.size, input.areaCode ?? null);
      const after = here(context).db;
      const made = await insert<PoolData>(context, after, where, 'pool', { name: input.name, numberIds, ring, areaCode: input.areaCode ?? null, shown: {} });
      await addPublicToken(after, { kind: POOL_TOKEN, value: made.id });
      return poolOut(made);
    },
  });

  const poolUpdate = phoneTool({
    name: 'number-pools.update',
    title: 'Change a number pool',
    description: 'Renames a pool, changes who its calls ring, or grows or shrinks it: added numbers are bought, removed ones are released to the trash.',
    input: z.object({ id: Id, name: z.string().optional(), size: z.number().int().min(1).max(50).optional(), ring: Target.optional() }),
    output: Pool,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SETTINGS,
    includes: [CONNECT_NUMBER, DISCONNECT_NUMBER],
    spends: {
      estimate: (input, price) => ({ ...money(poolPrice(input.size ?? 0, price)), description: 'The first month of any added pool numbers' }),
      reserve: (input) => (input.size === undefined ? null : { item: monthItem('local'), units: input.size }),
    },
    examples: [{ id: EXAMPLE_ID, name: 'Search pool' }, { id: EXAMPLE_ID, ring: { kind: 'voicemail' } }],
    handler: async (input, context) => {
      const { db, place, where } = here(context);
      const first = await load<PoolData>(db, where, 'pool', input.id, { lock: true });
      if (!first) throw notFound();
      const ring = input.ring === undefined ? undefined : await checkTarget(db, place, where, input.ring, 'ring');
      let added: string[] = [];
      let dropped: string[] = [];
      if (input.size !== undefined && input.size > first.data.numberIds.length) {
        added = await buyFor(context, where, input.name?.trim() || first.data.name, input.size - first.data.numberIds.length, first.data.areaCode);
      } else if (input.size !== undefined && input.size < first.data.numberIds.length) {
        dropped = first.data.numberIds.slice(input.size);
        const releasing = [];
        for (const id of dropped) {
          const number = await load<NumberData>(db, where, NUMBER, id);
          if (number && number.data.status === 'active') releasing.push(number);
        }
        await releaseAtCarrier(context, deps, releasing);
      }
      const after = here(context).db;
      const pool = await load<PoolData>(after, where, 'pool', input.id, { lock: true });
      if (!pool) throw notFound();
      const next: PoolData = { ...pool.data };
      if (input.name !== undefined && input.name.trim() !== '') next.name = input.name.trim();
      if (ring !== undefined) next.ring = ring;
      if (added.length > 0) next.numberIds = [...pool.data.numberIds, ...added];
      if (dropped.length > 0) {
        next.numberIds = pool.data.numberIds.filter((id) => !dropped.includes(id));
        for (const id of dropped) {
          const number = await load<NumberData>(after, where, NUMBER, id, { lock: true });
          if (number && number.data.status === 'active') await releaseNumber(context, after, number, deps);
        }
      }
      if (same(next, pool.data)) return kept(context, poolOut(pool));
      releaseHeld(context, `pool-months:${context.operationId ?? uuidv7()}:unbought`);
      return poolOut(await save(context, after, pool, next));
    },
  });

  const poolGet = phoneTool({
    name: 'number-pools.get',
    title: 'Read a number pool',
    description: 'A pool, its numbers, who its calls ring, and the script for the Sub-account\'s pages.',
    input: z.object({ id: Id }),
    output: Pool,
    tables: [],
    actionClass: 'read',
    permission: PHONE_VIEW,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const pool = await load<PoolData>(db, where, 'pool', input.id);
      if (!pool) throw notFound();
      return poolOut(pool);
    },
  });


  const PoolShowOut = z.object({ numberId: Id, number: z.string(), uncertain: z.boolean() });
  const poolShow = phoneTool({
    name: 'number-pools.show',
    title: 'Show a visitor a pool number',
    description:
      "What the pool's script on the Sub-account's pages calls for each visitor: picks the number to show them and records the source (an ad, a search, a link's utm_source) and the page it was shown for, so a call to it is tied to them. A visitor keeps their number for 30 minutes; another visitor meanwhile gets a number nobody holds. When every number is held, the least recently shown one is shown again and a call to it is marked uncertain.",
    input: z.object({
      poolId: Id,
      source: z.string().trim().max(500).optional(),
      page: z.string().trim().max(2_000).optional(),
      visitor: z.string().min(8).max(200).optional(),
    }),
    output: PoolShowOut,
    tables: ['phone.objects'],
    actionClass: 'irreversible',
    undo: { none: 'A number shown to a visitor cannot be unshown; the next visitor is shown another.' },
    permission: { module: 'phone', action: 'create' },
    principals: [...PRINCIPALS, 'visitor'],
    visitor: { token: (input) => ({ kind: POOL_TOKEN, value: input.poolId }) },
    examples: [{ poolId: EXAMPLE_ID, source: 'ads', page: 'https://example.com/pricing' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const pool = await load<PoolData>(db, where, 'pool', input.poolId, { lock: true });
      if (!pool) throw notFound();
      const live: Obj<NumberData>[] = [];
      for (const id of pool.data.numberIds) {
        const number = await load<NumberData>(db, where, NUMBER, id);
        if (number && number.data.status === 'active') live.push(number);
      }
      if (live.length === 0) throw invalid('poolId', 'This pool has no numbers in service.');
      const now = context.now();
      const visitor = input.visitor === undefined ? null : createHash('sha256').update(input.visitor, 'utf8').digest('hex');
      const shownAt = (id: string) => {
        const at = pool.data.shown[id]?.at;
        return at === undefined ? -Infinity : Date.parse(at);
      };
      const held = (id: string) => now - shownAt(id) < POOL_HOLD_MS;
      const byAge = [...live].sort((a, b) => shownAt(a.id) - shownAt(b.id));
      const theirs = visitor === null ? undefined : byAge.find((n) => held(n.id) && pool.data.shown[n.id]?.visitor === visitor);
      const free = byAge.find((n) => !held(n.id));
      const picked = theirs ?? free ?? byAge[0];
      if (!picked) throw invalid('poolId', 'This pool has no numbers in service.');
      const uncertain = theirs ? pool.data.shown[picked.id]?.uncertain === true : free === undefined;
      const entry: PoolShown = { at: new Date(now).toISOString(), source: input.source ?? null, page: input.page ?? null, visitor, uncertain };
      await save(context, db, pool, { ...pool.data, shown: { ...pool.data.shown, [picked.id]: entry } });
      return { numberId: picked.id, number: picked.data.number, uncertain };
    },
  });

  const sourceOut = (s: Obj<SourceData>) => ({ id: s.id, name: s.data.name, numberId: s.data.numberId, createdAt: s.createdAt });

  async function checkSourceNumber(db: ClientBase, where: Where, numberId: string, except: string | null): Promise<void> {
    await numberOf(db, where, numberId);
    const pools = await list<PoolData>(db, where, 'pool');
    if (pools.some((p) => p.data.numberIds.includes(numberId))) throw invalid('numberId', 'That number is in a number pool, which shows it to visitors by source; give the source a number of its own.');
    const serving = (await list<SourceData>(db, where, SOURCE)).find((s) => s.data.numberId === numberId && s.id !== except);
    if (serving) throw invalid('numberId', `That number already serves the source "${serving.data.name}".`);
  }

  const sourceAssign = phoneTool({
    name: 'call-tracking.sources.assign',
    title: 'Give a tracking source its own number',
    description: "Gives one of the Sub-account's numbers to a named call tracking source (a new one, or an existing one by name), so calls to it count under that source in Reporting.",
    input: z.object({ numberId: Id, source: z.string().trim().min(1) }),
    output: TrackingSource,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: REPORTING_SETTINGS,
    copy: CONFIGURATION,
    examples: [{ numberId: EXAMPLE_ID, source: 'Billboard' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const key = input.source.toLowerCase();
      const existing = await byKey<SourceData>(db, where, SOURCE, key, { lock: true });
      if (existing?.data.numberId === input.numberId) {
        context.activity.keep();
        return sourceOut(existing);
      }
      await checkSourceNumber(db, where, input.numberId, existing?.id ?? null);
      if (existing) return sourceOut(await save(context, db, existing, { ...existing.data, numberId: input.numberId }));
      return sourceOut(await insert<SourceData>(context, db, where, SOURCE, { name: input.source, numberId: input.numberId }, { key }));
    },
  });

  const sourceUpdate = phoneTool({
    name: 'call-tracking.sources.update',
    title: 'Change a tracking source',
    description: "Renames a source (its past calls stay under it) or changes or removes its number.",
    input: z.object({ id: Id, name: z.string().trim().min(1).optional(), numberId: Id.nullable().optional() }),
    output: TrackingSource,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: REPORTING_SETTINGS,
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, name: 'Radio' }, { id: EXAMPLE_ID, numberId: null }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const found = await load<SourceData>(db, where, SOURCE, input.id, { lock: true });
      if (!found) throw notFound();
      const next: SourceData = { ...found.data };
      if (input.name !== undefined) next.name = input.name;
      if (input.numberId !== undefined) {
        if (input.numberId !== null && input.numberId !== found.data.numberId) await checkSourceNumber(db, where, input.numberId, found.id);
        next.numberId = input.numberId;
      }
      if (same(next, found.data)) {
        context.activity.keep();
        return sourceOut(found);
      }
      return sourceOut(
        await save(context, db, found, next, { key: next.name.toLowerCase(), taken: () => invalid('name', `There is already a source named "${next.name}".`) }),
      );
    },
  });

  const sourceList = phoneTool({
    name: 'call-tracking.sources.list',
    title: 'List tracking sources',
    description: "The Sub-account's call tracking sources, newest first, each with the number that serves it (none once taken off). At most 100 a page.",
    input: z.object(ListPage),
    output: z.object({ sources: z.array(TrackingSource), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: REPORTING_VIEW,
    examples: [{}],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const page = await newestPage<SourceData>(db, where, SOURCE, input);
      return { sources: page.items.map(sourceOut), cursor: page.cursor };
    },
  });

  const ivrOptionsCheck = phoneTool({
    name: 'ivr.options.check',
    title: 'Check a phone menu option',
    description:
      "Says what is wrong with sending calls on to a phone menu option from these numbers' live menus, as they are set up now (a workflow's phone-menu step): an option a live menu does not have, since workflows cannot add options to a menu. Nothing changes.",
    input: z.object({ numberIds: z.array(Id).max(50), option: z.string().trim().min(1).max(10) }),
    output: z.object({ problems: z.array(z.object({ path: z.string(), message: z.string() })) }),
    tables: [],
    actionClass: 'read',
    permission: PHONE_VIEW,
    examples: [{ numberIds: [EXAMPLE_ID], option: '2' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const problems: { path: string; message: string }[] = [];
      for (const id of new Set(input.numberIds)) {
        const number = await load<NumberData>(db, where, NUMBER, id);
        if (!number) continue;
        const live = (await listWhere<IvrData>(db, where, 'ivr', 'numberId', id)).flatMap((ivr) => (ivr.data.live ? [ivr.data.live] : []));
        if (live.length > 0 && !live.some((menu) => menu.options.some((o) => o.key === input.option))) {
          problems.push({ path: 'option', message: `The phone menu on ${number.data.name} has no option ${input.option}; a workflow cannot add options to a menu, so add it to the menu or choose one it has.` });
        }
      }
      return { problems };
    },
  });

  const poolList = phoneTool({
    name: 'number-pools.list',
    title: 'List number pools',
    description: "The Sub-account's number pools, newest first, each with its numbers, who its calls ring and the script for its pages. At most 100 a page.",
    input: z.object(ListPage),
    output: z.object({ pools: z.array(Pool), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: PHONE_VIEW,
    examples: [{}],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const page = await newestPage<PoolData>(db, where, 'pool', input);
      return { pools: page.items.map(poolOut), cursor: page.cursor };
    },
  });

  return [ivrCreate, ivrUpdate, ivrPublish, ivrRestore, ivrList, ivrOptionsCheck, poolCreate, poolUpdate, poolGet, poolList, poolShow, sourceAssign, sourceUpdate, sourceList];
}
