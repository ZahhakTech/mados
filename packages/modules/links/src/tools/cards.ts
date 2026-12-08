// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, actingUser, dbOf, forbidden, isAdmin, kept, notFound, one, placeOf, recordTool, type Place, requireRight } from '@mados/record-core';
import { normaliseEmail } from '@mados/shared';
import { normalisePhone } from '@mados/shared/phone';
import { ToolError, sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { CARD_FIELDS, REACH, cardAddresses, cardLive, cardOf, cardOfLink, cardStateOf, changeCard, insertCard, shownOf, vcardOf, type CardField, type CardRow, type CardState } from '../cards.ts';
import type { Deps } from '../deps.ts';
import { refuse, webAddress, type Problem } from '../destinations.ts';
import { DEFAULT_STYLE, MODULE, addressesOf, hostNow, insertLink, loadLink, madeLink, type LinkRow } from '../store.ts';

const Card = z.object({
  id: Id,
  userId: Id.nullable(),
  status: z.enum(['on', 'off', 'ended']),
  show: z.array(z.enum(CARD_FIELDS)),
  url: z.url(),
  qrUrl: z.url(),
  vcfUrl: z.url(),
  scans: z.number().int(),
  saves: z.number().int(),
});

const Whose = { userId: Id.optional(), business: z.boolean().optional() };

const isoNow = (context: ToolContext) => new Date(context.now()).toISOString();

async function whoseCard(context: ToolContext, place: Place, input: { userId?: string | undefined; business?: boolean | undefined }, changing: boolean): Promise<string | null> {
  const acting = actingUser(context.tenant);
  if (input.business === true) {
    if (input.userId !== undefined) refuse([{ path: 'userId', message: "The business's card belongs to no User: leave userId out." }]);
    if (changing) await requireRight(context, place, MODULE, 'manage-settings', "changing the business's card");
    return null;
  }
  const userId = input.userId ?? acting;
  if (userId === null) refuse([{ path: 'userId', message: 'Name the User whose card this is.' }]);
  if (changing && userId !== acting && !(await isAdmin(context, place, MODULE))) throw forbidden("No permission: only the card's own User and Admins change it.");
  return userId;
}

async function counts(db: ClientBase, place: Place, linkId: string): Promise<{ scans: number; saves: number }> {
  const row = await one<{ scans: number; saves: number }>(
    db,
    `SELECT count(*) FILTER (WHERE via = 'scan' AND NOT scanner)::int AS scans, count(*) FILTER (WHERE via = 'save' AND NOT scanner)::int AS saves
       FROM link_hits WHERE sub_account_id = $1 AND account_id = $2 AND link_id = $3`,
    [place.subAccountId, place.accountId, linkId],
  );
  return { scans: row?.scans ?? 0, saves: row?.saves ?? 0 };
}

async function cardOut(context: ToolContext, place: Place, card: CardRow, link: LinkRow): Promise<z.input<typeof Card>> {
  const live = await cardLive(context, card, link);
  return {
    id: card.id,
    userId: card.user_id,
    status: live ? 'on' : card.is_on && link.deleted_at === null ? 'ended' : 'off',
    show: card.show,
    ...cardAddresses(link),
    qrUrl: addressesOf(link).qrUrl,
    ...(await counts(dbOf(context), place, link.id)),
  };
}

export function cardTools(deps: Deps): AnyTool[] {
  const update = recordTool({
    name: 'links.cards.update',
    title: 'Turn on or change a digital business card',
    description:
      "A User's digital business card (their own unless userId, which only Admins may name) or the business's (business: true, Admins only): a page and QR code showing only the details chosen in show (name, title, phone, email, photo, address, website) and a contact file (vcf) to save. Name and email come from the User's profile; phone too unless given. A card needs at least one way to reach its owner. on: false turns it off.",
    input: z.object({
      ...Whose,
      on: z.boolean().optional(),
      show: z.array(z.enum(CARD_FIELDS)).max(CARD_FIELDS.length).optional(),
      phone: z.string().trim().max(40).nullable().optional(),
      title: z.string().trim().max(200).nullable().optional(),
      email: z.string().trim().max(320).nullable().optional(),
      website: z.string().trim().max(2048).nullable().optional(),
      address: z.string().trim().max(500).nullable().optional(),
    }),
    output: Card,
    tables: ['links', 'link_cards'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    includes: ['users.get', 'clients.get'],
    examples: [{ on: true, show: ['name', 'title', 'phone', 'email'] }, { business: true, on: true, show: ['name', 'phone', 'website'], phone: '+12025550111', website: 'https://acme.example' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const userId = await whoseCard(context, place, input, true);
      let profile: { name: string; email: string | null; phone: string | null };
      if (userId !== null) {
        const got = await context.tools.call('users.get', { id: userId });
        if (!got.ok) {
          if (got.error.code === 'not_found') throw notFound();
          throw new ToolError(got.error);
        }
        const user = got.data as { name: string; email: string; phone: string | null; status: string };
        if (user.status !== 'active') throw notFound();
        profile = { name: user.name || user.email, email: user.email, phone: user.phone };
      } else {
        const got = await context.tools.call('clients.get', { id: place.subAccountId });
        if (!got.ok) throw new ToolError(got.error);
        const name = (got.data as { name?: unknown }).name;
        profile = { name: typeof name === 'string' && name !== '' ? name : 'Our business', email: null, phone: null };
      }
      const existing = await cardOf(db, place, userId, true);
      const before = existing ? cardStateOf(existing) : null;
      const problems: Problem[] = [];
      const text = (value: string | null | undefined, kept: string | null): string | null => (value === undefined ? kept : value === null || value === '' ? null : value);
      let phone = before?.phone ?? profile.phone;
      if (input.phone !== undefined) {
        if (input.phone === null || input.phone === '') phone = null;
        else {
          const normal = normalisePhone(input.phone);
          if (normal === null) problems.push({ path: 'phone', message: `"${input.phone}" is not a phone number; write it with its country code, such as +12025550111.` });
          else phone = normal;
        }
      }
      let website = text(input.website, before?.website ?? null);
      if (website !== null && input.website !== undefined) {
        const url = webAddress(website);
        if (url === null) problems.push({ path: 'website', message: 'A website is an http or https address.' });
        else if (url.length > 2048) problems.push({ path: 'website', message: 'A website address is at most 2048 characters, written out.' });
        else website = url;
      }
      let email = text(input.email, before?.email ?? null);
      if (userId === null && email !== null && input.email !== undefined) {
        const normal = normaliseEmail(email);
        if (normal === null) problems.push({ path: 'email', message: `"${email}" is not an email address; write one such as hello@acme.example.` });
        else email = normal;
      }
      const defaults: CardField[] = userId === null ? ['name', 'phone', 'email', 'website', 'address'] : ['name', 'title', 'phone', 'email'];
      const show: CardField[] = [...new Set<CardField>(input.show ?? before?.show ?? defaults)];
      if (!show.some((field) => REACH.includes(field))) problems.push({ path: 'show', message: 'A card needs at least one way to reach its owner: show their phone, email, address or website.' });
      if (problems.length) refuse(problems);
      const next: CardState = {
        on: input.on ?? (before?.deletedAt === null ? before.on : true),
        show,
        name: profile.name.slice(0, 200),
        title: text(input.title, before?.title ?? null),
        phone,
        email: userId === null ? email : profile.email,
        website,
        address: text(input.address, before?.address ?? null),
        deletedAt: null,
      };
      const now = isoNow(context);
      if (existing && before) {
        const link = await loadLink(db, place, existing.link_id);
        if (!link) throw new Error(`the link of card ${existing.id} is gone`);
        if (sameValue(next, before)) return kept(context, await cardOut(context, place, existing, link));
        await changeCard(context, db, place, existing, existing.id, next, now);
        const fresh = await cardOf(db, place, userId);
        if (!fresh) throw new Error(`card ${existing.id} vanished during the call`);
        return cardOut(context, place, fresh, link);
      }
      const host = await hostNow(deps.linkHost, place, deps.fallbackOrigin);
      const link = await insertLink(
        db,
        place,
        'card',
        host,
        { name: `${profile.name.slice(0, 180)}'s card`, destination: userId === null ? { url: `https://${host}/` } : { cardUserId: userId }, target: '', style: DEFAULT_STYLE, expiresAt: null, fallbackUrl: null, deletedAt: null },
        now,
        (code) => cardAddresses({ host, code }).url,
      );
      madeLink(context, link);
      const id = uuidv7();
      const made = await insertCard(db, place, id, link.id, userId, next, now);
      await changeCard(context, db, place, null, id, next, now, made);
      return cardOut(context, place, made, link);
    },
  });

  const get = recordTool({
    name: 'links.cards.get',
    title: 'Read a digital business card',
    description: "A User's digital business card (your own unless userId) or the business's (business: true): what it shows, its page, QR code and contact file, and how often it was scanned and saved.",
    input: z.object(Whose),
    output: Card,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    includes: ['users.get'],
    examples: [{}, { business: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const card = await cardOf(db, place, await whoseCard(context, place, input, false));
      if (!card || card.deleted_at !== null) throw notFound();
      const link = await loadLink(db, place, card.link_id);
      if (!link) throw notFound();
      return cardOut(context, place, card, link);
    },
  });

  const open = recordTool({
    name: 'links.cards.open',
    title: "Open a card's page or contact file",
    description:
      "The platform's own job, run by the link service when someone opens a card's page or its contact file: answers what the card shows (or that it is no longer available) and counts the opening, a contact file as a save.",
    input: z.object({ linkId: Id, as: z.enum(['page', 'vcf']), scanner: z.boolean(), device: z.enum(['mobile', 'tablet', 'desktop', 'other']) }),
    output: z.object({ live: z.boolean(), shown: z.record(z.string(), z.string()), vcard: z.string().nullable() }),
    tables: ['link_hits'],
    actionClass: 'irreversible',
    undo: { none: 'An opening happened; it is counted as it was.' },
    principals: ['system'],
    permission: { module: MODULE, action: 'view' },
    platformCalls: ['users.get'],
    examples: [{ linkId: EXAMPLE_ID, as: 'page', scanner: false, device: 'mobile' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const link = await loadLink(db, place, input.linkId);
      const card = link?.kind === 'card' ? await cardOfLink(db, place, link.id) : null;
      if (!link || !card) throw notFound();
      const live = await cardLive(context, card, link);
      const at = new Date(context.now());
      await db.query(
        'INSERT INTO link_hits (sub_account_id, account_id, id, link_id, at, via, scanner, device) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
        [place.subAccountId, place.accountId, uuidv7(), link.id, at, input.as === 'vcf' ? 'save' : 'click', input.scanner, input.device],
      );
      context.activity.event({ type: 'links.link.opened', schemaVersion: 1, recordKind: 'short-link', recordId: link.id, data: { linkId: link.id, kind: 'card', via: input.as === 'vcf' ? 'save' : 'click', scanner: input.scanner, live, at: at.toISOString() } });
      const state = cardStateOf(card);
      return { live, shown: live ? shownOf(state) : {}, vcard: live && input.as === 'vcf' ? vcardOf(state) : null };
    },
  });

  return [update, get, open];
}
