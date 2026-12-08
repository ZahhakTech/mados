// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Id, dbOf, invalid, kept, placeOf, recordTool, rows, type Place, type RecordUndoTarget } from '@mados/record-core';
import { ToolError, sameValue, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { holdOutsideAgents } from '../agents.ts';
import { changeRow, insertRow, loadRow, type ObjectKind, type Row } from '../objects.ts';
import { WEEKDAYS, type BusinessChange, type BusinessDetails, type BusinessProfilePort, type ReviewSite } from '../providers.ts';
import { REPUTATION, SOURCE, sourceRevoked, tokenOf, type Sites } from './common.ts';
import { BoundedLocalDate } from '@mados/shared/local-time';


export const PROFILE: ObjectKind = {
  kind: 'business-profile',
  table: 'business_profiles',
  columns: ['details', 'pending_review'],
  remove: { pending_review: false },
  stamped: true,
};

const Time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'A time as HH:MM, such as 09:00.');
const Span = z.object({ opens: Time, closes: Time });
const RegularTime = z.union([Time, z.literal('24:00')]);
const Day = z.array(z.object({ opens: RegularTime, closes: RegularTime, closeDay: z.enum(WEEKDAYS).optional() }));
const Hours = z.object(Object.fromEntries(WEEKDAYS.map((d) => [d, Day.optional()])) as Record<(typeof WEEKDAYS)[number], z.ZodOptional<typeof Day>>);
const Special = z.object({ date: BoundedLocalDate, spans: z.array(Span).max(4).describe('Empty: closed that day.') });

const Details = z.object({
  name: z.string(),
  categories: z.array(z.string()).describe('The primary category first.'),
  hours: Hours.describe("Each day's opening spans; a day left out has none set, an empty list is closed."),
  specialHours: z.array(Special),
  description: z.string(),
  phone: z.string().nullable(),
  website: z.string().nullable(),
  photos: z.array(z.object({ url: z.string(), kind: z.string() })),
});

const Profile = z.object({
  sourceId: Id,
  site: z.string(),
  siteLabel: z.string(),
  details: Details,
  pendingReview: z.boolean().describe('A change waits for the provider\'s review before it shows publicly.'),
  completeness: z.number().int().describe('0 to 100: how much of what customers look for the profile holds.'),
  suggestions: z.array(z.string()),
});

function completenessOf(d: BusinessDetails): { completeness: number; suggestions: string[] } {
  const unset = WEEKDAYS.filter((day) => d.hours[day] === undefined);
  const items: [number, string][] = [
    [d.name.trim() !== '' ? 1 : 0, 'Add the business name.'],
    [d.categories.length > 0 ? 1 : 0, 'Choose a primary category.'],
    [d.categories.length > 1 ? 1 : 0, 'Add more categories that describe the business.'],
    [(WEEKDAYS.length - unset.length) / WEEKDAYS.length, `Set opening hours for ${unset.join(', ')}.`],
    [d.description.trim().length >= 100 ? 1 : 0, 'Write a description of at least 100 characters.'],
    [d.phone !== null && d.phone.trim() !== '' ? 1 : 0, 'Add a phone number.'],
    [d.website !== null && d.website.trim() !== '' ? 1 : 0, 'Add a website.'],
    [d.photos.length >= 3 ? 1 : 0, 'Add at least 3 photos.'],
  ];
  const done = items.reduce((sum, [share]) => sum + share, 0);
  return { completeness: Math.round((done / items.length) * 100), suggestions: items.filter(([share]) => share < 1).map(([, words]) => words) };
}

interface Found {
  source: Row;
  site: ReviewSite;
  port: BusinessProfilePort;
}

async function profileSource(context: ToolContext, db: ClientBase, place: Place, sites: Sites, sourceId: string | undefined, what: string): Promise<Found> {
  const candidates = await rows<Row>(
    db,
    `SELECT * FROM review_sources WHERE sub_account_id = $1 AND account_id = $2 AND status <> 'disconnected' AND ($3::uuid IS NULL OR id = $3) ORDER BY connected_at, id`,
    [place.subAccountId, place.accountId, sourceId ?? null],
  );
  for (const source of candidates) {
    const site = sites.get(String(source['site']));
    const port = site?.profile;
    if (!site || !port) continue;
    holdOutsideAgents(context, { label: site.label, closed: site.closedToOutsideAgents, ownCredentials: source['own_credentials'] === true }, what);
    return { source, site, port };
  }
  if (sourceId !== undefined) {
    if (candidates.length === 0) throw new ToolError({ code: 'not_found', message: 'Not found.', fields: [{ path: 'sourceId', message: 'Not found.' }] });
    throw invalid('sourceId', 'That review site keeps no business profile to edit.');
  }
  throw invalid('sourceId', 'No business profile is connected; connect one in Reputation first.');
}

function refused(source: Row, answer: { reason: string; revoked?: true }, call?: { context: ToolContext; place: Place; sites: Sites }): never {
  if (answer.revoked) {
    if (call !== undefined) sourceRevoked(call.context, call.place, call.sites, source, answer.reason);
    throw new ToolError({ code: 'invalid_input', message: `${String(source['name'])} took back our access: ${answer.reason} An Admin must connect it again.`, fields: [{ path: 'sourceId', message: answer.reason }], waitsFor: { kind: 'review-source', id: source.id } });
  }
  throw invalid('sourceId', `The provider refused: ${answer.reason}`);
}

function profileOut(found: Found, details: BusinessDetails, pendingReview: boolean): z.input<typeof Profile> {
  return { sourceId: found.source.id, site: found.site.name, siteLabel: found.site.label, details, pendingReview, ...completenessOf(details) };
}

const detailsOf = (row: Row): BusinessDetails => row['details'] as BusinessDetails;

const SourceRef = { sourceId: Id.optional().describe('Which connected business profile; the first one when absent.') };

const UpdateInput = z.object({
  ...SourceRef,
  name: z.string().trim().min(1).max(200).optional(),
  categories: z.array(z.string().trim().min(1).max(100)).min(1).max(10).optional().describe('The primary category first.'),
  hours: Hours.optional(),
  specialHours: z.array(Special).max(100).optional().describe('Replaces the special hours.'),
  description: z.string().max(750).optional(),
  phone: z.string().trim().max(40).nullable().optional(),
  website: z.url().max(2_000).nullable().optional(),
});

function changeAsked(
  input: z.output<typeof UpdateInput>,
  before: BusinessDetails,
): BusinessChange {
  const change: BusinessChange = {};
  if (input.name !== undefined && input.name !== before.name) change.name = input.name;
  if (input.categories !== undefined && !sameValue(input.categories, before.categories)) change.categories = input.categories;
  if (input.hours !== undefined) {
    const hours = { ...before.hours };
    for (const day of WEEKDAYS) {
      const spans = input.hours[day];
      if (spans !== undefined) hours[day] = spans;
    }
    if (!sameValue(hours, before.hours)) change.hours = hours;
  }
  if (input.specialHours !== undefined && !sameValue(input.specialHours, before.specialHours)) change.specialHours = input.specialHours;
  if (input.description !== undefined && input.description !== before.description) change.description = input.description;
  if (input.phone !== undefined && input.phone !== before.phone) change.phone = input.phone;
  if (input.website !== undefined && input.website !== before.website) change.website = input.website;
  return change;
}

/** @outside */
async function sendBack(port: BusinessProfilePort, token: string, ref: string, source: Row, change: BusinessChange): Promise<void> {
  const answer = await port.update(token, ref, change);
  if (!answer.ok) refused(source, answer);
}

export function profileUndo(sites: Sites): RecordUndoTarget {
  return {
    right: { module: REPUTATION, action: 'manage-settings' },
    async lockVersion(db, place, id) {
      const row = await loadRow(db, place, PROFILE, id, true);
      return row ? Number(row.version) : null;
    },
    async mayUndo(context, place, id) {
      const source = await loadRow(dbOf(context), place, SOURCE, id);
      const site = source ? sites.get(String(source['site'])) : undefined;
      if (source && site) holdOutsideAgents(context, { label: site.label, closed: site.closedToOutsideAgents, ownCredentials: source['own_credentials'] === true }, 'its business profile');
    },
    async provider(db, place, id, state) {
      const source = await loadRow(db, place, SOURCE, id);
      const port = source ? sites.get(String(source['site']))?.profile : undefined;
      if (!source || !port) throw invalid('id', 'Its business profile is no longer connected, so nothing can be sent back.');
      const was = (state as { details?: BusinessDetails } | null)?.details;
      if (!was) throw invalid('id', 'There is no earlier version to send back.');
      const token = await tokenOf(db, source);
      const ref = String(source['external_ref']);
      const current = await loadRow(db, place, PROFILE, id);
      if (!current) throw invalid('id', 'There is no saved version to undo.');
      const after = detailsOf(current);
      const change = changeAsked(was, after);
      if (!sameValue(was.hours, after.hours)) change.hours = was.hours;
      return () => sendBack(port, token, ref, source, change);
    },
    async restore(db, place, id, state) {
      const earlier = state as { details?: BusinessDetails; pending_review?: unknown } | null;
      const was = earlier?.details;
      if (!was) throw invalid('id', 'There is no earlier version to send back.');
      const row = await keepDetails(db, place, id, was, earlier?.pending_review === true);
      return { version: Number(row.version) };
    },
  };
}

async function keepDetails(db: ClientBase, place: Place, id: string, details: BusinessDetails, pendingReview: boolean): Promise<Row> {
  const found = await rows<Row>(
    db,
    `UPDATE business_profiles SET details = $4::jsonb, pending_review = $5, updated_at = now(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING *`,
    [place.subAccountId, place.accountId, id, JSON.stringify(details), pendingReview],
  );
  const row = found[0];
  if (!row) throw invalid('id', 'Its business profile is no longer kept here.');
  return row;
}

export function profileTools(sites: Sites): AnyTool[] {
  const get = recordTool({
    name: 'business-profile.get',
    title: 'See the business profile',
    description:
      "The connected business profile's details as its provider shows them: name, categories, hours, special hours, description, phone, website and photos, with a completeness score and suggestions, and whether a change waits for the provider's review. Closed to outside agents unless the customer connected its own developer credentials.",
    input: z.object(SourceRef),
    output: Profile,
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "Each business's own public profile, kept at its provider." },
    examples: [{}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const found = await profileSource(context, db, placeOf(context.tenant), sites, input.sourceId, 'its business profile');
      const { port } = found;
      const token = await tokenOf(db, found.source);
      const ref = String(found.source['external_ref']);
      const answer = await context.outside(() => port.get(token, ref), { again: 'reads' });
      if (!answer.ok) refused(found.source, answer, { context, place: placeOf(context.tenant), sites });
      return profileOut(found, answer.details, answer.pendingReview);
    },
  });

  const update = recordTool({
    name: 'business-profile.update',
    title: 'Edit the business profile',
    description:
      "Changes the connected business profile's name, categories, hours (by day: the days given replace theirs, an empty list closes a day), special hours, description, phone or website, and sends the change to the provider, which may hold it for its review. A change the provider refuses is refused with its reason, and nothing changes here. Logged with before and after; undo sends the earlier details back. Closed to outside agents unless the customer connected its own developer credentials.",
    input: UpdateInput,
    output: Profile,
    tables: ['business_profiles'],
    actionClass: 'reversible',
    permission: { module: REPUTATION, action: 'manage-settings' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "Each business's own public profile, kept at its provider." },
    examples: [{ hours: { monday: [{ opens: '09:00', closes: '17:00' }] } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await profileSource(context, db, place, sites, input.sourceId, 'its business profile');
      const token = await tokenOf(db, found.source);
      const ref = String(found.source['external_ref']);
      const { port } = found;
      const asked = await context.outside(async () => {
        const now = await port.get(token, ref);
        if (!now.ok) return { now, change: {}, answer: null };
        const change = changeAsked(input, now.details);
        if (Object.keys(change).length === 0) return { now, change, answer: null };
        return { now, change, answer: await port.update(token, ref, change) };
      }, { again: 'checks-first' });
      const { now, change, answer } = asked;
      if (!now.ok) refused(found.source, now, { context, place: placeOf(context.tenant), sites });
      const before = now.details;
      if (answer === null) return kept(context, profileOut(found, before, now.pendingReview));
      if (!answer.ok) refused(found.source, answer, { context, place: placeOf(context.tenant), sites });
      const tx = dbOf(context);
      const kept0 = (await loadRow(tx, place, PROFILE, found.source.id, true)) ?? (await insertRow(tx, place, PROFILE, { id: found.source.id, details: before, pending_review: now.pendingReview }));
      const prior = sameValue(detailsOf(kept0), before) ? kept0 : await keepDetails(tx, place, found.source.id, before, now.pendingReview);
      await changeRow(context, tx, place, PROFILE, prior, { details: answer.details, pending_review: answer.pendingReview });
      context.activity.event({ type: 'reputation.business-profile.updated', schemaVersion: 1, data: { sourceId: found.source.id, fields: Object.keys(change), pendingReview: answer.pendingReview } });
      return profileOut(found, answer.details, answer.pendingReview);
    },
  });

  return [get, update];
}
