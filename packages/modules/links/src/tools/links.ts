// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, dbOf, findRecords, kept, mayDo, notFound, one, parseCsv, placeOf, recordTool, rows, unseenIds, requireRight } from '@mados/record-core';
import { sameValue, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { contactKey } from '../contacts.ts';
import type { Deps } from '../deps.ts';
import { DESTINATION_READS, fallbackOf, refuse, targetOf, type Problem } from '../destinations.ts';
import { COLOUR } from '../qr.ts';
import { LINK_CHANGED } from './passes.ts';
import { Instant, LinkDestination, ShortLink, StyleInput, type LinkKind, type Style } from '../schemas.ts';
import { CLICK_PATH, DEFAULT_STYLE, LINK_KIND, MARKETING, MODULE, SCAN_PATH, changeLink, hostNow, insertLink, linkOut, listLinks, loadLink, madeLink, stateOf, type LinkRow, type LinkState } from '../store.ts';

const TRIGGER_ADDRESS = /https:\/\/([A-Za-z0-9.:-]+)\/go\/([A-Za-z0-9]{6,16})(?![A-Za-z0-9/])/g;

const MAX_ROWS = 1000;

const isoNow = (context: ToolContext) => new Date(context.now()).toISOString();

async function requireKindRight(context: ToolContext, kind: LinkKind, action: 'create' | 'edit' | 'delete'): Promise<void> {
  if (kind === 'trigger') await requireRight(context, placeOf(context.tenant), MARKETING, action, 'a trigger link');
}

function styleOf(given: z.output<typeof StyleInput> | undefined, base: Style, problems: Problem[]): Style {
  const style: Style = { foreground: given?.foreground ?? base.foreground, background: given?.background ?? base.background, logo: given?.logo ?? base.logo };
  for (const key of ['foreground', 'background'] as const) {
    if (!COLOUR.test(style[key])) problems.push({ path: `style.${key}`, message: `"${style[key]}" is not a colour such as #1a2b3c.` });
  }
  if (problems.length === 0 && style.foreground.toLowerCase() === style.background.toLowerCase()) problems.push({ path: 'style.background', message: 'The code and its background are the same colour, so it cannot be scanned.' });
  return { ...style, foreground: style.foreground.toLowerCase(), background: style.background.toLowerCase() };
}

function nameFor(target: string): string {
  return target.replace(/^https?:\/\//i, '').replace(/\/$/, '').slice(0, 200) || 'Link';
}

function expiryOf(raw: string | null | undefined, context: ToolContext, problems: Problem[]): string | null {
  if (raw === null || raw === undefined) return null;
  const at = Date.parse(raw);
  if (Number.isNaN(at)) {
    problems.push({ path: 'expiresAt', message: 'Not a date and time.' });
    return null;
  }
  if (at <= context.now()) problems.push({ path: 'expiresAt', message: 'The expiry has passed already; choose a later one.' });
  return new Date(at).toISOString();
}

export function codeOf(url: string): string | null {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  for (const prefix of [CLICK_PATH, SCAN_PATH]) {
    if (path.startsWith(prefix)) {
      const code = path.slice(prefix.length).split('/')[0] ?? '';
      return /^[A-Za-z0-9]{6,16}$/.test(code) ? code : null;
    }
  }
  return null;
}

export function linkTools(deps: Deps): AnyTool[] {
  const place = (context: ToolContext) => placeOf(context.tenant);

  async function make(context: ToolContext, kind: LinkKind, state: LinkState, now: string): Promise<LinkRow> {
    const db = dbOf(context);
    const host = await hostNow(deps.linkHost, place(context), deps.fallbackOrigin);
    const row = await insertLink(db, place(context), kind, host, state, now);
    madeLink(context, row);
    return row;
  }

  const create = recordTool({
    name: 'links.create',
    title: 'Create a short link or QR code',
    description:
      "Makes a short link and its QR code, one link pointing at a web address (http or https) or one of the Sub-account's own pages (a published site page, a form, the review page), on the Brand's link domain. The destination can change later without reprinting the code. kind 'trigger' makes a trigger link, which records who clicked when sent to a Contact and starts workflows (needs create in Marketing too). Give csvBase64 (columns name and url) to make many: bad rows are listed with the reason and the rest are made.",
    input: z.object({
      name: z.string().trim().min(1).max(200).optional(),
      kind: z.enum(['short', 'qr', 'trigger']).optional(),
      destination: LinkDestination.optional(),
      style: StyleInput.optional(),
      expiresAt: Instant.optional(),
      fallbackUrl: z.string().max(4096).optional(),
      csvBase64: z.string().max(8 * 1024 * 1024).optional(),
    }),
    output: z.object({ link: ShortLink.nullable(), links: z.array(ShortLink), rejected: z.array(z.object({ row: z.number().int(), reason: z.string() })) }),
    tables: ['links'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    includes: DESTINATION_READS,
    examples: [
      { kind: 'qr', name: 'Menu code', destination: { url: 'https://acme.example/menu' }, style: { foreground: '#1a2b3c' } },
      { kind: 'qr', csvBase64: Buffer.from('name,url\nMenu,https://acme.example/menu\n').toString('base64') },
    ],
    handler: async (input, context) => {
      const kind = input.kind ?? 'short';
      await requireKindRight(context, kind, 'create');
      const now = isoNow(context);
      const problems: Problem[] = [];
      const style = styleOf(input.style, DEFAULT_STYLE, problems);
      const expiresAt = expiryOf(input.expiresAt, context, problems);
      const fallback = fallbackOf(input.fallbackUrl);
      if ('problem' in fallback) problems.push(fallback.problem);
      const fallbackUrl = 'value' in fallback ? fallback.value : null;

      if (input.csvBase64 !== undefined) {
        if (input.destination !== undefined) problems.push({ path: 'destination', message: 'Give either a destination or a CSV, not both.' });
        if (problems.length) refuse(problems);
        const table = parseCsv(Buffer.from(input.csvBase64, 'base64'));
        if (table === null || table.length === 0) refuse([{ path: 'csvBase64', message: 'That file is not a CSV.' }]);
        const header = (table[0] ?? []).map((h) => h.trim().toLowerCase());
        const urlAt = header.indexOf('url');
        const nameAt = header.indexOf('name');
        if (urlAt < 0) refuse([{ path: 'csvBase64', message: 'The CSV needs a "url" column (and optionally "name").' }]);
        const body = table.slice(1).filter((cells) => cells.some((c) => c.trim() !== ''));
        if (body.length > MAX_ROWS) refuse([{ path: 'csvBase64', message: `One CSV makes at most ${MAX_ROWS} links; split the file.` }]);
        const made: LinkRow[] = [];
        const rejected: { row: number; reason: string }[] = [];
        for (const [n, cells] of body.entries()) {
          const url = (cells[urlAt] ?? '').trim();
          const found = await targetOf(context, { url }, `rows.${n + 1}`);
          if ('problem' in found) {
            rejected.push({ row: n + 1, reason: found.problem.message });
            continue;
          }
          const name = (nameAt >= 0 ? (cells[nameAt] ?? '').trim() : '').slice(0, 200) || nameFor(found.target);
          made.push(await make(context, kind, { name, destination: { url }, target: found.target, style, expiresAt, fallbackUrl, deletedAt: null }, now));
        }
        if (made.length === 0) return kept(context, { link: null, links: [], rejected });
        const outs = made.map((row) => linkOut(row, context.now()));
        return { link: outs.length === 1 ? (outs[0] ?? null) : null, links: outs, rejected };
      }

      if (input.destination === undefined) refuse([...problems, { path: 'destination', message: 'Choose where the link leads (a web address or one of your pages), or give a CSV.' }]);
      const found = await targetOf(context, input.destination);
      if ('problem' in found) problems.push(found.problem);
      if (problems.length || !('target' in found)) refuse(problems);
      const row = await make(context, kind, { name: input.name ?? nameFor(found.target), destination: input.destination, target: found.target, style, expiresAt, fallbackUrl, deletedAt: null }, now);
      const out = linkOut(row, context.now());
      return { link: out, links: [out], rejected: [] };
    },
  });

  const update = recordTool({
    name: 'links.update',
    title: 'Change a short link or QR code',
    description:
      "Changes a link's name, destination, code style, expiry or fallback page; its printed code and short link keep working and now lead to the new destination. delete: true deletes it: its addresses then open the fallback page, and wallet passes of it show as void. Undo puts it back.",
    input: z.object({
      id: Id,
      name: z.string().trim().min(1).max(200).optional(),
      destination: LinkDestination.optional(),
      style: StyleInput.optional(),
      expiresAt: Instant.nullable().optional(),
      fallbackUrl: z.string().max(4096).nullable().optional(),
      delete: z.boolean().optional(),
    }),
    output: ShortLink,
    tables: ['links'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    needs: [{ action: 'delete', for: 'deleting a link', when: (input) => input.delete === true }],
    includes: DESTINATION_READS,
    examples: [{ id: EXAMPLE_ID, destination: { url: 'https://acme.example/spring-menu' } }, { id: EXAMPLE_ID, delete: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const row = await loadLink(db, place(context), input.id, true);
      if (!row) throw notFound();
      if (row.deleted_at !== null && input.delete !== false) {
        const onlyDelete = input.delete === true && input.name === undefined && input.destination === undefined && input.style === undefined && input.expiresAt === undefined && input.fallbackUrl === undefined;
        if (onlyDelete) return kept(context, linkOut(row, context.now()));
        throw notFound();
      }
      await requireKindRight(context, row.kind, input.delete === true ? 'delete' : 'edit');
      const before = stateOf(row);
      const problems: Problem[] = [];
      const style = styleOf(input.style, before.style, problems);
      let destination = before.destination;
      let target = before.target;
      if (input.destination !== undefined && row.kind === 'card') problems.push({ path: 'destination', message: "A business card's code always opens its card; change the card with links.cards.update." });
      else if (input.destination !== undefined) {
        const found = await targetOf(context, input.destination);
        if ('problem' in found) problems.push(found.problem);
        else {
          destination = input.destination;
          target = found.target;
        }
      }
      let expiresAt = before.expiresAt;
      if (input.expiresAt !== undefined) expiresAt = input.expiresAt === null ? null : expiryOf(input.expiresAt, context, problems);
      let fallbackUrl = before.fallbackUrl;
      if (input.fallbackUrl !== undefined) {
        const fallback = fallbackOf(input.fallbackUrl);
        if ('problem' in fallback) problems.push(fallback.problem);
        else fallbackUrl = fallback.value;
      }
      if (problems.length) refuse(problems);
      const now = isoNow(context);
      const next: LinkState = {
        name: input.name ?? before.name,
        destination,
        target,
        style,
        expiresAt,
        fallbackUrl,
        deletedAt: input.delete === true ? now : input.delete === false ? null : before.deletedAt,
      };
      if (sameValue(next, before)) return kept(context, linkOut(row, context.now()));
      const changedRow = await changeLink(context, db, place(context), row, next, now);
      if ((next.deletedAt === null) !== (before.deletedAt === null)) context.activity.event({ type: LINK_CHANGED, schemaVersion: 1, recordKind: LINK_KIND, recordId: row.id, data: { linkId: row.id, deleted: next.deletedAt !== null } });
      return linkOut(changedRow, context.now());
    },
  });

  const get = recordTool({
    name: 'links.get',
    title: 'Read a short link or QR code',
    description: "A link: where it leads, its short link and the address its QR code holds, its style, expiry, fallback page and status.",
    input: z.object({ id: Id }),
    output: ShortLink,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await loadLink(dbOf(context), place(context), input.id);
      if (!row || row.deleted_at !== null) throw notFound();
      return linkOut(row, context.now());
    },
  });

  const list = recordTool({
    name: 'links.list',
    title: 'List short links and QR codes',
    description: "The Sub-account's links, newest first, optionally of one kind (short, qr, trigger, card). Deleted links are left out.",
    input: z.object({ kind: z.enum(['short', 'qr', 'trigger', 'card']).optional(), limit: z.coerce.number().int().min(1).max(200).optional(), offset: z.coerce.number().int().min(0).max(100_000).optional() }),
    output: z.object({ links: z.array(ShortLink), hasMore: z.boolean() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ kind: 'qr', limit: 50 }],
    handler: async (input, context) => {
      const limit = input.limit ?? 50;
      const found = await listLinks(dbOf(context), place(context), { kind: input.kind, limit, offset: input.offset ?? 0 });
      return { links: found.slice(0, limit).map((row) => linkOut(row, context.now())), hasMore: found.length > limit };
    },
  });

  const resolve = recordTool({
    name: 'links.resolve',
    title: 'Resolve a generated link',
    description:
      "Answers where one of our short links or QR codes leads now: its destination, or its fallback page once it expired or was deleted. A link made before the Brand's link domain changed still resolves on its old host.",
    input: z.object({ url: z.string().max(4096) }),
    output: z.object({ target: z.string(), kind: z.string(), subAccountId: Id.nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ url: 'https://go.harbor.example/go/Ab3dE9xK' }],
    handler: async (input, context) => {
      const code = codeOf(input.url);
      if (code === null) throw notFound();
      const here = place(context);
      const row = await one<LinkRow>(dbOf(context), 'SELECT id, code, host, kind, target, expires_at, fallback_url, deleted_at FROM links WHERE sub_account_id = $1 AND account_id = $2 AND code = $3', [here.subAccountId, here.accountId, code]);
      if (!row) throw notFound();
      let host: string;
      try {
        host = new URL(input.url).host;
      } catch {
        throw notFound();
      }
      if (host !== row.host && host !== (await hostNow(deps.linkHost, here, deps.fallbackOrigin))) throw notFound();
      const live = row.deleted_at === null && (row.expires_at === null || row.expires_at.getTime() > context.now());
      const target = live ? row.target : row.fallback_url;
      if (target === null) throw notFound();
      return { target, kind: row.kind, subAccountId: here.subAccountId };
    },
  });

  const personalize = recordTool({
    name: 'links.personalize',
    title: "Make a message's trigger links the Contact's own",
    description:
      "Gives each trigger link in a message's text (its short link, https://<link host>/go/<code>) the Contact's own address, so a click records who clicked and starts the link's workflows. A Contact the caller does not see is not found. A send of SMS or email does this as part of itself; other links and text are left as they are.",
    input: z.object({ text: z.string().max(200_000), contactId: Id }),
    output: z.object({ text: z.string(), linkIds: z.array(Id) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ text: 'See the menu: https://go.harbor.example/go/Ab3dE9xK', contactId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const found = [...input.text.matchAll(TRIGGER_ADDRESS)];
      if (found.length === 0 || deps.key === null) return { text: input.text, linkIds: [] };
      const db = dbOf(context);
      const here = place(context);
      const unseen = !(await mayDo(context, here, 'contacts', 'view')) || (await unseenIds(context, here, [input.contactId])).has(input.contactId);
      if (unseen || (await findRecords(db, here, [input.contactId])).get(input.contactId)?.kind !== 'contact') return { text: input.text, linkIds: [] };
      const codes = [...new Set(found.map((m) => m[2] ?? ''))];
      const links = await rows<{ id: string; code: string; host: string }>(
        db,
        "SELECT id, code, host FROM links WHERE sub_account_id = $1 AND account_id = $2 AND code = ANY ($3::text[]) AND kind = 'trigger' AND deleted_at IS NULL",
        [here.subAccountId, here.accountId, codes],
      );
      const byCode = new Map(links.map((l) => [l.code, l]));
      const current = links.length ? await hostNow(deps.linkHost, here, deps.fallbackOrigin) : '';
      const key = deps.key;
      const used = new Set<string>();
      const text = input.text.replace(TRIGGER_ADDRESS, (whole: string, host: string, code: string) => {
        const link = byCode.get(code);
        if (!link || (host.toLowerCase() !== link.host && host.toLowerCase() !== current)) return whole;
        used.add(link.id);
        return `https://${host}${CLICK_PATH}${code}/${contactKey(key, link.id, input.contactId)}`;
      });
      return { text, linkIds: [...used] };
    },
  });

  return [create, update, get, list, resolve, personalize];
}
