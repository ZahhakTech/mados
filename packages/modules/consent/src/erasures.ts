// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { applyOnce } from '@mados/outbox';
import type { Pool } from 'pg';

const CONSUMER = 'consent.erasures';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createErasureFollower(options: { migrator: Pool; pollMs?: number; onError?: (error: unknown) => void }): { stop(): void; wake(): void } {
  let stopped = false;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const run = async () => {
    if (running || stopped) return;
    running = true;
    try {
      const events = await options.migrator.query<{ event_id: string; account_id: string; sub_account_id: string | null; contact_id: string | null }>(
        `SELECT e.event_id, e.account_id, e.sub_account_id, e.data->>'contactId' AS contact_id FROM outbox_events e
         WHERE e.kind = 'business' AND e.event_type = 'contacts.erased' AND e.created_at > now() - interval '7 days'
           AND NOT EXISTS (SELECT 1 FROM outbox_receipts r WHERE r.consumer = $1 AND r.event_id = e.event_id)
         ORDER BY e.created_at LIMIT 50`,
        [CONSUMER],
      );
      for (const event of events.rows) {
        if (stopped) break;
        await applyOnce(options.migrator, CONSUMER, { eventId: event.event_id, accountId: event.account_id, subAccountId: event.sub_account_id }, async (tx) => {
          const contactId = event.contact_id;
          const subAccountId = event.sub_account_id;
          const erased =
            contactId !== null && UUID.test(contactId) && subAccountId !== null
              ? (await tx.query<{ erased: boolean }>('SELECT public.contact_erasure_recorded($1, $2, $3) AS erased', [subAccountId, event.account_id, contactId])).rows[0]?.erased === true
              : false;
          if (!erased) {
            console.warn(JSON.stringify({ message: 'consent.erasures: contacts.erased names no erased Contact; nothing blanked', eventId: event.event_id, accountId: event.account_id, subAccountId, contactId }));
            return;
          }
          await tx.query(
            `UPDATE consent_confirmations c SET reply = NULL FROM consent_entries e
             WHERE c.account_id = e.account_id AND c.entry_id = e.id AND e.account_id = $1 AND e.contact_id = $2 AND e.recorded_in = $3`,
            [event.account_id, contactId, subAccountId],
          );
          await tx.query(
            `UPDATE consent_entries SET contact_id = NULL, destination = NULL, words = NULL, note = NULL, erased = true,
               evidence = CASE WHEN evidence ? 'confirmation' AND evidence->'confirmation' <> 'null'::jsonb
                 THEN jsonb_build_object('confirmation', (evidence->'confirmation') || '{"reply": null}'::jsonb) ELSE '{}'::jsonb END
             WHERE account_id = $1 AND contact_id = $2 AND recorded_in = $3`,
            [event.account_id, contactId, subAccountId],
          );
        });
      }
    } catch (error) {
      if (!stopped) options.onError?.(error);
    } finally {
      running = false;
      if (!stopped) timer = setTimeout(() => void run(), options.pollMs ?? 1000);
    }
  };
  timer = setTimeout(() => void run(), 0);
  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
    wake() {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void run(), 0);
    },
  };
}
