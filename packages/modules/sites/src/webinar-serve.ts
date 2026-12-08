// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Pool } from 'pg';
import { WEBINAR_PART } from './render/render.ts';
import { nextOccurrence, sessionsOf } from './webinars.ts';

export interface ServedTime {
  s: string;
  at: string;
  m: number;
}

export interface ServedWebinar {
  id: string;
  name: string;
  app: string | null;
  times: ServedTime[];
}

const PER_SESSION = 6;
const MOST = 12;
const AHEAD_MS = 120 * 24 * 3_600_000;

export function upcomingTimes(settings: Record<string, unknown>, now: number): ServedTime[] {
  const out: ServedTime[] = [];
  for (const session of sessionsOf(settings)) {
    const minutes = session.durationMinutes > 0 ? session.durationMinutes : 60;
    let from = now - minutes * 60_000 + 1;
    for (let n = 0; n < PER_SESSION; n++) {
      const at = nextOccurrence(session, from);
      if (at === null || at > now + AHEAD_MS) break;
      out.push({ s: session.id, at: new Date(at).toISOString(), m: minutes });
      from = at + 1;
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at)).slice(0, MOST);
}

async function appHostOf(reader: Pool, accountId: string, subAccountId: string, scheme: string): Promise<string | null> {
  const { rows } = await reader.query<{ host: string }>(
    `SELECT h.host FROM public.sub_accounts s
       JOIN identity.hosts h ON h.account_id = s.account_id AND h.brand_id = s.brand_id AND h.kind = 'app' AND h.removed_at IS NULL
      WHERE s.id = $1 AND s.account_id = $2 AND s.deleted_at IS NULL
      ORDER BY h.created_at, h.host LIMIT 1`,
    [subAccountId, accountId],
  );
  const host = rows[0]?.host;
  return host === undefined ? null : `${scheme}://${host}`;
}

export async function servedWebinar(reader: Pool, row: { id: string; name: string; settings: Record<string, unknown>; account_id: string; sub_account_id: string }, scheme: string, now: number): Promise<ServedWebinar> {
  return { id: row.id, name: row.name, app: await appHostOf(reader, row.account_id, row.sub_account_id, scheme), times: upcomingTimes(row.settings, now) };
}

export function fillWebinar(html: string, webinar: ServedWebinar): string {
  if (!html.includes(WEBINAR_PART)) return html;
  const data = { id: webinar.id, name: webinar.name, app: webinar.app, api: webinar.app === null ? null : `${webinar.app}/api`, times: webinar.times };
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  let first = true;
  return html.split(WEBINAR_PART).reduce((acc, part, i) => {
    if (i === 0) return part;
    const put = first ? `<script type="application/json" class="ps-webinar-data">${json}</script>` : '';
    first = false;
    return acc + put + part;
  }, '');
}
