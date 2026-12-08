// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, dbOf, kept, one, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import type { Row } from '../../objects.ts';
import { isTimeZone } from '@mados/shared/local-time';
import { EventJobInput, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import type { AdNetwork } from '../../providers.ts';
import { MARKETING } from '../common.ts';
import type { AdNetworks } from './common.ts';

export const NOTE_TOOL = 'ad-clicks.note';
export const ATTRIBUTION = 'attribution.get';
const CLICK_KINDS = ['gclid', 'fbclid', 'msclkid', 'ttclid'] as const;
const DAY_MS = 86_400_000;
const WAITS_MS = DAY_MS;
const ASKED_MS = 3 * DAY_MS;
const READ_AT_ONCE = 100;
const ASK_AT_ONCE = 500;
const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "Which ad brought each of one Sub-account's own new Contacts." } as const;

export const namesClicks = (network: AdNetwork | undefined): boolean => network?.clicks !== undefined;

interface Touch {
  at?: unknown;
  via?: unknown;
  clickId?: unknown;
  clickKind?: unknown;
}

export async function readFirstTouches(context: ToolContext, db: ClientBase, place: Place): Promise<void> {
  const noted = await rows<{ contact_id: string; noted_at: Date }>(
    db,
    `SELECT contact_id, noted_at FROM ad_click_contacts WHERE sub_account_id = $1 AND account_id = $2 AND status = 'pending' ORDER BY noted_at, contact_id LIMIT ${READ_AT_ONCE} FOR UPDATE SKIP LOCKED`,
    [place.subAccountId, place.accountId],
  );
  const now = context.now();
  for (const n of noted) {
    const done = (values: { status: 'clicked' | 'none'; madeAt?: string; clickId?: string; clickKind?: string | null }) =>
      db.query('UPDATE ad_click_contacts SET status = $4, made_at = $5, click_id = $6, click_kind = $7 WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3', [
        place.subAccountId,
        place.accountId,
        n.contact_id,
        values.status,
        values.madeAt ?? null,
        values.clickId ?? null,
        values.clickKind ?? null,
      ]);
    const waited = now - new Date(n.noted_at).getTime() > WAITS_MS;
    const got = await context.tools.call(ATTRIBUTION, { contactId: n.contact_id });
    if (!got.ok) {
      if (waited) await done({ status: 'none' });
      continue;
    }
    const a = got.data as { first?: Touch | null; touches?: Touch[] };
    if (!(a.touches ?? []).some((t) => t.via === 'form')) {
      if (waited) await done({ status: 'none' });
      continue;
    }
    const first = a.first;
    const clickId = typeof first?.clickId === 'string' ? first.clickId.trim() : '';
    const madeAt = typeof first?.at === 'string' && Number.isFinite(Date.parse(first.at)) ? new Date(first.at).toISOString() : null;
    if (first?.via !== 'form' || clickId === '' || clickId.length > 500 || madeAt === null) {
      await done({ status: 'none' });
      continue;
    }
    const kind = (CLICK_KINDS as readonly unknown[]).includes(first.clickKind) ? String(first.clickKind) : null;
    await done({ status: 'clicked', madeAt, clickId, clickKind: kind });
  }
}

export async function clicksToAsk(db: ClientBase, place: Place, network: AdNetwork, now: number): Promise<string[]> {
  if (!namesClicks(network)) return [];
  const found = await rows<{ click_id: string }>(
    db,
    `SELECT click_id FROM ad_click_contacts
      WHERE sub_account_id = $1 AND account_id = $2 AND status = 'clicked' AND ad_id IS NULL AND click_id IS NOT NULL AND made_at > $3::timestamptz
        AND ($4::text[] IS NULL OR click_kind = ANY ($4::text[]))
      GROUP BY click_id ORDER BY min(made_at), click_id LIMIT ${ASK_AT_ONCE}`,
    [place.subAccountId, place.accountId, new Date(now - ASKED_MS).toISOString(), network.clickKinds === undefined ? null : [...network.clickKinds]],
  );
  return found.map((f) => f.click_id);
}

export const LINKED_EVENT = 'ads.contact.linked';

export async function linkContact(context: ToolContext, db: ClientBase, place: Place, account: Row, link: { adId: string; contactId: string; at: string; via: 'lead-form' | 'click' }): Promise<void> {
  const levels = await one<{ ad_set_id: string | null; ad_campaign_id: string | null }>(
    db,
    `SELECT a.ad_set_id, s.ad_campaign_id FROM ads a LEFT JOIN ad_sets s ON s.sub_account_id = a.sub_account_id AND s.account_id = a.account_id AND s.id = a.ad_set_id
      WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.id = $3`,
    [place.subAccountId, place.accountId, link.adId],
  );
  context.activity.event({
    type: LINKED_EVENT,
    schemaVersion: 1,
    recordKind: 'contact',
    recordId: link.contactId,
    data: { contactId: link.contactId, adId: link.adId, adSetId: levels?.ad_set_id ?? null, adCampaignId: levels?.ad_campaign_id ?? null, adAccountId: account.id, network: String(account['network']), via: link.via, at: link.at },
  });
}

export async function takeClicks(context: ToolContext, db: ClientBase, place: Place, account: Row, named: Readonly<Record<string, string>>): Promise<void> {
  for (const [clickId, ref] of Object.entries(named)) {
    if (typeof ref !== 'string' || ref === '' || clickId === '' || clickId.length > 500) continue;
    const taken = await rows<{ contact_id: string; ad_id: string; made_at: Date | null }>(
      db,
      `UPDATE ad_click_contacts k SET ad_id = a.id, ad_account_id = a.ad_account_id FROM ads a
        WHERE k.sub_account_id = $1 AND k.account_id = $2 AND k.click_id = $4 AND k.status = 'clicked' AND k.ad_id IS NULL
          AND a.sub_account_id = $1 AND a.account_id = $2 AND a.ad_account_id = $3 AND a.external_ref = $5
        RETURNING k.contact_id, k.ad_id, k.made_at`,
      [place.subAccountId, place.accountId, account.id, clickId, ref],
    );
    for (const t of taken) {
      const at = t.made_at === null ? new Date(context.now()).toISOString() : new Date(t.made_at).toISOString();
      await linkContact(context, db, place, account, { adId: t.ad_id, contactId: t.contact_id, at, via: 'click' });
    }
  }
}

export async function newContactsByDay(db: ClientBase, place: Place, adId: string, zone: string): Promise<Map<string, number>> {
  const found = await rows<{ day: string; n: string }>(
    db,
    `SELECT to_char(x.day, 'YYYY-MM-DD') AS day, count(*)::text AS n FROM (
        SELECT (l.answered_at AT TIME ZONE $4)::date AS day FROM ad_leads l
          JOIN ad_lead_forms f ON f.sub_account_id = l.sub_account_id AND f.account_id = l.account_id AND f.id = l.form_id
          JOIN ad_accounts a ON a.sub_account_id = f.sub_account_id AND a.account_id = f.account_id AND a.id = f.ad_account_id
         WHERE l.sub_account_id = $1 AND l.account_id = $2 AND l.made_contact
           AND (l.ad_id = $3 OR (l.ad_id IS NULL AND a.network <> 'google-ads' AND f.ad_id = $3))
        UNION ALL
        SELECT (c.made_at AT TIME ZONE $4)::date FROM ad_click_contacts c WHERE c.sub_account_id = $1 AND c.account_id = $2 AND c.ad_id = $3
      ) x GROUP BY x.day`,
    [place.subAccountId, place.accountId, adId, isTimeZone(zone) ? zone : 'UTC'],
  );
  return new Map(found.map((f) => [f.day, Number(f.n)]));
}

export function newContactTools(networks: AdNetworks): AnyTool[] {
  const note = recordTool({
    name: NOTE_TOOL,
    title: 'Note a Contact a form brought in',
    description:
      "The platform's own job: a Contact who submitted a form is noted while the Sub-account has an ad account whose network can say which ad a click came from, so the ad sync counts them as a new Contact of the ad whose click brought them in.",
    input: EventJobInput,
    output: z.object({ noted: z.boolean() }),
    tables: ['ad_click_contacts'],
    actionClass: 'irreversible',
    undo: { none: 'Only which ad brought a Contact in is noted; deleting the Contact leaves it uncounted.' },
    principals: ['system'],
    permission: { module: MARKETING, action: 'view' },
    onEvents: ['sites.form.submitted'],
    copy: COPY,
    examples: [{ eventId: EXAMPLE_ID, type: 'sites.form.submitted', recordKind: 'contact', recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      if (input.type !== 'sites.form.submitted' || input.recordKind !== 'contact' || input.recordId === null) return kept(context, { noted: false });
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const accounts = await rows<{ network: string }>(db, `SELECT DISTINCT network FROM ad_accounts WHERE sub_account_id = $1 AND account_id = $2 AND status <> 'disconnected'`, [place.subAccountId, place.accountId]);
      if (!accounts.some((a) => namesClicks(networks.get(a.network)))) return kept(context, { noted: false });
      const made = await one<{ contact_id: string }>(
        db,
        'INSERT INTO ad_click_contacts (sub_account_id, account_id, contact_id, noted_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING contact_id',
        [place.subAccountId, place.accountId, input.recordId, new Date(context.now()).toISOString()],
      );
      return kept(context, { noted: made !== undefined });
    },
  });
  return [note];
}
