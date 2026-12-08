// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, dbOf, invalid, kept, notFound, one, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { COPIES_LIST, linkedObjects, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import { TEMPLATE_PAGE_SIZE, TemplateCardsPage, cardMatches, keysetCursor, keysetOf, queryWords, queryWordsSql, templateListInput, textPreview, type TemplateCard } from '@mados/shared/templates';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { changeRow, insertRow, isoOrNull, loadRow, logChange, principalOf, sameStored, text, type ObjectKind, type Row } from '../objects.ts';
import { MARKETING, Options, PostNotes, SocialPost, StoredMedia, accountsHere, contentOf, liveCampaign, postAnswer, type Media, type MediaIn } from './common.ts';
import { MEDIA_READ, draftPost } from './posts.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

export const TEMPLATE: ObjectKind = {
  kind: 'campaign-template',
  table: 'campaign_templates',
  columns: ['name', 'type', 'definition', 'deleted_at'],
  remove: 'trash',
  stamped: true,
};

const Instant = BoundedOffsetInstant;
const COPY = { snapshots: 'copy', sharedItems: 'link', reason: 'Templates are setup an Account shares and Snapshots carry.' } as const;
const NETWORK = /^[a-z0-9][a-z0-9-]{0,62}$/;

const TemplateMedia = z.object({
  fileId: Id.nullable().optional(),
  url: z.string().regex(/^https:\/\//, 'An https address.').max(2_000).optional(),
  kind: z.enum(['image', 'video']).optional(),
  seconds: z.number().nonnegative().max(86_400).nullable().optional(),
  bytes: z.number().int().nonnegative().nullable().optional(),
  name: z.string().max(500).optional(),
});
const NetworkVersion = z.object({ text: z.string().max(10_000).optional(), media: z.array(TemplateMedia).max(20).optional(), firstComment: z.string().max(2_200).nullable().optional(), options: Options.optional() });

export const TemplateDefinition = z.object({
  text: z.string().max(10_000).optional(),
  media: z.array(TemplateMedia).max(20).optional(),
  link: z.string().regex(/^https?:\/\//, 'An http or https address.').max(2_000).nullable().optional(),
  firstComment: z.string().max(2_200).nullable().optional(),
  notes: PostNotes.optional(),
  networks: z.record(z.string().regex(NETWORK, 'A network name, such as "facebook".'), NetworkVersion).optional().describe("Each network's own version: its own text, media, first comment or settings (options, by the network's own names)."),
});
type DefinitionIn = z.infer<typeof TemplateDefinition>;

interface Stored {
  text: string;
  media: Media[];
  link: string | null;
  firstComment: string | null;
  notes: string;
  networks: Record<string, { text?: string; media?: Media[]; firstComment?: string | null; options?: Options }>;
}

const StoredDefinition = z.object({
  text: z.string(),
  media: z.array(StoredMedia),
  link: z.string().nullable(),
  firstComment: z.string().nullable(),
  notes: z.string(),
  networks: z.record(z.string(), z.object({ text: z.string().optional(), media: z.array(StoredMedia).optional(), firstComment: z.string().nullable().optional(), options: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional() })),
});

export const CampaignTemplate = z.object({
  id: Id,
  name: z.string(),
  type: z.enum(['social', 'email', 'ad', 'profile-post']),
  definition: StoredDefinition,
  createdAt: Instant,
  updatedAt: Instant,
});

function storedOf(row: Row): Stored {
  const d = (row['definition'] ?? {}) as Partial<Stored>;
  return {
    text: typeof d.text === 'string' ? d.text : '',
    media: Array.isArray(d.media) ? d.media : [],
    link: typeof d.link === 'string' ? d.link : null,
    firstComment: typeof d.firstComment === 'string' ? d.firstComment : null,
    notes: typeof d.notes === 'string' ? d.notes : '',
    networks: typeof d.networks === 'object' && d.networks !== null ? d.networks : {},
  };
}

function templateOut(row: Row): z.input<typeof CampaignTemplate> {
  return {
    id: row.id,
    name: String(row['name']),
    type: row['type'] as z.input<typeof CampaignTemplate>['type'],
    definition: storedOf(row),
    createdAt: isoOrNull(row['created_at']) ?? new Date(0).toISOString(),
    updatedAt: isoOrNull(row['updated_at']) ?? new Date(0).toISOString(),
  };
}

function templateCard(row: Row, linked: ReadonlySet<string>): TemplateCard {
  return {
    id: row.id,
    type: 'social',
    name: String(row['name']),
    description: null,
    category: String(row['type']),
    tags: [],
    source: linked.has(row.id) ? 'shared-item' : 'saved',
    updatedAt: isoOrNull(row['updated_at']),
    preview: textPreview(storedOf(row).text),
  };
}

async function liveTemplate(db: ClientBase, place: Place, id: string, lock = false): Promise<Row> {
  const row = await loadRow(db, place, TEMPLATE, id, lock);
  if (!row || row['deleted_at'] !== null) throw notFound();
  return row;
}

async function nameTaken(db: ClientBase, place: Place, name: string, except: string | null): Promise<Row | undefined> {
  return one<Row>(db, 'SELECT * FROM campaign_templates WHERE sub_account_id = $1 AND account_id = $2 AND lower(name) = lower($3) AND deleted_at IS NULL AND ($4::uuid IS NULL OR id <> $4)', [
    place.subAccountId,
    place.accountId,
    name.trim(),
    except,
  ]);
}

type MediaFile = { name: string; kind: string; size: number; publicUrl: string; deletedAt: string | null };

async function keepMedia(context: ToolContext, items: readonly z.infer<typeof TemplateMedia>[] | undefined, path: string): Promise<Media[]> {
  const out: Media[] = [];
  for (const [i, item] of (items ?? []).entries()) {
    const fileId = item.fileId ?? null;
    if (fileId !== null) {
      const got = await context.tools.call(MEDIA_READ, { id: fileId });
      const file = got.ok ? (got.data as MediaFile) : null;
      if (file && file.deletedAt === null && (file.kind === 'image' || file.kind === 'video')) {
        out.push({ fileId, url: file.publicUrl, kind: file.kind, seconds: item.seconds ?? null, bytes: file.size, name: file.name });
        continue;
      }
      if (item.url === undefined || item.kind === undefined) {
        const what = item.name ?? file?.name;
        throw invalid(`${path}.${i}.fileId`, `${what === undefined ? 'That file' : `"${what}"`} is not in the media library (it may have been deleted); pick another file.`);
      }
    }
    if (item.url === undefined) throw invalid(`${path}.${i}`, 'A media item is a media library file (fileId) or an https address (url).');
    if (item.kind === undefined) throw invalid(`${path}.${i}.kind`, 'An outside file needs its kind: image or video.');
    out.push({ fileId: null, url: item.url, kind: item.kind, seconds: item.seconds ?? null, bytes: item.bytes ?? null, name: item.name ?? '' });
  }
  return out;
}

async function storedFrom(context: ToolContext, d: DefinitionIn, base?: Stored): Promise<Stored> {
  const networks: Stored['networks'] = {};
  for (const [network, v] of Object.entries(d.networks ?? base?.networks ?? {})) {
    const media = v.media === undefined ? undefined : await keepMedia(context, v.media, `definition.networks.${network}.media`);
    networks[network] = {
      ...(v.text === undefined ? {} : { text: v.text }),
      ...(media === undefined ? {} : { media }),
      ...(v.firstComment === undefined ? {} : { firstComment: v.firstComment }),
      ...(v.options === undefined || Object.keys(v.options).length === 0 ? {} : { options: v.options }),
    };
  }
  return {
    text: d.text ?? base?.text ?? '',
    media: d.media === undefined ? (base?.media ?? []) : await keepMedia(context, d.media, 'definition.media'),
    link: d.link === undefined ? (base?.link ?? null) : d.link,
    firstComment: d.firstComment === undefined ? (base?.firstComment ?? null) : d.firstComment,
    notes: d.notes ?? base?.notes ?? '',
    networks,
  };
}

async function fromPost(db: ClientBase, place: Place, post: Row): Promise<Stored> {
  const c = contentOf(post);
  const accounts = await accountsHere(db, place, Object.keys(c.versions)).catch(() => [] as Row[]);
  const networks: Stored['networks'] = {};
  for (const account of accounts) {
    const network = String(account['network']);
    const v = c.versions[account.id];
    if (v && networks[network] === undefined) networks[network] = { ...v };
  }
  return { text: c.text, media: c.media, link: c.link, firstComment: c.firstComment, notes: text(post['notes']), networks };
}

const asInput = (m: Media): MediaIn => (m.fileId !== null ? { fileId: m.fileId, ...(m.seconds === null ? {} : { seconds: m.seconds }) } : { url: m.url, kind: m.kind, ...(m.seconds === null ? {} : { seconds: m.seconds }), ...(m.bytes === null ? {} : { bytes: m.bytes }) });

async function stillThere(context: ToolContext, media: readonly Media[]): Promise<void> {
  for (const m of media) {
    if (m.fileId === null) continue;
    const got = await context.tools.call(MEDIA_READ, { id: m.fileId });
    const file = got.ok ? (got.data as MediaFile) : null;
    if (!file || file.deletedAt !== null) {
      const what = m.kind === 'video' ? 'video' : 'image';
      throw invalid('id', `This template uses the ${what} "${m.name || m.fileId}", which is no longer in the media library. Change the template to use another file, then start the post again.`);
    }
  }
}

export function templateTools(): AnyTool[] {
  const create = recordTool({
    name: 'campaign-templates.create',
    title: 'Save a Campaign template',
    description:
      "Saves a template to start new drafts from: from a Campaign (campaignId: its content per network, media, link and notes, never its Channel accounts, audiences or dates), or from a definition. Each network's own version is kept by network. Names are unique in the Sub-account. An Account can link a template to Sub-accounts as a Shared item.",
    input: z.object({ name: z.string().trim().min(1).max(200), campaignId: Id.optional(), definition: TemplateDefinition.optional() }),
    output: CampaignTemplate,
    tables: ['campaign_templates'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'create' },
    includes: [MEDIA_READ],
    copy: COPY,
    examples: [{ name: 'Weekly tip', definition: { text: 'Tip of the week: ' } }, { name: 'Weekly tip', campaignId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      let stored: Stored;
      if (input.campaignId !== undefined) {
        const post = await liveCampaign(db, place, input.campaignId, false, 'social');
        stored = await fromPost(db, place, post);
      } else stored = await storedFrom(context, input.definition ?? {});
      const taken = await nameTaken(db, place, input.name, null);
      if (taken) {
        if (sameStored(taken['definition'], stored)) return kept(context, templateOut(taken));
        throw invalid('name', `There is a template named "${String(taken['name'])}" already; choose another name, or change that one.`);
      }
      const row = await insertRow(db, place, TEMPLATE, { id: uuidv7(), name: input.name, type: 'social', definition: stored, created_by: principalOf(context) });
      logChange(context, TEMPLATE, null, row);
      return templateOut(row);
    },
  });

  const update = recordTool({
    name: 'campaign-templates.update',
    title: 'Change a Campaign template',
    description:
      "Changes a template's name or what it holds (only the parts given; networks, when given, replaces every network's version). Posts already started from it do not change. A linked copy of an Account's Shared item that is locked cannot be changed here.",
    input: z.object({ id: Id, name: z.string().trim().min(1).max(200).optional(), definition: TemplateDefinition.optional() }),
    output: CampaignTemplate,
    tables: ['campaign_templates'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'edit' },
    includes: [MEDIA_READ],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, definition: { text: 'Tip of the week, new words' } }, { id: EXAMPLE_ID, name: 'Monday tip' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveTemplate(db, place, input.id, true);
      const values: Record<string, unknown> = {};
      if (input.name !== undefined) {
        if (await nameTaken(db, place, input.name, before.id)) throw invalid('name', `There is a template named "${input.name}" already; choose another name.`);
        values['name'] = input.name;
      }
      if (input.definition !== undefined) values['definition'] = await storedFrom(context, input.definition, storedOf(before));
      const { row, changed } = await changeRow(context, db, place, TEMPLATE, before, values);
      return changed ? templateOut(row) : kept(context, templateOut(row));
    },
  });

  const remove = recordTool({
    name: 'campaign-templates.delete',
    title: 'Delete a Campaign template',
    description: 'Puts a template in the trash; posts started from it stay. Undo brings it back.',
    input: z.object({ id: Id }),
    output: CampaignTemplate,
    tables: ['campaign_templates'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'delete' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await loadRow(db, place, TEMPLATE, input.id, true);
      if (!before) throw notFound();
      if (before['deleted_at'] !== null) return kept(context, templateOut(before));
      const { row } = await changeRow(context, db, place, TEMPLATE, before, { deleted_at: new Date(context.now()).toISOString() });
      return templateOut(row);
    },
  });

  const get = recordTool({
    name: 'campaign-templates.get',
    title: 'Read a Campaign template',
    description: "One template: its name and what a new draft starts with (text, media, link, first comment, notes and each network's own version).",
    input: z.object({ id: Id }),
    output: CampaignTemplate,
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => templateOut(await liveTemplate(dbOf(context), placeOf(context.tenant), input.id)),
  });

  const list = recordTool({
    name: 'campaign-templates.list',
    title: 'List Campaign templates',
    description: "The Sub-account's Campaign templates by name, those linked from the Account's Shared items included, also as template cards (cards: category is the template's type, source shared-item for a linked one).",
    input: templateListInput({}),
    output: z.object({ templates: z.array(CampaignTemplate) }).extend(TemplateCardsPage.shape),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    includes: [COPIES_LIST],
    copy: COPY,
    examples: [{}],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const after = keysetOf(input.cursor, 2);
      if (after !== null && 'problem' in after) throw invalid('cursor', after.problem);
      const found = await rows<Row & { name_key: string }>(
        dbOf(context),
        `SELECT *, lower(name) AS name_key FROM campaign_templates WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL
           AND ${queryWordsSql("name || ' ' || coalesce(definition->>'text', '')", 3)}
           AND ($4::text IS NULL OR lower(name) > $4 OR (lower(name) = $4 AND id > $5::uuid))
         ORDER BY lower(name), id LIMIT ${TEMPLATE_PAGE_SIZE + 1}`,
        [place.subAccountId, place.accountId, queryWords(input.query), after?.values[0] ?? null, after?.values[1] ?? null],
      );
      const page = found.slice(0, TEMPLATE_PAGE_SIZE);
      const last = page.at(-1);
      const nextCursor = found.length > TEMPLATE_PAGE_SIZE && last ? keysetCursor([last.name_key, last.id]) : null;
      const linked = await linkedObjects(context, page.map((row) => row.id));
      const shown = page.filter((row) => cardMatches(templateCard(row, linked), { category: input.category, source: input.source }));
      return { templates: shown.map(templateOut), cards: shown.map((row) => templateCard(row, linked)), nextCursor };
    },
  });

  const use = recordTool({
    name: 'campaign-templates.use',
    title: 'Start a post from a Campaign template',
    description:
      "Starts a draft social post from a template: its text, media, link, first comment and notes, with no Channel account and no date unless given. Given accounts, each takes its network's own version from the template. A template whose library file was deleted since is refused, naming the file; no draft is made.",
    input: z.object({ id: Id, accountIds: z.array(Id).max(50).optional(), groupId: Id.optional(), scheduledAt: Instant.nullable().optional() }),
    output: SocialPost,
    tables: ['campaigns'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'create' },
    includes: [MEDIA_READ],
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "A post is the Sub-account's own Campaign." },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const template = await liveTemplate(db, place, input.id);
      const d = storedOf(template);
      await stillThere(context, [...d.media, ...Object.values(d.networks).flatMap((v) => v.media ?? [])]);
      const accounts = input.accountIds === undefined ? [] : await accountsHere(db, place, input.accountIds);
      const versions: Record<string, { text?: string; media?: MediaIn[]; firstComment?: string | null; options?: Options }> = {};
      for (const account of accounts) {
        const v = d.networks[String(account['network'])];
        if (v) {
          versions[account.id] = {
            ...(v.text === undefined ? {} : { text: v.text }),
            ...(v.media === undefined ? {} : { media: v.media.map(asInput) }),
            ...(v.firstComment === undefined ? {} : { firstComment: v.firstComment }),
            ...(v.options === undefined ? {} : { options: v.options }),
          };
        }
      }
      const row = await draftPost(context, db, place, {
        accountIds: input.accountIds,
        groupId: input.groupId,
        text: d.text,
        media: d.media.map(asInput),
        link: d.link,
        firstComment: d.firstComment,
        notes: d.notes,
        scheduledAt: input.scheduledAt ?? null,
        templateId: template.id,
        ...(Object.keys(versions).length === 0 ? {} : { versions }),
      });
      return postAnswer(db, place, row);
    },
  });

  return [create, update, remove, get, list, use];
}
