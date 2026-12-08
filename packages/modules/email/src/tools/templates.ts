// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { canonicalMergeField, contactMergeText, contactPhoneCountry, customValuesFor, dbOf, EXAMPLE_ID, forbidden, Id, invalid, jsonParam, mayDo, notFound, one, placeOf, type Place, PRINCIPALS, recordTool, rows, kept, unknownMergeFields, customValueField, type MergeSpot } from '@mados/record-core';
import { cleanHtml, htmlText, renderEmail, resolveTokens, type BrandTheme, type Tokens } from '@mados/pages';
import { normaliseEmail } from '@mados/shared';
import { TemplateCardsPage, keysetCursor, keysetOf, queryWords, queryWordsSql, templateListInput, textPreview, type TemplateCard } from '@mados/shared/templates';
import { SEND_LIMIT_CHECK } from '@mados/engine';
import { sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { addressAt, addressKey, contactOf, senderName, userOf } from '../common.ts';
import { failingKinds } from '../dns.ts';
import {
  blockIdsIn,
  contentWarnings,
  detach,
  documentContent,
  documentFields,
  fill,
  htmlContent,
  isPlain,
  mergeFieldsIn,
  pageDocument,
  placements,
  renderChecks,
  type SpamWarning,
  unsafeComponent,
} from '../document.ts';
import { BLOCK, loadRow, logChange, TEMPLATE, TEMPLATE_DRAFT, type Row } from '../objects.ts';
import { neutralFrom, type EmailDeps } from '../providers.ts';
import { Block, Component, EmailRecord, HeaderText, page, PageInput, RSS_HTML, SpamWarning as SpamWarningShape, Template } from '../schemas.ts';
import { canSend, defaultSender, domainByName, liveDomain, senderByAddress, verifiedReplyTo, type SenderRow } from './domains.ts';
import { emailOut, insertEmail, type EmailRow } from './sending.ts';

const TEMPLATE_COPY = { snapshots: 'copy', sharedItems: 'link' } as const;

interface Version {
  version: number;
  name: string;
  subject: string;
  document: Component[];
  savedAt: string;
}

interface Draft {
  name: string;
  subject: string;
  document: Component[];
  version: number;
  savedAt: string;
}

export interface TemplateRow extends Row {
  name: string;
  subject: string;
  document: Component[];
  detached_block_ids: string[];
  uses_brand_styles: boolean;
  checks: z.infer<typeof Template>['checks'];
  versions: Version[];
  draft: Draft | null;
  updated_at: Date;
  deleted_at: Date | null;
}

interface BlockRow extends Row {
  name: string;
  document: Component[];
  deleted_at: Date | null;
}

const versionOf = (row: TemplateRow) => row.versions.at(-1)?.version ?? 1;

export function templateOut(row: TemplateRow, draft = true): z.input<typeof Template> {
  return {
    id: row.id,
    name: row.name,
    subject: row.subject,
    document: row.document,
    version: versionOf(row),
    draft: draft ? row.draft : null,
    detachedBlockIds: row.detached_block_ids,
    usesBrandStyles: row.uses_brand_styles,
    checks: row.checks,
    updatedAt: row.updated_at.toISOString(),
  };
}

const seesDrafts = (context: ToolContext, place: Place) => mayDo(context, place, 'email', 'edit');

export function templateCard(row: TemplateRow): TemplateCard {
  return { id: row.id, type: 'email', name: row.name, description: null, category: null, tags: [], source: 'saved', updatedAt: row.updated_at.toISOString(), preview: textPreview(row.subject) };
}

export const liveTemplate = (db: ClientBase, place: Place, id: string, lock = false) =>
  one<TemplateRow>(db, `SELECT * FROM email_templates WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL ${lock ? 'FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
    id,
  ]);

export function atVersion(row: TemplateRow, version: number | undefined): TemplateRow {
  const saved = version === undefined ? undefined : row.versions.find((v) => v.version === version);
  return saved ? { ...row, name: saved.name, subject: saved.subject, document: saved.document } : row;
}

const liveBlock = (db: ClientBase, place: Place, id: string, lock = false) =>
  one<BlockRow>(db, `SELECT * FROM email_blocks WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL ${lock ? 'FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
    id,
  ]);

export async function blocksOf(db: ClientBase, place: Place): Promise<Map<string, Component[]>> {
  const found = await rows<{ id: string; document: Component[] }>(db, 'SELECT id, document FROM email_blocks WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL', [
    place.subAccountId,
    place.accountId,
  ]);
  return new Map(found.map((b) => [b.id, b.document]));
}

const isRssField = (field: string) => /^rss\./i.test(field.trim());

function checkContent(document: readonly Component[] | undefined): void {
  if (document) {
    const unsafe = unsafeComponent(document);
    if (unsafe) throw invalid(unsafe.path, unsafe.message);
  }
}

function checkPlacements(document: readonly Component[] | undefined, blocks: ReadonlyMap<string, unknown>, before: readonly Component[] = []): void {
  if (!document) return;
  const had = new Set(blockIdsIn(before));
  for (const one of placements(document)) {
    if (!blocks.has(one.blockId) && !had.has(one.blockId)) throw invalid(one.path, `There is no reusable block ${one.blockId || '(none named)'} in this Sub-account: place one of its own reusable blocks.`);
  }
}

async function unknownFieldWarning(context: ToolContext, document: readonly Component[], subject: string): Promise<z.infer<typeof SpamWarningShape> | null> {
  const unknown = await unknownMergeFields(context, [...documentFields(document), ...mergeFieldsIn(subject)], { sender: true, also: isRssField });
  if (unknown.length === 0) return null;
  const named = unknown.map((field) => `{{${field}}}`);
  return {
    code: 'unknown-merge-field',
    message:
      named.length === 1
        ? `${named[0] ?? ''} is not a merge field we know, so it will be empty (or its fallback) when the email goes.`
        : `${named.slice(0, -1).join(', ')} and ${named.at(-1) ?? ''} are not merge fields we know, so they will be empty (or their fallbacks) when the email goes.`,
    fix: 'Check their spelling, or add the custom field first.',
    blocking: false,
  };
}

async function usersOf(db: ClientBase, place: Place, blockId: string): Promise<{ id: string; name: string }[]> {
  const found = await rows<{ id: string; name: string; document: Component[]; detached_block_ids: string[] }>(
    db,
    `SELECT id, name, document, detached_block_ids FROM email_templates WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL
       AND document::text LIKE '%' || $3 || '%' ORDER BY created_at, id`,
    [place.subAccountId, place.accountId, blockId],
  );
  return found.filter((t) => blockIdsIn(t.document).includes(blockId) && !t.detached_block_ids.includes(blockId)).map((t) => ({ id: t.id, name: t.name }));
}

async function placersOf(db: ClientBase, place: Place, blockId: string): Promise<string[]> {
  const found = await rows<{ id: string; document: Component[]; draft: Draft | null; detached_block_ids: string[] }>(
    db,
    `SELECT id, document, draft, detached_block_ids FROM email_templates WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL
       AND (document::text LIKE '%' || $3 || '%' OR draft::text LIKE '%' || $3 || '%') ORDER BY created_at, id`,
    [place.subAccountId, place.accountId, blockId],
  );
  return found.filter((t) => (blockIdsIn(t.document).includes(blockId) && !t.detached_block_ids.includes(blockId)) || blockIdsIn(t.draft?.document ?? []).includes(blockId)).map((t) => t.id);
}

async function blockOut(db: ClientBase, place: Place, row: BlockRow) {
  return { id: row.id, name: row.name, document: row.document, usedBy: await usersOf(db, place, row.id), version: Number(row.version) };
}

async function valuesFor(context: ToolContext, contactId: string | undefined, given: Record<string, string> | undefined, used: readonly string[]) {
  const custom = await customValuesFor(context, used);
  const contact = contactId === undefined ? null : await contactOf(context, contactId);
  if (contactId !== undefined && !contact) throw notFound();
  const country = contact === null ? undefined : await contactPhoneCountry(dbOf(context), placeOf(context.tenant), used);
  const values = new Map<string, string>();
  const html = new Map<string, string>();
  for (const [key, raw] of Object.entries(given ?? {})) {
    const name = canonicalMergeField(key);
    if (!RSS_HTML.test(name)) {
      values.set(name, raw);
      continue;
    }
    const cleaned = cleanHtml(raw);
    html.set(name, cleaned);
    values.set(name, htmlText(cleaned));
  }
  const value = (field: string, spot?: MergeSpot): string | null | undefined => {
    const direct = values.get(canonicalMergeField(field));
    if (direct !== undefined) return direct;
    if (customValueField(field)) return custom(field, spot);
    return contact === null ? undefined : contactMergeText(contact, field, { spot, country });
  };
  return { value, html: (field: string) => html.get(canonicalMergeField(field)) };
}

async function tokensOf(context: ToolContext, row: TemplateRow): Promise<Tokens> {
  if (!row.uses_brand_styles) return resolveTokens(null);
  const theme = await context.tools.call('brands.theme.get', {});
  return resolveTokens(theme.ok ? (theme.data as BrandTheme) : null);
}

export async function renderTemplate(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  row: TemplateRow,
  options: { contactId?: string | undefined; values?: Record<string, string> | undefined; previewText?: string | undefined; device: 'desktop' | 'mobile'; mode: 'light' | 'dark' },
) {
  const { value, html } = context.tenant.principal.kind === 'visitor'
    ? { value: () => undefined, html: () => undefined }
    : await valuesFor(context, options.contactId, options.values, [...documentFields(row.document), ...mergeFieldsIn(row.subject), ...mergeFieldsIn(options.previewText ?? '')]);
  const blocks = await blocksOf(db, place);
  const subject = fill(row.subject, value).replace(/\p{Cc}+/gu, ' ');
  const preview = fill(options.previewText ?? '', value).replace(/\s+/g, ' ').trim();
  const out = await renderEmail(pageDocument(row.document, blocks), {
    tokens: await tokensOf(context, row),
    fill: { value, html, known: () => true },
    title: subject,
    ...(preview === '' ? {} : { preview }),
    device: options.device,
    mode: options.mode,
  });
  return { subject, html: out.html, text: out.text, device: options.device, mode: options.mode };
}

function version(row: { name: string; subject: string; document: Component[] }, n: number, at: Date): Version {
  return { version: n, name: row.name, subject: row.subject, document: row.document, savedAt: at.toISOString() };
}

async function saveTemplate(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  deps: EmailDeps,
  before: TemplateRow,
  next: { name: string; subject: string; document: Component[]; detached: string[]; draft?: Draft | null },
) {
  const draft = next.draft === undefined ? before.draft : next.draft;
  const same = next.name === before.name && next.subject === before.subject && sameValue(next.document, before.document) && next.detached.length === before.detached_block_ids.length;
  if (same && sameValue(draft, before.draft)) return kept(context, templateOut(before));
  if (same) {
    await db.query('UPDATE email_templates SET draft = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, before.id, draft === null ? null : JSON.stringify(draft)]);
    const after = await liveTemplate(db, place, before.id);
    if (!after) throw new Error('the template went missing');
    logChange(context, TEMPLATE, before, after);
    return templateOut(after);
  }
  const now = new Date(Math.max(deps.now(), before.updated_at.getTime() + 1));
  const checks = renderChecks(next.document, await blocksOf(db, place));
  const versions = [...before.versions, version(next, versionOf(before) + 1, now)];
  await db.query(
    `UPDATE email_templates SET name = $4, subject = $5, document = $6, detached_block_ids = $7, checks = $8, versions = $9, updated_at = $10, draft = $11, version = version + 1
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
    [place.subAccountId, place.accountId, before.id, next.name, next.subject, JSON.stringify(next.document), next.detached, JSON.stringify(checks), JSON.stringify(versions), now, draft === null ? null : JSON.stringify(draft)],
  );
  const after = await liveTemplate(db, place, before.id);
  if (!after) throw new Error('the template went missing');
  logChange(context, TEMPLATE, before, after);
  return templateOut(after);
}

export function templateTools(deps: EmailDeps): AnyTool[] {
  const doc = [{ type: 'heading', props: { text: 'Welcome, {{contact.first_name|there}}' } }, { type: 'text', props: { text: 'Glad you are here.' } }];

  const create = recordTool({
    name: 'email-templates.create',
    title: 'Create an email template',
    description:
      'Use this to create an email template from email-safe components (builder.components.list with kind email lists them and their props: section, columns, column, heading, text, image, button, divider, spacer, social, footer, html, and block for a reusable block of this Sub-account by props.blockId). Any block takes props.show ("desktop" or "phone": shown on that kind of screen only; classic Outlook shows what desktops show) and, but a spacer, props.padding (its space above and below in pixels); a text or footer with props.marks true reads **bold**, *italic*, [words](https://link) and lines starting "- " or "1. " as lists; a column takes props.width (per cent of its row). Merge fields such as {{contact.first_name|there}} take a fallback. Version 1 comes back with its render checks per mail app, device and mode.',
    input: z.object({ name: z.string().trim().min(1), subject: HeaderText.default(''), document: z.array(Component), usesBrandStyles: z.boolean().default(true) }),
    output: Template,
    tables: ['email_templates'],
    actionClass: 'reversible',
    permission: { module: 'email', action: 'create' },
    copy: TEMPLATE_COPY,
    examples: [{ name: 'Welcome', subject: 'Welcome {{contact.first_name|there}}', document: doc }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      checkContent(input.document);
      const blocks = await blocksOf(db, place);
      checkPlacements(input.document, blocks);
      const now = new Date(deps.now());
      const id = uuidv7();
      const checks = renderChecks(input.document, blocks);
      await db.query(
        `INSERT INTO email_templates (sub_account_id, account_id, id, name, subject, document, uses_brand_styles, checks, versions, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)`,
        [place.subAccountId, place.accountId, id, input.name, input.subject, JSON.stringify(input.document), input.usesBrandStyles, JSON.stringify(checks), JSON.stringify([version(input, 1, now)]), now],
      );
      const row = await liveTemplate(db, place, id);
      if (!row) throw new Error('the new template is missing');
      logChange(context, TEMPLATE, null, row);
      return templateOut(row);
    },
  });

  const update = recordTool({
    name: 'email-templates.update',
    title: 'Change an email template',
    description:
      'Use this to change and publish an email template: each save is a new version, with its render checks, which every send then uses, and the draft (email-templates.drafts.save) is cleared. Components take what email-templates.create takes (props.show, props.padding, props.marks on a text or footer, a column\'s props.width). Components outside the email-safe set refuse the save; a merge field we do not know renders empty. detachBlockIds gives the template its own copy of those reusable blocks, so they change alone.',
    input: z.object({
      id: Id,
      name: z.string().trim().min(1).optional(),
      subject: HeaderText.optional(),
      document: z.array(Component).optional(),
      detachBlockIds: z.array(Id).optional(),
    }),
    output: Template,
    tables: ['email_templates'],
    actionClass: 'reversible',
    permission: { module: 'email', action: 'edit' },
    copy: TEMPLATE_COPY,
    examples: [{ id: EXAMPLE_ID, name: 'Welcome again' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveTemplate(db, place, input.id, true);
      if (!before) throw notFound();
      checkContent(input.document);
      checkPlacements(input.document, await blocksOf(db, place), before.document);
      let document = input.document ?? before.document;
      const detached = [...before.detached_block_ids];
      for (const [i, blockId] of (input.detachBlockIds ?? []).entries()) {
        if (!blockIdsIn(document).includes(blockId)) throw invalid(`detachBlockIds.${i}`, 'This template does not place that global block.');
        const block = await liveBlock(db, place, blockId);
        if (!block) throw invalid(`detachBlockIds.${i}`, 'That global block no longer exists.');
        document = detach(document, blockId, block.document);
        if (!detached.includes(blockId)) detached.push(blockId);
      }
      const next = { name: input.name ?? before.name, subject: input.subject ?? before.subject, document, detached, draft: null };
      return saveTemplate(context, db, place, deps, before, next);
    },
  });

  const restore = recordTool({
    name: 'email-templates.versions.restore',
    title: 'Restore a template version',
    description: 'Restores an earlier version of a template by saving a new version equal to it.',
    input: z.object({ id: Id, version: z.number().int().positive() }),
    output: Template,
    tables: ['email_templates'],
    actionClass: 'reversible',
    permission: { module: 'email', action: 'edit' },
    copy: TEMPLATE_COPY,
    examples: [{ id: EXAMPLE_ID, version: 1 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveTemplate(db, place, input.id, true);
      if (!before) throw notFound();
      const wanted = before.versions.find((v) => v.version === input.version);
      if (!wanted) throw invalid('version', `This template has no version ${input.version}; its versions go from 1 to ${versionOf(before)}.`);
      return saveTemplate(context, db, place, deps, before, { name: wanted.name, subject: wanted.subject, document: wanted.document, detached: before.detached_block_ids, draft: null });
    },
  });

  const DraftSaved = Template.extend({ stale: z.boolean() });

  const draftSave = recordTool({
    name: 'email-templates.drafts.save',
    title: "Save an email template's draft",
    description:
      "Use this to keep changes to an email template as its draft without publishing them (the builder saves one as the user edits): its name, subject and document, and the published version they start from. Sends keep using the published template until email-templates.update saves it; a draft equal to the published template is cleared. Takes the same components as email-templates.update, and only this Sub-account's reusable blocks. A version the template never had is refused; a draft started from an older version than the one published since is still kept, answered stale true, and Save then publishes it over the newer one.",
    input: z.object({
      id: Id,
      name: z.string().max(500).optional(),
      subject: HeaderText.optional(),
      document: z.array(Component),
      version: z.number().int().positive(),
    }),
    output: DraftSaved,
    tables: ['email_templates'],
    actionClass: 'reversible',
    permission: { module: 'email', action: 'edit' },
    copy: TEMPLATE_COPY,
    examples: [{ id: EXAMPLE_ID, subject: 'Welcome, {{contact.first_name|there}}', document: doc, version: 1 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveTemplate(db, place, input.id, true);
      if (!before) throw notFound();
      const current = versionOf(before);
      if (input.version > current) throw invalid('version', `This template has no version ${input.version}; its versions go from 1 to ${current}.`);
      const stale = input.version < current;
      checkContent(input.document);
      checkPlacements(input.document, await blocksOf(db, place), [...before.document, ...(before.draft?.document ?? [])]);
      const typed = input.name?.trim() ?? '';
      const name = typed !== '' ? typed : (before.draft?.name ?? before.name);
      const subject = input.subject ?? before.draft?.subject ?? before.subject;
      const published = name === before.name && subject === before.subject && sameValue(input.document, before.document);
      if (published && before.draft === null) return kept(context, { ...templateOut(before), stale });
      const draft: Draft | null = published ? null : { name, subject, document: input.document, version: input.version, savedAt: new Date(deps.now()).toISOString() };
      if (draft && before.draft && draft.name === before.draft.name && draft.subject === before.draft.subject && draft.version === before.draft.version && sameValue(draft.document, before.draft.document)) {
        return kept(context, { ...templateOut(before), stale });
      }
      await db.query('UPDATE email_templates SET draft = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, before.id, draft === null ? null : JSON.stringify(draft)]);
      const after = await liveTemplate(db, place, before.id);
      if (!after) throw new Error('the template went missing');
      logChange(context, TEMPLATE_DRAFT, before, after);
      return { ...templateOut(after), stale };
    },
  });

  const draftDiscard = recordTool({
    name: 'email-templates.drafts.discard',
    title: "Discard an email template's draft",
    description: "Use this to throw away an email template's draft, the changes not yet published; the published template stays as it is. Undo brings the draft back.",
    input: z.object({ id: Id }),
    output: Template,
    tables: ['email_templates'],
    actionClass: 'reversible',
    permission: { module: 'email', action: 'edit' },
    copy: TEMPLATE_COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveTemplate(db, place, input.id, true);
      if (!before) throw notFound();
      if (before.draft === null) return kept(context, templateOut(before));
      await db.query('UPDATE email_templates SET draft = NULL, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, before.id]);
      const after = await liveTemplate(db, place, before.id);
      if (!after) throw new Error('the template went missing');
      logChange(context, TEMPLATE_DRAFT, before, after);
      return templateOut(after);
    },
  });

  const list = recordTool({
    name: 'email-templates.list',
    title: 'List email templates',
    description: 'Lists the email templates of the Sub-account, newest change first, also as template cards (cards). query matches words in the name or subject.',
    input: templateListInput({ ...PageInput }),
    output: page('templates', Template).extend(TemplateCardsPage.shape),
    tables: [],
    actionClass: 'read',
    permission: { module: 'email', action: 'view' },
    examples: [{ limit: 50 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const limit = input.limit ?? 50;
      const after = keysetOf(input.cursor, 2);
      if (after !== null && 'problem' in after) throw invalid('cursor', after.problem);
      if ((input.source !== undefined && input.source !== 'saved') || input.category !== undefined) return { templates: [], cursor: null, cards: [], nextCursor: null };
      const found = await rows<TemplateRow & { at_key: string }>(
        db,
        `SELECT *, updated_at::text AS at_key FROM email_templates WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL
           AND ${queryWordsSql("name || ' ' || coalesce(subject, '')", 4)}
           AND ($5::timestamptz IS NULL OR updated_at < $5::timestamptz OR (updated_at = $5::timestamptz AND id > $6::uuid))
         ORDER BY updated_at DESC, id LIMIT $3`,
        [place.subAccountId, place.accountId, limit + 1, queryWords(input.query), after?.values[0] ?? null, after?.values[1] ?? null],
      );
      const shown = found.slice(0, limit);
      const last = shown.at(-1);
      const cursor = found.length > limit && last ? keysetCursor([last.at_key, last.id]) : null;
      const drafts = await seesDrafts(context, place);
      return { templates: shown.map((row) => templateOut(row, drafts)), cursor, cards: shown.map(templateCard), nextCursor: cursor };
    },
  });

  const get = recordTool({
    name: 'email-templates.get',
    title: 'Get an email template',
    description: 'One email template of the Sub-account, with its current version, and its draft (changes not yet published) when the caller may change templates (null otherwise).',
    input: z.object({ id: Id }),
    output: Template,
    tables: [],
    actionClass: 'read',
    permission: { module: 'email', action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const row = await liveTemplate(dbOf(context), place, input.id);
      if (!row) throw notFound();
      return templateOut(row, await seesDrafts(context, place));
    },
  });

  const exportTool = recordTool({
    name: 'email-templates.export',
    title: 'Read an email template to copy it',
    description:
      "An email template as another Sub-account makes it again (a Snapshot carries it this way): its name, subject, whether it uses the Brand's styles, and its document with every global block it places put in place as its own components, since a global block belongs to this Sub-account. Versions, render checks and sends stay here.",
    input: z.object({ id: Id }),
    output: z.object({ id: Id, name: z.string(), subject: z.string(), usesBrandStyles: z.boolean(), document: z.array(Component) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'email', action: 'view' },
    copy: { snapshots: 'copy', sharedItems: 'not-applicable', reason: 'A Snapshot copies templates through email-templates.create and .update.' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await liveTemplate(db, place, input.id);
      if (!row) throw notFound();
      const blocks = await blocksOf(db, place);
      let document: Component[] = row.document;
      for (let depth = 0; depth < 5 && blockIdsIn(document).length > 0; depth++) {
        for (const blockId of blockIdsIn(document)) document = detach(document, blockId, blocks.get(blockId) ?? []);
      }
      return { id: row.id, name: row.name, subject: row.subject, usesBrandStyles: row.uses_brand_styles, document };
    },
  });

  const renderTool = recordTool({
    name: 'email-templates.render',
    title: 'Preview an email template',
    description:
      "Renders a template for a Contact, or with given merge values, on desktop or mobile, in light or dark mode. Fields the caller's Role hides render as their fallback. With draft true it renders the template's draft (changes not yet published), which only one who may change templates may ask.",
    input: z.object({
      id: Id,
      contactId: Id.optional(),
      subject: HeaderText.max(998).optional(),
      values: jsonParam(z.record(z.string(), z.string())).optional(),
      previewText: z.string().max(500).optional(),
      draft: jsonParam(z.boolean()).optional(),
      device: z.enum(['desktop', 'mobile']).default('desktop'),
      mode: z.enum(['light', 'dark']).default('light'),
    }),
    output: z.object({ subject: z.string(), html: z.string(), text: z.string(), device: z.enum(['desktop', 'mobile']), mode: z.enum(['light', 'dark']) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'email', action: 'view' },
    principals: [...PRINCIPALS, 'visitor'],
    visitor: { token: () => null, mayCall: ['brands.theme.get'] },
    examples: [{ id: EXAMPLE_ID, mode: 'dark', device: 'mobile' }],
    handler: async (input, context) => {
      if (context.tenant.principal.kind === 'visitor' && (context.via?.at(-1) !== 'campaigns.review-links.open' || input.contactId !== undefined || input.values !== undefined || input.draft === true)) throw notFound();
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await liveTemplate(db, place, input.id);
      if (!row) throw notFound();
      if (input.draft === true && !(await seesDrafts(context, place))) throw forbidden("Only someone whose Role may change email templates sees a template's draft, its changes not yet published; render it without draft to see the published template.");
      const shown = input.draft === true && row.draft ? { ...row, name: row.draft.name, subject: row.draft.subject, document: row.draft.document } : row;
      return renderTemplate(context, db, place, input.subject === undefined ? shown : { ...shown, subject: input.subject }, input);
    },
  });

  const sendTest = recordTool({
    name: 'email-templates.send-test',
    title: 'Send a test email',
    description:
      'Sends a template as a test to up to 5 addresses, from the caller\'s default sender (or a sender address named in from, such as an email Campaign\'s), with the template\'s subject or one given (merge fields filled for contactId). Tests are marked as tests: no workflow event and no statistics count them.',
    input: z.object({
      id: Id,
      to: z.array(z.string()).min(1).max(5),
      contactId: Id.optional(),
      subject: HeaderText.min(1).max(998).optional(),
      previewText: z.string().max(500).optional(),
      from: z.string().max(320).optional(),
      fromName: HeaderText.trim().min(1).max(200).optional(),
      replyTo: z.string().max(320).optional(),
    }),
    output: z.object({ emails: z.array(EmailRecord) }),
    tables: ['email_messages'],
    actionClass: 'irreversible',
    permission: { module: 'conversations', action: 'send' },
    includes: [SEND_LIMIT_CHECK],
    spends: { estimate: (input) => ({ amountMicros: 100 * input.to.length, currency: 'USD', description: `A test email to ${input.to.length} address${input.to.length === 1 ? '' : 'es'}` }) },
    examples: [{ id: EXAMPLE_ID, to: ['owner-of-harbor@harbor.example'] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await liveTemplate(db, place, input.id);
      if (!row) throw notFound();
      const to: string[] = [];
      for (const [i, raw] of input.to.entries()) {
        const address = normaliseEmail(raw);
        if (address === null) throw invalid(`to.${i}`, `${raw} is not an email address.`);
        if (!to.includes(address)) to.push(address);
      }
      const rendered = await renderTemplate(context, db, place, input.subject === undefined ? row : { ...row, subject: input.subject }, { contactId: input.contactId, previewText: input.previewText, device: 'desktop', mode: 'light' });
      const from = input.from === undefined ? await testSender(db, place, userOf(context)) : await namedTestSender(db, place, input.from);
      const replyTo = input.replyTo === undefined ? (from?.reply_to ?? null) : await verifiedReplyTo(db, place, 'replyTo', input.replyTo);
      const out: z.input<typeof EmailRecord>[] = [];
      for (const address of to) {
        const email: EmailRow = await insertEmail(context, db, place, deps, {
          to: [address],
          contactId: null,
          from: from?.address ?? neutralFrom(deps),
          fromName: input.fromName ?? (await senderName(db, place, from?.display_name)),
          subject: `[Test] ${rendered.subject}`,
          html: isPlain(row.document) ? null : rendered.html,
          text: rendered.text,
          templateId: row.id,
          purpose: 'informational:test',
          topic: null,
          status: 'queued',
          blockReason: null,
          statusDetail: 'A test, queued for sending. It counts in no statistics and raises no workflow event.',
          replyTo,
          via: 'ours',
          test: true,
          mailboxId: null,
          messageId: null,
          cc: [],
          attachments: [],
          dueAt: null,
        });
        out.push(emailOut(email));
      }
      return { emails: out };
    },
  });


  const sendWordsTest = recordTool({
    name: 'email.tests.send',
    title: 'Send a test of an email',
    description: "Sends an email's subject and words as a test to up to 5 addresses, from the caller's default sender, such as a snippet tried on oneself. Tests are marked as tests: no workflow event and no statistics count them.",
    input: z.object({ to: z.array(z.string()).min(1).max(5), subject: HeaderText, text: z.string().min(1).max(100_000), html: z.string().max(500_000).optional() }),
    output: z.object({ emails: z.array(EmailRecord) }),
    tables: ['email_messages'],
    actionClass: 'irreversible',
    permission: { module: 'conversations', action: 'send' },
    includes: [SEND_LIMIT_CHECK],
    spends: { estimate: (input) => ({ amountMicros: 100 * input.to.length, currency: 'USD', description: `A test email to ${input.to.length} address${input.to.length === 1 ? '' : 'es'}` }) },
    examples: [{ to: ['owner-of-harbor@harbor.example'], subject: 'Opening hours', text: 'We open at 9am.' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const to: string[] = [];
      for (const [i, raw] of input.to.entries()) {
        const address = normaliseEmail(raw);
        if (address === null) throw invalid(`to.${i}`, `${raw} is not an email address.`);
        if (!to.includes(address)) to.push(address);
      }
      const from = await testSender(db, place, userOf(context));
      const html = input.html === undefined ? undefined : cleanHtml(input.html);
      const out: z.input<typeof EmailRecord>[] = [];
      for (const address of to) {
        const email: EmailRow = await insertEmail(context, db, place, deps, {
          to: [address],
          contactId: null,
          from: from?.address ?? neutralFrom(deps),
          fromName: await senderName(db, place, from?.display_name),
          subject: `[Test] ${input.subject}`,
          html: html ?? null,
          text: input.text,
          templateId: null,
          purpose: 'informational:test',
          topic: null,
          status: 'queued',
          blockReason: null,
          statusDetail: 'A test, queued for sending. It counts in no statistics and raises no workflow event.',
          replyTo: from?.reply_to ?? null,
          via: 'ours',
          test: true,
          mailboxId: null,
          messageId: null,
          cc: [],
          attachments: [],
          dueAt: null,
        });
        out.push(emailOut(email));
      }
      return { emails: out };
    },
  });

  const remove = recordTool({
    name: 'email-templates.delete',
    title: 'Delete an email template',
    description:
      'Deletes an email template, to the trash: undo brings it back with its versions. Workflow steps and triggers that name it keep the id; a draft that filters on it must pick another before it is published.',
    input: z.object({ id: Id }),
    output: Template,
    tables: ['email_templates'],
    actionClass: 'reversible',
    permission: { module: 'email', action: 'delete' },
    copy: TEMPLATE_COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveTemplate(db, place, input.id, true);
      if (!before) throw notFound();
      await db.query('UPDATE email_templates SET deleted_at = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        before.id,
        new Date(deps.now()),
      ]);
      const after = await loadRow(db, place, TEMPLATE, before.id);
      if (!after) throw new Error('the template went missing');
      logChange(context, TEMPLATE, before, after);
      return templateOut(before);
    },
  });

  return [create, update, restore, draftSave, draftDiscard, remove, list, get, exportTool, renderTool, sendTest, sendWordsTest];
}

async function namedTestSender(db: ClientBase, place: Place, raw: string): Promise<SenderRow> {
  const sender = await senderByAddress(db, place, addressAt('from', raw));
  if (!sender) throw invalid('from', `${raw} is not one of this Sub-account's sending addresses.`);
  if (!canSend(await liveDomain(db, place, sender.domain_id))) throw invalid('from', `${sender.address} is not a verified sender address yet; finish its domain's DNS records first.`);
  return sender;
}

async function testSender(db: ClientBase, place: Place, userId: string | null): Promise<SenderRow | undefined> {
  const preferred = await defaultSender(db, place, userId);
  if (preferred && (await liveDomain(db, place, preferred.domain_id))?.status === 'verified') return preferred;
  return one<SenderRow>(
    db,
    `SELECT s.* FROM email_senders s JOIN email_domains d ON d.sub_account_id = s.sub_account_id AND d.account_id = s.account_id AND d.id = s.domain_id
     WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.deleted_at IS NULL AND d.deleted_at IS NULL AND d.status = 'verified' ORDER BY s.created_at, s.id LIMIT 1`,
    [place.subAccountId, place.accountId],
  );
}

export function blockTools(deps: EmailDeps): AnyTool[] {
  const footer = [{ type: 'footer', props: { text: '1 Harbor Street, Washington DC' } }];
  const create = recordTool({
    name: 'email-blocks.create',
    title: 'Add a global block',
    description: 'Adds a global block: email-safe components that templates place by id (a component {type: "block", props: {blockId}}), so one change reaches them all.',
    input: z.object({ name: z.string().trim().min(1), document: z.array(Component) }),
    output: Block,
    tables: ['email_blocks'],
    actionClass: 'reversible',
    permission: { module: 'email', action: 'create' },
    examples: [{ name: 'Footer', document: footer }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const unsafe = unsafeComponent(input.document);
      if (unsafe) throw invalid(unsafe.path, unsafe.message);
      if (input.document.some((c) => c.type === 'block')) throw invalid('document', 'A global block cannot place another global block.');
      const id = uuidv7();
      const now = new Date(deps.now());
      await db.query('INSERT INTO email_blocks (sub_account_id, account_id, id, name, document, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $6)', [
        place.subAccountId,
        place.accountId,
        id,
        input.name,
        JSON.stringify(input.document),
        now,
      ]);
      const row = await liveBlock(db, place, id);
      if (!row) throw new Error('the new block is missing');
      logChange(context, BLOCK, null, row);
      return blockOut(db, place, row);
    },
  });

  const update = recordTool({
    name: 'email-blocks.update',
    title: 'Change a global block',
    description: 'Changes a global block everywhere it is placed, except in templates that detached their own copy. Says how many templates the change reached.',
    input: z.object({ id: Id, name: z.string().trim().min(1).optional(), document: z.array(Component).optional() }),
    output: Block.extend({ templatesUpdated: z.number().int().nonnegative() }),
    tables: ['email_blocks'],
    actionClass: 'reversible',
    permission: { module: 'email', action: 'edit' },
    examples: [{ id: EXAMPLE_ID, name: 'Footer, new address' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveBlock(db, place, input.id, true);
      if (!before) throw notFound();
      if (input.document) {
        const unsafe = unsafeComponent(input.document);
        if (unsafe) throw invalid(unsafe.path, unsafe.message);
        if (input.document.some((c) => c.type === 'block')) throw invalid('document', 'A global block cannot place another global block.');
      }
      const name = input.name ?? before.name;
      const document = input.document ?? before.document;
      if (name === before.name && sameValue(document, before.document)) return kept(context, { ...(await blockOut(db, place, before)), templatesUpdated: 0 });
      await db.query('UPDATE email_blocks SET name = $4, document = $5, updated_at = $6, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        before.id,
        name,
        JSON.stringify(document),
        new Date(deps.now()),
      ]);
      const after = await liveBlock(db, place, before.id);
      if (!after) throw new Error('the block went missing');
      logChange(context, BLOCK, before, after);
      const out = await blockOut(db, place, after);
      return { ...out, templatesUpdated: out.usedBy.length };
    },
  });

  const remove = recordTool({
    name: 'email-blocks.delete',
    title: 'Delete a global block',
    description: 'Deletes a global block. Each template that places it keeps a copy of its components in its own document, as a new version; a template whose draft places it keeps a copy in the draft.',
    input: z.object({ id: Id }),
    output: Block,
    tables: ['email_blocks', 'email_templates'],
    actionClass: 'reversible',
    permission: { module: 'email', action: 'delete' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveBlock(db, place, input.id, true);
      if (!before) throw notFound();
      for (const id of await placersOf(db, place, before.id)) {
        const template = await liveTemplate(db, place, id, true);
        if (!template) continue;
        const published = blockIdsIn(template.document).includes(before.id) && !template.detached_block_ids.includes(before.id);
        const detached = published ? [...template.detached_block_ids, before.id] : template.detached_block_ids;
        const document = published ? detach(template.document, before.id, before.document) : template.document;
        const draft = template.draft === null ? null : { ...template.draft, document: detach(template.draft.document, before.id, before.document) };
        await saveTemplate(context, db, place, deps, template, { name: template.name, subject: template.subject, document, detached, draft });
      }
      await db.query('UPDATE email_blocks SET deleted_at = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        before.id,
        new Date(deps.now()),
      ]);
      const after = await loadRow(db, place, BLOCK, before.id);
      if (!after) throw new Error('the block went missing');
      logChange(context, BLOCK, before, after);
      return { id: before.id, name: before.name, document: before.document, usedBy: [], version: Number(after.version) };
    },
  });

  const list = recordTool({
    name: 'email-blocks.list',
    title: 'List global blocks',
    description:
      'Use this to see the global blocks (reusable email blocks) of the Sub-account, newest change first: each with its components and the templates that place it and have not detached their own copy (usedBy). query matches words in the name.',
    input: z.object({ query: z.string().trim().max(200).optional(), ...PageInput }),
    output: page('blocks', Block),
    tables: [],
    actionClass: 'read',
    permission: { module: 'email', action: 'view' },
    examples: [{ limit: 50 }, { query: 'footer' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const limit = input.limit ?? 50;
      const after = keysetOf(input.cursor, 2);
      if (after !== null && 'problem' in after) throw invalid('cursor', after.problem);
      const found = await rows<BlockRow & { at_key: string }>(
        db,
        `SELECT *, updated_at::text AS at_key FROM email_blocks WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL
           AND ${queryWordsSql('name', 4)}
           AND ($5::timestamptz IS NULL OR updated_at < $5::timestamptz OR (updated_at = $5::timestamptz AND id > $6::uuid))
         ORDER BY updated_at DESC, id LIMIT $3`,
        [place.subAccountId, place.accountId, limit + 1, queryWords(input.query), after?.values[0] ?? null, after?.values[1] ?? null],
      );
      const shown = found.slice(0, limit);
      const last = shown.at(-1);
      const placing = await rows<{ id: string; name: string; document: Component[]; detached_block_ids: string[] }>(
        db,
        `SELECT id, name, document, detached_block_ids FROM email_templates WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL
           AND document::text LIKE '%"blockId"%' ORDER BY created_at, id`,
        [place.subAccountId, place.accountId],
      );
      const usedBy = (blockId: string) => placing.filter((t) => blockIdsIn(t.document).includes(blockId) && !t.detached_block_ids.includes(blockId)).map((t) => ({ id: t.id, name: t.name }));
      return {
        blocks: shown.map((row) => ({ id: row.id, name: row.name, document: row.document, usedBy: usedBy(row.id), version: Number(row.version) })),
        cursor: found.length > limit && last ? keysetCursor([last.at_key, last.id]) : null,
      };
    },
  });

  return [create, update, remove, list];
}

const SENDER_SCORE = 4;
const SCORES: Record<string, number> = { 'broken-link': 3, 'image-text-balance': 2.5, subject: 2, 'unknown-merge-field': 0, 'placeholder-link': 0 };

async function senderWarning(db: ClientBase, place: Place, from: string): Promise<SpamWarning | null> {
  const address = addressKey(from);
  const sender = await senderByAddress(db, place, address);
  const domain = sender ? await liveDomain(db, place, sender.domain_id) : await domainByName(db, place, address.slice(address.lastIndexOf('@') + 1));
  if (!domain) {
    return {
      code: 'sender-authentication',
      message: `${from} is not on a sending domain of this Sub-account, so mail apps cannot confirm the email is from you.`,
      fix: 'Send from an address on a verified sending domain.',
      blocking: true,
    };
  }
  if (domain.status === 'verified') return null;
  const kinds = failingKinds(domain.records);
  const problems = domain.records.filter((r) => r.status !== 'verified').map((r) => r.problem ?? '').filter(Boolean);
  return {
    code: 'sender-authentication',
    message: `The ${kinds.join(', ')} record${kinds.length === 1 ? '' : 's'} of ${domain.domain} ${kinds.length === 1 ? 'fails' : 'fail'} the check, so mail apps cannot confirm the email is from you.`,
    fix: problems.join(' ') || `Publish the ${kinds.join(', ')} record${kinds.length === 1 ? '' : 's'} of ${domain.domain} and run the check again.`,
    blocking: true,
  };
}

export function spamCheckTool(): AnyTool {
  return recordTool({
    name: 'email.spam-check',
    title: 'Check an email for spam problems',
    description:
      'Checks a template, or HTML, for what spam filters dislike: broken links, mostly images, the subject, a sender whose domain fails its DNS check (naming the record), and merge fields we do not know, which render empty (a warning only). Gives a score from 0 (clean) to 10 and each warning with its fix.',
    input: z.object({ templateId: Id.optional(), from: z.string().optional(), subject: z.string().optional(), html: z.string().optional() }),
    output: z.object({ score: z.number().min(0).max(10), warnings: z.array(SpamWarningShape) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'email', action: 'view' },
    examples: [{ html: '<p>Our spring range is in. <a href="https://acme.example/range">See it</a></p>', subject: 'Spring range' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      let content: ReturnType<typeof htmlContent>;
      const extra: z.infer<typeof SpamWarningShape>[] = [];
      let subject = input.subject ?? '';
      if (input.templateId !== undefined) {
        const row = await liveTemplate(db, place, input.templateId);
        if (!row) throw notFound();
        content = documentContent(row.document, await blocksOf(db, place));
        subject = input.subject ?? row.subject;
        const unknown = await unknownFieldWarning(context, row.document, subject);
        if (unknown) extra.push(unknown);
      } else if (input.html !== undefined) {
        content = htmlContent(input.html);
      } else {
        throw invalid('templateId', 'Give a template in "templateId", or the email in "html".');
      }
      const warnings = [...contentWarnings({ ...content, subject }), ...extra];
      if (input.from !== undefined) {
        const sender = await senderWarning(db, place, input.from);
        if (sender) warnings.push(sender);
      }
      const score = Math.min(10, warnings.reduce((sum, w) => sum + (w.code === 'sender-authentication' ? SENDER_SCORE : (SCORES[w.code] ?? 1)), 0));
      return { score, warnings };
    },
  });
}
