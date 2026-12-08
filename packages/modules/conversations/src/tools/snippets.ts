// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { CONFIGURATION, EXAMPLE_ID, Id, actingUser, dbOf, invalid, isoOf, notFound, one, placeOf, recordTool, rows, kept, type Place } from '@mados/record-core';
import { ToolError, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { TemplateCardsPage, cardMatches, templateListInput, textPreview, type TemplateCard } from '@mados/shared/templates';
import { mergeFieldsOf, renderSample } from '../merge.ts';
import { EMAIL_TEST, ownAddress, sendTestEmail, USER_GET } from '../calls.ts';
import { postAddress } from '../catalogue.ts';
import type { Deps } from '../deps.ts';
import { MESSAGE, SNIPPET, changeObject, loadObject, logObject, type Row, str } from '../objects.ts';
import { channelProviderFor, type ChannelPost, type ChannelProviders } from '../providers.ts';
import { CommentPost, Message, Snippet } from '../schemas.ts';
import { MODULE, messageOut, visibleMessage } from '../store.ts';
import { accountKey } from './channels.ts';
import { databaseNow } from '@mados/db';

function snippetOut(row: Row): z.input<typeof Snippet> {
  const body = str(row['body']);
  const subject = (row['subject'] as string | null) ?? null;
  return { id: row.id, name: str(row['name']), body, subject, folder: (row['folder'] as string | null) ?? null, mergeFields: mergeFieldsOf(subject === null ? body : `${subject}\n${body}`), createdAt: isoOf(row['created_at'] as Date, 'created_at') };
}

function snippetCard(row: Row): TemplateCard {
  return {
    id: row.id,
    type: 'snippet',
    name: str(row['name']),
    description: (row['subject'] as string | null) ?? null,
    category: (row['folder'] as string | null) ?? null,
    tags: [],
    source: 'saved',
    updatedAt: isoOf(row['created_at'] as Date, 'created_at'),
    preview: textPreview(str(row['body'])),
  };
}

async function nameFree(db: ClientBase, place: Place, name: string, except: string | null): Promise<void> {
  const clash = await one(
    db,
    'SELECT 1 FROM conversation_snippets WHERE sub_account_id = $1 AND account_id = $2 AND lower(name) = lower($3) AND deleted_at IS NULL AND ($4::uuid IS NULL OR id <> $4)',
    [place.subAccountId, place.accountId, name, except],
  );
  if (clash) throw invalid('name', `The name "${name}" is taken by another snippet.`);
}

async function live(db: ClientBase, place: Place, id: string): Promise<Row> {
  const row = await loadObject(db, place, SNIPPET, id, true);
  if (!row || row['deleted_at'] !== null) throw notFound();
  return row;
}

export function snippetTools(): AnyTool[] {
  const create = recordTool({
    name: 'conversations.snippets.create',
    title: 'Add a snippet',
    description: 'Saves a reply to insert later, in a folder, with merge fields such as {{contact.first_name}} and a fallback after a bar: {{contact.first_name|there}}. With a subject it is an email snippet, whose subject an email takes.',
    input: z.object({ name: z.string().trim().min(1).max(200), body: z.string().min(1).max(10_000), subject: z.string().trim().min(1).max(500).optional(), folder: z.string().trim().min(1).max(200).optional() }),
    output: Snippet,
    tables: ['conversation_snippets'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    copy: CONFIGURATION,
    examples: [{ name: 'Hours', body: 'Hi {{contact.first_name|there}}, we open at 9am', folder: 'Opening' }, { name: 'Welcome', subject: 'Welcome, {{contact.first_name|there}}', body: 'Thanks for choosing us.' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await nameFree(db, place, input.name, null);
      const row = await one<Row>(db, 'INSERT INTO conversation_snippets (sub_account_id, account_id, id, name, body, folder, subject) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *', [
        place.subAccountId,
        place.accountId,
        uuidv7(),
        input.name,
        input.body,
        input.folder ?? null,
        input.subject ?? null,
      ]);
      if (!row) throw new Error('a new snippet came back empty');
      logObject(context, SNIPPET, null, row);
      return snippetOut(row);
    },
  });

  const update = recordTool({
    name: 'conversations.snippets.update',
    title: 'Edit a snippet',
    description: "Changes a snippet's name, text, subject or folder; folder null takes it out of its folder, subject null makes it a text snippet.",
    input: z.object({ id: Id, name: z.string().trim().min(1).max(200).optional(), body: z.string().min(1).max(10_000).optional(), subject: z.string().trim().min(1).max(500).nullable().optional(), folder: z.string().trim().min(1).max(200).nullable().optional() }),
    output: Snippet,
    tables: ['conversation_snippets'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, body: 'We open at 10am' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await live(db, place, input.id);
      const set: Record<string, unknown> = {};
      if (input.name !== undefined && input.name !== row['name']) {
        await nameFree(db, place, input.name, row.id);
        set['name'] = input.name;
      }
      if (input.body !== undefined && input.body !== row['body']) {
        set['body'] = input.body;
      }
      if (input.folder !== undefined && input.folder !== row['folder']) set['folder'] = input.folder;
      if (input.subject !== undefined && input.subject !== row['subject']) set['subject'] = input.subject;
      if (Object.keys(set).length === 0) return kept(context, snippetOut(row));
      return snippetOut(await changeObject(context, db, place, SNIPPET, row, set));
    },
  });

  const remove = recordTool({
    name: 'conversations.snippets.delete',
    title: 'Delete a snippet',
    description: 'Deletes a snippet. Undo brings it back in its folder.',
    input: z.object({ id: Id }),
    output: Snippet,
    tables: ['conversation_snippets'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await live(db, place, input.id);
      return snippetOut(await changeObject(context, db, place, SNIPPET, row, { deleted_at: (await databaseNow(db)).toISOString() }));
    },
  });

  const test = recordTool({
    name: 'conversations.snippets.test',
    title: 'Send yourself a snippet',
    description: "Emails a snippet to the caller's own address as a test, its merge fields shown as their fallbacks, under its subject (or its name). It goes from the caller's default sender and counts in no statistics.",
    input: z.object({ id: Id }),
    output: z.object({ to: z.string() }),
    tables: ['email_messages'],
    actionClass: 'irreversible',
    permission: { module: MODULE, action: 'view' },
    includes: [USER_GET, EMAIL_TEST],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await live(db, place, input.id);
      const me = actingUser(context.tenant);
      const to = me === null ? null : await ownAddress(context, me);
      if (to === null) throw invalid('id', 'A test goes to your own email address, and this caller has none: send it as a User.');
      const subject = (row['subject'] as string | null) ?? str(row['name']);
      await sendTestEmail(context, { to, subject: renderSample(subject), text: renderSample(str(row['body'])) });
      return { to };
    },
  });

  const list = recordTool({
    name: 'conversations.snippets.list',
    title: 'List snippets',
    description: 'The Sub-account\'s snippets by folder and name, optionally of one folder, also as template cards (cards: category is the folder).',
    input: templateListInput({ folder: z.string().optional() }),
    output: z.object({ snippets: z.array(Snippet) }).extend(TemplateCardsPage.shape),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    copy: CONFIGURATION,
    examples: [{}, { folder: 'Opening' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await rows<Row>(
        db,
        `SELECT * FROM conversation_snippets WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND ($3::text IS NULL OR folder = $3)
         ORDER BY folder NULLS FIRST, lower(name), id`,
        [place.subAccountId, place.accountId, input.folder ?? null],
      );
      const shown = found.filter((row) => cardMatches(snippetCard(row), input));
      return { snippets: shown.map(snippetOut), cards: shown.map(snippetCard), nextCursor: null };
    },
  });

  return [create, update, remove, list, test];
}

export async function hideOnNetwork(providers: ChannelProviders, db: ClientBase, place: Place, row: Row, hidden: boolean): Promise<void> {
  const account = await one<Row & { external_id: string | null; name: string; sub_account_id: string }>(
    db,
    'SELECT id, sub_account_id, external_id, name, key_secret_id FROM channel_accounts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3',
    [place.subAccountId, place.accountId, row['channel_account_id']],
  );
  const provider = account ? channelProviderFor(providers, str(row['channel']), account.sub_account_id) : undefined;
  if (!account || !provider?.hideComment) throw invalid('messageId', `Comments on ${str(row['channel'])} cannot be ${hidden ? 'hidden' : 'shown again'} from here.`);
  const key = await accountKey(db, account);
  try {
    await provider.hideComment({ account: account.external_id ?? account.name, commentId: str(row['external_id'] ?? ''), hidden, ...(key === null ? {} : { key }) });
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === '190') throw invalid('messageId', `${account.name} lost its access at the network: reconnect it, then try again.`);
    if (code === '100') throw invalid('messageId', `The network no longer has this comment on ${account.name}'s posts.`);
    throw error;
  }
}

const POST_KEPT_MS = 10 * 60_000;
const POST_RETRY_MS = 60_000;
const POSTS_KEPT = 2_000;
type Asked = ChannelPost | null | 'unasked';
interface KeptPost {
  until: number;
  answer: Promise<Asked>;
  start: () => void;
}

async function postOf(context: ToolContext, db: ClientBase, place: Place, row: Row): Promise<{ postId: string | null; commentId: string | null; messageId: string | null } | null> {
  const own = row['social_comment'] as { postId: string } | null;
  let comment: Row | null = own ? row : null;
  const answered = row['in_reply_to'] as { kind?: string; externalId?: string } | null;
  if (comment === null && answered?.kind === 'comment' && answered.externalId && row['channel_account_id'] !== null) {
    const found = await one<Row>(
      db,
      `SELECT id FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND external_id = $4 AND social_comment IS NOT NULL AND deleted_at IS NULL
        ORDER BY at LIMIT 1`,
      [place.subAccountId, place.accountId, row['channel_account_id'], answered.externalId],
    );
    comment = found
      ? await visibleMessage(context, db, place, found.id).catch((error: unknown) => {
          if (error instanceof ToolError && error.body.code === 'not_found') return null;
          throw error;
        })
      : null;
    if (comment === null) return { postId: null, commentId: null, messageId: null };
  }
  if (comment === null) return null;
  const postId = (comment['social_comment'] as { postId?: string } | null)?.postId ?? null;
  const commentId = (comment['external_id'] as string | null) ?? null;
  return { postId: postId === null || postId === '' || postId === commentId ? null : postId, commentId, messageId: comment.id };
}

export function socialTools(deps: Pick<Deps, 'providers' | 'now'>): AnyTool[] {
  const hiding = (hidden: boolean) =>
    recordTool({
      name: hidden ? 'social-comments.hide' : 'social-comments.unhide',
      title: hidden ? 'Hide a comment on a post' : 'Show a hidden comment again',
      description: hidden
        ? 'Hides a social comment on its post, so only its writer and their friends see it, and marks it hidden in the conversation.'
        : 'Shows a hidden social comment on its post again.',
      input: z.object({ messageId: Id }),
      output: Message,
      tables: ['messages'],
      actionClass: 'reversible',
      permission: { module: MODULE, action: 'edit' },
      examples: [{ messageId: EXAMPLE_ID }],
      handler: async (input, context) => {
        const db = dbOf(context);
        const place = placeOf(context.tenant);
        const row = await visibleMessage(context, db, place, input.messageId, true);
        const social = row['social_comment'] as { postId: string; hidden: boolean; privateReplyId: string | null } | null;
        if (!social) throw invalid('messageId', 'This message is not a comment on a post.');
        if (social.hidden === hidden) return kept(context, await messageOut(db, place, row, context));
        const after = await changeObject(context, db, place, MESSAGE, row, { social_comment: { ...social, hidden } });
        context.activity.event({ type: hidden ? 'social-comments.hidden' : 'social-comments.unhidden', schemaVersion: 1, data: { messageId: row.id, postId: social.postId } });
        await hideOnNetwork(deps.providers, db, place, row, hidden);
        return messageOut(db, place, after, context);
      },
    });

  const posts = new Map<string, KeptPost>();
  const keep = (key: string, ask: () => Promise<ChannelPost | null>): KeptPost => {
    let start = (): void => undefined;
    const asked = new Promise<void>((resolve) => {
      start = resolve;
    });
    const entry: KeptPost = { until: deps.now() + POST_KEPT_MS, answer: asked.then(ask).then((post) => post, () => 'unasked' as const), start };
    void entry.answer.then((got) => {
      if (got === 'unasked') entry.until = Math.min(entry.until, deps.now() + POST_RETRY_MS);
    });
    posts.delete(key);
    posts.set(key, entry);
    for (const [older, held] of posts) {
      if (posts.size <= POSTS_KEPT && held.until > deps.now()) break;
      if (older !== key) posts.delete(older);
    }
    return entry;
  };

  const post = recordTool({
    name: 'social-comments.post.get',
    title: 'Read the post a comment is on',
    description:
      "For a comment on a post (Facebook, Instagram), or a reply to one: the post as its network shows it now, with the Channel account's own token: its text or caption (at most 500 characters), its picture or its video's thumbnail, and where it opens on the network; on Facebook also where the comment opens, which shows who wrote it. A post the network no longer gives (deleted, out of the account's reach) or could not be asked for answers found false, with where it opens when that is known without it. The network's answer is kept for a few minutes; the picture's address expires at the network and is never stored.",
    input: z.object({ messageId: Id }),
    output: CommentPost,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ messageId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await visibleMessage(context, db, place, input.messageId);
      const about = await postOf(context, db, place, row);
      if (about === null) throw invalid('messageId', 'This message is not a comment on a post, nor a reply to one.');
      const channel = str(row['channel']);
      const { postId } = about;
      const commentId = channel === 'facebook' ? about.commentId : null;
      const none = { found: false, text: null, imageUrl: null, video: false, url: postId === null ? null : postAddress(channel, postId), commentUrl: null, commentMessageId: about.messageId };
      if (postId === null || row['channel_account_id'] === null) return none;
      const account = await one<Row>(db, 'SELECT * FROM channel_accounts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row['channel_account_id']]);
      if (!account || account['deleted_at'] !== null || account['status'] === 'disconnected') return none;
      const provider = channelProviderFor(deps.providers, channel, str(account['sub_account_id']));
      const read = provider?.post?.bind(provider);
      if (read === undefined) return none;
      const key = `${place.accountId}\u0000${place.subAccountId}\u0000${account.id}\u0000${postId}\u0000${commentId ?? ''}`;
      const held = posts.get(key);
      let entry: KeptPost;
      if (held !== undefined && held.until > deps.now()) entry = held;
      else {
        const token = await accountKey(db, account);
        const ask = { account: str(account['external_id'] ?? account['name']), postId, ...(commentId === null ? {} : { commentId }), ...(token === null ? {} : { key: token }) };
        entry = keep(key, () => read(ask));
      }
      const got = await context.outside(
        () => {
          entry.start();
          return entry.answer;
        },
        { again: 'reads', limitSeconds: 15 },
      );
      if (got === null || got === 'unasked') return none;
      return { found: true, text: got.text, imageUrl: got.imageUrl, video: got.video, url: got.url ?? none.url, commentUrl: got.commentUrl ?? null, commentMessageId: about.messageId };
    },
  });

  return [hiding(true), hiding(false), post];
}
