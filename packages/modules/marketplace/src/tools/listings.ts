// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { actingUser, dbOf, json, kept, one } from '@mados/record-core';
import { ToolError, sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { stateOf, type Catalog, type ListingState } from '../catalog.ts';
import {
  ContentInput,
  EXAMPLE_ID,
  Id,
  Instant,
  ListingOut,
  Scope,
  VersionOut,
  forbidden,
  httpsUrl,
  invalid,
  marketTool,
  notFound,
  sha256,
  type Version,
} from '../shapes.ts';
import { DECISION_KIND, ownListing, writeListing } from '../store.ts';

interface DeveloperApp {
  id: string;
  name: string;
  scopes: string[];
  subAccountId: string | null;
}

async function developerApp(context: ToolContext, id: string): Promise<DeveloperApp> {
  const got = await context.tools.call('developer-apps.get', { id });
  if (!got.ok) throw new ToolError(got.error);
  return got.data as DeveloperApp;
}

export function listingOut(state: ListingState) {
  return {
    developerAppId: state.developerAppId,
    status: state.status,
    live: state.live,
    pending: state.pending,
    pendingState: state.pendingState,
    reviewNote: state.reviewNote,
    withdrawn: state.withdrawn,
    takenDown: state.takenDown,
    hasPrivateLink: state.privateLinkHash !== null,
  };
}

const newLink = () => `mpl_${randomBytes(32).toString('base64url')}`;

type Content = Omit<Version, 'n' | 'submittedAt'>;
const contentOf = (v: Version): Content => ({ name: v.name, tagline: v.tagline, description: v.description, screenshots: v.screenshots, price: v.price, supportContact: v.supportContact, scopes: v.scopes });

interface ContentFields {
  name?: string | undefined;
  tagline?: string | undefined;
  description?: string | undefined;
  screenshots?: string[] | undefined;
  price?: { kind: 'free' | 'paid' } | undefined;
  supportContact?: { email?: string | undefined; url?: string | undefined } | undefined;
  scopes?: string[] | undefined;
}

function contentFrom(input: ContentFields, base: Content | null, app: DeveloperApp): Content {
  if (input.price?.kind === 'paid') throw invalid('price.kind', 'Listings are free for now; paid apps come once marketplace billing exists.');
  const description = input.description ?? base?.description;
  if (description === undefined) throw invalid('description', 'Describe what the app does.');
  const contact = input.supportContact === undefined ? base?.supportContact : { email: input.supportContact.email ?? null, url: input.supportContact.url === undefined ? null : httpsUrl(input.supportContact.url, 'supportContact.url') };
  if (contact === undefined || (contact.email === null && contact.url === null)) throw invalid('supportContact', 'Give a support contact: an email address or an https support page.');
  const scopes = input.scopes ?? app.scopes;
  const beyond = scopes.findIndex((s) => !app.scopes.includes(s));
  if (beyond >= 0) throw invalid(`scopes.${beyond}`, `The app does not ask for ${scopes[beyond] ?? ''}; add it to the app first (developer-apps.update).`);
  return {
    name: input.name ?? base?.name ?? app.name,
    tagline: input.tagline === undefined ? (base?.tagline ?? null) : input.tagline === '' ? null : input.tagline,
    description,
    screenshots: input.screenshots === undefined ? (base?.screenshots ?? []) : input.screenshots.map((url, n) => httpsUrl(url, `screenshots.${n}`)),
    price: { kind: 'free' },
    supportContact: contact,
    scopes: [...new Set(scopes)].sort(),
  };
}

function withVersion(state: ListingState | null, content: Content, now: number): { live: Version | null; pending: Version } | null {
  const latest = state === null ? null : (state.row.pending ?? state.row.live);
  if (latest !== null && sameValue(contentOf(latest), content)) return null;
  const n = Math.max(state?.row.live?.n ?? 0, state?.row.pending?.n ?? 0) + 1;
  const live = state === null ? null : state.pendingApproved ? state.row.pending : state.row.live;
  return { live, pending: { n, ...content, submittedAt: new Date(now).toISOString() } };
}

async function stateNow(catalog: Catalog, row: ListingState['row']): Promise<ListingState> {
  return stateOf(row, await catalog.decisions(row.account_id, row.id));
}

const SubmitOutput = z.object({ listing: ListingOut, privateLinkToken: z.string().nullable() });

export function listingTools(deps: { catalog: Catalog }): AnyTool[] {
  const { catalog } = deps;

  const submit = marketTool({
    name: 'marketplace.listings.submit',
    title: 'Submit an app to the marketplace',
    description:
      "Submits one of your registered developer apps for listing in the marketplace, with its description, screenshots, the scopes it asks for (all of the app's when left out), its price (free for now) and a support contact. It is reviewed before it is public; until then only your own Account and holders of its private install link can install it. The private link's token is shown once (apps.install takes it as link). Submitting an app already listed submits a new version.",
    input: z.object({ developerAppId: Id, ...ContentInput }),
    output: SubmitOutput,
    shownOnce: ['privateLinkToken'],
    tables: ['marketplace_listings'],
    actionClass: 'reversible',
    permission: { module: 'apps', action: 'publish' },
    includes: ['developer-apps.get'],
    examples: [
      {
        developerAppId: EXAMPLE_ID,
        description: 'Keeps your calendars in step with the bookings made here.',
        screenshots: ['https://apps.example/screens/1.png'],
        price: { kind: 'free' },
        supportContact: { email: 'support@apps.example' },
      },
    ],
    handler: async (input, context) => {
      const app = await developerApp(context, input.developerAppId);
      const before = await ownListing(context, input.developerAppId, true);
      const state = before ? await stateNow(catalog, before) : null;
      const next = withVersion(state, contentFrom(input, null, app), context.now());
      if (next === null && state !== null) return kept(context, { listing: listingOut(state), privateLinkToken: null });
      const token = before === null ? newLink() : null;
      const row = await writeListing(context, before, {
        id: input.developerAppId,
        subAccountId: app.subAccountId,
        live: next?.live ?? null,
        pending: next?.pending ?? null,
        withdrawn: before?.withdrawn ?? false,
        privateLinkHash: token === null ? (before?.private_link_hash ?? null) : sha256(token),
      });
      return { listing: listingOut(await stateNow(catalog, row)), privateLinkToken: token };
    },
  });

  const update = marketTool({
    name: 'marketplace.listings.update',
    title: 'Change an app listing',
    description:
      "Changes your listing: any content change (name, tagline, description, screenshots, support contact, or the scopes, which follow the app's own when left out) is a new version that goes back to review, while the approved one stays public and installed copies keep the scopes they were approved for. listed false takes the app out of the marketplace (installed copies keep working) and true puts it back; newPrivateLink makes a new private install link, shown once, and the old one stops working.",
    input: z.object({
      developerAppId: Id,
      name: ContentInput.name,
      tagline: ContentInput.tagline,
      description: ContentInput.description.optional(),
      screenshots: ContentInput.screenshots,
      price: ContentInput.price,
      supportContact: ContentInput.supportContact.optional(),
      scopes: ContentInput.scopes,
      listed: z.boolean().optional(),
      newPrivateLink: z.boolean().optional(),
    }),
    output: SubmitOutput,
    shownOnce: ['privateLinkToken'],
    tables: ['marketplace_listings'],
    actionClass: 'reversible',
    permission: { module: 'apps', action: 'publish' },
    includes: ['developer-apps.get'],
    examples: [{ developerAppId: EXAMPLE_ID, tagline: 'Two-way calendar sync' }],
    handler: async (input, context) => {
      const before = await ownListing(context, input.developerAppId, true);
      if (!before) throw notFound();
      const app = await developerApp(context, input.developerAppId);
      const state = await stateNow(catalog, before);
      const latest = before.pending ?? before.live;
      const next = withVersion(state, contentFrom(input, latest === null ? null : contentOf(latest), app), context.now());
      const withdrawn = input.listed === undefined ? before.withdrawn : !input.listed;
      const token = input.newPrivateLink === true ? newLink() : null;
      if (next === null && withdrawn === before.withdrawn && token === null) return kept(context, { listing: listingOut(state), privateLinkToken: null });
      const row = await writeListing(context, before, {
        id: before.id,
        subAccountId: before.sub_account_id,
        live: next === null ? before.live : next.live,
        pending: next === null ? before.pending : next.pending,
        withdrawn,
        privateLinkHash: token === null ? before.private_link_hash : sha256(token),
      });
      return { listing: listingOut(await stateNow(catalog, row)), privateLinkToken: token };
    },
  });

  async function inStaffRealm(context: ToolContext): Promise<void> {
    const install = await one<{ id: string | null }>(dbOf(context), 'SELECT tenancy.install_account_id() AS id', []);
    if (install?.id !== context.tenant.accountId) throw forbidden('Listings are reviewed from our staff realm.');
  }

  const Decision = z.object({ id: Id, developerAppId: Id, n: z.number().int(), decision: z.enum(['approve', 'reject', 'take-down']), note: z.string().nullable(), decidedAt: Instant });

  const review = marketTool({
    name: 'marketplace.listings.review',
    title: 'Review an app listing',
    description:
      "Operators only: approves or rejects the version of a listing that waits for review (a rejection says why), or takes a listed app out of the marketplace, saying why. An approved version is public at once and installed copies keep their scopes until an Admin approves new ones; approving a newer version puts a taken-down app back. A later decision replaces an earlier one.",
    input: z.object({ developerAppId: Id, decision: z.enum(['approve', 'reject', 'take-down']), note: z.string().trim().min(1).max(2000).optional() }),
    output: z.object({ decision: Decision.nullable(), listing: ListingOut }),
    scope: 'account',
    principals: ['operator'],
    tables: ['marketplace_decisions'],
    actionClass: 'compensatable',
    permission: { module: 'operations', action: 'manage-settings' },
    examples: [{ developerAppId: EXAMPLE_ID, decision: 'approve' }],
    handler: async (input, context) => {
      await inStaffRealm(context);
      const state = await catalog.listing(input.developerAppId);
      if (!state) throw notFound();
      const note = input.note ?? null;
      if (input.decision !== 'approve' && note === null) throw invalid('note', input.decision === 'reject' ? 'Say why the version is rejected; its developer reads it.' : 'Say why the app is taken out of the marketplace; its developer reads it.');
      const waiting = state.row.pending;
      let n: number;
      if (input.decision === 'take-down') {
        if (state.live === null) throw invalid('decision', 'The app has no approved version in the marketplace to take out.');
        if (state.takenDown) return kept(context, { decision: null, listing: listingOut(state) });
        n = state.live.n;
      } else {
        if (waiting === null || (state.pendingApproved && input.decision === 'reject')) throw invalid('decision', 'No version of this listing waits for review.');
        if ((input.decision === 'approve' && state.pendingApproved) || (input.decision === 'reject' && state.pendingState === 'rejected' && state.reviewNote === note)) {
          return kept(context, { decision: null, listing: listingOut(state) });
        }
        n = waiting.n;
      }
      const id = uuidv7();
      const at = new Date(context.now());
      const made = await one<{ decided_at: Date }>(
        dbOf(context),
        `INSERT INTO marketplace_decisions (account_id, id, listing_account_id, listing_id, n, decision, note, decided_by)
         VALUES (tenancy.account_id(), $1, $2, $3, $4, $5, $6, $7) RETURNING decided_at`,
        [id, state.accountId, state.developerAppId, n, input.decision, note, context.tenant.principal.id],
      );
      const decidedAt = made?.decided_at ?? at;
      const decision = { id, developerAppId: state.developerAppId, n, decision: input.decision, note, decidedAt: decidedAt.toISOString() };
      context.activity.change({
        recordKind: DECISION_KIND,
        recordId: id,
        subAccountId: null,
        before: null,
        after: json({ listingAccountId: state.accountId, developerAppId: state.developerAppId, n, decision: input.decision, note }),
        versionBefore: null,
        versionAfter: 1,
      });
      const after = stateOf(state.row, [...state.decisions, { n, decision: input.decision, note, at: decidedAt }]);
      return { decision, listing: listingOut(after) };
    },
  });

  const queue = marketTool({
    name: 'marketplace.listings.queue',
    title: 'Open the listing review queue',
    description: 'Operators only: the listings with a version waiting for review, oldest first, with the version, the approved one it would replace and the Account that submitted it.',
    input: z.object({ cursor: z.string().max(20).optional(), limit: z.coerce.number().int().min(1).max(200).optional() }),
    output: z.object({
      listings: z.array(z.object({ developerAppId: Id, accountId: Id, accountName: z.string(), version: VersionOut, live: VersionOut.nullable(), scopesAdded: z.array(Scope) })),
      cursor: z.string().nullable(),
    }),
    scope: 'account',
    principals: ['operator'],
    tables: [],
    actionClass: 'read',
    permission: { module: 'operations', action: 'view' },
    examples: [{}],
    handler: async (input, context) => {
      await inStaffRealm(context);
      const waiting = await catalog.waiting();
      const offset = Math.max(0, Number(input.cursor ?? 0) || 0);
      const limit = input.limit ?? 50;
      const page = waiting.slice(offset, offset + limit).flatMap((s) =>
        s.pending === null
          ? []
          : [{ developerAppId: s.developerAppId, accountId: s.accountId, accountName: s.accountName, version: s.pending, live: s.live, scopesAdded: s.pending.scopes.filter((scope) => !(s.live?.scopes ?? []).includes(scope)) }],
      );
      return { listings: page, cursor: offset + limit < waiting.length ? String(offset + limit) : null };
    },
  });

  return [submit, update, review, queue];
}

export function requirePerson(context: ToolContext): string {
  const user = actingUser(context.tenant);
  if (user === null) throw forbidden('Only a person, or an assistant acting for one, does this.');
  return user;
}
