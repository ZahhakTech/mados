// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, derivedId, forbidden, lockKey, placeOf, type Place, recordTool, rows } from '@mados/record-core';
import { walletRefused } from '@mados/shared';
import { ToolError, recordUsage, uuidv7, type AnyTool, type HeldReservation, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { addressAt } from '../common.ts';
import { loadRow, logChange, REPLY_SETTINGS, type Row, VALIDATION, VALIDATION_SETTINGS } from '../objects.ts';
import type { EmailDeps, ValidationAnswer } from '../providers.ts';
import { Money, ReplySettings, ValidationResult, ValidationSettings } from '../schemas.ts';
import { BoundedInstant } from '@mados/shared/local-time';

async function settingsRow(db: ClientBase, place: Place, table: 'email_reply_settings' | 'email_validation_settings', lock: boolean): Promise<Row> {
  const id = derivedId(table, place.accountId, place.subAccountId);
  if (lock) await db.query(`INSERT INTO ${table} (sub_account_id, account_id, id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [place.subAccountId, place.accountId, id]);
  const row = await loadRow(db, place, table === 'email_reply_settings' ? REPLY_SETTINGS : VALIDATION_SETTINGS, id, { lock });
  if (row) return row;
  return table === 'email_reply_settings' ? { id, version: 0, forward_copy_to: null } : { id, version: 0, enabled: false, risky: 'send', recheck_after_days: RECHECK_AFTER_DAYS };
}

export async function replySettingsOut(db: ClientBase, place: Place, deps: EmailDeps, row: Row): Promise<z.input<typeof ReplySettings>> {
  const domains = await rows<{ id: string; reply_domain: string }>(
    db,
    'SELECT id, reply_domain FROM email_domains WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL ORDER BY created_at, id',
    [place.subAccountId, place.accountId],
  );
  return {
    forwardCopyTo: (row['forward_copy_to'] as string | null) ?? null,
    replyDomains: domains.map((d) => ({ domainId: d.id, replyDomain: d.reply_domain })),
    neutralReplyDomain: deps.zones.neutralReplyDomain,
  };
}

const validationOut = (row: Row, deps: EmailDeps) => ({
  enabled: row['enabled'] === true,
  risky: row['risky'] === 'skip' ? ('skip' as const) : ('send' as const),
  recheckAfterDays: Number(row['recheck_after_days'] ?? RECHECK_AFTER_DAYS),
  available: deps.validation !== null,
  priceMicros: VALIDATION_PRICE_MICROS,
});

export async function validationSettings(db: ClientBase, place: Place, deps: EmailDeps) {
  return validationOut(await settingsRow(db, place, 'email_validation_settings', false), deps);
}

export const VALIDATION_PRICE_MICROS = 2_500;
export const VALIDATION_ITEM = 'email.validation';
async function checkPrice(context: ToolContext): Promise<{ amountMicros: number; currency: string } | null> {
  const ours = { amountMicros: VALIDATION_PRICE_MICROS, currency: 'USD' };
  return ((await context.shownPrices?.([{ item: VALIDATION_ITEM, units: 1 }], [ours])) ?? [ours])[0] ?? null;
}
const shownSettings = async (context: ToolContext, s: ReturnType<typeof validationOut>) => {
  const each = await checkPrice(context);
  return { ...s, priceMicros: each?.currency === 'USD' ? each.amountMicros : null };
};
export const RECHECK_AFTER_DAYS = 30;
export const NOT_AVAILABLE = 'Address checks are not available on this server.';
export const NOT_AVAILABLE_NEXT = 'A validation provider must be set up on the server first; email-validation.settings.get answers available once it is.';

type CheckResult = 'valid' | 'invalid' | 'risky' | 'unknown';
interface Kept {
  result: CheckResult;
  reason: string | null;
  checked_at: Date;
}

async function keptChecks(db: ClientBase, place: Place, addresses: readonly string[], recheckAfterDays: number, now: Date): Promise<Map<string, Kept>> {
  if (addresses.length === 0) return new Map();
  const found = await rows<Kept & { address: string }>(
    db,
    `SELECT address, result, reason, checked_at FROM email_validations
      WHERE sub_account_id = $1 AND account_id = $2 AND address = ANY ($3::text[]) AND result <> 'unknown' AND checked_at > $4`,
    [place.subAccountId, place.accountId, [...addresses], new Date(now.getTime() - recheckAfterDays * 86_400_000)],
  );
  return new Map(found.map((r) => [r.address, r]));
}

async function keepAnswers(context: ToolContext, db: ClientBase, place: Place, answers: readonly ValidationAnswer[], recheckAfterDays: number, now: Date) {
  const charged = new Set<string>();
  const previous = new Map<string, Row & Kept>();
  const known = answers.filter((a) => a.result !== 'unknown');
  if (known.length === 0) return { charged, reused: previous };
  const addresses = known.map((a) => a.address).sort();
  for (const address of addresses) await lockKey(db, 'email-validation', place.subAccountId, address);
  const before = await rows<Row & Kept & { address: string }>(
    db,
    'SELECT * FROM email_validations WHERE sub_account_id = $1 AND account_id = $2 AND address = ANY ($3::text[]) FOR UPDATE',
    [place.subAccountId, place.accountId, addresses],
  );
  for (const row of before) previous.set(row.address, row);
  const kept = await rows<Row & { address: string }>(
    db,
    `INSERT INTO email_validations AS v (sub_account_id, account_id, id, address, result, reason, checked_at)
     SELECT $1, $2, x.id, x.address, x.result, x.reason, $4 FROM jsonb_to_recordset($3::jsonb) AS x(id uuid, address text, result text, reason text)
     ON CONFLICT (sub_account_id, account_id, address) DO UPDATE SET result = excluded.result, reason = excluded.reason, checked_at = excluded.checked_at, version = v.version + 1
       WHERE v.result = 'unknown' OR v.checked_at <= $5
     RETURNING *`,
    [
      place.subAccountId,
      place.accountId,
      JSON.stringify(known.map((a) => ({ id: derivedId('email-validation', place.accountId, place.subAccountId, a.address), address: a.address, result: a.result, reason: a.reason }))),
      now,
      new Date(now.getTime() - recheckAfterDays * 86_400_000),
    ],
  );
  for (const row of kept) {
    logChange(context, VALIDATION, previous.get(row.address) ?? null, row);
    charged.add(row.address);
    previous.delete(row.address);
  }
  return { charged, reused: previous };
}

function answersFor(asked: readonly string[], answers: readonly ValidationAnswer[]): ValidationAnswer[] {
  const need = new Set(asked);
  return answers.map((a) => ({ ...a, address: a.address.toLowerCase() })).filter((a) => need.has(a.address));
}

export async function checkAddress(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  deps: EmailDeps,
  address: string,
  recheckAfterDays: number,
  now: Date,
): Promise<{ result: CheckResult; checkedAt: Date; charged: boolean } | { refused: Extract<HeldReservation, { status: 'refused' }> }> {
  const kept = (await keptChecks(db, place, [address], recheckAfterDays, now)).get(address);
  if (kept) return { result: kept.result, checkedAt: kept.checked_at, charged: false };
  if (deps.validation === null) return { result: 'unknown', checkedAt: now, charged: false };
  const hold = await context.reserve({ item: VALIDATION_ITEM, units: 1 });
  if (hold?.status === 'refused') return { refused: hold };
  const settle = (charged: boolean) => {
    if (hold === null && !charged) return;
    recordUsage(context.activity, {
      key: hold === null ? `email:validation:${derivedId('email-validation', place.accountId, place.subAccountId, address)}:${now.getTime()}` : `email:validation:${hold.id}`,
      item: VALIDATION_ITEM,
      quantity: charged ? 1 : 0,
      ...(hold === null ? {} : { reservationId: hold.id }),
    });
  };
  const answer = answersFor([address], await deps.validation.check([address]))[0];
  if (answer === undefined) {
    settle(false);
    return { result: 'unknown', checkedAt: now, charged: false };
  }
  const saved = await keepAnswers(context, db, place, [answer], recheckAfterDays, now);
  const previous = saved.reused.get(address);
  const charged = previous === undefined && saved.charged.has(address);
  settle(charged);
  if (previous) return { result: previous.result, checkedAt: previous.checked_at, charged: false };
  return { result: answer.result, checkedAt: now, charged };
}

export function settingsTools(deps: EmailDeps): AnyTool[] {
  const replyGet = recordTool({
    name: 'email-reply-settings.get',
    title: 'Read reply settings',
    description: "The address every reply to this Sub-account's email is also copied to (null for none), each sending domain's reply subdomain and our neutral reply domain.",
    input: z.object({}),
    output: ReplySettings,
    tables: [],
    actionClass: 'read',
    permission: { module: 'email', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      return replySettingsOut(db, place, deps, await settingsRow(db, place, 'email_reply_settings', false));
    },
  });

  const reply = recordTool({
    name: 'email-reply-settings.update',
    title: 'Set reply settings',
    description: "Sets the address every reply to this Sub-account's email is also copied to, or null for none. Shows each sending domain's reply subdomain and our neutral reply domain.",
    input: z.object({ forwardCopyTo: z.string().nullable() }),
    output: ReplySettings,
    tables: ['email_reply_settings'],
    actionClass: 'reversible',
    permission: { module: 'email', action: 'manage-settings' },
    examples: [{ forwardCopyTo: 'owner@acme.example' }, { forwardCopyTo: null }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const next = input.forwardCopyTo === null || input.forwardCopyTo.trim() === '' ? null : addressAt('forwardCopyTo', input.forwardCopyTo);
      const current = await settingsRow(db, place, 'email_reply_settings', false);
      if ((current['forward_copy_to'] ?? null) === next) {
        context.activity.keep();
        return replySettingsOut(db, place, deps, current);
      }
      const before = await settingsRow(db, place, 'email_reply_settings', true);
      await db.query('UPDATE email_reply_settings SET forward_copy_to = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        before.id,
        next,
      ]);
      const after = await settingsRow(db, place, 'email_reply_settings', false);
      logChange(context, REPLY_SETTINGS, before, after);
      return replySettingsOut(db, place, deps, after);
    },
  });

  const validationGet = recordTool({
    name: 'email-validation.settings.get',
    title: 'Read address validation',
    description:
      'Whether addresses are checked before bulk sends, whether a risky address still gets the email, how many days a result is reused before an address is checked again, and whether this server can check addresses at all (available) and at what price per address.',
    input: z.object({}),
    output: ValidationSettings,
    tables: [],
    actionClass: 'read',
    permission: { module: 'email', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => shownSettings(context, await validationSettings(dbOf(context), placeOf(context.tenant), deps)),
  });

  const validation = recordTool({
    name: 'email-validation.settings.update',
    title: 'Set address validation',
    description: 'Turns checks of addresses before bulk sends on or off, and chooses whether a risky address still gets the email. Invalid addresses are skipped.',
    input: z.object({ enabled: z.boolean().optional(), risky: z.enum(['send', 'skip']).optional() }),
    output: ValidationSettings,
    tables: ['email_validation_settings'],
    actionClass: 'reversible',
    permission: { module: 'email', action: 'manage-settings' },
    examples: [{ enabled: true }, { risky: 'skip' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const was = validationOut(await settingsRow(db, place, 'email_validation_settings', false), deps);
      const next = { enabled: input.enabled ?? was.enabled, risky: input.risky ?? was.risky };
      if (next.enabled === was.enabled && next.risky === was.risky) {
        context.activity.keep();
        return shownSettings(context, was);
      }
      const before = await settingsRow(db, place, 'email_validation_settings', true);
      await db.query('UPDATE email_validation_settings SET enabled = $4, risky = $5, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        before.id,
        next.enabled,
        next.risky,
      ]);
      const after = await settingsRow(db, place, 'email_validation_settings', false);
      logChange(context, VALIDATION_SETTINGS, before, after);
      return shownSettings(context, validationOut(after, deps));
    },
  });

  const Result = z.object({
    address: z.string(),
    result: ValidationResult,
    reason: z.string().nullable(),
    checkedAt: BoundedInstant,
    charged: z.boolean(),
    cost: Money.nullable(),
  });
  const run = recordTool({
    name: 'email-validation.run',
    title: 'Check addresses',
    description:
      "Use this to check whether mail to email addresses would be delivered: valid, invalid, risky (a catch-all domain, a role or disposable address) or unknown, with the provider's reason. Each address the provider answers is charged to the Wallet; one checked within the recheck period answers that check again, free. An address the provider did not answer is unknown, uncharged, and counted in unanswered.",
    input: z.object({ addresses: z.array(z.string()).min(1).max(100) }),
    output: z.object({ results: z.array(Result), unanswered: z.number().int() }),
    tables: ['email_validations'],
    actionClass: 'irreversible',
    permission: { module: 'email', action: 'manage-settings' },
    spends: {
      estimate: (input) => ({ amountMicros: VALIDATION_PRICE_MICROS * input.addresses.length, currency: 'USD', description: `Checking ${input.addresses.length} email address${input.addresses.length === 1 ? '' : 'es'}` }),
    },
    examples: [{ addresses: ['ada@example.com'] }],
    handler: async (input, context) => {
      const provider = deps.validation;
      if (provider === null) throw forbidden(NOT_AVAILABLE, NOT_AVAILABLE_NEXT);
      const place = placeOf(context.tenant);
      const settings = await validationSettings(dbOf(context), place, deps);
      const addresses = [...new Set(input.addresses.map((raw, i) => addressAt(`addresses.${i}`, raw)))];
      const now = new Date(deps.now());
      const kept = await keptChecks(dbOf(context), place, addresses, settings.recheckAfterDays, now);
      const need = addresses.filter((a) => !kept.has(a));
      let held: Extract<HeldReservation, { status: 'reserved' }> | null = null;
      if (need.length > 0) {
        const hold = await context.reserve({ item: VALIDATION_ITEM, units: need.length });
        if (hold?.status === 'refused') throw new ToolError({ code: 'quota_exceeded', message: hold.message || walletRefused(hold.reason, null) });
        held = hold;
      }
      const answers = need.length === 0 ? [] : answersFor(need, await context.outside(() => provider.check(need), { again: 'reads', limitSeconds: 300 }));
      const at = new Date(deps.now());
      const { charged, reused } = await keepAnswers(context, dbOf(context), place, answers, settings.recheckAfterDays, at);
      const key = `email:validation-run:${context.operationId ?? held?.id ?? uuidv7()}`;
      if (held !== null) recordUsage(context.activity, { key, item: held.item, quantity: charged.size, reservationId: held.id });
      else if (charged.size > 0) recordUsage(context.activity, { key, item: VALIDATION_ITEM, quantity: charged.size });
      const answered = new Map(answers.map((a) => [a.address, a]));
      const each = await checkPrice(context);
      const results = addresses.map((address): z.infer<typeof Result> => {
        const old = kept.get(address) ?? reused.get(address);
        if (old) return { address, result: old.result, reason: old.reason, checkedAt: old.checked_at.toISOString(), charged: false, cost: null };
        const fresh = answered.get(address);
        const paid = charged.has(address);
        return { address, result: fresh?.result ?? 'unknown', reason: fresh?.reason ?? null, checkedAt: at.toISOString(), charged: paid, cost: paid ? each : null };
      });
      if (need.length === 0) context.activity.event({ type: 'email-validation.reused', schemaVersion: 1, data: { count: addresses.length } });
      return { results, unanswered: need.length - answers.length };
    },
  });

  return [replyGet, reply, validationGet, validation, run];
}
