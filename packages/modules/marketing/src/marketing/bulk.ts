// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { cancelEvents, DueEvent, scheduleEvent, scheduledBy, takeDue } from '@mados/engine';
import { EXAMPLE_ID, Id, dbOf, invalid, kept, notFound, one, parseCsv, placeOf, plainCell, recordTool, rows, toCsv, type Place } from '@mados/record-core';
import { NeedsPerson, notByAPerson, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import { addDays, BoundedOffsetInstant, dateOf, instantAt, isTimeZone, localDate, weekdayOf } from '@mados/shared/local-time';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { changeRow, insertRow, isoOrNull, loadRow, logChange, principalOf, sameStored, text, type ObjectKind, type Row } from '../objects.ts';
import { CAMPAIGN, MARKETING, MediaItem, NOTE_CHARACTERS, TAG_CHARACTERS, SCHEDULE_TOOL, StoredMedia, checkPost, commentTakers, firstCharacters, postsActions, type Media, type Networks, type PostContent, zoneHere } from './common.ts';
import type { PostSetting, SocialNetwork } from '../providers.ts';
import { outsideAgentRule, queuePost, resolveMedia } from './posts.ts';
import { POST_VALUE_READS, checkedAsSent, filledPost, postValues, withValueNames, type PostValues } from './post-values.ts';

export const QUEUE: ObjectKind = {
  kind: 'social-queue',
  table: 'social_queues',
  columns: ['name', 'account_ids', 'slots', 'time_zone', 'posts', 'recycle', 'next_index', 'active', 'next_at', 'scheduled_by', 'deleted_at'],
  remove: 'trash',
  stamped: true,
  jsonArrays: ['slots', 'posts'],
  sends: {
    going: (row) => row['deleted_at'] === null && row['active'] === true,
    carries: ['account_ids', 'slots', 'time_zone', 'posts', 'recycle'],
    ask: (row) => ({ kind: 'bulk-send', words: `Changing the queue "${text(row['name'])}", which publishes a post at each of its slots on its own, needs a person's approval.` }),
  },
};

export const QUEUE_TOOL = 'social.queues.run';
const queueKey = (id: string) => `${QUEUE_TOOL}:${id}`;
const Instant = BoundedOffsetInstant;
const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "A Sub-account's own posts and queues for its own accounts." } as const;
const MAX_ROWS = 1_000;

async function accountsByKey(db: ClientBase, place: Place) {
  const all = await rows<Row>(db, `SELECT * FROM social_accounts WHERE sub_account_id = $1 AND account_id = $2 AND status <> 'disconnected' ORDER BY connected_at, id`, [place.subAccountId, place.accountId]);
  const byId = new Map(all.map((a) => [a.id, a]));
  const byName = new Map<string, Row[]>();
  for (const account of all) {
    const name = String(account['name']).trim().toLowerCase();
    const matches = byName.get(name);
    if (matches) matches.push(account);
    else byName.set(name, [account]);
  }
  const matches = (key: string): Row[] => {
    const k = key.trim().toLowerCase();
    const exact = byId.get(k);
    return exact ? [exact] : byName.get(k) ?? [];
  };
  return { all, byId, matches };
}

const COLUMN_NAMES: Record<'text' | 'at' | 'media' | 'accounts' | 'link' | 'firstComment' | 'tags' | 'notes', readonly string[]> = {
  text: ['text', 'post', 'message', 'content', 'caption', 'body'],
  at: ['at', 'time', 'date', 'when', 'scheduled', 'scheduled at', 'schedule', 'publish at', 'date and time'],
  media: ['media', 'image', 'images', 'video', 'media url', 'media urls', 'image url', 'video url'],
  accounts: ['account', 'accounts', 'channel', 'channels', 'page', 'pages', 'social account', 'social accounts'],
  link: ['link', 'url'],
  firstComment: ['first comment', 'firstcomment', 'comment'],
  tags: ['tags', 'tag'],
  notes: ['notes', 'note', 'internal notes'],
};
type Field = keyof typeof COLUMN_NAMES;

type NetworkField = { part: 'text' | 'media' | 'firstComment' } | { part: 'setting'; setting: PostSetting };
interface NetworkColumn {
  at: number;
  header: string;
  network: SocialNetwork;
  field: NetworkField;
}

const fold = (words: string) => words.trim().toLowerCase().replace(/\s+/g, ' ');

function networkColumn(header: string, networks: Networks): Omit<NetworkColumn, 'at' | 'header'> | null {
  const h = fold(header);
  const names = networks.all.flatMap((network) => [...new Set([fold(network.name), fold(network.label)])].map((name) => ({ network, name }))).sort((a, b) => b.name.length - a.name.length);
  for (const { network, name } of names) {
    if (!h.startsWith(name)) continue;
    const gap = /^[\s:._/-]+/.exec(h.slice(name.length));
    if (!gap) continue;
    const rest = h.slice(name.length + gap[0].length);
    if (rest === '') continue;
    if (COLUMN_NAMES.text.includes(rest)) return { network, field: { part: 'text' } };
    if (COLUMN_NAMES.media.includes(rest)) return { network, field: { part: 'media' } };
    if (COLUMN_NAMES.firstComment.includes(rest)) return { network, field: { part: 'firstComment' } };
    const setting = (network.settings ?? []).find((s) => fold(s.key) === rest || fold(s.label) === rest);
    if (setting) return { network, field: { part: 'setting', setting } };
  }
  return null;
}

const sameField = (a: NetworkField, b: NetworkField) => a.part === b.part && (a.part !== 'setting' || (b.part === 'setting' && a.setting.key === b.setting.key));
const fieldWords = (f: NetworkField) => (f.part === 'setting' ? f.setting.label : f.part === 'firstComment' ? 'first comment' : f.part);

function settingValue(setting: PostSetting, cell: string): { ok: true; value: string | boolean } | { ok: false; why: string } {
  if (setting.kind === 'switch') {
    if (/^(yes|y|true|on|1)$/i.test(cell)) return { ok: true, value: true };
    if (/^(no|n|false|off|0)$/i.test(cell)) return { ok: true, value: false };
    return { ok: false, why: `write yes or no, not "${cell}"` };
  }
  if (setting.kind === 'choice') {
    const choices = setting.choices ?? [];
    const found = choices.find((c) => fold(c.value) === fold(cell) || fold(c.label) === fold(cell));
    return found ? { ok: true, value: found.value } : { ok: false, why: `"${cell}" is not one of ${choices.map((c) => c.label).join(', ')}` };
  }
  return { ok: true, value: cell };
}

function timeOf(cell: string, zone: string): number | null {
  const t = cell.trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(t)) {
    const at = Date.parse(t);
    return Number.isNaN(at) ? null : at;
  }
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})(?::\d{2})?$/.exec(t);
  if (!m || m[1] === undefined || m[2] === undefined || m[3] === undefined) return null;
  const hours = Number(m[2]);
  const minutes = Number(m[3]);
  if (hours > 23 || minutes > 59) return null;
  try {
    return instantAt(localDate(m[1]), `${String(hours).padStart(2, '0')}:${m[3]}`, zone);
  } catch {
    return null;
  }
}

function mediaOf(cell: string): { media: Media[]; notAddresses: string[] } {
  const parts = cell.split(/[\s;|,]+/).filter((u) => u !== '');
  return {
    media: parts
      .filter((u) => /^https:\/\/\S+$/.test(u))
      .map((url) => ({ fileId: null, url, kind: /\.(mp4|mov|m4v|webm|avi)(\?|#|$)/i.test(url) ? ('video' as const) : ('image' as const), seconds: null, bytes: null, name: '' })),
    notAddresses: parts.filter((u) => !/^https:\/\/\S+$/.test(u)),
  };
}

const entriesOf = (cell: string) => (cell === '' ? [] : cell.split(/[;|]+/).map((k) => k.trim()).filter((k) => k !== ''));

export async function planQueue(db: ClientBase, row: Row, nowMs: number): Promise<void> {
  const at = row['next_at'];
  if (row['active'] === true && row['deleted_at'] === null && at instanceof Date) {
    await scheduleEvent(db, { key: queueKey(row.id), type: 'social.queues.slot-due', data: { queueId: row.id }, at, now: nowMs, tool: QUEUE_TOOL });
  } else await cancelEvents(db, queueKey(row.id));
}

const RowResult = z.object({
  row: z.number().int().describe('The row of the file, the header being row 1.'),
  status: z.enum(['scheduled', 'ready', 'drafted', 'rejected']),
  postId: Id.nullable(),
  at: Instant.nullable(),
  reason: z.string().nullable(),
  accountIds: z.array(Id).describe('The social accounts the row goes to (none when they could not be read).'),
  words: z.string().describe("The post's own words, at most their first 140 characters."),
  tailored: z.array(Id).describe("The accounts the row gives a version of their own through its network's columns."),
});

const IMPORT_DESCRIPTION =
  "Schedules a post for each row of a CSV file (its text as csv): columns map to text, time, media links, social accounts (names or ids, separated by ; or |), link, first comment, tags (separated by ; or |) and internal notes, by the headers' names unless columns says which. A network's own columns give each of the row's accounts on that network its own version: the network's name or label, then text, media, first comment or one of its settings by key or label (Instagram text, LinkedIn Page media, YouTube title, TikTok privacyLevel); a setting's cell is yes or no for a switch, a choice by its value or label, else words; an empty cell leaves the post's own. social.posts.import.template answers the columns for this Sub-account's networks. A time is an instant with its offset or a date and time (2027-01-18 09:00) in the Sub-account's time zone; media are https addresses. Each row is checked as a single post would be, its own versions included and its custom values filled in; a row with a past time, an unknown account, a custom value or business field with nothing to fill it, a media cell holding something other than an https address, a setting's value the network does not take or a post outside its networks' rules is rejected with its reason, and rejectedCsv holds those rows to fix and import again. Each row answers where it goes and its words; ignoredColumns names the headers that mean nothing here. preview checks and schedules nothing. The import is one Activity log entry, undone in one step while none of its posts went out. An internal agent's import needs a person's approval naming the posts.";

export function bulkTools(networks: Networks): AnyTool[] {
  const importPosts = recordTool({
    name: 'social.posts.import',
    title: 'Schedule many social posts from a CSV file',
    description: IMPORT_DESCRIPTION,
    input: z.object({
      csv: z.string().min(1).max(2_000_000),
      columns: z
        .object({ text: z.string().optional(), at: z.string().optional(), media: z.string().optional(), accounts: z.string().optional(), link: z.string().optional(), firstComment: z.string().optional(), tags: z.string().optional(), notes: z.string().optional() })
        .optional()
        .describe('Which header holds each field, when the headers are named otherwise.'),
      accountIds: z.array(Id).max(50).optional().describe('The accounts for rows that name none.'),
      preview: z.boolean().optional(),
    }),
    output: z.object({
      preview: z.boolean(),
      scheduled: z.number().int(),
      drafted: z.number().int(),
      rejected: z.number().int(),
      rows: z.array(RowResult),
      rejectedCsv: z.string().nullable(),
      ignoredColumns: z.array(z.string()).describe('Headers that name no field here, left out of every post.'),
    }),
    tables: ['campaigns', 'campaign_targets'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'publish' },
    sensitive: { kind: 'bulk-send', agentsOnly: true, agentsAtRunTime: true },
    performs: (input) => (input.preview === true ? [] : postsActions({ create: true })),
    includes: ['settings.get', ...POST_VALUE_READS],
    copy: COPY,
    examples: [{ csv: 'text,time\nOpen late on Friday,2027-01-22 09:00\n', preview: true }, { csv: 'text,time,accounts,instagram text\nOpen late on Friday,2027-01-22 09:00,Mill Street Noodle Bar,Open late on Friday #ramen\n', preview: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const table = parseCsv(Buffer.from(input.csv, 'utf8'));
      if (table === null || table.length === 0) throw invalid('csv', 'That is not a CSV file.');
      const [header, ...body] = table;
      if (!header) throw invalid('csv', 'The file has no header row.');
      if (body.length > MAX_ROWS) throw invalid('csv', `A file holds at most ${MAX_ROWS} posts; this one has ${body.length}. Split it.`);
      const names = header.map((h) => h.trim().toLowerCase());
      const columnOf = (field: Field): number => {
        const chosen = input.columns?.[field];
        if (chosen !== undefined) {
          const at = names.indexOf(chosen.trim().toLowerCase());
          if (at === -1) throw invalid(`columns.${field}`, `The file has no column "${chosen}". Its columns: ${header.join(', ')}.`);
          return at;
        }
        return names.findIndex((n) => COLUMN_NAMES[field].includes(n));
      };
      const col = { text: columnOf('text'), at: columnOf('at'), media: columnOf('media'), accounts: columnOf('accounts'), link: columnOf('link'), firstComment: columnOf('firstComment'), tags: columnOf('tags'), notes: columnOf('notes') };
      if (col.at === -1) throw invalid('columns.at', `Say which column holds each post's time (columns.at). The file's columns: ${header.join(', ')}.`);
      const taken = new Set(Object.values(col).filter((at) => at !== -1));
      const dataColumns = header.flatMap((_, at) => !taken.has(at) && names[at] === 'reason' ? [] : [at]);
      const own: NetworkColumn[] = [];
      const ignoredColumns: string[] = [];
      for (const at of dataColumns) {
        const name = header[at] ?? '';
        if (taken.has(at) || name.trim() === '') continue;
        const found = networkColumn(name, networks);
        if (found === null) {
          ignoredColumns.push(name);
          continue;
        }
        const twin = own.find((c) => c.network.name === found.network.name && sameField(c.field, found.field));
        if (twin) throw invalid('csv', `The columns "${twin.header}" and "${name}" both hold ${found.network.label}'s ${fieldWords(found.field)}; keep one.`);
        own.push({ at, header: name, ...found });
      }
      if (col.text === -1 && col.media === -1 && !own.some((c) => c.field.part === 'text' || c.field.part === 'media')) {
        throw invalid('columns.text', `Say which column holds each post's text (columns.text) or media. The file's columns: ${header.join(', ')}.`);
      }
      const zone = await zoneHere(context);
      const accounts = await accountsByKey(db, place);
      const defaults = (input.accountIds ?? []).map((id) => accounts.byId.get(id.toLowerCase()));
      if (defaults.some((a) => a === undefined)) throw notFound();
      const nowMs = context.now();
      const cell = (row: readonly string[], at: number) => (at === -1 ? '' : plainCell(row[at] ?? '').trim());

      interface Planned {
        n: number;
        at: number;
        accounts: Row[];
        content: PostContent;
        tags: string[];
        notes: string;
      }
      const results: z.input<typeof RowResult>[] = [];
      const rejectedRows: string[][] = [];
      const planned: Planned[] = [];
      let values: PostValues | null = null;
      for (const [i, row] of body.entries()) {
        const n = i + 2;
        if (dataColumns.every((at) => (row[at] ?? '').trim() === '')) continue;
        const words = firstCharacters(cell(row, col.text), 140);
        let goesTo: string[] = [];
        const reject = (reason: string) => {
          results.push({ row: n, status: 'rejected', postId: null, at: null, reason, accountIds: goesTo, words, tailored: [] });
          rejectedRows.push([...dataColumns.map((at) => row[at] ?? ''), reason]);
        };
        const named = entriesOf(cell(row, col.accounts)).map((name) => ({ name, matches: accounts.matches(name) }));
        const unknown = named.filter((k) => k.matches.length === 0);
        const ambiguous = named.find((k) => k.matches.length > 1);
        const chosen = named.length > 0 ? named.flatMap((k) => k.matches.length === 1 ? k.matches : []) : defaults.filter((a): a is Row => a !== undefined);
        const unique = [...new Map(chosen.map((a) => [a.id, a])).values()];
        goesTo = unique.map((a) => a.id);
        const when = timeOf(cell(row, col.at), zone);
        if (when === null) {
          reject(`"${cell(row, col.at)}" is not a time we can read; write 2027-01-18 09:00, or a time with its offset.`);
          continue;
        }
        if (when < nowMs - 60_000) {
          reject(`${cell(row, col.at)} has passed; choose a later time.`);
          continue;
        }
        if (unknown.length > 0) {
          reject(`No social account here is named ${unknown.map((k) => `"${k.name}"`).join(', ')}.`);
          continue;
        }
        if (ambiguous) {
          const choices = ambiguous.matches.map((a) => `${String(a['network'])} (${a.id})`).join(', ');
          reject(`Several social accounts here are named "${ambiguous.name}". Use the id of each account this post should go to: ${choices}.`);
          continue;
        }
        if (unique.length === 0) {
          reject('Name the social accounts for this row, or choose accounts for rows that name none.');
          continue;
        }
        const link = cell(row, col.link);
        if (link !== '' && !/^https?:\/\/\S+$/.test(link)) {
          reject(`"${link}" is not an http or https address.`);
          continue;
        }
        const media = mediaOf(cell(row, col.media));
        if (media.notAddresses.length > 0) {
          reject(`${header[col.media] ?? 'media'}: "${media.notAddresses[0] ?? ''}" is not an https address of an image or a video.`);
          continue;
        }
        const versions: PostContent['versions'] = {};
        const wrong: string[] = [];
        for (const c of own) {
          const value = cell(row, c.at);
          if (value === '') continue;
          const on = unique.filter((a) => a['network'] === c.network.name);
          if (on.length === 0) continue;
          const field = c.field;
          let part: PostContent['versions'][string];
          if (field.part === 'setting') {
            const got = settingValue(field.setting, value);
            if (!got.ok) {
              wrong.push(`${c.header}: ${got.why}.`);
              continue;
            }
            part = { options: { [field.setting.key]: got.value } };
          } else if (field.part === 'text') part = { text: value };
          else if (field.part === 'firstComment') part = { firstComment: value };
          else {
            const got = mediaOf(value);
            if (got.notAddresses.length > 0) {
              wrong.push(`${c.header}: "${got.notAddresses[0] ?? ''}" is not an https address of an image or a video.`);
              continue;
            }
            part = { media: got.media };
          }
          for (const a of on) {
            const v = versions[a.id] ?? {};
            versions[a.id] = { ...v, ...part, ...(part.options === undefined ? {} : { options: { ...v.options, ...part.options } }) };
          }
        }
        if (wrong.length > 0) {
          reject(wrong.join(' '));
          continue;
        }
        const firstComment = cell(row, col.firstComment);
        const content: PostContent = { text: cell(row, col.text), media: media.media, link: link === '' ? null : link, firstComment: firstComment === '' ? null : firstComment, versions };
        if (values === null && JSON.stringify(content).includes('{{')) values = await postValues(context);
        const filled = await filledPost(context, content, unique.map((a) => a.id), values ?? undefined, commentTakers(networks, unique));
        const problems = [...filled.problems, ...checkPost(filled.content, unique, networks)];
        if (problems.length > 0) {
          reject(problems.map((p) => p.message).join(' '));
          continue;
        }
        planned.push({
          n,
          at: when,
          accounts: unique,
          content: Object.keys(filled.valueNames).length === 0 ? content : { ...content, valueNames: filled.valueNames },
          tags: [...new Set(entriesOf(cell(row, col.tags)).map((t) => firstCharacters(t, TAG_CHARACTERS)))].slice(0, 50),
          notes: firstCharacters(cell(row, col.notes), NOTE_CHARACTERS),
        });
      }

      const rules = new Map(planned.map((p) => [p.n, outsideAgentRule(context, networks, p.accounts)]));
      const going = planned.filter((p) => rules.get(p.n) === null);
      if (!input.preview && going.length > 0 && notByAPerson(context) && context.approved !== true) {
        const where = [...new Set(going.flatMap((p) => p.accounts.map((a) => String(a['name']))))].join(', ');
        throw new NeedsPerson('bulk-send', `Scheduling ${going.length} social post${going.length === 1 ? '' : 's'} from a file to ${where}: ${going.map((p) => `row ${p.n} at ${new Date(p.at).toISOString()}`).join('; ')}.`, going.length);
      }
      let scheduled = 0;
      let drafted = 0;
      for (const p of planned) {
        const draftOnly = rules.get(p.n) ?? null;
        const shown = { accountIds: p.accounts.map((a) => a.id), words: firstCharacters(p.content.text, 140), tailored: Object.keys(p.content.versions) };
        if (input.preview) {
          results.push({ row: p.n, status: 'ready', postId: null, at: new Date(p.at).toISOString(), reason: draftOnly, ...shown });
          continue;
        }
        const post = await insertRow(db, place, CAMPAIGN, {
          id: uuidv7(),
          type: 'social',
          status: draftOnly === null ? 'scheduled' : 'draft',
          scheduled_at: new Date(p.at).toISOString(),
          content: p.content,
          account_ids: p.accounts.map((a) => a.id),
          tags: p.tags,
          notes: p.notes,
          ...(draftOnly === null ? { scheduled_by: scheduledBy(context.tenant, 'social.posts.import') } : {}),
          created_by: principalOf(context),
        });
        logChange(context, CAMPAIGN, null, post);
        if (draftOnly === null) {
          await queuePost(db, place, post, nowMs);
          scheduled++;
        } else drafted++;
        results.push({ row: p.n, status: draftOnly === null ? 'scheduled' : 'drafted', postId: post.id, at: new Date(p.at).toISOString(), reason: draftOnly, ...shown });
      }
      results.sort((a, b) => a.row - b.row);
      const rejected = results.filter((r) => r.status === 'rejected').length;
      context.activity.event({ type: input.preview ? 'marketing.social-posts.import-previewed' : 'marketing.social-posts.imported', schemaVersion: 1, data: { scheduled, drafted, rejected } });
      return {
        preview: input.preview === true,
        scheduled,
        drafted,
        rejected,
        rows: results,
        rejectedCsv: rejectedRows.length === 0 ? null : toCsv([[...dataColumns.map((at) => header[at]), 'reason'], ...rejectedRows]),
        ignoredColumns,
      };
    },
  });

  const TemplateColumn = z.object({ header: z.string(), means: z.string(), network: z.string().nullable().describe("The network whose own column it is (its name), null for the post's own.") });
  const importTemplate = recordTool({
    name: 'social.posts.import.template',
    title: 'Download the social posts CSV template',
    description:
      "The CSV template social.posts.import reads, for this Sub-account: the post's own columns (text, time, accounts, media, link, first comment, tags, notes), then each connected network's own columns (its text, media, first comment where it takes one, and each of its settings, with the values each takes), and one example row naming the connected accounts. A network's empty cell leaves the post's own.",
    input: z.object({}),
    output: z.object({ filename: z.string(), contentType: z.string(), csv: z.string(), columns: z.array(TemplateColumn) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    includes: ['settings.get'],
    copy: COPY,
    examples: [{}],
    handler: async (_input, context) => {
      const place = placeOf(context.tenant);
      const { all, matches } = await accountsByKey(dbOf(context), place);
      const zone = await zoneHere(context);
      const columns: z.input<typeof TemplateColumn>[] = [
        { header: 'text', means: "The post's words.", network: null },
        { header: 'time', means: `When it goes: a date and time in the Sub-account's time zone (${zone}), as 2027-01-18 09:00, or an instant with its offset.`, network: null },
        { header: 'accounts', means: 'The social accounts it goes to, by name or id, separated by ; or |.', network: null },
        { header: 'media', means: 'Images or videos by their https addresses, separated by spaces or ;. A video by its ending (.mp4, .mov, .webm).', network: null },
        { header: 'link', means: 'A link the post carries (http or https).', network: null },
        { header: 'first comment', means: 'A comment posted under it, on the networks that take one.', network: null },
        { header: 'tags', means: 'Tags for the planner, separated by ; or |.', network: null },
        { header: 'notes', means: 'Internal notes: never published.', network: null },
      ];
      const seen = new Set<string>();
      for (const account of all) {
        const network = networks.get(String(account['network']));
        if (!network || seen.has(network.name)) continue;
        seen.add(network.name);
        columns.push({ header: `${network.label} text`, means: `${network.label}'s own words, at most ${network.rules.maxText} characters.`, network: network.name });
        columns.push({ header: `${network.label} media`, means: `${network.label}'s own images or videos by their https addresses.`, network: network.name });
        if (network.rules.firstComment) columns.push({ header: `${network.label} first comment`, means: `${network.label}'s own first comment.`, network: network.name });
        for (const setting of network.settings ?? []) {
          const values = setting.kind === 'switch' ? 'yes or no' : setting.kind === 'choice' ? `one of ${(setting.choices ?? []).map((c) => c.label).join(', ')}` : setting.maxLength === undefined ? 'words' : `words, at most ${setting.maxLength} characters`;
          columns.push({ header: `${network.label} ${setting.label}`, means: `${network.label}: ${setting.label} (${values}). Empty: ${setting.unset}`, network: network.name });
        }
      }
      const inAWeek = addDays(dateOf(context.now(), isTimeZone(zone) ? zone : 'UTC'), 7);
      const example: Record<string, string> = {
        text: 'Our spring menu is here: wild garlic ramen, all week.',
        time: `${inAWeek} 09:00`,
        accounts: all.map((a) => {
          const name = String(a['name']);
          const named = matches(name);
          return name.trim() && plainCell(name) === name && !/[;|]/.test(name) && named.length === 1 && named[0]?.id === a.id ? name : a.id;
        }).join('; '),
        tags: 'spring',
      };
      return {
        filename: 'social-posts-template.csv',
        contentType: 'text/csv',
        csv: toCsv([columns.map((c) => c.header), columns.map((c) => example[c.header] ?? '')]),
        columns,
      };
    },
  });

  const Slot = z.object({ weekday: z.number().int().min(0).max(6).describe('0 is Sunday, 6 Saturday.'), time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'A time as HH:MM.') });
  const QueuePostIn = z.object({ text: z.string().max(10_000).optional(), media: z.array(MediaItem).max(20).optional(), link: z.string().regex(/^https?:\/\//).max(2_000).nullable().optional(), firstComment: z.string().max(2_200).nullable().optional() });
  const QueuePost = z.object({ text: z.string(), media: z.array(StoredMedia), link: z.string().nullable(), firstComment: z.string().nullable() });
  const Queue = z.object({
    id: Id,
    name: z.string(),
    accountIds: z.array(Id),
    slots: z.array(Slot),
    timeZone: z.string(),
    posts: z.array(QueuePost),
    recycle: z.boolean(),
    nextIndex: z.number().int(),
    active: z.boolean(),
    nextAt: Instant.nullable(),
  });
  type Slot = z.infer<typeof Slot>;

  const queueOut = (row: Row): z.input<typeof Queue> => ({
    id: row.id,
    name: String(row['name']),
    accountIds: (row['account_ids'] as string[] | null) ?? [],
    slots: (row['slots'] as Slot[] | null) ?? [],
    timeZone: String(row['time_zone']),
    posts: (row['posts'] as z.input<typeof QueuePost>[] | null) ?? [],
    recycle: row['recycle'] === true,
    nextIndex: Number(row['next_index']),
    active: row['active'] === true,
    nextAt: isoOrNull(row['next_at']),
  });

  function nextSlot(slots: readonly Slot[], zone: string, after: number): number | null {
    if (slots.length === 0) return null;
    const tz = isTimeZone(zone) ? zone : 'UTC';
    const today = dateOf(after, tz);
    let best: number | null = null;
    for (let d = 0; d <= 7; d++) {
      const date = addDays(today, d);
      for (const slot of slots) {
        if (weekdayOf(date) !== slot.weekday) continue;
        const at = instantAt(date, slot.time, tz);
        if (at > after && (best === null || at < best)) best = at;
      }
    }
    return best;
  }

  type KeptQueuePost = z.input<typeof QueuePost> & { valueNames?: Record<string, string> };
  async function postsOf(context: ToolContext, db: ClientBase, place: Place, items: readonly z.infer<typeof QueuePostIn>[], accountIds: readonly string[]): Promise<KeptQueuePost[]> {
    const accounts = await rows<Row>(db, 'SELECT * FROM social_accounts WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])', [place.subAccountId, place.accountId, [...accountIds]]);
    const out: KeptQueuePost[] = [];
    for (const [i, item] of items.entries()) {
      const post = { text: item.text ?? '', media: (await resolveMedia(context, item.media, `posts.${i}.media`)) ?? [], link: item.link ?? null, firstComment: item.firstComment ?? null };
      const { problems, valueNames } = await checkedAsSent(context, { ...post, versions: {} }, accounts, networks);
      if (problems.length > 0) throw invalid(`posts.${i}`, `Post ${i + 1}: ${problems.map((p) => p.message).join(' ')}`);
      out.push(Object.keys(valueNames).length === 0 ? post : { ...post, valueNames });
    }
    return out;
  }

  async function accountIdsHere(db: ClientBase, place: Place, ids: readonly string[]): Promise<string[]> {
    const unique = [...new Set(ids)];
    const found = await rows<{ id: string }>(db, `SELECT id FROM social_accounts WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND status <> 'disconnected'`, [place.subAccountId, place.accountId, unique]);
    if (found.length !== unique.length) throw notFound();
    return unique;
  }

  async function liveQueue(db: ClientBase, place: Place, id: string, lock = false): Promise<Row> {
    const row = await loadRow(db, place, QUEUE, id, lock);
    if (!row || row['deleted_at'] !== null) throw notFound();
    return row;
  }

  const QueueInput = {
    accountIds: z.array(Id).min(1).max(50),
    slots: z.array(Slot).min(1).max(50),
    posts: z.array(QueuePostIn).min(1).max(200),
    recycle: z.boolean().optional().describe('Start again from the first post after the last.'),
  };

  const create = recordTool({
    name: 'social.queues.create',
    title: 'Make a category queue of social posts',
    description:
      "Makes a category queue: reusable posts in order for chosen social accounts, one published at each weekly slot (a weekday and a time in the Sub-account's time zone); with recycle it starts again from the first after the last, else it stops. Each post is checked against its accounts' networks' rules. An internal agent's queue needs a person's approval.",
    input: z.object({ name: z.string().trim().min(1).max(200), ...QueueInput }),
    output: Queue,
    tables: ['social_queues'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'publish' },
    sensitive: { kind: 'bulk-send', agentsOnly: true },
    includes: ['settings.get', 'media.files.get', ...POST_VALUE_READS],
    copy: COPY,
    performs: () => postsActions({ create: true }),
    examples: [{ name: 'Tips', accountIds: [EXAMPLE_ID], slots: [{ weekday: 1, time: '10:00' }, { weekday: 4, time: '10:00' }], posts: [{ text: 'Tip one' }, { text: 'Tip two' }], recycle: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const accountIds = await accountIdsHere(db, place, input.accountIds);
      const posts = await postsOf(context, db, place, input.posts, accountIds);
      const zone = await zoneHere(context);
      const taken = await one<Row>(db, 'SELECT * FROM social_queues WHERE sub_account_id = $1 AND account_id = $2 AND lower(name) = lower($3) AND deleted_at IS NULL', [place.subAccountId, place.accountId, input.name]);
      if (taken) {
        const same = sameStored(taken['account_ids'], accountIds) && sameStored(taken['slots'], input.slots) && sameStored(taken['posts'], posts) && taken['recycle'] === (input.recycle ?? false);
        if (same) return kept(context, queueOut(taken));
        throw invalid('name', `There is a queue named "${String(taken['name'])}" already; choose another name, or change that one.`);
      }
      const nextAt = nextSlot(input.slots, zone, context.now());
      const row = await insertRow(db, place, QUEUE, {
        id: uuidv7(),
        name: input.name,
        account_ids: accountIds,
        slots: input.slots,
        time_zone: zone,
        posts,
        recycle: input.recycle ?? false,
        next_at: nextAt === null ? null : new Date(nextAt).toISOString(),
        scheduled_by: scheduledBy(context.tenant, SCHEDULE_TOOL),
        created_by: principalOf(context),
      });
      logChange(context, QUEUE, null, row);
      await planQueue(db, row, context.now());
      return queueOut(row);
    },
  });

  const update = recordTool({
    name: 'social.queues.update',
    title: 'Change a category queue',
    description: 'Changes a queue: its name, accounts, slots, posts (in order; the next post to go starts from the first when the posts change), recycling, or pauses it (active false) and starts it again.',
    input: z.object({
      id: Id,
      name: z.string().trim().min(1).max(200).optional(),
      accountIds: QueueInput.accountIds.optional(),
      slots: QueueInput.slots.optional(),
      posts: QueueInput.posts.optional(),
      recycle: z.boolean().optional(),
      active: z.boolean().optional(),
    }),
    output: Queue,
    tables: ['social_queues'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'publish' },
    sensitive: { kind: 'bulk-send', agentsOnly: true },
    includes: ['settings.get', 'media.files.get', ...POST_VALUE_READS],
    copy: COPY,
    performs: () => postsActions({ create: true }),
    examples: [{ id: EXAMPLE_ID, active: false }, { id: EXAMPLE_ID, recycle: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveQueue(db, place, input.id, true);
      const values: Record<string, unknown> = {};
      if (input.name !== undefined) {
        const taken = await one<Row>(db, 'SELECT id FROM social_queues WHERE sub_account_id = $1 AND account_id = $2 AND lower(name) = lower($3) AND deleted_at IS NULL AND id <> $4', [place.subAccountId, place.accountId, input.name, before.id]);
        if (taken) throw invalid('name', `There is a queue named "${input.name}" already; choose another name.`);
        values['name'] = input.name;
      }
      const accountIds = input.accountIds === undefined ? ((before['account_ids'] as string[] | null) ?? []) : await accountIdsHere(db, place, input.accountIds);
      if (input.accountIds !== undefined) values['account_ids'] = accountIds;
      if (input.posts !== undefined) {
        const posts = await postsOf(context, db, place, input.posts, accountIds);
        values['posts'] = posts;
        if (!sameStored(posts, before['posts'])) values['next_index'] = 0;
      }
      if (input.recycle !== undefined) values['recycle'] = input.recycle;
      if (input.active !== undefined) values['active'] = input.active;
      const slots = input.slots ?? ((before['slots'] as Slot[] | null) ?? []);
      if (input.slots !== undefined) {
        values['slots'] = input.slots;
        values['time_zone'] = await zoneHere(context);
      }
      const active = input.active ?? before['active'] === true;
      if (input.slots !== undefined || (input.active === true && before['active'] !== true)) {
        const at = active ? nextSlot(slots, String(values['time_zone'] ?? before['time_zone']), context.now()) : null;
        values['next_at'] = at === null ? null : new Date(at).toISOString();
      } else if (input.active === false) values['next_at'] = null;
      if (Object.keys(values).some((k) => k !== 'name')) values['scheduled_by'] = scheduledBy(context.tenant, SCHEDULE_TOOL);
      const { row, changed } = await changeRow(context, db, place, QUEUE, before, values);
      if (!changed) return kept(context, queueOut(row));
      await planQueue(db, row, context.now());
      return queueOut(row);
    },
  });

  const remove = recordTool({
    name: 'social.queues.delete',
    title: 'Delete a category queue',
    description: 'Puts a queue in the trash: nothing more goes from it; posts it published stay. Undo brings it back with its next slot.',
    input: z.object({ id: Id }),
    output: Queue,
    tables: ['social_queues'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'delete' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await loadRow(db, place, QUEUE, input.id, true);
      if (!before) throw notFound();
      if (before['deleted_at'] !== null) return kept(context, queueOut(before));
      const { row } = await changeRow(context, db, place, QUEUE, before, { deleted_at: new Date(context.now()).toISOString() });
      await planQueue(db, row, context.now());
      return queueOut(row);
    },
  });

  const get = recordTool({
    name: 'social.queues.get',
    title: 'Read a category queue',
    description: 'One queue: its accounts, weekly slots, posts in order, the next post to go and when.',
    input: z.object({ id: Id }),
    output: Queue,
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => queueOut(await liveQueue(dbOf(context), placeOf(context.tenant), input.id)),
  });

  const list = recordTool({
    name: 'social.queues.list',
    title: 'List category queues',
    description: "The Sub-account's category queues by name, each with its next slot.",
    input: z.object({}),
    output: z.object({ queues: z.array(Queue) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{}],
    handler: async (_input, context) => {
      const place = placeOf(context.tenant);
      const found = await rows<Row>(dbOf(context), 'SELECT * FROM social_queues WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL ORDER BY lower(name), id', [place.subAccountId, place.accountId]);
      return { queues: found.map(queueOut) };
    },
  });

  const run = recordTool({
    name: QUEUE_TOOL,
    title: "Publish a queue's next post at its slot",
    description: "For the platform's timers only: at a queue's weekly slot, its next post is published to its accounts, and the queue moves on to the next post (starting again from the first when it recycles) and the next slot.",
    input: DueEvent,
    output: z.object({ queueId: Id.nullable(), postId: Id.nullable() }),
    tables: ['social_queues', 'campaigns', 'campaign_targets'],
    actionClass: 'irreversible',
    undo: { none: "A post a queue published is the network's now; delete it to ask the network to remove it." },
    principals: ['system'],
    platformCalls: POST_VALUE_READS,
    permission: { module: MARKETING, action: 'publish' },
    copy: COPY,
    examples: [{ eventId: EXAMPLE_ID, type: 'social.queues.slot-due', recordKind: null, recordId: null, data: { queueId: EXAMPLE_ID }, activityId: null, occurredAt: '2027-01-18T10:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const none = { queueId: null, postId: null };
      if (!(await takeDue(db, input.eventId))) return kept(context, none);
      const id = typeof input.data['queueId'] === 'string' && Id.safeParse(input.data['queueId']).success ? input.data['queueId'] : null;
      if (id === null) return kept(context, none);
      const queue = await loadRow(db, place, QUEUE, id, true);
      if (!queue || queue['deleted_at'] !== null || queue['active'] !== true) return kept(context, { queueId: id, postId: null });
      const nowMs = context.now();
      const posts = (queue['posts'] as z.infer<typeof QueuePost>[] | null) ?? [];
      const index = Number(queue['next_index']);
      const item = posts[index];
      const slots = (queue['slots'] as Slot[] | null) ?? [];
      let postId: string | null = null;
      if (item) {
        const made: PostContent = { text: item.text, media: item.media, link: item.link, firstComment: item.firstComment, versions: {} };
        const post = await insertRow(db, place, CAMPAIGN, {
          id: uuidv7(),
          type: 'social',
          status: 'scheduled',
          scheduled_at: new Date(nowMs).toISOString(),
          content: withValueNames(made, { ...(item as { valueNames?: Record<string, string> }).valueNames, ...(await filledPost(context, made, (queue['account_ids'] as string[] | null) ?? [])).valueNames }),
          account_ids: queue['account_ids'] ?? [],
          tags: [text(queue['name'])],
          notes: `From the queue "${text(queue['name'])}".`,
          scheduled_by: queue['scheduled_by'] ?? null,
          created_by: text(queue['created_by']),
        });
        logChange(context, CAMPAIGN, null, post);
        await queuePost(db, place, post, nowMs);
        postId = post.id;
      }
      const last = index + 1 >= posts.length;
      const goesOn = !last || queue['recycle'] === true;
      const nextAt = goesOn ? nextSlot(slots, String(queue['time_zone']), nowMs + 1_000) : null;
      const { row } = await changeRow(context, db, place, QUEUE, queue, {
        next_index: last ? 0 : index + 1,
        active: goesOn,
        next_at: nextAt === null ? null : new Date(nextAt).toISOString(),
      });
      await planQueue(db, row, nowMs);
      if (postId !== null) context.activity.event({ type: 'marketing.social-queue.published', schemaVersion: 1, data: { queueId: queue.id, postId } });
      return { queueId: queue.id, postId };
    },
  });

  return [importPosts, importTemplate, create, update, remove, get, list, run];
}
