// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { CONFIGURATION, EXAMPLE_ID, Id, dbOf, invalid, listParam, notFound, one, placeOf, recordTool, rows, kept, type Place } from '@mados/record-core';
import { EventJobInput, sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { TemplateCardsPage, cardMatches, templateListInput, textPreview, type TemplateCard } from '@mados/shared/templates';
import { isWhatsAppLanguage } from '@mados/shared/whatsapp';
import { TEMPLATE, changeObject, loadObject, logObject, type Row, str } from '../objects.ts';
import { Button, Card, Header, Template, Variable } from '../schemas.ts';
import { MODULE } from '../store.ts';
import { accountKey, channelAccountRow, reportsFor } from './channels.ts';
import type { Deps } from '../deps.ts';
import { channelProviderFor } from '../providers.ts';
import { databaseNow } from '@mados/db';

type TemplateOut = z.input<typeof Template>;

function templateOut(row: Row): TemplateOut {
  const category = row['category'] as TemplateOut['category'];
  return {
    id: row.id,
    channelAccountId: str(row['channel_account_id']),
    name: str(row['name']),
    category,
    purpose: category === 'marketing' ? 'marketing' : `informational:${category}`,
    language: str(row['language']),
    status: row['status'] as TemplateOut['status'],
    rejectionReason: (row['rejection_reason'] as string | null) ?? null,
    categoryChanged: Boolean(row['category_changed']),
    header: (row['header'] as z.infer<typeof Header> | null) ?? null,
    body: str(row['body']),
    variables: (row['variables'] as z.infer<typeof Variable>[]) ?? [],
    buttons: (row['buttons'] as z.infer<typeof Button>[]) ?? [],
    cards: (row['cards'] as z.infer<typeof Card>[]) ?? [],
  };
}

function templateCard(row: Row): TemplateCard {
  const created = row['created_at'];
  return {
    id: row.id,
    type: 'whatsapp',
    name: str(row['name']),
    description: null,
    category: str(row['category']),
    tags: [str(row['language']), str(row['status'])],
    source: 'saved',
    updatedAt: created instanceof Date ? created.toISOString() : null,
    preview: textPreview(str(row['body'])),
  };
}

function checkValues(body: string, variables: readonly z.infer<typeof Variable>[], cards: readonly z.infer<typeof Card>[] | undefined): void {
  const used = [...new Set([...body.matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g)].map((m) => m[1] ?? ''))];
  for (const name of used) {
    if (!variables.some((v) => v.name === name)) throw invalid('variables', `The body uses {{${name}}}, which is not among the variables; add it with a sample value.`);
  }
  variables.forEach((v, i) => {
    if (v.sample === undefined || v.sample.trim() === '') throw invalid(`variables.${i}.sample`, `The variable {{${v.name}}} has no sample value; the provider's review needs one.`);
  });
  if (cards !== undefined && cards.length > 0) {
    if (cards.length < 2 || cards.length > 10) throw invalid('cards', `A carousel has 2 to 10 cards, not ${cards.length}.`);
    const layout = (c: z.infer<typeof Card>) => JSON.stringify(c.buttons.map((b) => b.kind));
    if (cards.some((c) => layout(c) !== layout(cards[0] as z.infer<typeof Card>))) throw invalid('cards', 'Every card needs the same buttons, in the same order.');
  }
}

async function nameFree(db: ClientBase, place: Place, accountId: string, name: string, language: string): Promise<void> {
  const clash = await one(
    db,
    'SELECT 1 FROM whatsapp_templates WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND name = $4 AND language = $5 AND deleted_at IS NULL',
    [place.subAccountId, place.accountId, accountId, name, language],
  );
  if (clash) throw invalid('name', `The name ${name} is taken on this WhatsApp number in ${language}.`);
}

const SUBMITTED = 'whatsapp-templates.submitted';

function submitted(context: ToolContext, row: Row): void {
  context.activity.event({ type: SUBMITTED, schemaVersion: 1, recordKind: TEMPLATE.kind, recordId: row.id, data: { templateId: row.id, channelAccountId: str(row['channel_account_id']), name: str(row['name']) } });
}

export function templateTools(deps: Pick<Deps, 'providers'>): AnyTool[] {
  const values = {
    name: z.string().regex(/^[a-z0-9_]+$/).max(512),
    category: z.enum(['utility', 'marketing', 'authentication']),
    language: z
      .string()
      .min(2)
      .max(15)
      .superRefine((code, ctx) => {
        if (!isWhatsAppLanguage(code)) ctx.addIssue({ code: 'custom', message: `WhatsApp has no template language "${code}": use its code, such as ka for Georgian, en_GB for English (UK), de for German or pt_PT for Portuguese (Portugal).` });
      })
      .default('en'),
    header: Header.optional(),
    body: z.string().min(1).max(1024),
    variables: z.array(Variable).max(20).default([]),
    buttons: z.array(Button).max(10).default([]),
    cards: z.array(Card).max(10).optional(),
  };

  const create = recordTool({
    name: 'whatsapp-templates.create',
    title: 'Add a WhatsApp template',
    description:
      "Adds a message template to a WhatsApp number and, unless submit is false, sends it for the provider's review. language is Meta's code for it (ka for Georgian, en_GB, de, fr, pt_PT and so on); a name can have one template per language. Every variable needs a sample value. Its category sets its Purpose (marketing, or informational) and what Meta charges for each delivered one in the person's country.",
    input: z.object({ channelAccountId: Id, ...values, submit: z.boolean().default(true) }),
    output: Template,
    tables: ['whatsapp_templates'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    copy: CONFIGURATION,
    examples: [
      { channelAccountId: EXAMPLE_ID, name: 'order_ready', category: 'utility', body: 'Hi {{1}}, your order is ready', variables: [{ name: '1', sample: 'Ada' }] },
      { channelAccountId: EXAMPLE_ID, name: 'order_ready', category: 'utility', language: 'ka', body: 'გამარჯობა {{1}}, თქვენი შეკვეთა მზადაა', variables: [{ name: '1', sample: 'ნინო' }] },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const account = await channelAccountRow(db, place, input.channelAccountId);
      if (account['channel'] !== 'whatsapp') throw invalid('channelAccountId', `${str(account['name'])} is not a WhatsApp number.`);
      checkValues(input.body, input.variables, input.cards);
      await nameFree(db, place, account.id, input.name, input.language);
      const row = await one<Row>(
        db,
        `INSERT INTO whatsapp_templates (sub_account_id, account_id, id, channel_account_id, name, category, language, status, header, body, variables, buttons, cards)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11::jsonb, $12::jsonb, $13::jsonb) RETURNING *`,
        [
          place.subAccountId,
          place.accountId,
          uuidv7(),
          account.id,
          input.name,
          input.category,
          input.language,
          input.submit ? 'pending' : 'draft',
          input.header ? JSON.stringify(input.header) : null,
          input.body,
          JSON.stringify(input.variables),
          JSON.stringify(input.buttons),
          JSON.stringify(input.cards ?? []),
        ],
      );
      if (!row) throw new Error('a new template came back empty');
      logObject(context, TEMPLATE, null, row);
      if (input.submit) submitted(context, row);
      return templateOut(row);
    },
  });

  const update = recordTool({
    name: 'whatsapp-templates.update',
    title: 'Change a WhatsApp template',
    description: 'Changes a draft or rejected template, or one still under review (the new version goes for review instead); submit sends it for review again.',
    input: z.object({ id: Id, body: z.string().min(1).max(1024).optional(), variables: z.array(Variable).max(20).optional(), buttons: z.array(Button).max(10).optional(), header: Header.optional(), submit: z.boolean().default(true) }),
    output: Template,
    tables: ['whatsapp_templates'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, body: 'Hello {{1}}, your order is ready', variables: [{ name: '1', sample: 'Ada' }] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await loadObject(db, place, TEMPLATE, input.id, true);
      if (!row || row['deleted_at'] !== null) throw notFound();
      if (row['status'] !== 'draft' && row['status'] !== 'rejected' && row['status'] !== 'pending') {
        throw invalid('id', `This template is ${str(row['status'])}; only a draft, rejected or pending template can be changed. Add a new one instead.`);
      }
      const body = input.body ?? str(row['body']);
      const variables = input.variables ?? (row['variables'] as z.infer<typeof Variable>[]);
      checkValues(body, variables, undefined);
      const set: Record<string, unknown> = {};
      if (input.body !== undefined && input.body !== row['body']) set['body'] = input.body;
      if (input.variables !== undefined) set['variables'] = input.variables;
      if (input.buttons !== undefined) set['buttons'] = input.buttons;
      if (input.header !== undefined) set['header'] = input.header;
      const status = input.submit ? 'pending' : str(row['status']);
      if (status !== row['status']) {
        set['status'] = status;
        set['rejection_reason'] = null;
      }
      const same = Object.entries(set).every(([column, value]) => sameValue(row[column], value));
      if (Object.keys(set).length === 0 || same) return kept(context, templateOut(row));
      const after = await changeObject(context, db, place, TEMPLATE, row, set);
      if (status === 'pending') submitted(context, after);
      return templateOut(after);
    },
  });

  const remove = recordTool({
    name: 'whatsapp-templates.delete',
    title: 'Delete a WhatsApp template',
    description: 'Deletes a template. Undo brings it back with its review status.',
    input: z.object({ id: Id }),
    output: Template,
    tables: ['whatsapp_templates'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await loadObject(db, place, TEMPLATE, input.id, true);
      if (!row || row['deleted_at'] !== null) throw notFound();
      return templateOut(await changeObject(context, db, place, TEMPLATE, row, { deleted_at: (await databaseNow(db)).toISOString() }));
    },
  });

  const list = recordTool({
    name: 'whatsapp-templates.list',
    title: 'List WhatsApp templates',
    description: "The Sub-account's WhatsApp templates, optionally of one number and in chosen review statuses, also as template cards (cards: category is utility, marketing or authentication; tags its language and review status).",
    input: templateListInput({ channelAccountId: Id.optional(), status: listParam(z.string()).optional() }),
    output: z.object({ templates: z.array(Template) }).extend(TemplateCardsPage.shape),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    copy: CONFIGURATION,
    examples: [{}, { status: ['approved'] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await rows<Row>(
        db,
        `SELECT * FROM whatsapp_templates WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND ($3::uuid IS NULL OR channel_account_id = $3)
           AND ($4::text[] IS NULL OR status = ANY ($4::text[])) ORDER BY name, language, id`,
        [place.subAccountId, place.accountId, input.channelAccountId ?? null, input.status ?? null],
      );
      const shown = found.filter((row) => cardMatches(templateCard(row), input));
      return { templates: shown.map(templateOut), cards: shown.map(templateCard), nextCursor: null };
    },
  });

  const review = recordTool({
    name: 'whatsapp-templates.review.report',
    title: "Report a template's review",
    description:
      "The provider's review of a submitted template, or its later change of category or pause, as the provider's signed event reports it. The template's status, reason and Purpose follow: a move to marketing makes its Purpose marketing and marks it as changed.",
    input: z.object({
      channelAccountId: Id,
      name: z.string().min(1),
      language: z.string().default('en'),
      outcome: z.enum(['approved', 'rejected', 'paused', 'category-changed']),
      reason: z.string().trim().min(1).optional(),
      category: z.enum(['utility', 'marketing', 'authentication']).optional(),
    }),
    output: Template,
    tables: ['whatsapp_templates'],
    actionClass: 'compensatable',
    undo: { none: "A template's review is the provider's decision; a later review changes it." },
    permission: { module: MODULE, action: 'edit' },
    principals: ['provider'],
    examples: [{ channelAccountId: EXAMPLE_ID, name: 'order_ready', outcome: 'approved' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const account = await channelAccountRow(db, place, input.channelAccountId);
      if (!(await reportsFor(db, place, context, account))) throw notFound();
      if ((input.outcome === 'rejected' || input.outcome === 'paused') && input.reason === undefined) throw invalid('reason', `A ${input.outcome} review needs the provider's reason.`);
      if (input.outcome === 'category-changed' && input.category === undefined) throw invalid('category', 'A change of category needs the new category.');
      const row = await one<Row>(
        db,
        'SELECT * FROM whatsapp_templates WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND name = $4 AND language = $5 AND deleted_at IS NULL FOR UPDATE',
        [place.subAccountId, place.accountId, account.id, input.name, input.language],
      );
      if (!row) throw notFound();
      const set: Record<string, unknown> =
        input.outcome === 'approved'
          ? { status: 'approved', rejection_reason: null }
          : input.outcome === 'rejected'
            ? { status: 'rejected', rejection_reason: input.reason ?? null }
            : input.outcome === 'paused'
              ? { status: 'paused', rejection_reason: input.reason ?? null }
              : { category: input.category, category_changed: input.category !== row['category'] || Boolean(row['category_changed']) };
      const same = Object.entries(set).every(([column, value]) => sameValue(row[column] ?? null, value ?? null));
      if (same) return templateOut(row);
      const after = await changeObject(context, db, place, TEMPLATE, row, set);
      context.activity.event({
        type: 'whatsapp-templates.reviewed',
        schemaVersion: 1,
        data: { templateId: row.id, channelAccountId: account.id, name: input.name, outcome: input.outcome, reason: input.reason ?? null, category: str(after['category']) },
      });
      return templateOut(after);
    },
  });

  const submit = recordTool({
    name: 'whatsapp-templates.submit',
    title: 'Send a template for the provider\'s review',
    description: "The platform's own job: a WhatsApp template someone sent for review goes to the provider, with its number's own token. A refusal at once marks it rejected with the provider's reason; the provider's later decision comes as its signed event.",
    input: EventJobInput,
    output: z.object({ status: z.string() }),
    tables: ['whatsapp_templates'],
    actionClass: 'compensatable',
    undo: { none: "A template's review is the provider's decision; a later review changes it." },
    permission: { module: MODULE, action: 'manage-settings' },
    principals: ['system'],
    onEvents: [SUBMITTED],
    examples: [{ eventId: EXAMPLE_ID, type: SUBMITTED, recordKind: TEMPLATE.kind, recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = input.recordKind === TEMPLATE.kind && input.recordId !== null ? await loadObject(db, place, TEMPLATE, input.recordId, true) : null;
      if (!row || row['deleted_at'] !== null || row['status'] !== 'pending') return kept(context, { status: row ? str(row['status']) : 'gone' });
      const account = await one<Row>(db, 'SELECT * FROM channel_accounts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row['channel_account_id']]);
      const provider = account ? channelProviderFor(deps.providers, 'whatsapp', str(account['sub_account_id'])) : undefined;
      if (!account || account['deleted_at'] !== null || !provider?.submitTemplate) return kept(context, { status: 'pending' });
      const key = await accountKey(db, account);
      const answer = await provider.submitTemplate({
        account: str(account['external_id'] ?? ''),
        ...(key === null ? {} : { key }),
        template: {
          name: str(row['name']),
          language: str(row['language']),
          category: row['category'] as 'utility' | 'marketing' | 'authentication',
          header: (row['header'] as { kind: 'text' | 'image' | 'video' | 'document'; text?: string } | null) ?? null,
          body: str(row['body']),
          variables: (row['variables'] as z.infer<typeof Variable>[] | null) ?? [],
          buttons: (row['buttons'] as z.infer<typeof Button>[] | null) ?? [],
          cards: (row['cards'] as unknown[] | null) ?? [],
        },
      });
      const decided = !answer.ok ? { status: 'rejected', reason: answer.reason } : answer.status === 'pending' ? null : { status: answer.status, reason: answer.reason };
      if (decided === null) return kept(context, { status: 'pending' });
      const after = await changeObject(context, db, place, TEMPLATE, row, { status: decided.status, rejection_reason: decided.status === 'rejected' ? decided.reason : null });
      context.activity.event({
        type: 'whatsapp-templates.reviewed',
        schemaVersion: 1,
        data: { templateId: row.id, channelAccountId: str(row['channel_account_id']), name: str(row['name']), outcome: decided.status, reason: decided.reason, category: str(after['category']) },
      });
      return { status: str(after['status']) };
    },
  });

  return [create, update, remove, list, review, submit];
}
