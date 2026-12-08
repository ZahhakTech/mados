// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { secrets } from '@mados/db';
import { DueEvent, cancelEvents, takeDue } from '@mados/engine';
import { EXAMPLE_ID, Id, actingUser, dbOf, invalid, kept, one, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { uuidv7, type AnyTool } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { signInContext, signInLink } from '../marketing/accounts.ts';
import { changeRow, insertRow, logChange, mustLoad, principalOf, reconnectRow, type Row } from '../objects.ts';
import { MAX_CHOSEN_LOCATIONS, type Refusal, type SiteLocation } from '../providers.ts';
import { CONTACT_READ, REPUTATION, ReviewSource, SOURCE, SYNC_TOOL, TOKEN_PURPOSE, keepSync, readReviews, reconnected, reviewsAsk, sourceOut, syncSource, type Sites } from './common.ts';
import { notifyNewReviews } from './settings.ts';
import { planSourceForget } from './forget.ts';

const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A connection holds a key of one Sub-account.' } as const;

interface Signed {
  ok: true;
  token: string;
  rights: readonly string[];
  locations: readonly SiteLocation[];
  pending: string | null;
  leftOut: readonly { name: string; why: string }[];
}

async function heldByAnother(db: ClientBase, place: Place, source: Row): Promise<boolean> {
  const own = source['token_secret_id'] as string | null;
  const token = own === null ? null : await secrets.get(db, own, TOKEN_PURPOSE);
  if (token === null) return false;
  const others = await rows<{ token_secret_id: string }>(
    db,
    `SELECT token_secret_id FROM review_sources WHERE sub_account_id = $1 AND account_id = $2 AND site = $3 AND id <> $4 AND status = 'connected' AND token_secret_id IS NOT NULL`,
    [place.subAccountId, place.accountId, String(source['site']), source.id],
  );
  for (const other of others) if ((await secrets.get(db, other.token_secret_id, TOKEN_PURPOSE)) === token) return true;
  return false;
}

export function sourceTools(sites: Sites): AnyTool[] {
  const connect = recordTool({
    name: 'review-sources.connect',
    title: 'Connect a review site',
    description:
      "Connects a review site (a business profile, a social page's reviews or a review site) through the site's own sign-in. Without code it answers the site's sign-in link for a person to finish; with the code the sign-in handed back (and the state, where the link carried one) it connects the profile, brings its reviews in and offers its review link in review requests. A sign-in that reaches several locations connects nothing at first: it answers them as choices with a pending reference, and a second call with pending and refs (at most 25) connects each chosen location as a source of its own. Connecting a profile already here again signs it in afresh. The site's token is never shown. An agent's connect needs a person's approval, since it stores a key.",
    input: z.object({
      site: z.string().min(1).max(63),
      code: z.string().min(1).max(4000).optional(),
      state: z.string().min(1).max(2000).optional().describe("The state the site's sign-in link carried, which its callback hands back beside the code; a site whose link differs each time takes a code only with it."),
      pending: z.string().min(1).max(4000).optional().describe('The pending sign-in an earlier call answered with its choices: give it back with refs to connect the chosen locations.'),
      refs: z.array(z.string().min(1).max(500)).min(1).max(MAX_CHOSEN_LOCATIONS).optional().describe('With pending: the ref of each location to connect, among the choices.'),
      ownCredentials: z.boolean().optional().describe('The business signed in with its own developer credentials for this site, which opens it to outside agents.'),
    }),
    output: z.object({
      source: ReviewSource.nullable(),
      sources: z.array(ReviewSource),
      signInUrl: z.string().nullable(),
      imported: z.number().int().nonnegative(),
      choices: z.array(z.object({ ref: z.string(), name: z.string() })),
      leftOut: z.array(z.object({ name: z.string(), why: z.string() })),
      notConnected: z.array(z.string()),
      pending: z.string().nullable(),
    }),
    tables: ['review_sources', 'reviews'],
    actionClass: 'compensatable',
    undo: { none: 'Disconnect it with review-sources.disconnect: the token goes back to the site and is deleted.' },
    sensitive: { kind: 'keys-permissions-payments', appliesTo: (input) => input.code !== undefined || input.pending !== undefined },
    includes: [CONTACT_READ],
    permission: { module: REPUTATION, action: 'manage-settings' },
    copy: COPY,
    examples: [{ site: 'fake-reviews', code: 'review-code' }, { site: 'fake-reviews' }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const site = sites.get(input.site);
      if (!site) throw invalid('site', `${input.site} cannot be connected here: no provider for it is set up. Sites: ${sites.all.map((s) => s.name).join(', ') || 'none'}.`);
      const nothing = { source: null, sources: [], signInUrl: null, imported: 0, choices: [], leftOut: [], notConnected: [], pending: null };
      if (input.code === undefined && input.pending === undefined) return kept(context, { ...nothing, signInUrl: await signInLink(dbOf(context), { ...place, startedBy: actingUser(context.tenant) }, site) });
      const refs = input.refs;
      if (input.pending !== undefined && (refs === undefined || !site.choose)) {
        throw invalid(refs === undefined ? 'refs' : 'pending', refs === undefined ? 'Give refs: the locations to connect, among the choices the sign-in answered.' : `${site.label}'s sign-in offers no choice of locations; connect it with its code.`);
      }
      const signedIn = input.code === undefined ? null : signInContext(site, place, input.state);
      const signer = { accountId: place.accountId, subAccountId: place.subAccountId };
      const choose = site.choose?.bind(site);
      /** @outside */
      const signIn = async (): Promise<Signed | Refusal> => {
        if (input.pending !== undefined && refs !== undefined && choose) {
          const chosen = await choose(input.pending, signer, refs);
          return chosen.ok ? { ok: true, token: chosen.token, rights: chosen.rights, locations: chosen.locations.filter((l) => refs.includes(l.ref)), pending: null, leftOut: [] } : chosen;
        }
        const first = await site.connect(input.code ?? '', signedIn ?? undefined);
        if (!first.ok) return first;
        const waits = first.pending !== undefined && site.choose !== undefined;
        return { ok: true, token: first.token, rights: first.rights, locations: waits ? (first.locations ?? []) : [first.location], pending: waits ? (first.pending ?? null) : null, leftOut: first.leftOut ?? [] };
      };
      const { answer, read } = await context.outside(async () => {
        const answer = await signIn();
        if (!answer.ok || answer.pending !== null || !answer.rights.includes('reviews')) return { answer, read: [] };
        const read = [];
        for (const location of answer.locations) read.push({ location, reviews: await readReviews({ site, token: answer.token, ref: location.ref }) });
        return { answer, read };
      }, { again: 'checks-first' });
      const db = dbOf(context);
      const field = input.pending !== undefined ? 'pending' : 'code';
      if (!answer.ok) throw invalid(field, `${site.label} refused the sign-in: ${answer.reason}`);
      if (!answer.rights.includes('reviews')) {
        throw invalid(field, `${site.label}'s sign-in did not grant access to reviews, which connecting needs; sign in again and allow it.`);
      }
      if (answer.pending !== null) {
        return kept(context, { ...nothing, choices: answer.locations.map((l) => ({ ref: l.ref, name: l.name })), leftOut: answer.leftOut.map((l) => ({ name: l.name, why: l.why })), pending: answer.pending });
      }
      if (read.length === 0) throw invalid(field, `${site.label}'s sign-in gave no location to connect.`);
      const notify = await notifyNewReviews(db, place);
      const connected: Row[] = [];
      let imported = 0;
      for (const { location, reviews } of read) {
        const secretId = await secrets.put(db, { purpose: TOKEN_PURPOSE, value: answer.token });
        const existing = await one<Row>(db, 'SELECT * FROM review_sources WHERE sub_account_id = $1 AND account_id = $2 AND site = $3 AND external_ref = $4 FOR UPDATE', [
          place.subAccountId,
          place.accountId,
          site.name,
          location.ref,
        ]);
        let row: Row;
        if (existing) {
          row = await reconnectRow(context, db, place, SOURCE, existing, secretId, {
            status: 'connected',
            status_reason: null,
            name: location.name,
            review_url: location.reviewUrl,
            report_url: location.reportUrl,
            own_credentials: input.ownCredentials ?? existing['own_credentials'] === true,
            connected_by: principalOf(context),
            connected_at: new Date(context.now()).toISOString(),
          });
          if (existing['status'] !== 'connected') reconnected(context, existing.id);
        } else {
          row = await insertRow(db, place, SOURCE, {
            id: uuidv7(),
            site: site.name,
            kind: site.kind,
            name: location.name,
            external_ref: location.ref,
            review_url: location.reviewUrl,
            report_url: location.reportUrl,
            status: 'connected',
            token_secret_id: secretId,
            own_credentials: input.ownCredentials ?? false,
            connected_by: principalOf(context),
            connected_at: new Date(context.now()).toISOString(),
          });
          logChange(context, SOURCE, null, row);
        }
        context.activity.event({ type: 'reputation.source.connected', schemaVersion: 1, data: { sourceId: row.id, site: site.name } });
        const synced = await syncSource(context, db, place, sites, row, notify, reviews, { plan: existing !== undefined });
        await keepSync(db, context, row.id);
        imported += synced.added;
        connected.push(await mustLoad(db, place, SOURCE, row.id));
      }
      const out = connected.map((row) => sourceOut(sites, row));
      const notConnected = input.pending === undefined ? [] : (refs ?? []).filter((ref) => !read.some((r) => r.location.ref === ref));
      return { ...nothing, source: out[0] ?? null, sources: out, imported, notConnected };
    },
  });

  const disconnect = recordTool({
    name: 'review-sources.disconnect',
    title: 'Disconnect a review site',
    description:
      'Disconnects a review site: its token goes back to the site and is deleted, its reviews stay here, it is no longer offered in review requests, and its reviews stop updating. Where the site\'s terms limit how long its content is kept (Google Business Profile: 30 days), its reviews\' words and authors and the location\'s details are then forgotten. Connect it again through the site\'s sign-in.',
    input: z.object({ id: Id }),
    output: ReviewSource,
    tables: ['review_sources'],
    actionClass: 'irreversible',
    undo: { none: 'The token went back to the site; connect it again with review-sources.connect.' },
    permission: { module: REPUTATION, action: 'manage-settings' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const first = await mustLoad(dbOf(context), place, SOURCE, input.id);
      if (first['status'] === 'disconnected') return kept(context, sourceOut(sites, first));
      const held = first['token_secret_id'] as string | null;
      const site = sites.get(String(first['site']));
      const token = held === null ? null : await secrets.get(dbOf(context), held, TOKEN_PURPOSE);
      const shared = token !== null && (await heldByAnother(dbOf(context), place, first));
      if (token !== null && site && !shared) await context.outside(() => site.revoke(token), { again: 'checks-first' });
      const db = dbOf(context);
      const source = await mustLoad(db, place, SOURCE, input.id, true);
      if (source['status'] === 'disconnected') return kept(context, sourceOut(sites, source));
      const secretId = source['token_secret_id'] as string | null;
      const { row } = await changeRow(context, db, place, SOURCE, source, { status: 'disconnected', status_reason: null });
      const after = await one<Row>(db, 'UPDATE review_sources SET token_secret_id = NULL WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING *', [
        place.subAccountId,
        place.accountId,
        source.id,
      ]);
      if (secretId !== null) await secrets.delete(db, secretId);
      await cancelEvents(db, `review-sources.sync:${source.id}`);
      await planSourceForget(db, context, after ?? row, site, 'disconnected');
      reconnected(context, source.id);
      context.activity.event({ type: 'reputation.source.disconnected', schemaVersion: 1, data: { sourceId: source.id } });
      return sourceOut(sites, after ?? row);
    },
  });

  const list = recordTool({
    name: 'review-sources.list',
    title: 'List review sites',
    description: "The Sub-account's review sites, connected or not, with each one's status, review link and share of review requests.",
    input: z.object({ status: z.enum(['connected', 'needs-reconnect', 'disconnected']).optional() }),
    output: z.object({ sources: z.array(ReviewSource) }),
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    copy: COPY,
    examples: [{}, { status: 'connected' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await rows<Row>(
        db,
        `SELECT * FROM review_sources WHERE sub_account_id = $1 AND account_id = $2 AND ($3::text IS NULL OR status = $3) ORDER BY connected_at, id`,
        [place.subAccountId, place.accountId, input.status ?? null],
      );
      return { sources: found.map((r) => sourceOut(sites, r)) };
    },
  });

  const get = recordTool({
    name: 'review-sources.get',
    title: 'Read a review site',
    description: 'One connected review site: its status, review link and share of review requests.',
    input: z.object({ id: Id }),
    output: ReviewSource,
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => sourceOut(sites, await mustLoad(dbOf(context), placeOf(context.tenant), SOURCE, input.id)),
  });

  const sync = recordTool({
    name: SYNC_TOOL,
    title: "Read a review site's reviews again",
    description: "For the platform's timers only: every 15 minutes a connected review site's reviews are read again, bringing in new ones, edits and removals.",
    input: DueEvent,
    output: z.object({ sourceId: Id.nullable(), added: z.number().int(), edited: z.number().int(), removed: z.number().int() }),
    tables: ['review_sources', 'reviews'],
    actionClass: 'irreversible',
    undo: { none: "What the site holds stands; a review read in is changed only by the site's own next read." },
    principals: ['system'],
    platformCalls: [CONTACT_READ],
    permission: { module: REPUTATION, action: 'view' },
    copy: COPY,
    examples: [{ eventId: EXAMPLE_ID, type: 'review-sources.sync-due', recordKind: null, recordId: null, data: { sourceId: EXAMPLE_ID }, activityId: null, occurredAt: '2027-01-18T09:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const none = { sourceId: null, added: 0, edited: 0, removed: 0 };
      if (!(await takeDue(db, input.eventId))) return kept(context, none);
      const id = typeof input.data['sourceId'] === 'string' && Id.safeParse(input.data['sourceId']).success ? input.data['sourceId'] : null;
      if (id === null) return kept(context, none);
      const first = await one<Row>(db, 'SELECT * FROM review_sources WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, id]);
      if (first?.['status'] === 'needs-reconnect') await planSourceForget(db, context, first, sites.get(String(first['site'])), 'revoked');
      if (!first || first['status'] !== 'connected') return kept(context, none);
      await keepSync(db, context, first.id);
      const ask = await reviewsAsk(db, sites, first);
      const answer = ask === null ? undefined : await context.outside(() => readReviews(ask), { again: 'reads' });
      const tx = dbOf(context);
      const source = await one<Row>(tx, 'SELECT * FROM review_sources WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
      if (!source) return kept(context, none);
      const synced = await syncSource(context, tx, place, sites, source, await notifyNewReviews(tx, place), answer, { plan: true });
      if (!synced.revoked && source['status'] === 'connected') await keepSync(tx, context, source.id);
      const out = { sourceId: source.id, added: synced.added, edited: synced.edited, removed: synced.removed };
      return synced.added + synced.edited + synced.removed === 0 && !synced.revoked ? kept(context, out) : out;
    },
  });

  const offered = recordTool({
    name: 'review-sources.sites',
    title: 'List the review sites you can connect',
    description:
      "The review sites this install can connect, each with its name (what review-sources.connect takes as site), label, kind (a review site or a business profile), whether its sign-in hands the code back to the app by itself (signIn; otherwise it shows a code to give connect), whether it takes reports through its API (and the reasons it takes, which reviews.report names), whether its business profile can be edited here, and whether its terms close it to outside agents.",
    input: z.object({}),
    output: z.object({
      sites: z.array(
        z.object({
          name: z.string(),
          label: z.string(),
          kind: z.enum(['review-site', 'business-profile']),
          signIn: z.boolean(),
          takesReports: z.boolean(),
          reportReasons: z.array(z.string()),
          profile: z.boolean(),
          closedToOutsideAgents: z.boolean(),
        }),
      ),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'What the install offers, not configuration of a Sub-account.' },
    examples: [{}],
    handler: () =>
      Promise.resolve({
        sites: sites.all.map((site) => ({
          name: site.name,
          label: site.label,
          kind: site.kind,
          signIn: 'signIn' in site && site.signIn !== undefined,
          takesReports: site.reportReasons !== null,
          reportReasons: [...(site.reportReasons ?? [])],
          profile: site.profile !== undefined,
          closedToOutsideAgents: site.closedToOutsideAgents,
        })),
      }),
  });

  return [connect, disconnect, list, get, sync, offered];
}
