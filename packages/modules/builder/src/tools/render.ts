// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, createHmac } from 'node:crypto';
import { EXAMPLE_ID, Id, dbOf, jsonParam, one, placeOf, recordTool, type MergeSpot, type Place } from '@mados/record-core';
import { PrintData, STARTERS, SandboxRefusal, buildPage, renderEmail, renderPdf, starter as findStarter } from '@mados/pages';
import { uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { fieldsIn, kindsIn, printValueKey, readerFor, tokensFor, type RenderInputs } from '../context.ts';
import type { Deps } from '../deps.ts';
import { Instant, RenderRecords, Warning } from '../schemas.ts';
import { MODULE, requireProject, versionOf, type Kind, type PageFile, type ProjectRow, type Styles } from '../store.ts';
import { refuse } from './projects.ts';

export const PREVIEW_SECONDS = 15 * 60;
const REUSE_SECONDS = 10 * 60;
const IMAGE_BYTES = 10 * 1024 * 1024;

const view = { module: MODULE, action: 'view' } as const;
const KIND_WORDS: Readonly<Record<Kind, string>> = { web: 'a web page', email: 'an email', print: 'a print document' };

interface Target {
  row: ProjectRow;
  page: PageFile;
  name: string;
  styles: Styles;
  savedAt: string;
  base: string;
}

async function target(db: ClientBase, place: Place, input: { projectId: string; page?: string | undefined; version?: number | undefined }, kinds: readonly Kind[], tool: string): Promise<Target> {
  const row = await requireProject(db, place, input.projectId);
  if (!kinds.includes(row.kind)) {
    const wanted = kinds.map((k) => KIND_WORDS[k]).join(' or ');
    refuse([{ path: 'projectId', message: `This project is ${KIND_WORDS[row.kind]}, not ${wanted}, so ${tool} does not render it.` }]);
  }
  let pages = row.pages;
  let name = row.name;
  let styles = row.styles;
  let savedAt = new Date(row.saved_by.at).toISOString();
  if (input.version !== undefined) {
    const found = await versionOf(db, place, row, input.version);
    if (!found) refuse([{ path: 'version', message: `This project has no version ${input.version}; its versions go from 1 to ${row.draft_version}.` }]);
    pages = found.pages;
    name = found.name;
    styles = found.styles;
    savedAt = found.saved_at.toISOString();
  }
  const at = input.page === undefined ? 0 : pages.findIndex((p) => p.path === input.page);
  const page = pages[at];
  if (at === -1 || !page) refuse([{ path: 'page', message: `This project has no page "${input.page ?? ''}". Its pages are: ${pages.map((p) => p.path).join(', ')}.` }]);
  return { row, page, name, styles, savedAt, base: `pages.${at}.document` };
}

async function mediaImage(deps: Deps, src: string): Promise<string | null> {
  const response = await deps.media(src);
  if (!response || response.status !== 200) return null;
  const type = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (type !== 'image/png' && type !== 'image/jpeg') return null;
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > IMAGE_BYTES) return null;
  return `data:${type};base64,${bytes.toString('base64')}`;
}

type Drawn = Pick<Target, 'page' | 'name' | 'styles' | 'base'>;

function emailStarter(id: string): Drawn {
  const found = findStarter(id);
  if (!found || found.kind !== 'email') {
    refuse([{ path: 'starter', message: `There is no ready email layout "${id}". The email layouts are: ${STARTERS.filter((s) => s.kind === 'email').map((s) => s.id).join(', ')}.` }]);
  }
  return { page: { path: 'index', document: found.document }, name: found.name, styles: { tokens: {} }, base: 'starter.document' };
}

async function emailOf(context: ToolContext, db: ClientBase, place: Place, t: Drawn, inputs: RenderInputs, view?: { mode: 'light' | 'dark'; device: 'desktop' | 'mobile' }) {
  const reader = await readerFor(context, db, place, { ...inputs, kinds: kindsIn(t.page.document), fields: fieldsIn(t.page.document) });
  const tokens = await tokensFor(context, t.styles);
  return renderEmail(t.page.document, { tokens, fill: reader.fill, title: t.name, base: t.base, ...(view ?? {}) });
}

async function pdfOf(context: ToolContext, db: ClientBase, place: Place, deps: Deps, t: Target, inputs: RenderInputs) {
  const reader = await readerFor(context, db, place, { ...inputs, kinds: kindsIn(t.page.document), fields: fieldsIn(t.page.document) });
  const tokens = await tokensFor(context, t.styles);
  const fields = new Map<string, { path: string; label: string; value: string }>();
  const unknownFields = new Set<string>();
  const filled = new Map<string, string>();
  const keep = (path: string, value: string | null | undefined) => {
    if (typeof value === 'string' && value !== '' && !path.trim().toLowerCase().startsWith('data.')) filled.set(path.trim().toLowerCase(), value);
  };
  const fill = { ...reader.fill, value: (field: string, spot?: MergeSpot) => {
    const words = reader.fill.value(field);
    keep(field, words);
    const value = spot === undefined ? words : reader.fill.value(field, spot);
    if (value !== words && !field.trim().toLowerCase().startsWith('data.')) keep(printValueKey(field, spot), value);
    return value;
  } };
  try {
    const out = await renderPdf(t.page.document, {
      title: inputs.title ?? t.name,
      savedAt: t.savedAt,
      tokens,
      fill,
      data: (inputs.data ?? {}) as z.output<typeof PrintData>,
      base: t.base,
      field: async (path) => {
        if (!reader.fill.known(path)) unknownFields.add(path);
        const found = await reader.field(path);
        if (found !== null && !fields.has(path)) fields.set(path, { path, label: found.label, value: found.value });
        keep(path, found?.value);
        return found;
      },
      image: (src) => mediaImage(deps, src),
      sandbox: deps.sandbox,
      owner: place.subAccountId,
    });
    return { ...out, fields: [...fields.values()], unknownFields: [...unknownFields].sort(), values: Object.fromEntries([...filled].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) };
  } catch (error) {
    if (error instanceof SandboxRefusal) refuse([{ path: 'projectId', message: error.message }]);
    throw error;
  }
}

export function renderTools(deps: Deps): AnyTool[] {
  const email = recordTool({
    name: 'builder.emails.render',
    title: 'Render an email',
    description:
      "Renders an email project (the draft, or a version) to one HTML email for every main mail app (table layout, inline styles, a width that adapts to phones, a dark-mode version, classic Outlook's markup) and its plain-text part; or, with starter in place of projectId, a ready email layout (builder.starters.list with kind email) as it looks in this Sub-account's Brand, before any project is made from it. Merge fields take a Contact's values (contactId) or the values given, else their fallbacks; a field the caller's Role hides shows its fallback. Unknown fields come back as warnings.",
    input: z.object({
      projectId: Id.optional(),
      starter: z.string().trim().min(1).max(100).optional(),
      page: z.string().optional(),
      version: z.coerce.number().int().positive().optional(),
      contactId: Id.optional(),
      values: jsonParam(z.record(z.string(), z.string())).optional(),
    }),
    output: z.object({ html: z.string(), text: z.string(), warnings: z.array(Warning) }),
    tables: [],
    actionClass: 'read',
    permission: view,
    examples: [{ projectId: EXAMPLE_ID }, { starter: 'newsletter' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { projectId, starter } = input;
      let t: Drawn;
      if (starter !== undefined) {
        if (projectId !== undefined) refuse([{ path: 'starter', message: 'Name a project (projectId) or a ready email layout (starter), not both.' }]);
        t = emailStarter(starter);
      } else if (projectId === undefined) {
        refuse([{ path: 'projectId', message: 'Name the email project to render (projectId), or a ready email layout (starter, from builder.starters.list).' }]);
      } else t = await target(db, place, { projectId, page: input.page, version: input.version }, ['email'], 'builder.emails.render');
      const out = await emailOf(context, db, place, t, { records: { contact: input.contactId }, values: input.values });
      return { html: out.html, text: out.text, warnings: out.warnings };
    },
  });

  const pdf = recordTool({
    name: 'builder.pdfs.render',
    title: 'Render a print document to PDF',
    description:
      'Renders a print project (the draft, or a version) to a paged PDF in the render sandbox: headers and footers on every page, line items (data.lines) across pages, totals (data.totals), Record fields of the Records named as the caller sees them, answered too with their readable labels and values (fields), and any field the page names that does not exist (unknownFields). Images come only from the media library or the request (a data: URL); any other is left out with a warning. A render past 500 pages is refused naming the limit.',
    input: z.object({
      projectId: Id,
      page: z.string().optional(),
      version: z.coerce.number().int().positive().optional(),
      records: jsonParam(RenderRecords).optional(),
      values: jsonParam(z.record(z.string(), z.string())).optional(),
      data: jsonParam(PrintData).optional(),
      title: z.string().trim().min(1).max(255).optional(),
    }),
    output: z.object({
      pdfBase64: z.string(),
      pages: z.number().int().positive(),
      warnings: z.array(Warning),
      fields: z.array(z.object({ path: z.string(), label: z.string(), value: z.string() })),
      unknownFields: z.array(z.string()),
      values: z.record(z.string(), z.string()),
    }),
    tables: [],
    actionClass: 'read',
    permission: view,
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const t = await target(db, place, input, ['print'], 'builder.pdfs.render');
      const out = await pdfOf(context, db, place, deps, t, { records: input.records, values: input.values, data: input.data ?? {}, title: input.title });
      return { pdfBase64: out.bytes.toString('base64'), pages: out.pages, warnings: out.warnings, fields: out.fields, unknownFields: out.unknownFields, values: out.values };
    },
  });

  const preview = recordTool({
    name: 'builder.previews.create',
    title: 'Preview a project',
    description:
      'Makes a link that shows a project (the draft, or a version) for 15 minutes on the preview domain, which shares no cookies with the app: an email or web page as HTML, on desktop or mobile, light or dark, with a Contact\'s data; a print document as a PDF. Previews run no scripts and are never indexed.',
    input: z.object({
      projectId: Id,
      page: z.string().optional(),
      version: z.coerce.number().int().positive().optional(),
      contactId: Id.optional(),
      device: z.enum(['desktop', 'mobile']).default('desktop'),
      mode: z.enum(['light', 'dark']).default('light'),
    }),
    output: z.object({ url: z.url(), expiresAt: Instant }),
    tables: [],
    actionClass: 'read',
    permission: view,
    examples: [{ projectId: EXAMPLE_ID, device: 'mobile', mode: 'dark' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const t = await target(db, place, input, ['web', 'email', 'print'], 'builder.previews.create');
      const inputs: RenderInputs = { records: { contact: input.contactId } };
      let body: Buffer;
      let contentType: string;
      if (t.row.kind === 'print') {
        body = (await pdfOf(context, db, place, deps, t, inputs)).bytes;
        contentType = 'application/pdf';
      } else if (t.row.kind === 'email') {
        body = Buffer.from((await emailOf(context, db, place, t, inputs, { mode: input.mode, device: input.device })).html);
        contentType = 'text/html; charset=utf-8';
      } else {
        const reader = await readerFor(context, db, place, { ...inputs, kinds: kindsIn(t.page.document), fields: fieldsIn(t.page.document) });
        const built = await buildPage(t.page.document, { title: t.name, tokens: await tokensFor(context, t.styles), fill: reader.fill, sandbox: deps.sandbox, owner: place.subAccountId });
        body = Buffer.from(built.html);
        contentType = 'text/html; charset=utf-8';
      }
      const principal = `${context.tenant.principal.kind}:${context.tenant.principal.id}`;
      const bodyHash = createHash('sha256').update(contentType).update('\n').update(body).digest('hex');
      const reuse = await one<{ id: string; expires_at: Date }>(
        db,
        `SELECT id, expires_at FROM builder_previews WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 AND body_hash = $4 AND principal = $5
           AND expires_at > $6 ORDER BY expires_at DESC LIMIT 1`,
        [place.subAccountId, place.accountId, t.row.id, bodyHash, principal, new Date(deps.now() + REUSE_SECONDS * 1000)],
      );
      if (reuse) return { url: `${deps.previewOrigin}/p/${tokenOf(deps, reuse.id)}`, expiresAt: reuse.expires_at.toISOString() };
      const id = uuidv7();
      const token = tokenOf(deps, id);
      const expiresAt = new Date(deps.now() + PREVIEW_SECONDS * 1000);
      context.keep(async (tx) => {
        await tx.query(
          `INSERT INTO builder_previews (sub_account_id, account_id, id, token_hash, project_id, principal, body_hash, content_type, body, expires_at, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [place.subAccountId, place.accountId, id, hashToken(token), t.row.id, principal, bodyHash, contentType, body, expiresAt, new Date(deps.now())],
        );
      });
      return { url: `${deps.previewOrigin}/p/${token}`, expiresAt: expiresAt.toISOString() };
    },
  });

  return [email, pdf, preview];
}

function tokenOf(deps: Deps, id: string): string {
  return createHmac('sha256', deps.previewKey).update(id).digest('base64url');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
