// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DueEvent, cancelEvents, scheduleEvent, takeDue } from '@mados/engine';
import { EXAMPLE_ID, Id, dbOf, invalid, kept, one, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { ToolError, estimateAt, recordUsage, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { competitorRead } from '../metrics.ts';
import { changeRow, insertRow, isoOrNull, logChange, principalOf, type ObjectKind, type Row } from '../objects.ts';
import { answerOf, type Thrown } from '../outside.ts';
import type { BusinessListings, Listing } from '../providers.ts';
import { REPUTATION, notSpamSql } from './common.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

export const COMPETITORS: ObjectKind = {
  kind: 'reputation-competitor',
  table: 'reputation_competitors',
  columns: ['name', 'city', 'provider', 'provider_ref', 'found_name', 'address', 'deleted_at'],
  remove: 'trash',
  stamped: true,
};

export const LOOKUP_ITEM = 'reputation.competitor-lookup';
const LOOKUP_GUIDE_MICROS = 0;
export const MAX_COMPETITORS = 5;
export const REFRESH_TOOL = 'reputation.competitors.refresh';
const REFRESH_KEY = 'reputation-competitors';
const WEEK_MS = 7 * 86_400_000;
const RETRY_MS = 86_400_000;

const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "Each Sub-account's own choice of the businesses it competes with." } as const;

const Competitor = z.object({
  id: Id,
  name: z.string().describe('The name asked for.'),
  city: z.string(),
  foundName: z.string().describe('The business as the data provider lists it.'),
  address: z.string(),
  rating: z.number().nullable().describe('Its public rating, 0 to 5; null when it has none yet.'),
  reviewCount: z.number().int(),
  readAt: BoundedOffsetInstant.nullable().describe('When its figures were last read.'),
  note: z.string().nullable().describe('Why its last weekly reading did not happen; null once read.'),
});

const Comparison = z.object({
  own: z.object({ rating: z.number().nullable(), reviewCount: z.number().int() }).describe("The Sub-account's own rating and count over its live reviews."),
  competitors: z.array(Competitor),
});

const ratingOf = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

function competitorOut(row: Row): z.input<typeof Competitor> {
  return {
    id: row.id,
    name: String(row['name']),
    city: String(row['city']),
    foundName: String(row['found_name']),
    address: String(row['address']),
    rating: ratingOf(row['rating']),
    reviewCount: Number(row['review_count']),
    readAt: isoOrNull(row['read_at']),
    note: typeof row['last_error'] === 'string' ? row['last_error'] : null,
  };
}

async function liveCompetitors(db: ClientBase, place: Place, lock = false): Promise<Row[]> {
  return rows<Row>(db, `SELECT * FROM reputation_competitors WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL ORDER BY created_at, id ${lock ? 'FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
  ]);
}

async function comparison(db: ClientBase, place: Place): Promise<z.input<typeof Comparison>> {
  const own = await one<{ rating: string | null; n: string }>(
    db,
    `SELECT round(avg(r.rating)::numeric, 2) AS rating, count(*) AS n FROM reviews r WHERE r.sub_account_id = $1 AND r.account_id = $2 AND r.removed_at IS NULL AND r.deleted_at IS NULL AND ${notSpamSql('r')}`,
    [place.subAccountId, place.accountId],
  );
  return { own: { rating: ratingOf(own?.rating), reviewCount: Number(own?.n ?? 0) }, competitors: (await liveCompetitors(db, place)).map(competitorOut) };
}

export async function planRefresh(db: ClientBase, place: Place, nowMs: number, at = nowMs + WEEK_MS): Promise<void> {
  const live = await one<{ n: string }>(db, 'SELECT count(*) AS n FROM reputation_competitors WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL', [place.subAccountId, place.accountId]);
  if (Number(live?.n ?? 0) > 0) await scheduleEvent(db, { key: REFRESH_KEY, type: 'reputation.competitors.refresh-due', data: {}, at: new Date(at), now: nowMs, tool: REFRESH_TOOL });
  else await cancelEvents(db, REFRESH_KEY);
}

export async function replanAfterUndo(db: ClientBase, place: Place, was: Row | undefined, row: Row | undefined, nowMs: number): Promise<void> {
  if (!row || !was || (row['deleted_at'] === null) === (was['deleted_at'] === null)) return;
  const live = await one<{ n: string }>(db, 'SELECT count(*) AS n FROM reputation_competitors WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL', [place.subAccountId, place.accountId]);
  const count = Number(live?.n ?? 0);
  if (count === 0 || (count === 1 && row['deleted_at'] === null)) await planRefresh(db, place, nowMs);
}

async function keepReading(context: ToolContext, db: ClientBase, place: Place, id: string, listing: Listing, nowMs: number): Promise<Row | undefined> {
  const found = await rows<Row>(
    db,
    `UPDATE reputation_competitors SET rating = $4, review_count = $5, read_at = $6, last_error = NULL, updated_at = now()
      WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING *`,
    [place.subAccountId, place.accountId, id, listing.rating === null ? null : Math.min(5, Math.max(0, listing.rating)), Math.max(0, Math.round(listing.reviewCount)), new Date(nowMs).toISOString()],
  );
  const row = found[0];
  if (row) context.activity.event(competitorRead(row));
  return row;
}

async function noteMissed(db: ClientBase, place: Place, ids: readonly string[], why: string): Promise<void> {
  if (ids.length === 0) return;
  await db.query('UPDATE reputation_competitors SET last_error = $4, updated_at = now() WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])', [
    place.subAccountId,
    place.accountId,
    [...ids],
    why.slice(0, 1_000),
  ]);
}

const sameText = (a: unknown, b: string): boolean => String(a).trim().toLowerCase() === b.trim().toLowerCase();

export function competitorTools(listings: BusinessListings | undefined): AnyTool[] {
  const Wanted = z.object({ name: z.string().trim().min(1).max(200), city: z.string().trim().min(1).max(200) });

  const update = recordTool({
    name: 'reputation.competitors.update',
    title: 'Choose competitors to compare with',
    description: `Adds competitors by name and city, or removes them by id, up to ${MAX_COMPETITORS} at a time. A data provider finds each new one and reads its public rating and review count, shown beside the Sub-account's own (and over time through metrics.query: reputation.competitor-rating and reputation.competitor-review-count, filtered by competitorId). Each lookup is charged to the Wallet; a business the provider cannot find is refused as not found and costs nothing. Figures are read again every week, charged the same way. With nothing to add or remove it answers the comparison as it stands.`,
    input: z.object({
      add: z.array(Wanted).max(MAX_COMPETITORS, `At most ${MAX_COMPETITORS} competitors are compared.`).optional(),
      remove: z.array(Id).max(MAX_COMPETITORS).optional().describe('Competitors to stop comparing with, by id.'),
    }),
    output: Comparison,
    tables: ['reputation_competitors'],
    actionClass: 'reversible',
    permission: { module: REPUTATION, action: 'edit' },
    spends: {
      estimate: (input, price) =>
        estimateAt(price, [[LOOKUP_ITEM, input.add?.length ?? 0]], { amountMicros: LOOKUP_GUIDE_MICROS * (input.add?.length ?? 0), currency: 'USD', description: `Looking up ${input.add?.length ?? 0} businesses` }),
      reserve: (input) => (input.add === undefined || input.add.length === 0 ? null : { item: LOOKUP_ITEM, units: input.add.length }),
    },
    copy: COPY,
    examples: [{ add: [{ name: 'Northwind', city: 'Nice' }] }, {}],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const nowMs = context.now();
      const live = await liveCompetitors(dbOf(context), place);
      const hadAny = live.length > 0;
      const removing = new Set(input.remove ?? []);
      for (const id of removing) {
        if (!live.some((c) => c.id === id)) throw new ToolError({ code: 'not_found', message: 'Not found.', fields: [{ path: 'remove', message: 'Not found.' }] });
      }
      const staying = live.filter((c) => !removing.has(c.id));
      const asked: { name: string; city: string; index: number }[] = [];
      for (const [index, w] of (input.add ?? []).entries()) {
        if (staying.some((c) => sameText(c['name'], w.name) && sameText(c['city'], w.city))) continue;
        if (asked.some((a) => sameText(a.name, w.name) && sameText(a.city, w.city))) continue;
        asked.push({ ...w, index });
      }
      if (staying.length + asked.length > MAX_COMPETITORS) {
        throw invalid('add', `At most ${MAX_COMPETITORS} competitors are compared, and ${staying.length} already are: remove one first.`);
      }
      const provider = asked.length === 0 ? null : listings;
      if (provider === undefined) throw invalid('add', 'No data provider of business listings is set up here, so competitors cannot be looked up.');
      const found =
        provider === null
          ? []
          : await context.outside(async () => {
              const out: { wanted: (typeof asked)[number]; listing: Listing }[] = [];
              for (const wanted of asked) {
                const answer = await provider.find(wanted.name, wanted.city);
                if (!answer.ok) throw invalid(`add.${wanted.index}`, `The data provider could not look it up: ${answer.reason}`);
                if (answer.listing === null) {
                  const words = `No business named "${wanted.name}" was found in ${wanted.city}.`;
                  throw new ToolError({ code: 'not_found', message: words, fields: [{ path: `add.${wanted.index}`, message: words }] });
                }
                out.push({ wanted, listing: answer.listing });
              }
              return out;
            }, { again: 'reads' });
      const db = dbOf(context);
      const now = await liveCompetitors(db, place, true);
      staying.splice(0, staying.length, ...now.filter((c) => !removing.has(c.id)));
      if (staying.length + found.filter(({ wanted }) => !staying.some((c) => sameText(c['name'], wanted.name) && sameText(c['city'], wanted.city))).length > MAX_COMPETITORS) {
        throw invalid('add', `At most ${MAX_COMPETITORS} competitors are compared, and ${staying.length} already are: remove one first.`);
      }
      let changed = false;
      for (const row of now) {
        if (removing.has(row.id)) changed = (await changeRow(context, db, place, COMPETITORS, row, { deleted_at: new Date(nowMs).toISOString() })).changed || changed;
      }
      for (const { wanted, listing } of found) {
        if (staying.some((c) => sameText(c['name'], wanted.name) && sameText(c['city'], wanted.city))) continue;
        if (provider === null || staying.some((c) => String(c['provider']) === provider.name && String(c['provider_ref']) === listing.ref)) continue;
        const row = await insertRow(db, place, COMPETITORS, {
          id: uuidv7(),
          name: wanted.name,
          city: wanted.city,
          provider: provider.name,
          provider_ref: listing.ref.slice(0, 500),
          found_name: listing.name.slice(0, 500),
          address: listing.address.slice(0, 1_000),
          added_by: principalOf(context),
        });
        staying.push(row);
        changed = true;
        logChange(context, COMPETITORS, null, row);
        await keepReading(context, db, place, row.id, listing, nowMs);
      }
      if (found.length === 0 && !changed) return kept(context, await comparison(db, place));
      const held = context.reservation?.status === 'reserved' ? context.reservation : null;
      if (found.length > 0 || held) {
        recordUsage(context.activity, { key: `marketing:competitor-lookup:${uuidv7()}`, item: LOOKUP_ITEM, quantity: found.length, ...(held ? { reservationId: held.id } : {}) });
      }
      if (!hadAny || staying.length === 0) await planRefresh(db, place, nowMs);
      return comparison(db, place);
    },
  });

  const list = recordTool({
    name: 'reputation.competitors.list',
    title: 'Compare ratings with competitors',
    description: "The competitors compared with, each with its public rating and review count as last read (weekly), beside the Sub-account's own rating and count over its live reviews. Over time: metrics.query with reputation.competitor-rating or reputation.competitor-review-count filtered by competitorId, beside reputation.average-rating.",
    input: z.object({}),
    output: Comparison,
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    copy: COPY,
    examples: [{}],
    handler: async (_input, context) => comparison(dbOf(context), placeOf(context.tenant)),
  });

  const refresh = recordTool({
    name: REFRESH_TOOL,
    title: "Read competitors' figures again",
    description: "For the platform's timers only: every week each competitor's public rating and review count is read again, each lookup charged to the Wallet. A Wallet or spending cap that cannot cover them keeps the last figures, and Needs attention says how to fund it; it is tried again a day later.",
    input: DueEvent,
    output: z.object({ read: z.number().int(), missed: z.number().int(), blocked: z.string().nullable() }),
    tables: ['reputation_competitors'],
    actionClass: 'irreversible',
    undo: { none: 'A reading of public figures stands; the next one replaces it.' },
    principals: ['system'],
    permission: { module: REPUTATION, action: 'edit' },
    copy: COPY,
    examples: [{ eventId: EXAMPLE_ID, type: 'reputation.competitors.refresh-due', recordKind: null, recordId: null, data: {}, activityId: null, occurredAt: '2027-01-18T10:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const none = { read: 0, missed: 0, blocked: null };
      if (!(await takeDue(db, input.eventId))) return kept(context, none);
      const nowMs = context.now();
      const live = await liveCompetitors(db, place, true);
      if (live.length === 0 || listings === undefined) {
        await planRefresh(db, place, nowMs);
        return kept(context, none);
      }
      const ours = live.filter((c) => String(c['provider']) === listings.name);
      const held = ours.length === 0 ? null : await context.reserve({ item: LOOKUP_ITEM, units: ours.length });
      if (held?.status === 'refused') {
        await noteMissed(db, place, ours.map((c) => c.id), held.message);
        context.activity.event({ type: 'reputation.competitors.refresh-blocked', schemaVersion: 1, data: { reason: held.reason, competitors: ours.length } });
        await planRefresh(db, place, nowMs, nowMs + RETRY_MS);
        return { read: 0, missed: ours.length, blocked: held.reason };
      }
      const answers = await context.outside(async () => {
        const out = new Map<string, Awaited<ReturnType<BusinessListings['read']>> | Thrown>();
        for (const competitor of ours) out.set(competitor.id, await answerOf(() => listings.read(String(competitor['provider_ref']))));
        return out;
      }, { again: 'reads' });
      const tx = dbOf(context);
      let read = 0;
      let missed = 0;
      for (const competitor of ours) {
        const answer = answers.get(competitor.id) ?? { ok: false as const, reason: 'It was not read.' };
        if (answer.ok && answer.listing !== null) {
          await keepReading(context, tx, place, competitor.id, answer.listing, nowMs);
          read++;
        } else {
          await noteMissed(tx, place, [competitor.id], answer.ok ? 'The data provider no longer lists this business; its last figures stay.' : `The data provider could not read it: ${answer.reason}`);
          missed++;
        }
      }
      recordUsage(context.activity, {
        key: `marketing:competitor-refresh:${input.eventId}`,
        item: LOOKUP_ITEM,
        quantity: read,
        ...(held?.status === 'reserved' ? { reservationId: held.id } : {}),
      });
      await planRefresh(tx, place, nowMs);
      return { read, missed, blocked: null };
    },
  });

  return [update, list, refresh];
}
