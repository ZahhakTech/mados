// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { appendAction } from '@mados/outbox';
import { json, type Place } from '@mados/record-core';
import { fixPage, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import type { AdMade, AdStep } from '../../providers.ts';
import { CAMPAIGN, MARKETING } from '../common.ts';

export type Unsure = AdStep | 'unknown';

export interface PublishIntent {
  at: string;
  state: 'asking' | 'unsure' | 'stopped';
  unsure: Unsure | null;
  reason: string | null;
  made: AdMade;
  planned: { campaign: string; set: string } | null;
}

const STEPS: readonly Unsure[] = ['campaign', 'ad-set', 'creative', 'ad', 'unknown'];

export function intentOf(value: unknown): PublishIntent | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const state = v['state'] === 'asking' || v['state'] === 'unsure' || v['state'] === 'stopped' ? v['state'] : null;
  if (state === null) return null;
  const made = (v['made'] ?? {}) as Record<string, unknown>;
  const ref = (key: string) => (typeof made[key] === 'string' ? { [key]: made[key] } : {});
  const planned = v['planned'] as Record<string, unknown> | null | undefined;
  return {
    at: typeof v['at'] === 'string' ? v['at'] : new Date(0).toISOString(),
    state,
    unsure: STEPS.includes(v['unsure'] as Unsure) ? (v['unsure'] as Unsure) : null,
    reason: typeof v['reason'] === 'string' ? v['reason'] : null,
    made: { ...ref('campaignRef'), ...ref('adSetRef'), ...ref('creativeRef') },
    planned: planned && typeof planned['campaign'] === 'string' && typeof planned['set'] === 'string' ? { campaign: planned['campaign'], set: planned['set'] } : null,
  };
}

export function unsureOf(intent: PublishIntent | null): Unsure | null {
  if (intent === null) return null;
  return intent.state === 'asking' ? 'unknown' : intent.unsure;
}

export const unsureKey = (id: string) => `ad-unsure:ad:${id}`;

export function stepWords(step: Unsure): string {
  return step === 'campaign' ? 'Ad campaign' : step === 'ad-set' ? 'Ad set' : step === 'creative' ? 'creative' : 'ad';
}

export async function writeIntent(db: ClientBase, place: Place, adId: string, intent: PublishIntent | null): Promise<void> {
  await db.query('UPDATE ads SET publish_intent = $4::jsonb WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, adId, intent === null ? null : JSON.stringify(intent)]);
}

export function keepIntent(
  context: ToolContext,
  place: Place,
  adId: string,
  intent: PublishIntent | null,
  note: { raise: { name: string; label: string; step: Unsure; reason: string } } | { resolve: true } | null = null,
): void {
  const tenant = context.tenant;
  const url = fixPage(context.tenant.subAccountId, `marketing/ads/${adId}`);
  context.keep(async (db) => {
    await writeIntent(db, place, adId, intent);
    if (note === null) return;
    if ('resolve' in note) {
      await appendAction(
        db,
        tenant,
        { action: 'ads.answer-found', actionClass: 'irreversible', reason: 'An ad whose publish lost its answer is settled', lines: [], events: [{ type: 'marketing.ad.answer-settled', schemaVersion: 1, data: json({ campaignId: adId, attentionResolved: unsureKey(adId) }) }] },
        { tenantEntered: true },
      );
      return;
    }
    const { name, label, step, reason } = note.raise;
    const what = stepWords(step);
    await appendAction(
      db,
      tenant,
      {
        action: 'ads.answer-lost',
        actionClass: 'irreversible',
        reason: `${label} may hold the ${what} of the ad "${name}": ${reason}`,
        lines: [],
        events: [
          {
            type: 'marketing.ad.answer-lost',
            schemaVersion: 1,
            data: json({
              campaignId: adId,
              step,
              reason,
              attention: {
                key: unsureKey(adId),
                kind: 'ad-answer-lost',
                title: `Check whether ${label} holds the ad "${name}"`,
                detail: `${reason} ${label} may have made its ${what}, so nothing is sent again on its own. Publishing it again looks for it there first and takes it as made once found (${label}'s lists can take a few minutes to show it). If ${label}'s own ad manager shows no such ${what}, publish it again saying it is not there.`,
                about: { kind: CAMPAIGN.kind, id: adId },
                fix: { label: 'Check the ad', tool: 'ads.publish', input: { id: adId }, url },
                right: { module: MARKETING, action: 'publish' },
              },
            }),
          },
        ],
      },
      { tenantEntered: true },
    );
  });
}
