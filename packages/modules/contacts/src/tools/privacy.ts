// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, dbOf, iso, notFound, one, placeOf, recordTool, kept, rows } from '@mados/record-core';
import { sameValue, type AnyTool, type ToolContext } from '@mados/tools';
import type { Pool } from 'pg';
import * as z from 'zod';
import { visibleContact } from '../contact.ts';
import { DND_CHANNELS } from '../schemas.ts';
import { KIND, logContact, typedOf, writeTyped } from '../store.ts';
import { bumpVersions, lockOwnerChange, stateOf } from '@mados/record-core';
import { BoundedInstant } from '@mados/shared/local-time';

const Kept = z.object({ module: z.string(), what: z.string(), why: z.string(), ids: z.array(Id), count: z.number().int() });

function keptOf(value: unknown): z.output<typeof Kept>[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const parsed = Kept.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

export function privacyTools(): AnyTool[] {
  const erase = recordTool({
    name: 'contacts.erase',
    title: 'Erase a Contact for good',
    description:
      'On an erasure request: erases a Contact, live or in the trash. Its fields, notes, files and links go, its values are blanked in the Activity log, and the erasure is recorded so a restore from backup replays it. Required financial records, signed documents (no longer linked to the Contact; contacts.erasures.get lists them as kept) and a minimal opt-out fingerprint stay. It cannot be undone.',
    input: z.object({ id: Id }),
    output: z.object({ id: Id, erasedAt: BoundedInstant }),
    tables: ['contacts', 'contact_values', 'contact_scores', 'contact_score_events', 'contact_erasures', 'records', 'record_state', 'record_tags', 'record_followers', 'record_links', 'record_files', 'record_notes', 'owned_files', 'record_file_blobs'],
    actionClass: 'irreversible',
    permission: { module: 'contacts', action: 'delete' },
    sensitive: { kind: 'permanent' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await lockOwnerChange(db, place, [input.id]);
      const { record } = await visibleContact(context, place, input.id, { lock: true, trash: true });
      const [row] = await rows<{ erased: Date; record_version: string }>(db, 'SELECT erased, record_version FROM public.contact_erase($1, $2, $3)', [
        place.subAccountId,
        place.accountId,
        record.id,
      ]);
      const erasedAt = row?.erased.toISOString() ?? new Date(context.now()).toISOString();
      context.activity.change({ recordKind: 'contact-erasure', recordId: record.id, before: null, after: { erasedAt }, versionBefore: record.version, versionAfter: Number(row?.record_version ?? record.version + 1) });
      context.activity.event({ type: 'contacts.erased', schemaVersion: 1, recordKind: KIND, recordId: record.id, data: { contactId: record.id, erasedAt } });
      return { id: record.id, erasedAt };
    },
  });

  const erasure = recordTool({
    name: 'contacts.erasures.get',
    title: 'Read an erasure',
    description:
      "That a Contact was erased, when every copy was erased too (completedAt; null while the Activity log's values are still being blanked), and what the erasure kept and why (kept: the module, what, why and the ids of what it kept, such as signed documents kept as the business's legal record).",
    input: z.object({ id: Id }),
    output: z.object({ id: Id, erasedAt: BoundedInstant, completedAt: BoundedInstant.nullable(), kept: z.array(Kept) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await one<{ erased_at: Date; completed_at: Date | null; kept: unknown }>(
        db,
        'SELECT erased_at, completed_at, kept FROM contact_erasures WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3',
        [place.subAccountId, place.accountId, input.id],
      );
      if (!row) throw notFound();
      return { id: input.id, erasedAt: row.erased_at.toISOString(), completedAt: iso(row.completed_at), kept: keptOf(row.kept) };
    },
  });

  const dnd = recordTool({
    name: 'contacts.dnd.set',
    title: 'Turn Do Not Disturb on or off',
    description:
      'Turns Do Not Disturb on or off for all Channels or chosen ones. While it is on, nothing goes out to the Contact on those Channels; inbound messages still arrive. Turning it off never lifts an opt-out the Contact gave: only they can opt back in.',
    input: z.object({ id: Id, channels: z.union([z.literal('all'), z.array(z.enum(DND_CHANNELS)).min(1)]), on: z.boolean() }),
    output: z.object({ id: Id, dnd: z.array(z.string()), optOuts: z.array(z.object({ channel: z.string(), reason: z.string() })) }),
    tables: ['contacts', 'records'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'edit' },
    includes: ['consent.check'],
    examples: [
      { id: EXAMPLE_ID, channels: ['sms'], on: true },
      { id: EXAMPLE_ID, channels: 'all', on: false },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { record, row } = await visibleContact(context, place, input.id, { lock: true });
      const channels: readonly string[] = input.channels === 'all' ? DND_CHANNELS : input.channels;
      const before = typedOf(row);
      const next = { ...before, dnd: (input.on ? [...new Set([...before.dnd, ...channels])] : before.dnd.filter((c) => !channels.includes(c))).sort() };
      const optOuts = async () => (input.on ? [] : await optOutsOn(context, record.id, before.firstName ?? '', channels));
      if (sameValue(next.dnd, before.dnd)) return kept(context, { id: record.id, dnd: before.dnd, optOuts: await optOuts() });
      await writeTyped(db, place, record.id, next);
      const version = (await bumpVersions(db, place, [record.id])).get(record.id) ?? record.version + 1;
      logContact(context, record.id, { typed: before, shared: stateOf(record), version: record.version }, { typed: next, shared: stateOf(record), version });
      const changed = input.on ? next.dnd.filter((c) => !before.dnd.includes(c)) : before.dnd.filter((c) => !next.dnd.includes(c));
      context.activity.event({ type: 'contacts.dnd.changed', schemaVersion: 1, recordKind: KIND, recordId: record.id, data: { contactId: record.id, channels: changed, on: input.on } });
      return { id: record.id, dnd: next.dnd, optOuts: await optOuts() };
    },
  });

  const byPerson = recordTool({
    name: 'contacts.dnd.by-person',
    title: "Turn DND on or off for a Contact's own opt-out or opt-in",
    description:
      "Turns Do Not Disturb on for the Channels a Contact's opt-out covers, or off for the Channel they opted back in to themselves (START after a STOP), as Consent records it (consent.withdraw, consent.record).",
    input: z.object({ id: Id, channels: z.array(z.enum(DND_CHANNELS)).min(1), on: z.boolean() }),
    output: z.object({ id: Id, dnd: z.array(z.string()) }),
    tables: ['contacts', 'records'],
    actionClass: 'irreversible',
    undo: { none: "It is part of the person's own opt-out or opt-in, which stays; contacts.dnd.set turns DND on or off again." },
    principals: ['user', 'connected-assistant', 'in-app-assistant', 'routine', 'workflow', 'app', 'live-ai-agent', 'workflow-ai-step', 'import', 'provider'],
    permission: { module: 'contacts', action: 'edit' },
    examples: [{ id: EXAMPLE_ID, channels: ['sms'], on: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { record, row } = await visibleContact(context, place, input.id, { lock: true });
      const before = typedOf(row);
      const next = { ...before, dnd: (input.on ? [...new Set([...before.dnd, ...input.channels])] : before.dnd.filter((c) => !input.channels.includes(c as never))).sort() };
      if (sameValue(next.dnd, before.dnd)) return kept(context, { id: record.id, dnd: before.dnd });
      await writeTyped(db, place, record.id, next);
      const version = (await bumpVersions(db, place, [record.id])).get(record.id) ?? record.version + 1;
      logContact(context, record.id, { typed: before, shared: stateOf(record), version: record.version }, { typed: next, shared: stateOf(record), version });
      const changed = input.on ? next.dnd.filter((c) => !before.dnd.includes(c)) : before.dnd.filter((c) => !next.dnd.includes(c));
      context.activity.event({ type: 'contacts.dnd.changed', schemaVersion: 1, recordKind: KIND, recordId: record.id, data: { contactId: record.id, channels: changed, on: input.on } });
      return { id: record.id, dnd: next.dnd };
    },
  });

  return [erase, erasure, dnd, byPerson];
}

const CHECKED: Readonly<Record<string, string>> = { sms: 'sms', email: 'email', calls: 'call', whatsapp: 'whatsapp' };

async function optOutsOn(context: ToolContext, contactId: string, name: string, groups: readonly string[]): Promise<{ channel: string; reason: string }[]> {
  const out: { channel: string; reason: string }[] = [];
  for (const group of groups) {
    const channel = CHECKED[group];
    if (channel === undefined) continue;
    const checked = await context.tools.call('consent.check', { contactId, channel, purpose: 'marketing' });
    const decision = checked.ok ? (checked.data as { refusal: string | null; message: string }) : null;
    if (decision?.refusal !== 'withdrawn') continue;
    const back = group === 'sms' ? ', by texting START' : '';
    out.push({ channel: group, reason: `Only ${name || 'the Contact'} can opt back in${back}. ${decision.message}` });
  }
  return out;
}

export function createErasureWorker(options: { migrator: Pool; pollMs?: number; awaitJournal?: boolean; onError?: (error: unknown) => void }): { stop(): void; wake(): void } {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  const run = async () => {
    if (running || stopped) return;
    running = true;
    try {
      const open = await options.migrator.query<{ sub_account_id: string; account_id: string; contact_id: string; object_ids: string[] }>(
        `SELECT e.sub_account_id, e.account_id, e.contact_id, e.object_ids FROM contact_erasures e
         WHERE e.completed_at IS NULL
           AND (NOT $1::boolean OR EXISTS (
             SELECT 1 FROM recovery.journal j
             WHERE j.account_id = e.account_id AND j.event_type = 'contacts.erased' AND j.ref ->> 'contactId' = e.contact_id::text AND j.stored_at IS NOT NULL))
         ORDER BY e.erased_at LIMIT 50`,
        [options.awaitJournal === true],
      );
      for (const e of open.rows) {
        if (stopped) break;
        await options.migrator.query(
          `UPDATE activity_log_lines SET
             before = CASE WHEN before IS NULL THEN NULL ELSE '{"erased": true}'::jsonb END,
             after = CASE WHEN after IS NULL OR record_kind = 'contact-erasure' THEN after ELSE '{"erased": true}'::jsonb END
           WHERE account_id = $1 AND sub_account_id = $2 AND record_id = ANY ($3::uuid[])`,
          [e.account_id, e.sub_account_id, [e.contact_id, ...e.object_ids]],
        );
        await options.migrator.query('UPDATE contact_erasures SET completed_at = now() WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3', [
          e.sub_account_id,
          e.account_id,
          e.contact_id,
        ]);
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
