// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DispatchSender } from '@mados/engine';
import { Id, notFound, one, rows, type Place } from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { isoOrNull, loadRow, text, type ObjectKind, type Row } from '../objects.ts';
import type { SocialAvailability, SocialNetwork, SocialNetworkShape, SocialNetworksNow } from '../providers.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

export function firstCharacters(value: string, limit: number): string {
  if (value.length <= limit) return value;
  let end = 0;
  let count = 0;
  for (const character of value) {
    if (count === limit) break;
    end += character.length;
    count++;
  }
  return value.slice(0, end);
}

export const TAG_CHARACTERS = 60;
export const NOTE_CHARACTERS = 10_000;

const characterLimit = (limit: number) => (value: string) => firstCharacters(value, limit) === value;
export const PostTag = z.string().trim().min(1).refine(characterLimit(TAG_CHARACTERS), { message: `A tag holds at most ${TAG_CHARACTERS} characters.` }).meta({ maxLength: TAG_CHARACTERS });
export const PostNotes = z.string().refine(characterLimit(NOTE_CHARACTERS), { message: `Notes hold at most ${NOTE_CHARACTERS} characters.` }).meta({ maxLength: NOTE_CHARACTERS });

export const MARKETING = 'marketing';
export const SOCIAL_TOKEN = 'marketing.social-token';
export const SOCIAL_MODULE = 'campaigns';
export const SOCIAL_CHANNEL = 'social';
export const commentFailedKey = (campaignId: string, accountId: string) => `social-comment-failed:campaign:${campaignId}:${accountId}`;

export const ACCOUNT: ObjectKind = {
  kind: 'social-account',
  table: 'social_accounts',
  columns: ['network', 'kind', 'name', 'external_ref', 'status', 'status_reason', 'own_credentials', 'connected_by', 'connected_at', 'invite_id', 'connected_through'],
  remove: { status: 'disconnected', status_reason: 'The connection was undone.' },
};

export const GROUP: ObjectKind = {
  kind: 'social-account-group',
  table: 'social_account_groups',
  columns: ['name', 'account_ids', 'deleted_at'],
  remove: 'trash',
};

export const CAMPAIGN: ObjectKind = {
  kind: 'campaign',
  table: 'campaigns',
  columns: [
    'type',
    'name',
    'status',
    'scheduled_at',
    'ends_at',
    'content',
    'content_version',
    'account_ids',
    'tags',
    'notes',
    'approval',
    'approved_version',
    'approved_request_id',
    'approval_comment',
    'series_id',
    'template_id',
    'outside',
    'external_id',
    'published_at',
    'scheduled_by',
    'folder_id',
    'deleted_at',
  ],
  remove: 'trash',
  stamped: true,
  sends: {
    going: (row) => row['deleted_at'] === null && (row['type'] === 'ad' ? row['status'] === 'published' || row['status'] === 'paused' : row['status'] === 'scheduled'),
    carries: ['content', 'account_ids', 'scheduled_at', 'ends_at'],
    ask: (row) => {
      const name = text(row['name']);
      const at = isoOrNull(row['scheduled_at']) ?? 'its time';
      switch (row['type']) {
        case 'ad':
          return { kind: 'money-above-cap', words: `Changing the ad "${name}" at its network (its creatives, link, budget or end) changes what it shows and spends; it needs a person's approval, as publishing it does.` };
        case 'email':
          return { kind: 'bulk-send', words: `Changing the email Campaign "${name}" scheduled for ${at} changes what it sends, to whom or when; it needs a person's approval, as scheduling it does.` };
        default: {
          const words = contentOf(row as Row).text.slice(0, 200);
          return { kind: 'bulk-send', words: `Changing the post${words === '' ? '' : ` "${words}"`} scheduled for ${at} changes what goes out on its own; it needs a person's approval, as scheduling it does.` };
        }
      }
    },
  },
};

export const SCHEDULE_TOOL = 'social.posts.schedule';

export function postsActions(takes: { create?: boolean; schedule?: boolean }): { tool: string; input: unknown }[] {
  return [
    ...(takes.create === true ? [{ tool: 'social.posts.create', input: { text: '' } }] : []),
    ...(takes.schedule === true ? [{ tool: SCHEDULE_TOOL, input: { id: '00000000-0000-7000-8000-000000000000', at: '2027-01-18T09:00:00.000Z' } }] : []),
  ];
}

export function keptSender(value: unknown): DispatchSender | null {
  const parsed = DispatchSender.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export const TARGET: ObjectKind = {
  kind: 'campaign-target',
  table: 'campaign_targets',
  columns: ['campaign_id', 'social_account_id', 'status', 'reason', 'external_id', 'url', 'published_at'],
  remove: { status: 'cancelled' },
};

export interface Networks {
  get(name: string): SocialNetwork | undefined;
  readonly all: readonly SocialNetwork[];
  readonly comingSoon: readonly SocialNetworkShape[];
  unavailable(name: string): string | null;
}

export function networksOf(given: readonly SocialNetwork[] | SocialNetworksNow, availability?: SocialAvailability): Networks {
  let now: SocialNetworksNow;
  if (Array.isArray(given)) {
    const list = given as readonly SocialNetwork[];
    const byName = new Map(list.map((n) => [n.name, n]));
    now = { offered: () => list, get: (name) => byName.get(name) };
  } else now = given as SocialNetworksNow;
  const on = (): ReadonlySet<string> | null => {
    const names = availability?.on() ?? null;
    return names === null ? null : new Set(names);
  };
  const shapeOf = (name: string): SocialNetworkShape | undefined => availability?.known.find((n) => n.name === name) ?? now.get(name);
  return {
    get: (name) => now.get(name),
    get all() {
      const open = on();
      const offered = now.offered();
      return open === null ? offered : offered.filter((n) => open.has(n.name));
    },
    get comingSoon() {
      const open = on();
      if (open === null) return [];
      const soon = new Map<string, SocialNetworkShape>();
      for (const n of [...(availability?.known ?? []), ...now.offered()]) {
        if (!open.has(n.name) && !soon.has(n.name)) soon.set(n.name, { name: n.name, label: n.label, kind: n.kind });
      }
      return [...soon.values()];
    },
    unavailable(name) {
      const open = on();
      if (open === null || open.has(name)) return null;
      const shape = shapeOf(name);
      return shape === undefined ? null : `${shape.label} is not available yet; it is coming soon.`;
    },
  };
}

const Instant = BoundedOffsetInstant;

export const SocialAccount = z.object({
  id: Id,
  network: z.string(),
  networkLabel: z.string(),
  kind: z.enum(['page', 'profile', 'business-profile', 'short-video']),
  name: z.string(),
  status: z.enum(['connected', 'needs-reconnect', 'disconnected']),
  statusReason: z.string().nullable(),
  ownCredentials: z.boolean(),
  connectedThrough: z.object({ network: z.string(), label: z.string() }).nullable(),
  connectedAt: Instant,
});

export function accountOut(networks: Networks, row: Row): z.input<typeof SocialAccount> {
  const through = (row['connected_through'] as string | null | undefined) ?? null;
  return {
    id: row.id,
    network: String(row['network']),
    networkLabel: networks.get(String(row['network']))?.label ?? String(row['network']),
    kind: row['kind'] as 'page' | 'profile' | 'business-profile' | 'short-video',
    name: String(row['name']),
    status: row['status'] as 'connected' | 'needs-reconnect' | 'disconnected',
    statusReason: (row['status_reason'] as string | null) ?? null,
    ownCredentials: row['own_credentials'] === true,
    connectedThrough: through === null ? null : { network: through, label: networks.get(through)?.label ?? through },
    connectedAt: isoOrNull(row['connected_at']) ?? new Date(0).toISOString(),
  };
}

export const MediaItem = z.object({
  fileId: Id.optional(),
  url: z.string().regex(/^https:\/\//, 'An https address.').max(2_000).optional(),
  kind: z.enum(['image', 'video']).optional(),
  seconds: z.number().nonnegative().max(86_400).optional(),
  bytes: z.number().int().nonnegative().optional(),
});
export type MediaIn = z.infer<typeof MediaItem>;

export const StoredMedia = z.object({
  fileId: Id.nullable(),
  url: z.string(),
  kind: z.enum(['image', 'video']),
  seconds: z.number().nullable(),
  bytes: z.number().nullable(),
  name: z.string(),
});
export type Media = z.infer<typeof StoredMedia>;

export const Options = z
  .record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/, 'An option by the network\'s own name, such as "privacyLevel".'), z.union([z.string().max(5_000), z.number(), z.boolean(), z.null()]))
  .refine((o) => Object.keys(o).length <= 30, 'At most 30 options.');
export type Options = Record<string, string | number | boolean | null>;

export const Version = z.object({
  text: z.string().max(10_000).optional(),
  media: z.array(MediaItem).max(20).optional(),
  firstComment: z.string().max(2_200).nullable().optional(),
  options: Options.optional().describe("Settings only this account's network takes, by its own names (TikTok's privacyLevel, YouTube's title, Instagram's shareToFeed...); its network checks them."),
});

export interface PostContent {
  text: string;
  media: Media[];
  link: string | null;
  firstComment: string | null;
  versions: Record<string, { text?: string; media?: Media[]; firstComment?: string | null; options?: Options }>;
  valueNames?: Record<string, string>;
}

export function contentOf(row: Row): PostContent {
  const c = (row['content'] ?? {}) as Partial<PostContent>;
  return {
    text: typeof c.text === 'string' ? c.text : '',
    media: Array.isArray(c.media) ? c.media : [],
    link: typeof c.link === 'string' ? c.link : null,
    firstComment: typeof c.firstComment === 'string' ? c.firstComment : null,
    versions: typeof c.versions === 'object' ? c.versions : {},
    ...(typeof c.valueNames === 'object' && c.valueNames !== null ? { valueNames: c.valueNames } : {}),
  };
}

export function versionFor(content: PostContent, accountId: string, takesComment = true): { text: string; media: Media[]; firstComment: string | null; link: string | null; options?: Options } {
  const v = content.versions[accountId] ?? {};
  return {
    text: v.text ?? content.text,
    media: v.media ?? content.media,
    firstComment: v.firstComment === undefined ? (takesComment ? content.firstComment : null) : v.firstComment,
    link: content.link,
    ...(v.options === undefined || Object.keys(v.options).length === 0 ? {} : { options: v.options }),
  };
}

export function commentTakers(networks: Networks, accounts: readonly Row[]): string[] {
  return accounts.filter((a) => networks.get(String(a['network']))?.rules.firstComment === true).map((a) => a.id);
}

export const Problem = z.object({ accountId: Id.nullable(), path: z.string(), message: z.string() });
export type Problem = z.infer<typeof Problem>;

export function checkPost(content: PostContent, accounts: readonly Row[], networks: Networks): Problem[] {
  const problems: Problem[] = [];
  for (const account of accounts) {
    const network = networks.get(String(account['network']));
    const name = String(account['name']);
    if (!network) {
      problems.push({ accountId: account.id, path: `accounts.${account.id}`, message: `${name}: its network cannot be reached here.` });
      continue;
    }
    const closed = networks.unavailable(network.name);
    if (closed !== null) {
      problems.push({ accountId: account.id, path: `accounts.${account.id}`, message: `${name}: ${closed}` });
      continue;
    }
    const rules = network.rules;
    const v = versionFor(content, account.id, rules.firstComment);
    const at = (field: string) => (content.versions[account.id]?.[field as 'text'] !== undefined ? `versions.${account.id}.${field}` : field);
    const length = [...v.text].length;
    if (length > rules.maxText) problems.push({ accountId: account.id, path: at('text'), message: `${name} (${network.label}) takes at most ${rules.maxText} characters; this version has ${length}.` });
    if (v.text.trim() === '' && v.media.length === 0) problems.push({ accountId: account.id, path: at('text'), message: `${name}: a post needs words or media.` });
    const images = v.media.filter((m) => m.kind === 'image');
    const videos = v.media.filter((m) => m.kind === 'video');
    if (images.length > rules.maxImages) problems.push({ accountId: account.id, path: at('media'), message: rules.maxImages === 0 ? `${name} (${network.label}) takes no images.` : `${name} (${network.label}) takes at most ${rules.maxImages} images.` });
    if (videos.length > rules.maxVideos) problems.push({ accountId: account.id, path: at('media'), message: rules.maxVideos === 0 ? `${name} (${network.label}) takes no videos.` : `${name} (${network.label}) takes at most ${rules.maxVideos} videos.` });
    if (rules.needsMedia && v.media.length === 0) {
      const media = rules.maxImages === 0 ? 'a video' : rules.maxVideos === 0 ? 'an image' : 'an image or a video';
      problems.push({ accountId: account.id, path: at('media'), message: `${name} (${network.label}) needs ${media}.` });
    }
    for (const [i, m] of v.media.entries()) {
      if (m.kind === 'video' && rules.maxVideoSeconds !== null && m.seconds !== null && m.seconds > rules.maxVideoSeconds) {
        problems.push({ accountId: account.id, path: `${at('media')}.${i}`, message: `${name} (${network.label}) takes videos up to ${minutes(rules.maxVideoSeconds)}; this one is ${minutes(m.seconds)}.` });
      }
      if (rules.maxBytes !== null && m.bytes !== null && m.bytes > rules.maxBytes) {
        problems.push({ accountId: account.id, path: `${at('media')}.${i}`, message: `${name} (${network.label}) takes files up to ${Math.round(rules.maxBytes / 1_000_000)} MB; ${m.name || 'this one'} is larger.` });
      }
    }
    if (v.firstComment !== null && v.firstComment !== '' && !rules.firstComment) problems.push({ accountId: account.id, path: at('firstComment'), message: `${name} (${network.label}) takes no first comment.` });
    const asked = { text: v.text, media: v.media, link: v.link, firstComment: v.firstComment, ...(v.options === undefined ? {} : { options: v.options }) };
    for (const p of network.check?.(asked) ?? []) {
      const path = p.field === 'options' ? `versions.${account.id}.options${p.key === undefined ? '' : `.${p.key}`}` : at(p.field);
      problems.push({ accountId: account.id, path, message: `${name}: ${p.message}` });
    }
  }
  return problems;
}

function minutes(seconds: number): string {
  if (seconds % 60 === 0) return `${seconds / 60} minute${seconds === 60 ? '' : 's'}`;
  return seconds < 60 ? `${Math.round(seconds)} seconds` : `${(seconds / 60).toFixed(1)} minutes`;
}

export async function accountsHere(db: ClientBase, place: Place, ids: readonly string[]): Promise<Row[]> {
  if (ids.length === 0) return [];
  const found = await rows<Row>(db, 'SELECT * FROM social_accounts WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])', [place.subAccountId, place.accountId, [...new Set(ids)]]);
  if (found.length !== new Set(ids).size) throw notFound();
  return ids.map((id) => found.find((r) => r.id === id)).filter((r): r is Row => r !== undefined);
}

export async function liveCampaign(db: ClientBase, place: Place, id: string, lock = false, type?: string): Promise<Row> {
  const row = await loadRow(db, place, CAMPAIGN, id, lock);
  if (!row || row['deleted_at'] !== null || (type !== undefined && row['type'] !== type)) throw notFound();
  return row;
}

export async function targetsOf(db: ClientBase, place: Place, campaignId: string, lock = false): Promise<Row[]> {
  return rows<Row>(db, `SELECT * FROM campaign_targets WHERE sub_account_id = $1 AND account_id = $2 AND campaign_id = $3 ORDER BY id ${lock ? 'FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
    campaignId,
  ]);
}

export const CampaignStatus = z.enum(['draft', 'waiting-approval', 'scheduled', 'publishing', 'published', 'partly-published', 'failed', 'sending', 'sent', 'paused', 'cancelled', 'removed']);
export const ApprovalState = z.enum(['none', 'requested', 'approved', 'rejected']);

export const Target = z.object({
  accountId: Id,
  status: z.enum(['pending', 'queued', 'waiting-reconnect', 'published', 'failed', 'unknown', 'removed', 'cancelled']),
  reason: z.string().nullable(),
  url: z.string().nullable(),
  publishedAt: Instant.nullable(),
});

export const SocialPost = z.object({
  id: Id,
  type: z.literal('social'),
  status: CampaignStatus,
  scheduledAt: Instant.nullable(),
  accountIds: z.array(Id),
  text: z.string(),
  media: z.array(StoredMedia),
  link: z.string().nullable(),
  firstComment: z.string().nullable(),
  versions: z.record(z.string(), z.object({ text: z.string().optional(), media: z.array(StoredMedia).optional(), firstComment: z.string().nullable().optional(), options: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional() })),
  notes: z.string(),
  tags: z.array(z.string()),
  approval: ApprovalState,
  approvalComment: z.string().nullable(),
  contentVersion: z.number().int(),
  outside: z.boolean(),
  seriesId: Id.nullable(),
  targets: z.array(Target),
  figures: z.record(z.string(), z.number()),
  publishedAt: Instant.nullable(),
  createdAt: Instant,
  updatedAt: Instant,
});

export function targetOut(row: Row): z.input<typeof Target> {
  return {
    accountId: String(row['social_account_id']),
    status: row['status'] as z.input<typeof Target>['status'],
    reason: (row['reason'] as string | null) ?? null,
    url: (row['url'] as string | null) ?? null,
    publishedAt: isoOrNull(row['published_at']),
  };
}

export function postOut(row: Row, targets: readonly Row[]): z.input<typeof SocialPost> {
  const c = contentOf(row);
  return {
    id: row.id,
    type: 'social',
    status: CampaignStatus.parse(row['status']),
    scheduledAt: isoOrNull(row['scheduled_at']),
    accountIds: (row['account_ids'] as string[] | null) ?? [],
    text: c.text,
    media: c.media,
    link: c.link,
    firstComment: c.firstComment,
    versions: c.versions,
    notes: text(row['notes']),
    tags: (row['tags'] as string[] | null) ?? [],
    approval: ApprovalState.parse(row['approval']),
    approvalComment: (row['approval_comment'] as string | null) ?? null,
    contentVersion: Number(row['content_version']),
    outside: row['outside'] === true,
    seriesId: (row['series_id'] as string | null) ?? null,
    targets: targets.map(targetOut),
    figures: (row['figures'] ?? {}) as Record<string, number>,
    publishedAt: isoOrNull(row['published_at']),
    createdAt: isoOrNull(row['created_at']) ?? new Date(0).toISOString(),
    updatedAt: isoOrNull(row['updated_at']) ?? new Date(0).toISOString(),
  };
}

export async function postAnswer(db: ClientBase, place: Place, row: Row): Promise<z.input<typeof SocialPost>> {
  return postOut(row, await targetsOf(db, place, row.id));
}

export async function zoneHere(context: ToolContext): Promise<string> {
  const got = await context.tools.call('settings.get', { key: 'general.time-zone' });
  const value = got.ok ? (got.data as { value?: unknown }).value : null;
  return typeof value === 'string' && value !== '' ? value : 'UTC';
}

export async function count(db: ClientBase, sql: string, params: unknown[]): Promise<number> {
  return (await one<{ n: number }>(db, sql, params))?.n ?? 0;
}
