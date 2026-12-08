// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DueEvent, takeDue } from '@mados/engine';
import { EXAMPLE_ID, Id, dbOf, kept, one, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { isTimeZone, offsetAt } from '@mados/shared/local-time';
import { uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { changeRow, insertRow, isoOrNull, loadRow, logChange, sameStored, text, type Row } from '../../objects.ts';
import { storedKeyword } from '../../ad-keywords.ts';
import type { AdDay, AdNetwork, NetworkAd, NetworkAdSet, NetworkCampaign } from '../../providers.ts';
import { answerOf, threw, type Thrown } from '../../outside.ts';
import { CAMPAIGN, MARKETING } from '../common.ts';
import { knownFormRefs, readLeadForms, takeLeads } from './leads.ts';
import { ATTRIBUTION, clicksToAsk, namesClicks, newContactsByDay, readFirstTouches, takeClicks } from './new-contacts.ts';
import { AD, AD_ACCOUNT, AD_SYNC_TOOL, adAccountHere, adAccountRevoked, adContentOf, adRow, connectedAdAccounts, connection, keepAdSync, statusOfDelivery, type AdNetworks } from './common.ts';
import { AD_CAMPAIGN, AD_SET, scheduleOntoAds } from './levels.ts';

const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "An ad account's own ads at its network." } as const;
export const SPEND_EVENT = 'ads.spend.synced';

const Result = z.object({ adAccountId: Id, added: z.number().int(), changed: z.number().int(), days: z.number().int(), status: z.enum(['synced', 'needs-reconnect', 'failed']), reason: z.string().nullable() });
type SyncResult = z.input<typeof Result>;

interface DayLevels {
  adSetId: string;
  adCampaignId: string;
  adCampaignName: string | null;
  adCampaignRef: string | null;
}

async function keepDays(context: ToolContext, db: ClientBase, place: Place, adId: string, account: Row, net: NetworkAd, levels: DayLevels | null): Promise<number> {
  const reported = new Map<string, AdDay>();
  for (const d of net.days) if (/^\d{4}-\d{2}-\d{2}$/.test(d.day)) reported.set(d.day, d);
  const counted = await newContactsByDay(db, place, adId, String(account['time_zone']));
  const before = await rows<{ day: string; spend_micros: string; impressions: string; clicks: string; results: string; leads: string; conversions: string; new_contacts: string }>(
    db,
    "SELECT to_char(day, 'YYYY-MM-DD') AS day, spend_micros, impressions, clicks, results, leads, conversions, new_contacts FROM ad_days WHERE sub_account_id = $1 AND account_id = $2 AND ad_id = $3",
    [place.subAccountId, place.accountId, adId],
  );
  const held = new Map(before.map((b) => [b.day, b]));
  const days = new Set([...reported.keys(), ...counted.keys(), ...before.filter((b) => Number(b.new_contacts) > 0).map((b) => b.day)]);
  const whole = (n: number) => Math.max(0, Math.round(Number.isFinite(n) ? n : 0));
  let changed = 0;
  for (const day of [...days].sort()) {
    const d = reported.get(day);
    const was = held.get(day);
    const next = {
      spendMicros: d ? whole(d.spendMicros) : Number(was?.spend_micros ?? 0),
      impressions: d ? whole(d.impressions) : Number(was?.impressions ?? 0),
      clicks: d ? whole(d.clicks) : Number(was?.clicks ?? 0),
      results: d ? whole(d.results) : Number(was?.results ?? 0),
      leads: d ? whole(d.leads ?? 0) : Number(was?.leads ?? 0),
      conversions: d ? whole(d.conversions ?? 0) : Number(was?.conversions ?? 0),
      newContacts: counted.get(day) ?? 0,
    };
    const same =
      was !== undefined &&
      Number(was.spend_micros) === next.spendMicros &&
      Number(was.impressions) === next.impressions &&
      Number(was.clicks) === next.clicks &&
      Number(was.results) === next.results &&
      Number(was.leads) === next.leads &&
      Number(was.conversions) === next.conversions &&
      Number(was.new_contacts) === next.newContacts;
    if (same) continue;
    await db.query(
      `INSERT INTO ad_days (sub_account_id, account_id, ad_id, day, spend_micros, impressions, clicks, results, leads, conversions, new_contacts) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (sub_account_id, account_id, ad_id, day) DO UPDATE SET spend_micros = EXCLUDED.spend_micros, impressions = EXCLUDED.impressions, clicks = EXCLUDED.clicks, results = EXCLUDED.results, leads = EXCLUDED.leads, conversions = EXCLUDED.conversions, new_contacts = EXCLUDED.new_contacts`,
      [place.subAccountId, place.accountId, adId, day, next.spendMicros, next.impressions, next.clicks, next.results, next.leads, next.conversions, next.newContacts],
    );
    context.activity.event({
      type: SPEND_EVENT,
      schemaVersion: 1,
      data: {
        adId,
        day,
        amountMicros: next.spendMicros,
        currency: String(account['currency']),
        adAccountId: account.id,
        network: String(account['network']),
        campaignId: adId,
        adSetId: levels?.adSetId ?? null,
        adCampaignId: levels?.adCampaignId ?? null,
        adCampaignName: levels?.adCampaignName ?? null,
        adCampaignRef: levels?.adCampaignRef ?? null,
        impressions: next.impressions,
        clicks: next.clicks,
        results: next.results,
        leads: next.leads,
        conversions: next.conversions,
        newContacts: next.newContacts,
      },
    });
    changed++;
  }
  return changed;
}

async function totals(db: ClientBase, place: Place, adId: string): Promise<Record<string, number>> {
  const t = await one<{ s: string | null; i: string | null; c: string | null; r: string | null; l: string | null; v: string | null }>(
    db,
    'SELECT sum(spend_micros)::text AS s, sum(impressions)::text AS i, sum(clicks)::text AS c, sum(results)::text AS r, sum(leads)::text AS l, sum(conversions)::text AS v FROM ad_days WHERE sub_account_id = $1 AND account_id = $2 AND ad_id = $3',
    [place.subAccountId, place.accountId, adId],
  );
  return { spendMicros: Number(t?.s ?? 0), impressions: Number(t?.i ?? 0), clicks: Number(t?.c ?? 0), results: Number(t?.r ?? 0), leads: Number(t?.l ?? 0), conversions: Number(t?.v ?? 0) };
}

export type AdRead = Awaited<ReturnType<AdNetwork['ads']>> | Thrown;

export interface AdAsk {
  accountId: string;
  network: AdNetwork;
  token: string;
  ref: string;
  clickIds: readonly string[];
  formsSyncedAt?: string;
  subscribePages?: boolean;
  since?: string;
}

export interface AccountRead {
  ads: AdRead;
  clicks: Readonly<Record<string, string>>;
}

/** @outside */
export async function readAdAccount(a: AdAsk): Promise<AccountRead> {
  const ads = await answerOf(() => a.network.ads(a.token, a.ref, a.since, a.formsSyncedAt));
  if (ads.ok && a.subscribePages) await a.network.subscribeLeadPages?.(a.token);
  if (!ads.ok || a.clickIds.length === 0) return { ads, clicks: {} };
  const named = await answerOf(async () => (await a.network.clicks?.(a.token, a.ref, a.clickIds)) ?? { ok: true as const, ads: {} });
  return { ads, clicks: named.ok ? named.ads : {} };
}

/** @outside */
export async function readAdAccounts(asks: readonly AdAsk[]): Promise<Map<string, AccountRead>> {
  const out = new Map<string, AccountRead>();
  for (const a of asks) out.set(a.accountId, await readAdAccount(a));
  return out;
}

async function askFor(context: ToolContext, db: ClientBase, place: Place, networks: AdNetworks, account: Row, hourly: HourlyRead = { clicks: true }): Promise<AdAsk> {
  const link = await connection(context, db, networks, account);
  return { accountId: account.id, ...link, subscribePages: true, clickIds: hourly.clicks ? await clicksToAsk(db, place, link.network, context.now()) : [], ...(hourly.since === undefined ? {} : { since: hourly.since }) };
}

const WHOLE_EVERY_MS = 4 * 3_600_000;
const REVIEW_WATCHED_MS = 2 * 86_400_000;

interface HourlyRead {
  since?: string;
  clicks: boolean;
}

function newSpan(account: Row, previous: string | null, now: number): boolean {
  if (previous === null) return true;
  const zone = isTimeZone(String(account['time_zone'])) ? String(account['time_zone']) : 'UTC';
  const span = (at: number) => Math.floor((at + offsetAt(at, zone)) / WHOLE_EVERY_MS);
  return span(Date.parse(previous)) !== span(now);
}

async function hourlyRead(db: ClientBase, place: Place, account: Row, nowMs: number): Promise<HourlyRead> {
  const timed = newSpan(account, isoOrNull(account['synced_at']), nowMs);
  const last = isoOrNull(account['levels_read_at']);
  if (timed || last === null) return { clicks: timed };
  const reviewing = await one<{ id: string }>(
    db,
    "SELECT id FROM ads WHERE sub_account_id = $1 AND account_id = $2 AND ad_account_id = $3 AND delivery = 'in-review' AND synced ->> 'updatedAt' > $4 LIMIT 1",
    [place.subAccountId, place.accountId, account.id, new Date(nowMs - REVIEW_WATCHED_MS).toISOString()],
  );
  return reviewing === undefined ? { since: last, clicks: false } : { clicks: false };
}

async function levelRow(db: ClientBase, place: Place, kind: typeof AD_CAMPAIGN, adAccountId: string, net: NetworkCampaign | NetworkAdSet): Promise<Row | undefined> {
  const byRef = await one<Row>(db, `SELECT * FROM ${kind.table} WHERE sub_account_id = $1 AND account_id = $2 AND ad_account_id = $3 AND external_ref = $4 FOR UPDATE`, [place.subAccountId, place.accountId, adAccountId, net.ref]);
  if (byRef || net.key === null || !Id.safeParse(net.key).success) return byRef;
  return one<Row>(db, `SELECT * FROM ${kind.table} WHERE sub_account_id = $1 AND account_id = $2 AND ad_account_id = $3 AND id = $4 AND external_ref IS NULL FOR UPDATE`, [place.subAccountId, place.accountId, adAccountId, net.key]);
}

async function keepSynced(db: ClientBase, place: Place, table: string, id: string, synced: Record<string, unknown>, conflicts: readonly unknown[] | null, nowIso: string): Promise<void> {
  await db.query(`UPDATE ${table} SET synced = $4::jsonb, changed_here = '{}'::jsonb, conflict = coalesce($5::jsonb, conflict), synced_at = $6 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [
    place.subAccountId,
    place.accountId,
    id,
    JSON.stringify(synced),
    conflicts !== null && conflicts.length > 0 ? JSON.stringify(conflicts) : null,
    nowIso,
  ]);
}

async function takeLevel(context: ToolContext, db: ClientBase, place: Place, kind: typeof AD_CAMPAIGN, row: Row, updatedAt: string, fields: Record<string, unknown>, values: Record<string, unknown>, nowIso: string): Promise<boolean> {
  const here = (row['changed_here'] ?? {}) as Record<string, { value: unknown; at: string } | undefined>;
  const conflicts: { field: string; network: unknown; here: unknown; at: string }[] = [];
  for (const [field, value] of Object.entries(fields)) {
    const mine = here[field];
    if (mine !== undefined && !sameStored(mine.value, value) && Date.parse(updatedAt) > Date.parse(mine.at)) conflicts.push({ field, network: value, here: mine.value, at: nowIso });
  }
  const { changed } = await changeRow(context, db, place, kind, row, values, { observed: true });
  await keepSynced(db, place, kind.table, row.id, { ...fields, status: values['delivery'], updatedAt }, conflicts, nowIso);
  return changed || conflicts.length > 0;
}

export async function syncAdAccount(context: ToolContext, db: ClientBase, place: Place, networks: AdNetworks, account: Row, read: AdRead, clicks: Readonly<Record<string, string>>, asked: Row): Promise<SyncResult> {
  const base = { adAccountId: account.id, added: 0, changed: 0, days: 0 };
  if (account['status'] !== 'connected') return { ...base, status: 'needs-reconnect', reason: text(account['status_reason']) || 'It needs to reconnect.' };
  const network = networks.get(String(account['network']));
  if (!read.ok) {
    if (read.revoked) {
      adAccountRevoked(context, place, networks, asked, read.reason);
      return { ...base, status: 'needs-reconnect', reason: read.reason };
    }
    return { ...base, status: 'failed', reason: read.reason };
  }
  if (!network) return { ...base, status: 'failed', reason: `${String(account['network'])} is not set up here any more.` };
  const nowIso = new Date(context.now()).toISOString();
  if (read.unchanged === true) {
    await db.query('UPDATE ad_accounts SET synced_at = $4 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, account.id, nowIso]);
    return { ...base, status: 'synced', reason: null };
  }
  let added = 0;
  let changedAds = 0;
  let days = 0;
  const capture = account['sync_campaigns'] !== false;
  const campaignIds = new Map<string, string>();
  for (const net of read.campaigns) {
    const row = await levelRow(db, place, AD_CAMPAIGN, account.id, net);
    const exclusions = net.negativeKeywords === undefined ? {} : { negative_keywords: net.negativeKeywords };
    const bidding = net.bidding === undefined ? {} : { bidding: net.bidding };
    const fields = { ...bidding, name: net.name, budget: net.budget };
    if (!row && !capture) continue;
    if (!row) {
      const made = await insertRow(db, place, AD_CAMPAIGN, {
        id: uuidv7(),
        ad_account_id: account.id,
        ...exclusions, ...bidding,
        name: net.name || 'Ad campaign',
        objective: net.objective,
        budget: net.budget === null ? null : { kind: net.budget.kind, amountMicros: net.budget.amountMicros },
        budget_at: net.budget === null ? 'ad-set' : 'campaign',
        external_ref: net.ref,
        delivery: net.status,
        delivery_reason: net.reason,
        outside: true,
        created_by: `network:${network.name}`,
      });
      logChange(context, AD_CAMPAIGN, null, made);
      await keepSynced(db, place, AD_CAMPAIGN.table, made.id, { ...fields, status: net.status, updatedAt: net.updatedAt }, null, nowIso);
      campaignIds.set(net.ref, made.id);
      continue;
    }
    campaignIds.set(net.ref, row.id);
    const values = {
      ...exclusions, ...bidding,
      name: net.name || text(row['name']),
      budget: net.budget === null ? null : { kind: net.budget.kind, amountMicros: net.budget.amountMicros },
      budget_at: net.budget === null ? 'ad-set' : 'campaign',
      objective: net.objective || text(row['objective']),
      delivery: net.status,
      delivery_reason: net.reason,
      external_ref: net.ref,
    };
    if (await takeLevel(context, db, place, AD_CAMPAIGN, row, net.updatedAt, fields, values, nowIso)) changedAds++;
  }
  const setIds = new Map<string, string>();
  for (const net of read.adSets) {
    const campaignId = campaignIds.get(net.campaignRef);
    if (campaignId === undefined) continue;
    const row = await levelRow(db, place, AD_SET, account.id, net);
    const bid = net.cpcBidMicros === undefined ? {} : { cpc_bid_micros: net.cpcBidMicros === null ? null : String(net.cpcBidMicros) };
    const keywords = net.keywords === undefined ? {} : { targeting: { ...(row?.['targeting'] as Record<string, unknown> | undefined), keywords: net.keywords.map(storedKeyword) } };
    const own = net.budget === undefined || net.budget === null ? null : { kind: net.budget.kind, amountMicros: net.budget.amountMicros };
    const fields = { ...(net.cpcBidMicros === undefined ? {} : { cpcBidMicros: net.cpcBidMicros }), name: net.name, endsAt: net.endsAt, ...(net.budget === undefined ? {} : { budget: net.budget }) };
    if (!row && !capture) continue;
    if (!row) {
      const made = await insertRow(db, place, AD_SET, {
        ...keywords, ...bid,
        budget: own,
        id: uuidv7(),
        ad_campaign_id: campaignId,
        ad_account_id: account.id,
        name: net.name || 'Ad set',
        starts_at: net.startsAt,
        ends_at: net.endsAt,
        external_ref: net.ref,
        delivery: net.status,
        delivery_reason: net.reason,
        outside: true,
        created_by: `network:${network.name}`,
      });
      logChange(context, AD_SET, null, made);
      await keepSynced(db, place, AD_SET.table, made.id, { ...fields, status: net.status, updatedAt: net.updatedAt }, null, nowIso);
      setIds.set(net.ref, made.id);
      continue;
    }
    setIds.set(net.ref, row.id);
    const values = { ...keywords, ...bid, name: net.name || text(row['name']), starts_at: net.startsAt, ends_at: net.endsAt, delivery: net.status, delivery_reason: net.reason, external_ref: net.ref, ...(net.budget === undefined ? {} : { budget: own }) };
    if (await takeLevel(context, db, place, AD_SET, row, net.updatedAt, fields, values, nowIso)) {
      changedAds++;
      const now = await loadRow(db, place, AD_SET, row.id);
      if (now) await scheduleOntoAds(context, db, place, now, true);
    }
  }
  const dayWork: { id: string; net: NetworkAd; levels: DayLevels | null }[] = [];
  const levelsOf = (setId: string | null): DayLevels | null => {
    if (setId === null) return null;
    const set = read.adSets.find((x) => setIds.get(x.ref) === setId);
    const campaignId = set ? campaignIds.get(set.campaignRef) : undefined;
    const campaign = set ? read.campaigns.find((c) => c.ref === set.campaignRef) : undefined;
    return campaignId === undefined ? null : { adSetId: setId, adCampaignId: campaignId, adCampaignName: campaign?.name || null, adCampaignRef: campaign?.ref || null };
  };
  for (const net of read.ads) {
    const ad = await one<Row>(db, 'SELECT * FROM ads WHERE sub_account_id = $1 AND account_id = $2 AND ad_account_id = $3 AND external_ref = $4 FOR UPDATE', [place.subAccountId, place.accountId, account.id, net.ref]);
    const budget = { kind: net.budget.kind, amountMicros: net.budget.amountMicros };
    if (!ad && net.key !== null && Id.safeParse(net.key).success && (await adRow(db, place, net.key)) !== undefined) continue;
    const setId = setIds.get(net.adSetRef) ?? null;
    if (!ad && !capture) continue;
    if (!ad) {
      const id = uuidv7();
      const campaign = await insertRow(db, place, CAMPAIGN, {
        id,
        type: 'ad',
        name: net.name,
        status: statusOfDelivery(net.status),
        scheduled_at: net.startsAt,
        ends_at: net.endsAt,
        content: setId === null ? { adAccountId: account.id, objective: net.objective, pageRef: null, budget, audienceId: null, creatives: {}, leadForm: net.leadForm ?? null } : { adAccountId: account.id, creatives: {}, leadForm: net.leadForm ?? null },
        outside: true,
        external_id: net.ref,
        published_at: net.startsAt,
        created_by: `network:${network.name}`,
      });
      logChange(context, CAMPAIGN, null, campaign);
      const row = await insertRow(db, place, AD, { id, ad_account_id: account.id, ad_set_id: setId, external_ref: net.ref, delivery: net.status, delivery_reason: net.reason, lead_form_ref: net.leadFormRef });
      logChange(context, AD, null, row);
      dayWork.push({ id, net, levels: levelsOf(setId) });
      await keepSynced(db, place, 'ads', id, { name: net.name, status: net.status, updatedAt: net.updatedAt }, null, nowIso);
      context.activity.event({ type: 'marketing.ad.captured', schemaVersion: 1, data: { campaignId: id, adAccountId: account.id, adSetId: setId } });
      added++;
      continue;
    }
    const campaign = await loadRow(db, place, CAMPAIGN, ad.id, true);
    if (!campaign) continue;
    const alone = typeof ad['ad_set_id'] !== 'string';
    const here = (ad['changed_here'] ?? {}) as Record<string, { value: unknown; at: string } | undefined>;
    const conflicts: { field: string; network: unknown; here: unknown; at: string }[] = [];
    const differs = (field: string, value: unknown) => {
      const mine = here[field];
      if (mine !== undefined && !sameStored(mine.value, value) && Date.parse(net.updatedAt) > Date.parse(mine.at)) conflicts.push({ field, network: value, here: mine.value, at: nowIso });
    };
    differs('name', net.name);
    const values: Record<string, unknown> = { name: net.name, status: statusOfDelivery(net.status) };
    if (alone) {
      differs('budget', net.budget);
      differs('endsAt', net.endsAt);
      values['ends_at'] = net.endsAt;
      const content = adContentOf(campaign);
      if (!sameStored(content.budget, budget)) {
        values['content'] = { ...(campaign['content'] as object), budget };
        values['content_version'] = Number(campaign['content_version']) + 1;
      }
    }
    if (net.leadForm !== undefined && (adContentOf(campaign).leadFormRef || !sameStored(adContentOf(campaign).leadForm, net.leadForm))) {
      values['content'] = { ...((values['content'] ?? campaign['content']) as object), leadForm: net.leadForm, leadFormRef: null };
      values['content_version'] = Number(campaign['content_version']) + 1;
    }
    const c = await changeRow(context, db, place, CAMPAIGN, campaign, values, { observed: true });
    const a = await changeRow(context, db, place, AD, ad, { delivery: net.status, delivery_reason: net.reason, lead_form_ref: net.leadForm !== undefined ? net.leadFormRef : net.leadFormRef ?? ad['lead_form_ref'] ?? null });
    const levels = alone ? null : levelsOf(String(ad['ad_set_id']));
    dayWork.push({ id: ad.id, net, levels });
    await keepSynced(db, place, 'ads', ad.id, { name: net.name, budget: net.budget, endsAt: net.endsAt, status: net.status, updatedAt: net.updatedAt }, conflicts, nowIso);
    if (c.changed || a.changed || conflicts.length > 0) changedAds++;
    if (a.changed && net.status !== ad['delivery']) context.activity.event({ type: 'marketing.ad.delivery-changed', schemaVersion: 1, data: { campaignId: ad.id, delivery: net.status, reason: net.reason } });
  }
  await takeClicks(context, db, place, account, clicks);
  for (const w of dayWork) {
    days += await keepDays(context, db, place, w.id, account, w.net, w.levels);
    await db.query('UPDATE ads SET figures = $4::jsonb WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, w.id, JSON.stringify(await totals(db, place, w.id))]);
  }
  await db.query('UPDATE ad_accounts SET synced_at = $4, levels_read_at = $4, has_local_services = coalesce($5, has_local_services) WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, account.id, nowIso, read.hasLocalServices ?? null]);
  return { ...base, added, changed: changedAds, days, status: 'synced', reason: null };
}

export function adSyncTools(networks: AdNetworks): AnyTool[] {
  const syncNow = recordTool({
    name: 'ads.sync',
    title: 'Sync ads with their network now',
    description:
      "Reads an ad account's ads (or every connected one's) and their figures from the network now, as the hourly sync does: ads made in the network's own ad manager appear here and on the calendar, the network's settings and state are taken, and each day's spend, impressions, clicks and results reach Metrics, with the new Contacts each ad brought in that day (its lead form's, and those its clicks brought to a form where its network says which ad a click came from). A connection the network took back goes to Needs attention and nothing changes.",
    input: z.object({ adAccountId: Id.optional() }),
    output: z.object({ results: z.array(Result) }),
    tables: ['campaigns', 'ads', 'ad_days', 'ad_accounts', 'ad_click_contacts'],
    actionClass: 'irreversible',
    undo: { none: "What the network holds stands; change it with ads.update or at the network." },
    permission: { module: MARKETING, action: 'view' },
    includes: [ATTRIBUTION],
    copy: COPY,
    examples: [{}, { adAccountId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const named = input.adAccountId !== undefined;
      const first = dbOf(context);
      const accounts = input.adAccountId === undefined ? await connectedAdAccounts(context, first, place, networks) : [await adAccountHere(context, first, place, networks, input.adAccountId)];
      if (accounts.some((a) => a['status'] === 'connected' && namesClicks(networks.get(String(a['network']))))) await readFirstTouches(context, first, place);
      const asks: AdAsk[] = [];
      const results = new Map<string, SyncResult>();
      for (const account of accounts) {
        if (account['status'] !== 'connected') continue;
        try {
          asks.push(await askFor(context, first, place, networks, account));
        } catch (error) {
          if (named) throw error;
          results.set(account.id, { adAccountId: account.id, added: 0, changed: 0, days: 0, status: 'failed', reason: error instanceof Error ? error.message : String(error) });
        }
      }
      const reads = asks.length === 0 ? new Map<string, AccountRead>() : await context.outside(() => readAdAccounts(asks), { again: 'reads' });
      const db = dbOf(context);
      for (const account of accounts) {
        if (results.has(account.id)) continue;
        const now = await loadRow(db, place, AD_ACCOUNT, account.id, true);
        const read = reads.get(account.id);
        if (named && read !== undefined && threw(read.ads)) throw read.ads.thrown;
        if (!now) continue;
        results.set(account.id, await syncAdAccount(context, db, place, networks, now, read?.ads ?? { ok: false, reason: 'It needs to reconnect.' }, read?.clicks ?? {}, account));
      }
      const out = { results: accounts.flatMap((a) => results.get(a.id) ?? []) };
      return context.activity.recorded ? out : kept(context, out);
    },
  });

  const due = recordTool({
    name: AD_SYNC_TOOL,
    title: "Read an ad account's ads again",
    description: "For the platform's timers only: every hour a connected ad account's ads and figures are read from the network (as ads.sync does).",
    input: DueEvent,
    output: Result.extend({ adAccountId: Id.nullable() }),
    tables: ['campaigns', 'ads', 'ad_days', 'ad_accounts', 'ad_click_contacts', 'ad_lead_forms', 'ad_leads'],
    actionClass: 'irreversible',
    undo: { none: 'What the network holds stands.' },
    principals: ['system'],
    platformCalls: [ATTRIBUTION, 'contacts.upsert', 'consent.record'],
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{ eventId: EXAMPLE_ID, type: 'ad-accounts.sync-due', recordKind: null, recordId: null, data: { adAccountId: EXAMPLE_ID }, activityId: null, occurredAt: '2027-01-18T10:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const none = { adAccountId: null, added: 0, changed: 0, days: 0, status: 'synced' as const, reason: null };
      if (!(await takeDue(db, input.eventId))) return kept(context, none);
      const id = typeof input.data['adAccountId'] === 'string' && Id.safeParse(input.data['adAccountId']).success ? input.data['adAccountId'] : null;
      if (id === null) return kept(context, none);
      const account = await loadRow(db, place, AD_ACCOUNT, id);
      if (!account || account['status'] !== 'connected') return kept(context, { ...none, adAccountId: id });
      await keepAdSync(db, context, id);
      if (namesClicks(networks.get(String(account['network'])))) await readFirstTouches(context, db, place);
      const hourly = await hourlyRead(db, place, account, context.now());
      const formsSyncedAt = account['has_local_services'] === null ? null : isoOrNull(account['levels_read_at']);
      const formsReadAt = isoOrNull(account['forms_read_at']);
      const timedForms = hourly.clicks && newSpan(account, formsReadAt, context.now());
      const ask = await askFor(context, db, place, networks, account, hourly).then(
        (c): AdAsk => c,
        (error: unknown): Thrown => ({ ok: false, reason: error instanceof Error ? error.message : String(error), thrown: error }),
      );
      const knownForms = 'ok' in ask || (ask.network.accountFormLeads && !timedForms) ? [] : await knownFormRefs(db, place, account);
      const read = 'ok' in ask ? { ads: ask, clicks: {}, leads: [] } : await context.outside(async () => {
        const ads = await readAdAccount({ ...ask, ...(formsSyncedAt ? { formsSyncedAt } : {}) });
        const google = typeof ask.network.accountFormLeads === 'function';
        if (!ads.ads.ok && (google || ads.ads.revoked)) return { ...ads, leads: [] };
        const forms = new Set(knownForms);
        if (ads.ads.ok && (google ? timedForms : account['sync_campaigns'] !== false)) {
          for (const ad of ads.ads.ads) if (ad.leadFormRef) forms.add(ad.leadFormRef);
        }
        const localServices = ads.ads.ok && (ads.ads.hasLocalServices ?? account['has_local_services'] === true);
        const leads = await readLeadForms({ network: ask.network, token: ask.token, ref: ask.ref, forms: [...forms], localServices, ...(formsReadAt ? { since: formsReadAt } : {}) });
        return { ...ads, leads };
      }, { again: 'reads' });
      const after = dbOf(context);
      const now = await loadRow(after, place, AD_ACCOUNT, id, true);
      if (!now) return kept(context, { ...none, adAccountId: id });
      const result = await syncAdAccount(context, after, place, networks, now, read.ads, read.clicks, account);
      if (result.status !== 'needs-reconnect' && now['token_secret_id'] === account['token_secret_id'] && read.leads.length) {
        await takeLeads(context, after, place, networks, now, read.leads, account);
        const failure = read.leads.find(({ answer }) => !answer.ok)?.answer;
        if (failure && !failure.ok) {
          result.status = failure.revoked ? 'needs-reconnect' : 'failed';
          result.reason = failure.reason;
        }
      }
      if (result.status !== 'needs-reconnect') await keepAdSync(after, context, id);
      return context.activity.recorded ? result : kept(context, result);
    },
  });

  return [syncNow, due];
}
