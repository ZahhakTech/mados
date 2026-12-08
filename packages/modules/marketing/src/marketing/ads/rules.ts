// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DueEvent, cancelEvents, scheduleEvent, takeDue } from '@mados/engine';
import { EXAMPLE_ID, Id, dbOf, invalid, kept, notFound, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { fixPage, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { changeRow, insertRow, isoOrNull, loadRow, logChange, principalOf, sameStored, text, undoTarget, type ObjectKind, type Row } from '../../objects.ts';
import type { AdLevel, Refusal } from '../../providers.ts';
import { CAMPAIGN, MARKETING } from '../common.ts';
import { AD, AD_ACCOUNT, adAccountHere, adAccountRevoked, connection, makesAdsOf, readWholeNext, statusOfDelivery, type AdNetworks } from './common.ts';
import { AD_CAMPAIGN, AD_SET, figuresBy, type FiguresOut } from './levels.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "A rule watches one Sub-account's own ad account." } as const;
export const RULE_TOOL = 'ad-rules.check';
const EVERY_MS = 60 * 60_000;

export const AD_RULE: ObjectKind = {
  kind: 'ad-rule',
  table: 'ad_rules',
  columns: ['ad_account_id', 'name', 'level', 'target_ids', 'metric', 'op', 'value', 'days', 'action', 'active', 'set_by', 'deleted_at'],
  remove: 'trash',
  stamped: true,
};

const Metric = z.enum(['cost-per-lead', 'cost-per-conversion', 'cpc', 'ctr', 'spend', 'leads', 'conversions', 'clicks', 'impressions']);
type MetricName = z.infer<typeof Metric>;
const Level = z.enum(['campaign', 'ad-set', 'ad']);
const MONEY: readonly MetricName[] = ['cost-per-lead', 'cost-per-conversion', 'cpc', 'spend'];

const LastRun = z
  .object({
    at: BoundedOffsetInstant,
    matched: z.array(z.object({ id: Id, name: z.string(), value: z.number().nullable() })),
    paused: z.array(Id),
    failed: z.array(z.object({ id: Id, reason: z.string() })),
  })
  .nullable();

export const AdRule = z.object({
  id: Id,
  adAccountId: Id,
  name: z.string(),
  level: Level,
  targetIds: z.array(Id).describe('The objects it watches; empty for every one of its level in the ad account.'),
  metric: Metric,
  op: z.enum(['above', 'below']),
  value: z.number().describe("Money in micros of the ad account's currency (cost per lead, per conversion, CPC, spend), CTR in percent, else a count."),
  days: z.number().int().describe('Over the last this many days, today included, in the ad account\'s time zone.'),
  action: z.enum(['pause', 'notify']),
  active: z.boolean(),
  lastRun: LastRun.describe('What its last hourly check found and did.'),
  createdAt: BoundedOffsetInstant,
});

function ruleOut(row: Row): z.input<typeof AdRule> {
  const last = LastRun.safeParse(row['last_run']);
  return {
    id: row.id,
    adAccountId: String(row['ad_account_id']),
    name: text(row['name']),
    level: Level.parse(row['level']),
    targetIds: Array.isArray(row['target_ids']) ? (row['target_ids'] as string[]) : [],
    metric: Metric.parse(row['metric']),
    op: row['op'] === 'below' ? 'below' : 'above',
    value: Number(row['value']),
    days: Number(row['days']),
    action: row['action'] === 'notify' ? 'notify' : 'pause',
    active: row['active'] === true,
    lastRun: last.success ? last.data : null,
    createdAt: isoOrNull(row['created_at']) ?? new Date(0).toISOString(),
  };
}

async function keepRuleCheck(db: ClientBase, context: ToolContext, rule: Row, at?: number): Promise<void> {
  const key = `${RULE_TOOL}:${rule.id}`;
  if (rule['active'] !== true || rule['deleted_at'] !== null) {
    await cancelEvents(db, key);
    return;
  }
  const now = context.now();
  await scheduleEvent(db, { key, type: 'ad-rules.check-due', data: { ruleId: rule.id }, at: new Date(at ?? now + EVERY_MS), now, tool: RULE_TOOL });
}

function daysBack(now: number, timeZone: string, back: number): { from: string; to: string } {
  const day = (ms: number) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  return { from: day(now - back * 86_400_000), to: day(now) };
}

export function valueOf(metric: MetricName, f: FiguresOut): number | null {
  const cost = (per: number | null) => (per !== null ? per : f.spendMicros > 0 ? Number.POSITIVE_INFINITY : null);
  switch (metric) {
    case 'cost-per-lead':
      return cost(f.costPerLeadMicros);
    case 'cost-per-conversion':
      return cost(f.costPerConversionMicros);
    case 'cpc':
      return cost(f.cpcMicros);
    case 'ctr':
      return f.ctr;
    case 'spend':
      return f.spendMicros;
    case 'leads':
      return f.leads;
    case 'conversions':
      return f.conversions;
    case 'clicks':
      return f.clicks;
    case 'impressions':
      return f.impressions;
  }
}

const KIND: Record<AdLevel, ObjectKind> = { campaign: AD_CAMPAIGN, 'ad-set': AD_SET, ad: AD };

async function targetsOf(db: ClientBase, place: Place, rule: Row): Promise<{ row: Row; name: string }[]> {
  const ids = Array.isArray(rule['target_ids']) && (rule['target_ids'] as string[]).length > 0 ? (rule['target_ids'] as string[]) : null;
  const level = Level.parse(rule['level']);
  if (level === 'ad') {
    const found = await rows<Row & { label: string }>(
      db,
      `SELECT a.*, c.name AS label FROM ads a JOIN campaigns c ON c.sub_account_id = a.sub_account_id AND c.account_id = a.account_id AND c.id = a.id
        WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.ad_account_id = $3 AND c.deleted_at IS NULL AND ($4::uuid[] IS NULL OR a.id = ANY ($4::uuid[])) ORDER BY a.id`,
      [place.subAccountId, place.accountId, rule['ad_account_id'], ids],
    );
    return found.map((r) => ({ row: r, name: text(r.label) }));
  }
  const table = KIND[level].table;
  const found = await rows<Row>(db, `SELECT * FROM ${table} WHERE sub_account_id = $1 AND account_id = $2 AND ad_account_id = $3 AND deleted_at IS NULL AND ($4::uuid[] IS NULL OR id = ANY ($4::uuid[])) ORDER BY id`, [
    place.subAccountId,
    place.accountId,
    rule['ad_account_id'],
    ids,
  ]);
  return found.map((r) => ({ row: r, name: text(r['name']) }));
}

async function matches(db: ClientBase, place: Place, rule: Row, account: Row, now: number): Promise<{ row: Row; name: string; value: number | null }[]> {
  const targets = await targetsOf(db, place, rule);
  const level = Level.parse(rule['level']);
  const period = daysBack(now, String(account['time_zone']), Number(rule['days']) - 1);
  const figures = await figuresBy(db, place, level, targets.map((t) => t.row.id), period);
  const metric = Metric.parse(rule['metric']);
  const threshold = Number(rule['value']);
  const out: { row: Row; name: string; value: number | null }[] = [];
  for (const t of targets) {
    const f = figures.get(t.row.id);
    const value = f ? valueOf(metric, f) : null;
    if (value === null) continue;
    if (rule['op'] === 'below' ? value < threshold : value > threshold) out.push({ ...t, value: Number.isFinite(value) ? value : null });
  }
  return out;
}

const shown = (metric: MetricName, value: number, currency: string) => (MONEY.includes(metric) ? `${(value / 1_000_000).toFixed(2)} ${currency}` : metric === 'ctr' ? `${value}%` : String(value));

export function ruleTools(networks: AdNetworks): AnyTool[] {
  const Fields = {
    name: z.string().trim().min(1).max(200),
    level: Level.describe('What it watches: Ad campaigns, Ad sets or Ads.'),
    targetIds: z.array(Id).max(200).optional().describe('Only these objects of its level; every one in the ad account when absent.'),
    metric: Metric.describe('cost-per-lead, cost-per-conversion, cpc, spend (money), ctr (percent), or a count: leads, conversions, clicks, impressions.'),
    op: z.enum(['above', 'below']),
    value: z.number().min(0).max(1e15).describe("Money in micros of the ad account's currency (25,000,000 is 25), CTR in percent, else a count."),
    days: z.number().int().min(1).max(90).describe("Over the last this many days, today included, in the ad account's time zone."),
    action: z.enum(['pause', 'notify']).optional().describe('pause (the default) pauses each object that passes it at its network; notify only tells whoever set the rule.'),
    active: z.boolean().optional(),
  };

  const checkTargets = async (db: ClientBase, place: Place, adAccountId: string, level: AdLevel, ids: readonly string[]) => {
    if (ids.length === 0) return;
    const found = await targetsOf(db, place, { id: '', version: 1, level, target_ids: [...ids], ad_account_id: adAccountId });
    const known = new Set(found.map((f) => f.row.id));
    const missing = ids.findIndex((id) => !known.has(id));
    if (missing !== -1) throw invalid(`targetIds.${missing}`, `Not found among this ad account's ${level === 'campaign' ? 'Ad campaigns' : level === 'ad-set' ? 'Ad sets' : 'ads'}.`);
  };

  const create = recordTool({
    name: 'ad-rules.create',
    title: 'Add an ad rule',
    description:
      "Adds a rule over an ad account's Ad campaigns, Ad sets or ads, checked every hour: when a figure over the last days passes a value (cost per lead above 25 over 3 days, CTR below 1% over 7), each object that passes it is paused at its network, or (action notify) whoever set it is told. A cost with nothing to divide by (spend and no leads) counts as above any value. It never raises spend.",
    input: z.object({ adAccountId: Id, ...Fields }),
    output: AdRule,
    tables: ['ad_rules'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'publish' },
    copy: COPY,
    examples: [{ adAccountId: EXAMPLE_ID, name: 'Pause costly leads', level: 'ad', metric: 'cost-per-lead', op: 'above', value: 25_000_000, days: 3 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const account = await adAccountHere(context, db, place, networks, input.adAccountId);
      await checkTargets(db, place, account.id, input.level, input.targetIds ?? []);
      const row = await insertRow(db, place, AD_RULE, {
        id: uuidv7(),
        ad_account_id: account.id,
        name: input.name,
        level: input.level,
        target_ids: [...new Set(input.targetIds ?? [])],
        metric: input.metric,
        op: input.op,
        value: input.value,
        days: input.days,
        action: input.action ?? 'pause',
        active: input.active ?? true,
        set_by: principalOf(context),
      });
      logChange(context, AD_RULE, null, row);
      await keepRuleCheck(db, context, row);
      return ruleOut(row);
    },
  });

  const update = recordTool({
    name: 'ad-rules.update',
    title: 'Change an ad rule',
    description: 'Changes an ad rule, turns it off (active false) or on, or puts it in the trash (deleted true); undo puts it back as it was.',
    input: z.object({
      id: Id,
      name: Fields.name.optional(),
      level: Fields.level.optional(),
      targetIds: Fields.targetIds,
      metric: Fields.metric.optional(),
      op: Fields.op.optional(),
      value: Fields.value.optional(),
      days: Fields.days.optional(),
      action: Fields.action,
      active: Fields.active,
      deleted: z.boolean().optional().describe('true puts it in the trash; undo brings it back.'),
    }),
    output: AdRule,
    tables: ['ad_rules'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'publish' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, value: 30_000_000 }, { id: EXAMPLE_ID, active: false }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await loadRow(db, place, AD_RULE, input.id, true);
      if (!before || before['deleted_at'] !== null) throw notFound();
      const account = await adAccountHere(context, db, place, networks, String(before['ad_account_id']));
      const level = input.level ?? Level.parse(before['level']);
      const targets = input.targetIds ?? (input.level === undefined ? (before['target_ids'] as string[]) : []);
      await checkTargets(db, place, account.id, level, targets);
      const values: Record<string, unknown> = {};
      for (const [field, column] of [
        ['name', 'name'],
        ['level', 'level'],
        ['metric', 'metric'],
        ['op', 'op'],
        ['value', 'value'],
        ['days', 'days'],
        ['action', 'action'],
        ['active', 'active'],
      ] as const) {
        if (input[field] !== undefined) values[column] = input[field];
      }
      if (input.targetIds !== undefined || input.level !== undefined) values['target_ids'] = [...new Set(targets)];
      if (input.deleted !== undefined) values['deleted_at'] = input.deleted ? new Date(context.now()).toISOString() : null;
      const was: Row = { ...before, value: Number(before['value']) };
      if (!Object.entries(values).some(([column, value]) => !sameStored(was[column], value))) return kept(context, ruleOut(before));
      const { row } = await changeRow(context, db, place, AD_RULE, was, { ...values, set_by: principalOf(context) });
      await keepRuleCheck(db, context, row);
      return ruleOut(row);
    },
  });

  const list = recordTool({
    name: 'ad-rules.list',
    title: 'List ad rules',
    description: "The Sub-account's ad rules, of one ad account or all, with what each last check found and did.",
    input: z.object({ adAccountId: Id.optional() }),
    output: z.object({ rules: z.array(AdRule) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.adAccountId !== undefined) await adAccountHere(context, db, place, networks, input.adAccountId);
      const found = await rows<Row>(db, 'SELECT * FROM ad_rules WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND ($3::uuid IS NULL OR ad_account_id = $3) ORDER BY created_at DESC, id DESC', [
        place.subAccountId,
        place.accountId,
        input.adAccountId ?? null,
      ]);
      const out = [];
      for (const r of found) {
        try {
          await adAccountHere(context, db, place, networks, String(r['ad_account_id']));
          out.push(ruleOut(r));
        } catch {
        }
      }
      return { rules: out };
    },
  });

  const check = recordTool({
    name: RULE_TOOL,
    title: 'Check an ad rule',
    description: "For the platform's timers only: every hour an active ad rule reads its objects' figures and pauses each that passes it at its network (or tells whoever set it).",
    input: DueEvent,
    output: z.object({ ruleId: Id.nullable(), matched: z.number().int(), paused: z.number().int(), failed: z.number().int() }),
    tables: ['ad_rules', 'ad_campaigns', 'ad_sets', 'ads', 'campaigns'],
    actionClass: 'irreversible',
    undo: { none: 'What it paused is resumed with ad-campaigns.pause, ad-sets.pause or ads.pause (paused false).' },
    principals: ['system'],
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{ eventId: EXAMPLE_ID, type: 'ad-rules.check-due', recordKind: null, recordId: null, data: { ruleId: EXAMPLE_ID }, activityId: null, occurredAt: '2027-01-18T10:00:00.000Z' }],
    handler: async (input, context) => {
      let db = dbOf(context);
      const place = placeOf(context.tenant);
      const none = { ruleId: null, matched: 0, paused: 0, failed: 0 };
      if (!(await takeDue(db, input.eventId))) return kept(context, none);
      const id = typeof input.data['ruleId'] === 'string' && Id.safeParse(input.data['ruleId']).success ? input.data['ruleId'] : null;
      const rule = id === null ? undefined : await loadRow(db, place, AD_RULE, id);
      if (!rule || rule['active'] !== true || rule['deleted_at'] !== null) return kept(context, { ...none, ruleId: id });
      await keepRuleCheck(db, context, rule);
      const account = await loadRow(db, place, AD_ACCOUNT, String(rule['ad_account_id']));
      if (!account || account['status'] !== 'connected') return kept(context, { ...none, ruleId: rule.id });
      const now = context.now();
      const found = await matches(db, place, rule, account, now);
      const level = Level.parse(rule['level']);
      const running = found.filter((m) => typeof m.row['external_ref'] === 'string' && ['active', 'in-review'].includes(String(m.row['delivery'])));
      const readOnly = rule['action'] === 'pause' && makesAdsOf(account) === 'no';
      const pausing = rule['action'] === 'pause' && !readOnly ? running : [];
      const label = networks.get(String(account['network']))?.label ?? String(account['network']);
      const failed: { id: string; reason: string }[] = readOnly ? running.map((m) => ({ id: m.row.id, reason: `${String(account['name'])} may only read ads at ${label}, so this rule cannot pause them there.` })) : [];
      const paused: string[] = [];
      let revoked: string | null = null;
      if (pausing.length > 0) {
        const { network, token, ref } = await connection(context, db, networks, account);
        const asks = pausing.map((m) => ({ id: m.row.id, externalRef: String(m.row['external_ref']) }));
        const answers = await context.outside(async () => {
          const out: { id: string; answer: { ok: true } | Refusal }[] = [];
          for (const a of asks) out.push({ id: a.id, answer: await network.setStatus(token, ref, a.externalRef, 'paused', level) });
          return out;
        }, { again: 'checks-first' });
        db = dbOf(context);
        for (const { id: objectId, answer } of answers) {
          if (answer.ok) {
            paused.push(objectId);
            continue;
          }
          failed.push({ id: objectId, reason: answer.reason });
          if (answer.revoked) revoked = answer.reason;
        }
        if (revoked !== null) adAccountRevoked(context, place, networks, account, revoked);
        if (paused.length > 0) await readWholeNext(db, place, account.id);
        for (const objectId of paused) {
          const kind = KIND[level];
          const row = await loadRow(db, place, kind, objectId, true);
          if (!row || row['delivery'] === 'paused') continue;
          await changeRow(context, db, place, kind, row, { delivery: 'paused', delivery_reason: `Paused by the rule "${text(rule['name'])}".` }, { observed: true });
          if (level === 'ad') {
            const calendar = await loadRow(db, place, CAMPAIGN, objectId, true);
            if (calendar) await changeRow(context, db, place, CAMPAIGN, calendar, { status: statusOfDelivery('paused') }, { observed: true });
          }
        }
      }
      const at = new Date(now).toISOString();
      const lastRun = { at, matched: found.map((m) => ({ id: m.row.id, name: m.name, value: m.value })), paused, failed };
      await db.query('UPDATE ad_rules SET last_run = $4::jsonb WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, rule.id, JSON.stringify(lastRun)]);
      const metric = Metric.parse(rule['metric']);
      const currency = String(account['currency']);
      const told = rule['action'] === 'notify' ? running : found.filter((m) => paused.includes(m.row.id));
      const setBy = String(rule['set_by']);
      if (told.length > 0) {
        const named = told.slice(0, 5).map((m) => `${m.name} (${m.value === null ? 'no figure' : shown(metric, m.value, currency)})`).join(', ');
        context.activity.event({
          type: 'marketing.ad-rule.fired',
          schemaVersion: 1,
          data: {
            ruleId: rule.id,
            action: String(rule['action']),
            objects: told.map((m) => m.row.id),
            ...(setBy.startsWith('user:')
              ? { notify: { userIds: [setBy.slice('user:'.length)], kind: 'record.changed', title: `${rule['action'] === 'pause' ? 'Paused by' : 'Flagged by'} the ad rule "${text(rule['name'])}"`, body: `${named}${told.length > 5 ? ` and ${told.length - 5} more` : ''}: ${metric} ${String(rule['op'])} ${shown(metric, Number(rule['value']), currency)} over ${String(rule['days'])} days.`, recordId: rule.id } }
              : {}),
          },
        });
      }
      if (failed.length > 0) {
        context.activity.event({
          type: 'marketing.ad-rule.failed',
          schemaVersion: 1,
          data: {
            ruleId: rule.id,
            attention: {
              key: `ad-rule-failed:ad-rule:${rule.id}`,
              kind: 'ad-rule-failed',
              title: `The ad rule "${text(rule['name'])}" could not pause ${failed.length === 1 ? 'one of its objects' : `${failed.length} of its objects`}`,
              detail: readOnly
                ? `${failed[0]?.reason ?? ''} Pause them in ${label}'s own ad manager now, and connect the ad account again with the right to manage ads so the rule can protect it.`
                : `${failed[0]?.reason ?? ''} It tries again at its next hourly check; pause them by hand meanwhile.`,
              about: { kind: AD_RULE.kind, id: rule.id },
              fix: readOnly
                ? { label: 'Connect the ad account again', tool: null, input: null, url: fixPage(context.tenant.subAccountId, 'settings/ad-accounts') }
                : { label: 'Review the rule', tool: 'ad-rules.update', input: { id: rule.id }, url: fixPage(context.tenant.subAccountId, 'marketing/ads/rules') },
              right: { module: MARKETING, action: 'publish' },
            },
          },
        });
      }
      const failedLast = (rule['last_run'] as { failed?: unknown } | null)?.failed;
      const failedBefore = Array.isArray(failedLast) && failedLast.length > 0;
      if (failed.length === 0 && failedBefore && rule['action'] === 'pause') {
        context.activity.event({ type: 'marketing.ad-rule.recovered', schemaVersion: 1, data: { ruleId: rule.id, attentionResolved: `ad-rule-failed:ad-rule:${rule.id}` } });
      }
      const out = { ruleId: rule.id, matched: found.length, paused: paused.length, failed: failed.length };
      return context.activity.recorded ? out : kept(context, out);
    },
  });

  return [create, update, list, check];
}

export const adRuleUndo = (now: () => number) =>
  undoTarget(AD_RULE, {
    after: async (db, _place, _was, row) => {
      if (!row) return;
      const key = `${RULE_TOOL}:${row.id}`;
      if (row['active'] !== true || row['deleted_at'] !== null) await cancelEvents(db, key);
      else await scheduleEvent(db, { key, type: 'ad-rules.check-due', data: { ruleId: row.id }, at: new Date(now() + EVERY_MS), now: now(), tool: RULE_TOOL });
    },
  });
