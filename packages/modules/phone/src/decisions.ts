// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { splitDetails } from '@mados/shared';
import type { ClientBase } from 'pg';
import { campaignStatus, type CampaignStanding } from './campaigns.ts';
import { countryName } from './routes.ts';
import type { Where } from './store.ts';

export const DECISION_KIND = 'phone.registration';

export type Decision = 'approved' | 'rejected' | 'withdrawn';

function standing(kind: string, data: Record<string, unknown>): string | null {
  if (kind === 'regulatory-bundle' || kind === 'a2p-brand') return typeof data['status'] === 'string' ? data['status'] : null;
  if (kind === 'a2p-campaign') return campaignStatus(data as unknown as CampaignStanding);
  if (kind === 'toll-free') {
    const status = (data['tollFree'] as { status?: string } | null | undefined)?.status ?? null;
    return status === 'verified' ? 'approved' : status;
  }
  return null;
}

const QUIET_FROM: ReadonlySet<string> = new Set(['suspended', 'expired', 'deleting', 'deleted']);

export function decisionOf(kind: string, before: Record<string, unknown>, after: Record<string, unknown>): Decision | null {
  const was = standing(kind, before);
  const now = standing(kind, after);
  if (now === was || (was !== null && QUIET_FROM.has(was))) return null;
  if (now === 'rejected') return was === 'approved' ? 'withdrawn' : 'rejected';
  return now === 'approved' ? 'approved' : null;
}

export async function toldOf(db: ClientBase, where: Where): Promise<string[]> {
  if (where.subAccountId === null) return [];
  const { rows } = await db.query<{ user_id: string }>(
    `SELECT r.user_id::text AS user_id FROM (
       SELECT user_id FROM sub_account_user_roles WHERE account_id = $1 AND sub_account_id = $2 AND built_in IN ('owner', 'admin')
       UNION SELECT user_id FROM account_user_roles WHERE account_id = $1 AND built_in = 'owner'
     ) r JOIN users u ON u.account_id = $1 AND u.id = r.user_id AND u.deactivated_at IS NULL
     ORDER BY 1`,
    [where.accountId, where.subAccountId],
  );
  return rows.map((r) => r.user_id);
}

function placeName(country: string): string {
  const named = countryName(country);
  if (named !== country) return named;
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' }).of(country) ?? country;
  } catch {
    return country;
  }
}

const PAGE = 'Open Settings › Texting registration to see what to fix.';

function plainReason(reason: unknown, fallback: string): string {
  if (typeof reason !== 'string' || reason.trim() === '') return fallback;
  const { plain, details } = splitDetails(reason);
  return details === null || plain.trim() === '' ? fallback : plain.trim();
}

const textOf = (value: unknown, fallback: string): string => (typeof value === 'string' && value !== '' ? value : fallback);

export function decisionWords(kind: string, decision: Decision, data: Record<string, unknown>): { title: string; body: string; recordKind: string } {
  const approved = decision === 'approved';
  const withdrawn = decision === 'withdrawn';
  const reason = data['rejectionReason'] ?? (data['tollFree'] as { rejectionReason?: unknown } | null | undefined)?.rejectionReason;
  const why = (fallback: string, back: string) => `${plainReason(reason, withdrawn ? back : fallback)} ${PAGE}`;
  if (kind === 'regulatory-bundle') {
    const place = placeName(textOf(data['country'], ''));
    const type = textOf(data['numberType'], 'local');
    return {
      title: `Your business details for ${place} ${approved ? 'were approved' : withdrawn ? 'are no longer approved' : 'were not approved'}`,
      body: approved ? `You can now buy ${type} numbers in ${place}.` : why('The carrier did not approve them. Correct them and submit them again.', 'The carrier took back its approval. Correct them and submit them again.'),
      recordKind: 'regulatory-bundle',
    };
  }
  if (kind === 'a2p-brand') {
    return {
      title: `Your business ${approved ? 'was approved' : withdrawn ? 'is no longer approved' : 'was not approved'} for texting US numbers`,
      body: approved
        ? 'Texts to US numbers go out once your texting campaign is approved too. Register one, or see where it stands, in Settings › Texting registration.'
        : why('The carriers could not verify the business from its details. Correct them and resubmit.', 'The carriers took back their approval. Correct its details and resubmit.'),
      recordKind: 'a2p-brand',
    };
  }
  if (kind === 'a2p-campaign') {
    return {
      title: `Your texting registration ${approved ? 'was approved' : withdrawn ? 'is no longer approved' : 'was not approved'}`,
      body: approved ? 'Texts to US numbers now go out from the numbers added to it.' : why('The carriers did not approve it. Correct it and resubmit.', 'The carriers took back their approval, so texts to US numbers from its numbers stop. Correct it and resubmit.'),
      recordKind: 'a2p-campaign',
    };
  }
  const name = textOf(data['name'], textOf(data['number'], 'Your toll-free number'));
  return {
    title: approved ? `${name} was verified for texting` : withdrawn ? `${name} is no longer verified for texting` : `${name} was not verified for texting`,
    body: approved ? 'Its texts to US and Canadian numbers now go out.' : why('The carrier did not verify it. Correct the verification and submit it again.', 'The carrier took back its verification, so its texts stop. Correct the verification and submit it again.'),
    recordKind: 'phone-number',
  };
}

export async function decisionNotice(db: ClientBase, where: Where, kind: string, id: string, before: Record<string, unknown>, after: Record<string, unknown>): Promise<{ notify?: { userIds: string[]; kind: string; title: string; body: string; recordId: string; recordKind: string } }> {
  const decision = decisionOf(kind, before, after);
  if (decision === null) return {};
  const userIds = await toldOf(db, where);
  if (userIds.length === 0) return {};
  const words = decisionWords(kind, decision, after);
  return { notify: { userIds, kind: DECISION_KIND, title: words.title, body: words.body, recordId: id, recordKind: words.recordKind } };
}
