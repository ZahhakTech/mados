// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DueEvent, cancelEvents, scheduleEvent, takeDue } from '@mados/engine';
import { EXAMPLE_ID, Id, dbOf, derivedId, findRecords, forbidden, json, kept, one, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { ToolError, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { visibleContact } from '../contact.ts';
import { EmailStatusValue, type ImportVerification } from '../schemas.ts';
import { hiddenOwn, loadRows } from '../store.ts';
import { statusOf } from '../verifier.ts';
import { BoundedInstant } from '@mados/shared/local-time';

export const CHECK_TOOL = 'email-validation.run';
export const CHECK_SETTINGS_TOOL = 'email-validation.settings.get';
export const EMAIL_VERIFY_PRICE_MICROS = 2_500;
const IMPORT_BATCH = 100;
const WALLET_WAIT_MS = 15 * 60_000;
const WALLET_WAIT_AGAIN_MS = 60 * 60_000;
export const IMPORT_VERIFY_TOOL = 'contacts.import.verify';
const DUE_TYPE = 'contacts.import.verify-due';

export const CHECK_KIND = 'contact-email-check';
export const IMPORT_VERIFY_KIND = 'contact-import-verification';

export const NOT_AVAILABLE = 'Email verification is not available on this server.';
export const NOT_AVAILABLE_NEXT = 'An email verification provider must be set up on the server first; contacts.settings.get answers emailVerification.available once it is.';

const money = (amountMicros: number) => ({ amountMicros, currency: 'USD' });

export async function emailVerification(context: ToolContext): Promise<{ available: boolean; priceMicros: number | null }> {
  const got = await context.tools.call(CHECK_SETTINGS_TOOL, {});
  if (!got.ok) {
    const [shown] = (await context.shownPrices?.([{ item: 'email.validation', units: 1 }], [money(EMAIL_VERIFY_PRICE_MICROS)])) ?? [money(EMAIL_VERIFY_PRICE_MICROS)];
    return { available: false, priceMicros: shown?.currency === 'USD' ? shown.amountMicros : null };
  }
  const settings = got.data as { available: boolean; priceMicros: number | null };
  return { available: settings.available, priceMicros: settings.priceMicros };
}

interface Answer {
  address: string;
  result: 'valid' | 'invalid' | 'risky' | 'unknown';
  reason: string | null;
  checkedAt: string;
  charged: boolean;
  cost: { amountMicros: number; currency: string } | null;
}

interface CheckRow {
  address: string;
  status: string;
  reason: string | null;
  checked_at: Date;
  version: number;
}

const checkState = (r: CheckRow) => json({ status: r.status, reason: r.reason, checkedAt: r.checked_at.toISOString() });

async function keepChecks(context: ToolContext, db: ClientBase, place: Place, answers: readonly Answer[]): Promise<void> {
  const known = answers.filter((a) => a.result !== 'unknown');
  if (known.length === 0) return;
  const addresses = known.map((a) => a.address);
  const before = new Map(
    (
      await rows<CheckRow>(
        db,
        'SELECT address, status, reason, checked_at, version FROM contact_email_checks WHERE sub_account_id = $1 AND account_id = $2 AND address = ANY ($3::text[]) FOR UPDATE',
        [place.subAccountId, place.accountId, addresses],
      )
    ).map((r) => [r.address, r]),
  );
  const after = await rows<CheckRow>(
    db,
    `INSERT INTO contact_email_checks AS k (sub_account_id, account_id, address, status, reason, checked_at)
     SELECT $1, $2, v.address, v.status, v.reason, v.checked_at FROM jsonb_to_recordset($3::jsonb) AS v(address text, status text, reason text, checked_at timestamptz)
     ON CONFLICT (sub_account_id, account_id, address) DO UPDATE SET status = excluded.status, reason = excluded.reason, checked_at = excluded.checked_at, version = k.version + 1
       WHERE k.status IS DISTINCT FROM excluded.status OR k.reason IS DISTINCT FROM excluded.reason OR k.checked_at IS DISTINCT FROM excluded.checked_at
     RETURNING address, status, reason, checked_at, version`,
    [place.subAccountId, place.accountId, JSON.stringify(known.map((a) => ({ address: a.address, status: statusOf(a.result), reason: a.reason, checked_at: a.checkedAt })))],
  );
  for (const row of after) {
    const was = before.get(row.address);
    context.activity.change({
      recordKind: CHECK_KIND,
      recordId: derivedId(CHECK_KIND, place.accountId, place.subAccountId, row.address),
      before: was === undefined ? null : checkState(was),
      after: checkState(row),
      versionBefore: was?.version ?? null,
      versionAfter: row.version,
    });
  }
}

type Checked = { ok: true; answers: Map<string, Answer>; unanswered: number } | { ok: false; error: ConstructorParameters<typeof ToolError>[0] };

async function check(context: ToolContext, addresses: readonly string[], key: string): Promise<Checked> {
  if (addresses.length === 0) return { ok: true, answers: new Map(), unanswered: 0 };
  const ran = await context.tools.call(CHECK_TOOL, { addresses: [...addresses] }, { key });
  if (!ran.ok) return { ok: false, error: ran.error };
  const out = ran.data as { results: Answer[]; unanswered: number };
  await keepChecks(context, dbOf(context), placeOf(context.tenant), out.results);
  return { ok: true, answers: new Map(out.results.map((a) => [a.address, a])), unanswered: out.unanswered };
}

const unavailable = (code: string) => code === 'forbidden' || code === 'not_found';

const VerifyResult = z.object({
  contactId: Id,
  email: z.string().nullable(),
  status: EmailStatusValue.nullable(),
  reason: z.string().nullable(),
  checkedAt: BoundedInstant.nullable(),
  charged: z.boolean(),
});

export interface ImportVerifyRow {
  verify_version?: number;
  verify_status: 'pending' | 'waiting' | 'finished' | null;
  verify_total: number;
  verify_position: number;
  verify_waiting: string | null;
  verify_counts: Record<string, number>;
}

export function verificationOut(row: ImportVerifyRow): z.infer<typeof ImportVerification> | null {
  if (row.verify_status === null) return null;
  const count = (k: string) => Number(row.verify_counts[k] ?? 0);
  return {
    status: row.verify_status,
    waiting: row.verify_waiting,
    total: row.verify_total,
    done: Math.min(row.verify_position, row.verify_total),
    deliverable: count('deliverable'),
    undeliverable: count('undeliverable'),
    risky: count('risky'),
    unknown: count('unknown'),
  };
}

const verifyKey = (importId: string) => `contacts.import-verify:${importId}`;

export async function planImportVerify(context: ToolContext, importId: string, afterMs = 0): Promise<void> {
  const now = context.now();
  await scheduleEvent(dbOf(context), { key: verifyKey(importId), type: DUE_TYPE, data: { importId }, at: new Date(now + afterMs), now, tool: IMPORT_VERIFY_TOOL });
}

export function importVerifyEstimate(input: { verifyEmails?: boolean | undefined; contentBase64: string }) {
  if (input.verifyEmails !== true) return { ...money(0), description: 'Importing Contacts' };
  const content = Buffer.from(input.contentBase64, 'base64');
  let lines = 0;
  for (let i = 0; i < content.length; i += 1) if (content[i] === 10 || (content[i] === 13 && content[i + 1] !== 10)) lines += 1;
  const rowsGuess = Math.max(1, lines);
  return { ...money(rowsGuess * EMAIL_VERIFY_PRICE_MICROS), description: `Verifying the email addresses of up to ${rowsGuess} imported Contacts` };
}

export function verifyTools(): AnyTool[] {
  const verify = recordTool({
    name: 'contacts.emails.verify',
    title: "Verify Contacts' emails",
    description:
      "Checks whether mail to each Contact's primary email would be delivered: deliverable, undeliverable, risky (a catch-all domain, a role or disposable address) or unknown, with the provider's reason. Each address checked is charged to the Wallet; one checked in the last 30 days answers that check again, free. The result shows on the Contact as emailStatus, which contacts.list filters by.",
    input: z.object({ ids: z.array(Id).min(1).max(100) }),
    output: z.object({ results: z.array(VerifyResult), cost: z.object({ amountMicros: z.number().int(), currency: z.string() }).nullable().describe("As the caller reads prices (Email's answer): none where it names none.") }),
    tables: ['contact_email_checks', 'contacts'],
    actionClass: 'irreversible',
    undo: { none: 'A check that was made stays made and charged; the next one replaces it.' },
    permission: { module: 'contacts', action: 'edit' },
    includes: [CHECK_TOOL],
    examples: [{ ids: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      if (hiddenOwn(new Set(context.visibility.hiddenFields)).has('email')) throw forbidden("Your Role hides Contacts' email, so it cannot verify them.");
      const ids = [...new Set(input.ids)];
      const emails = new Map<string, string | null>();
      for (const id of ids) emails.set(id, (await visibleContact(context, place, id)).row.email?.toLowerCase() ?? null);
      const addresses = [...new Set([...emails.values()].filter((e): e is string => e !== null))];
      const checked = await check(context, addresses, 'verify');
      if (!checked.ok) throw unavailable(checked.error.code) ? forbidden(NOT_AVAILABLE, NOT_AVAILABLE_NEXT) : new ToolError(checked.error);
      const billed = new Set<string>();
      let charged = 0;
      let cost: { amountMicros: number; currency: string } | null = money(0);
      const results = ids.map((contactId) => {
        const email = emails.get(contactId) ?? null;
        const a = email === null ? undefined : checked.answers.get(email);
        const first = a !== undefined && a.charged && email !== null && !billed.has(email);
        if (first) {
          billed.add(email);
          charged += 1;
          cost = a.cost === null || cost === null ? null : { amountMicros: cost.amountMicros + a.cost.amountMicros, currency: a.cost.currency };
        }
        const known = a !== undefined && a.result !== 'unknown';
        return { contactId, email, status: a === undefined ? null : statusOf(a.result), reason: known ? a.reason : null, checkedAt: known ? a.checkedAt : null, charged: first };
      });
      context.activity.event({ type: 'contacts.emails.verified', schemaVersion: 1, data: { contactIds: ids, checked: charged } });
      return { results, cost };
    },
  });

  const none = { importId: null, done: 0, status: null };
  const importVerify = recordTool({
    name: IMPORT_VERIFY_TOOL,
    title: "Verify an import's emails",
    description:
      "For the platform's timers only: checks the next batch of the emails of the Contacts an import added or updated (contacts.import.start's verifyEmails), charged per address to the Wallet. When the Wallet cannot cover a batch, the import's checks wait, saying why, and try again later.",
    input: DueEvent,
    output: z.object({ importId: Id.nullable(), done: z.number().int(), status: z.enum(['pending', 'waiting', 'finished']).nullable() }),
    tables: ['contact_imports', 'contact_email_checks', 'contacts'],
    actionClass: 'irreversible',
    undo: { none: 'Checks that were made stay made and charged.' },
    principals: ['system'],
    permission: { module: 'contacts', action: 'create' },
    platformCalls: [CHECK_TOOL],
    examples: [{ eventId: EXAMPLE_ID, type: DUE_TYPE, recordKind: null, recordId: null, data: { importId: EXAMPLE_ID }, activityId: null, occurredAt: '2027-01-18T09:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (!(await takeDue(db, input.eventId))) return kept(context, none);
      const raw = input.data['importId'];
      const importId = typeof raw === 'string' && Id.safeParse(raw).success ? raw : null;
      if (importId === null) return kept(context, none);
      const job = await one<ImportVerifyRow & { batch: string[] | null }>(
        db,
        `SELECT verify_version, verify_status, cardinality(verify_contact_ids) AS verify_total, verify_position, verify_waiting, verify_counts,
                verify_contact_ids[verify_position + 1 : verify_position + $4::int] AS batch FROM contact_imports
          WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE`,
        [place.subAccountId, place.accountId, importId, IMPORT_BATCH],
      );
      if (!job || job.verify_status === null || job.verify_status === 'finished') return kept(context, { ...none, importId });
      const version = job.verify_version ?? 0;
      const save = async (on: ClientBase, next: { status: 'pending' | 'waiting' | 'finished'; position: number; waiting: string | null; counts: Record<string, number> }) => {
        await on.query(
          `UPDATE contact_imports SET verify_status = $4, verify_position = $5, verify_waiting = $6, verify_counts = $7, verify_version = verify_version + 1
            WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
          [place.subAccountId, place.accountId, importId, next.status, next.position, next.waiting, JSON.stringify(next.counts)],
        );
        context.activity.change({
          recordKind: IMPORT_VERIFY_KIND,
          recordId: importId,
          before: json({ status: job.verify_status, position: job.verify_position, waiting: job.verify_waiting, counts: job.verify_counts }),
          after: json(next),
          versionBefore: version,
          versionAfter: version + 1,
        });
      };
      const position = job.verify_position;
      const batch = job.batch ?? [];
      const finish = async (waiting: string | null) => {
        const on = dbOf(context);
        await save(on, { status: 'finished', position, waiting, counts: job.verify_counts });
        await cancelEvents(on, verifyKey(importId));
        context.activity.event({ type: 'contacts.import.verified', schemaVersion: 1, data: { importId, done: position, finished: true } });
        return { importId, done: position, status: 'finished' as const };
      };
      const wait = async (why: string) => {
        await save(dbOf(context), { status: 'waiting', position, waiting: why, counts: job.verify_counts });
        await planImportVerify(context, importId, job.verify_status === 'waiting' ? WALLET_WAIT_AGAIN_MS : WALLET_WAIT_MS);
        context.activity.event({ type: 'contacts.import.verification-waiting', schemaVersion: 1, data: { importId, done: position, reason: why } });
        return { importId, done: position, status: 'waiting' as const };
      };
      if (batch.length === 0) return finish(null);
      const records = await findRecords(db, place, batch);
      const contactRows = await loadRows(db, place, batch);
      const emailOf = new Map<string, string>();
      for (const id of batch) {
        const record = records.get(id);
        const row = contactRows.get(id);
        if (record && record.deletedAt === null && row && row.erasedAt === null && row.email !== null) emailOf.set(id, row.email.toLowerCase());
      }
      const addresses = [...new Set(emailOf.values())];
      const checked = await check(context, addresses, `import-verify:${importId}:${position}`);
      if (!checked.ok) {
        if (unavailable(checked.error.code)) return finish(NOT_AVAILABLE);
        if (checked.error.code === 'quota_exceeded') return wait(checked.error.message);
        return wait('The email verification provider did not answer; the checks try again later.');
      }
      if (checked.unanswered > 0 && ![...checked.answers.values()].some((a) => a.charged)) return wait('The email verification provider did not answer; the checks try again later.');
      const counts: Record<string, number> = { deliverable: 0, undeliverable: 0, risky: 0, unknown: 0, ...job.verify_counts };
      for (const email of emailOf.values()) {
        const status = statusOf(checked.answers.get(email)?.result ?? 'unknown');
        counts[status] = (counts[status] ?? 0) + 1;
      }
      const after = dbOf(context);
      const next = position + batch.length;
      const done = next >= job.verify_total;
      await save(after, { status: done ? 'finished' : 'pending', position: next, waiting: null, counts });
      if (done) await cancelEvents(after, verifyKey(importId));
      else await planImportVerify(context, importId);
      context.activity.event({ type: 'contacts.import.verified', schemaVersion: 1, data: { importId, done: next, finished: done } });
      return { importId, done: next, status: done ? ('finished' as const) : ('pending' as const) };
    },
  });

  return [verify, importVerify];
}
