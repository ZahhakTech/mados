// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, dbOf, kept, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import type { AnyTool, ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { changeRow, loadRow, text, type ObjectKind, type Row } from '../../objects.ts';
import type { AdLevel } from '../../providers.ts';
import { CAMPAIGN, MARKETING } from '../common.ts';
import { adHere } from './ads.ts';
import { AD, AD_ACCOUNT, connection, refusedBy, type AdNetworks } from './common.ts';
import { AD_CAMPAIGN, AD_SET, adCampaignHere, adSetHere } from './levels.ts';
import { readAdAccount, syncAdAccount } from './sync.ts';

const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "An ad runs on one Sub-account's own ad account." } as const;
const Removed = z.enum(['network', 'here']).describe('Where it was removed: at its network (it shows as ended, with its figures), or here alone (a draft, now in the trash).');

const refOf = (row: Row): string | null => (typeof row['external_ref'] === 'string' ? row['external_ref'] : null);

interface Scope {
  account: Row;
  levels: { kind: ObjectKind; row: Row }[];
  ads: { campaign: Row; ad: Row }[];
  ref: string | null;
}

async function adsIn(db: ClientBase, place: Place, setIds: readonly string[]): Promise<{ campaign: Row; ad: Row }[]> {
  if (setIds.length === 0) return [];
  const ads = await rows<Row>(db, 'SELECT * FROM ads WHERE sub_account_id = $1 AND account_id = $2 AND ad_set_id = ANY ($3::uuid[]) ORDER BY id FOR UPDATE', [place.subAccountId, place.accountId, [...setIds]]);
  const calendar = await rows<Row>(db, "SELECT * FROM campaigns WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND type = 'ad' AND deleted_at IS NULL ORDER BY id FOR UPDATE", [
    place.subAccountId,
    place.accountId,
    ads.map((a) => a.id),
  ]);
  return ads.flatMap((ad) => {
    const campaign = calendar.find((c) => c.id === ad.id);
    return campaign ? [{ campaign, ad }] : [];
  });
}

async function scopeOf(context: ToolContext, db: ClientBase, place: Place, networks: AdNetworks, level: AdLevel, id: string): Promise<Scope> {
  if (level === 'ad') {
    const { campaign, ad, account } = await adHere(context, db, place, networks, id, true);
    return { account, levels: [], ads: [{ campaign, ad }], ref: refOf(ad) };
  }
  if (level === 'ad-set') {
    const { row, account } = await adSetHere(context, db, place, networks, id, true);
    return { account, levels: [{ kind: AD_SET, row }], ads: await adsIn(db, place, [row.id]), ref: refOf(row) };
  }
  const { row, account } = await adCampaignHere(context, db, place, networks, id, true);
  const sets = await rows<Row>(db, 'SELECT * FROM ad_sets WHERE sub_account_id = $1 AND account_id = $2 AND ad_campaign_id = $3 AND deleted_at IS NULL ORDER BY id FOR UPDATE', [place.subAccountId, place.accountId, row.id]);
  return {
    account,
    levels: [{ kind: AD_CAMPAIGN, row }, ...sets.map((s) => ({ kind: AD_SET, row: s }))],
    ads: await adsIn(
      db,
      place,
      sets.map((s) => s.id),
    ),
    ref: refOf(row),
  };
}

async function removeLevel(context: ToolContext, networks: AdNetworks, level: AdLevel, id: string): Promise<{ name: string; at: 'network' | 'here' }> {
  let db = dbOf(context);
  const place = placeOf(context.tenant);
  const first = await scopeOf(context, db, place, networks, level, id);
  const { account } = first;
  const targets: { level: AdLevel; ref: string }[] =
    first.ref !== null
      ? [{ level, ref: first.ref }]
      : [...first.levels.slice(1).flatMap((l) => (refOf(l.row) === null ? [] : [{ level: 'ad-set' as const, ref: String(l.row['external_ref']) }])), ...first.ads.flatMap((a) => (refOf(a.ad) === null ? [] : [{ level: 'ad' as const, ref: String(a.ad['external_ref']) }]))];
  const there = targets.length > 0;
  if (there) {
    const { network, token, ref } = await connection(context, db, networks, account, 'write');
    const answer = await context.outside(async () => {
      for (const t of targets) {
        const removed = await network.remove(token, ref, t.ref, t.level);
        if (!removed.ok) return { removed, read: null };
      }
      return { removed: { ok: true as const }, read: await readAdAccount({ accountId: account.id, network, token, ref, clickIds: [] }) };
    }, { again: 'checks-first' });
    db = dbOf(context);
    if (!answer.removed.ok) refusedBy(context, place, networks, account, answer.removed, 'id');
    const now = await loadRow(db, place, AD_ACCOUNT, account.id, true);
    if (now && answer.read !== null) await syncAdAccount(context, db, place, networks, now, answer.read.ads, answer.read.clicks, account);
  }
  const label = networks.get(String(account['network']))?.label ?? String(account['network']);
  const ended = { delivery: 'ended', delivery_reason: `Removed at ${label}.` };
  const at = new Date(context.now()).toISOString();
  const now = await scopeOf(context, db, place, networks, level, id);
  for (const { kind, row } of now.levels) {
    const atNetwork = there && (refOf(row) !== null || row.id === id);
    if (atNetwork && row['delivery'] === 'ended') continue;
    await changeRow(context, db, place, kind, row, atNetwork ? ended : { deleted_at: at });
  }
  for (const { campaign, ad } of now.ads) {
    const atNetwork = there && refOf(ad) !== null;
    const c = atNetwork ? (ad['delivery'] === 'ended' ? { changed: false } : await changeRow(context, db, place, AD, ad, ended)) : await changeRow(context, db, place, CAMPAIGN, campaign, { deleted_at: at });
    const was = first.ads.find((a) => a.ad.id === ad.id)?.ad['delivery'];
    if (c.changed || (atNetwork && was !== 'ended')) context.activity.event({ type: 'marketing.ad.removed', schemaVersion: 1, data: { campaignId: ad.id, adAccountId: account.id, attentionResolved: `ad-rejected:ad:${ad.id}` } });
  }
  const named = level === 'ad' ? first.ads[0]?.campaign : first.levels[0]?.row;
  return { name: text(named?.['name']), at: there ? 'network' : 'here' };
}

export function removeTools(networks: AdNetworks): AnyTool[] {
  const shared = {
    input: z.object({ id: Id }),
    output: z.object({ id: Id, name: z.string(), removed: Removed }),
    tables: ['ad_campaigns', 'ad_sets', 'campaigns', 'ads', 'ad_days', 'ad_accounts', 'ad_click_contacts'],
    actionClass: 'irreversible' as const,
    undo: { none: 'What is removed at its network cannot be put back there; duplicate it first to keep a draft copy.' },
    permission: { module: MARKETING, action: 'delete' as const },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
  };
  const what = (thing: string) =>
    `Deletes ${thing}. One at its network (made here or in the network's own ad manager) is removed there for good, with what it holds, and then shows as the network holds it: ended, with its figures for reporting. A draft never published goes to the trash with the drafts it holds. A refusal is the network's, and nothing changes here. Logged; it cannot be undone.`;
  const handler = (level: AdLevel) => async (input: { id: string }, context: ToolContext) => {
    const done = await removeLevel(context, networks, level, input.id);
    const out = { id: input.id, name: done.name, removed: done.at };
    return context.activity.recorded ? out : kept(context, out);
  };
  return [
    recordTool({ name: 'ad-campaigns.delete', title: 'Delete an Ad campaign', description: what('an Ad campaign with its Ad sets and ads'), ...shared, handler: handler('campaign') }),
    recordTool({ name: 'ad-sets.delete', title: 'Delete an Ad set', description: what('an Ad set with its ads (its Ad campaign stays)'), ...shared, handler: handler('ad-set') }),
    recordTool({ name: 'ads.delete', title: 'Delete an ad', description: what('an ad (its Ad set and Ad campaign stay)'), ...shared, handler: handler('ad') }),
  ];
}
