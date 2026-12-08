// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { EXAMPLE_ID, PRINCIPALS, actingUser, dbOf, forbidden, holdRecords, invalid, kept, notFound, placeOf, recordTool, rows, standardValues, type Place } from '@mados/record-core';
import { EventJobInput, ToolError, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { memberHere, openedFor } from '../access.ts';
import { blockedBy, channelData, channelOpenTo, communityData, groupMember, heldBy, hosts, inGroup, logGroupMember, membersIn, putGroupMember, type ChannelData, type CommunityData } from '../community.ts';
import { courseData } from '../courses.ts';
import { isMember, memberName, memberRow, shownKey, shownNames } from '../members.ts';
import { portalOfPlace, PORTAL_URL_CALLS, portalUrl } from '../portal.ts';
import { award } from '../points.ts';
import { POST_COLUMNS, POST_LINE, commentsOf, insertPost, logPost, memberSees, postRow, updatePost, type PostPatch, type PostRow } from '../posts.ts';
import { MEMBERSHIPS, MEMBER_DATA, findObject, getObject, type ObjectRow } from '../store.ts';
import { Id, Instant, MEMBER } from './common.ts';
import { openLesson } from './learn.ts';
import { businessName, memberPart } from './portal.ts';

export const POST_CREATED = 'memberships.post.created';
export const COMMENT_CREATED = 'memberships.comment.created';
export const REPLIES_PURPOSE = 'informational:portal-replies';

const Poll = z.object({ question: z.string().max(500).default(''), choices: z.array(z.string().min(1).max(200)).min(2).max(10) });
const Attachment = z.object({ kind: z.enum(['image', 'gif', 'voice', 'file']), fileId: Id });
const Mention = z.object({ kind: z.enum(['member', 'channel', 'event', 'course']), id: Id });

export const PostOut = z.object({
  id: Id,
  kind: z.enum(['post', 'comment']),
  communityId: Id.nullable(),
  channelId: Id.nullable(),
  lessonId: Id.nullable(),
  parentId: Id.nullable(),
  author: z.object({ kind: z.enum(['member', 'user']), id: Id, name: z.string().nullable(), badges: z.array(z.object({ id: Id, name: z.string(), icon: z.string().nullable() })) }),
  body: z.string(),
  poll: z.object({ question: z.string(), choices: z.array(z.object({ text: z.string(), votes: z.number().int() })), myVote: z.number().int().nullable() }).nullable(),
  attachments: z.array(Attachment),
  mentions: z.array(Mention),
  mature: z.boolean(),
  pinned: z.boolean(),
  commentsClosed: z.boolean(),
  status: z.enum(['visible', 'held', 'hidden', 'removed']),
  heldReason: z.string().nullable(),
  reactions: z.record(z.string(), z.number().int()),
  createdAt: Instant,
  updatedAt: Instant,
});

export async function postsOut(db: ClientBase, place: Place, posts: readonly PostRow[], viewer: string | null, at: number) {
  const ids = posts.map((p) => p.id);
  const authors = [...new Set(posts.filter((p) => p.author_kind === 'member').map((p) => p.author_id))];
  const held = authors.length
    ? await rows<{ contact_id: string; id: string; name: string; icon: string | null }>(
        db,
        `SELECT a.contact_id, o.id, o.name, o.data->>'icon' AS icon FROM membership_badge_awards a
           JOIN membership_objects o ON o.sub_account_id = a.sub_account_id AND o.account_id = a.account_id AND o.id = a.badge_id AND o.kind = 'badge' AND o.deleted_at IS NULL
          WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.contact_id = ANY ($3::uuid[]) AND a.revoked_at IS NULL AND (a.expires_at IS NULL OR a.expires_at > $4)
          ORDER BY a.awarded_at, o.id`,
        [place.subAccountId, place.accountId, authors, new Date(at)],
      )
    : [];
  const names = await shownNames(db, place, posts.map((p) => ({ kind: p.author_kind, id: p.author_id })));
  const badgesOf = (p: PostRow) => (p.author_kind === 'member' ? held.filter((b) => b.contact_id === p.author_id).map((b) => ({ id: b.id, name: b.name, icon: b.icon })) : []);
  const reactions = ids.length
    ? await rows<{ post_id: string; emoji: string; n: string }>(db, 'SELECT post_id, emoji, count(*)::text AS n FROM membership_reactions WHERE sub_account_id = $1 AND account_id = $2 AND post_id = ANY ($3::uuid[]) GROUP BY post_id, emoji', [
        place.subAccountId,
        place.accountId,
        ids,
      ])
    : [];
  const votes = ids.length
    ? await rows<{ post_id: string; contact_id: string; choice: number }>(db, 'SELECT post_id, contact_id, choice FROM membership_votes WHERE sub_account_id = $1 AND account_id = $2 AND post_id = ANY ($3::uuid[])', [
        place.subAccountId,
        place.accountId,
        ids,
      ])
    : [];
  return posts.map((p) => ({
    id: p.id,
    kind: p.kind,
    communityId: p.community_id,
    channelId: p.channel_id,
    lessonId: p.lesson_id,
    parentId: p.parent_id,
    author: { kind: p.author_kind, id: p.author_id, name: names.get(shownKey({ kind: p.author_kind, id: p.author_id })) ?? null, badges: badgesOf(p) },
    body: p.body,
    poll:
      p.poll === null
        ? null
        : {
            question: p.poll.question,
            choices: p.poll.choices.map((text, i) => ({ text, votes: votes.filter((v) => v.post_id === p.id && v.choice === i).length })),
            myVote: votes.find((v) => v.post_id === p.id && v.contact_id === viewer)?.choice ?? null,
          },
    attachments: p.attachments as z.output<typeof Attachment>[],
    mentions: p.mentions as z.output<typeof Mention>[],
    mature: p.mature,
    pinned: p.pinned,
    commentsClosed: p.comments_closed,
    status: p.status,
    heldReason: p.held_reason,
    reactions: Object.fromEntries(reactions.filter((r) => r.post_id === p.id).map((r) => [r.emoji, Number(r.n)])),
    createdAt: p.created_at.toISOString(),
    updatedAt: p.updated_at.toISOString(),
  }));
}

export async function postOut(db: ClientBase, place: Place, post: PostRow, viewer: string | null, at: number) {
  const [out] = await postsOut(db, place, [post], viewer, at);
  if (!out) throw new Error('a post read back empty');
  return out;
}

function lineId(a: string, b: string): string {
  const hex = createHash('md5').update(`${a}:${b}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function authorOf(context: ToolContext): { kind: 'member' | 'user'; id: string } {
  if (context.tenant.principal.kind === 'member') return { kind: 'member', id: context.tenant.principal.id };
  const user = actingUser(context.tenant);
  if (user === null) throw forbidden('A post needs an author: a Member, or a User or an assistant acting for one.');
  return { kind: 'user', id: user };
}

async function reachChannel(context: ToolContext, db: ClientBase, place: Place, channelId: string, lock = false) {
  const channel = await getObject<Partial<ChannelData>>(db, place, 'channel', channelId);
  const community = await getObject<Partial<CommunityData>>(db, place, 'community', channel.parent_id ?? '');
  if (context.tenant.principal.kind !== 'member') return { channel, community, contactId: null, row: null };
  await memberPart(db, place, 'communities');
  const contactId = await memberHere(context, db, place);
  const opened = await openedFor(db, place, contactId, context.now());
  const row = await groupMember(db, place, community.id, contactId, lock);
  if (!inGroup(row, opened, community.id) || !channelOpenTo(channel, contactId, opened)) throw notFound();
  return { channel, community, contactId, row };
}

const ANNOUNCEMENT_PURPOSE = 'informational:portal-announcements';

async function emailPost(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  post: { community: ObjectRow<Partial<CommunityData>>; channel: ObjectRow<Partial<ChannelData>>; body: string; postId: string },
): Promise<string> {
  const ids = (await membersIn(db, place, post.community.id, context.now())).filter((m) => channelOpenTo(post.channel, m.contactId, m.opened)).map((m) => m.contactId);
  if (ids.length === 0) throw invalid('email', `No Member sees "${post.channel.name}" yet, so there is no one to email; post it without email.`);
  const portal = await portalOfPlace(db, place);
  const base = portal.published ? ((await portalUrl(context, portal)) ?? '').replace(/\/$/, '') : '';
  const first = post.body.split('\n').find((l) => l.trim() !== '')?.trim() ?? '';
  const subject = `${post.community.name}: ${first.length > 80 ? `${first.slice(0, 77)}...` : first || post.channel.name}`;
  const body = `${post.body}${base ? `\n\nRead it and reply in ${post.community.name}:\n${base}` : ''}`;
  const job = await context.tools.call('records.bulk.start', {
    kind: 'contact',
    selection: { ids },
    action: { type: 'send', channel: 'email', subject, body, purpose: ANNOUNCEMENT_PURPOSE },
    source: { module: MEMBERSHIPS, id: post.postId },
  });
  if (!job.ok) throw new ToolError(job.error);
  return (job.data as { id: string }).id;
}

async function reachPost(context: ToolContext, db: ClientBase, place: Place, postId: string, lock = false) {
  const post = await postRow(db, place, postId, lock);
  if (!post || post.kind !== 'post' || post.channel_id === null) throw notFound();
  const reached = await reachChannel(context, db, place, post.channel_id);
  if (reached.contactId !== null) {
    const blocked = await blockedBy(db, place, reached.contactId);
    if (!memberSees(post, reached.contactId, blocked, true)) throw notFound();
  }
  return { post, ...reached };
}

async function reachWritten(context: ToolContext, db: ClientBase, place: Place, contactId: string, p: PostRow): Promise<void> {
  if (p.lesson_id !== null) {
    await memberPart(db, place, 'courses');
    await openLesson(context, db, place, contactId, p.lesson_id);
    return;
  }
  await reachPost(context, db, place, p.kind === 'comment' && p.parent_id !== null ? p.parent_id : p.id);
}

async function termsAccepted(context: ToolContext, db: ClientBase, place: Place, community: ObjectRow<Partial<CommunityData>>, contactId: string, accept: boolean): Promise<void> {
  const terms = communityData(community).terms;
  if (terms.trim() === '') return;
  const before = await groupMember(db, place, community.id, contactId, true);
  if (before?.terms_accepted_at) return;
  if (!accept) throw invalid('acceptTerms', `Accept the group's terms before your first post (acceptTerms: true). The terms: ${terms}`);
  const after = await putGroupMember(db, place, context.now(), community.id, contactId, {
    status: before?.status ?? 'offer',
    answers: before?.answers ?? [],
    termsAcceptedAt: new Date(context.now()),
    joinedAt: before?.joined_at ?? new Date(context.now()),
    leftAt: before?.left_at ?? null,
    welcomedAt: before?.welcomed_at ?? null,
  });
  logGroupMember(context, before, after);
}

export function postTools(): AnyTool[] {
  const create = recordTool({
    name: 'memberships.posts.create',
    title: 'Post in a group',
    description:
      "Posts in a channel: text, a poll, images, GIFs or voice notes, mentions, marked mature or not. A Member accepts the group's terms with their first post (acceptTerms) and only hosts post in an announcement channel; the group's filter checks a Member's post first and holds it, with a plain reason, if a rule matches. Staff post as themselves; an assistant posts for the User it acts for. Staff may also email the post to the Members who see the channel (email: true), a bulk send in its own informational category (portal announcements) that needs send in conversations; an assistant's post and emails to more than 20 wait for a person's approval, which names the Members, and then go to exactly those.",
    input: z.object({
      channelId: Id,
      body: z.string().max(20_000),
      poll: Poll.optional(),
      attachments: z.array(Attachment).max(10).optional(),
      mentions: z.array(Mention).max(50).optional(),
      mature: z.boolean().optional(),
      acceptTerms: z.boolean().optional(),
      email: z.boolean().optional(),
    }),
    output: PostOut.extend({ emailJobId: Id.nullable().describe("The bulk send emailing the post (records.bulk.get follows it), or null when it was not emailed.") }),
    tables: ['membership_posts', 'membership_group_members', 'membership_points', 'bulk_jobs', 'bulk_job_items'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'create' },
    principals: [...PRINCIPALS, 'member'],
    includes: ['records.bulk.start', ...PORTAL_URL_CALLS],
    copy: MEMBER_DATA,
    examples: [{ channelId: EXAMPLE_ID, body: 'Hello everyone' }, { channelId: EXAMPLE_ID, body: 'Which day?', poll: { question: 'Which day?', choices: ['Mon', 'Wed', 'Fri'] } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const author = authorOf(context);
      const { channel, community, contactId, row } = await reachChannel(context, db, place, input.channelId, true);
      const body = input.body.trim();
      if (body === '' && input.poll === undefined && (input.attachments ?? []).length === 0) throw invalid('body', 'The post needs text, a poll or an attachment.');
      const c = communityData(community);
      if (author.kind === 'member' && contactId !== null) {
        if (channelData(channel).kind === 'announcement' && !hosts(c, null)) throw forbidden(`Only hosts post in "${channel.name}"; you can still comment on their posts and react.`);
        await termsAccepted(context, db, place, community, contactId, input.acceptTerms === true);
      }
      const held = author.kind === 'member' ? heldBy(c.rules, `${body} ${input.poll?.question ?? ''} ${(input.poll?.choices ?? []).join(' ')}`, row?.joined_at ?? null, context.now()) : null;
      const post = await insertPost(db, place, context.now(), {
        communityId: community.id,
        channelId: channel.id,
        lessonId: null,
        parentId: null,
        kind: 'post',
        authorKind: author.kind,
        authorId: author.id,
        body,
        poll: input.poll === undefined ? null : { question: input.poll.question, choices: input.poll.choices },
        attachments: input.attachments ?? [],
        mentions: input.mentions ?? [],
        mature: input.mature ?? false,
        status: held ? 'held' : 'visible',
        heldReason: held?.reason ?? null,
      });
      logPost(context, null, post);
      if (!held) {
        context.activity.event({ type: POST_CREATED, schemaVersion: 1, recordKind: 'contact', ...(author.kind === 'member' ? { recordId: author.id } : {}), data: { postId: post.id, communityId: community.id, channelId: channel.id, author } });
        if (author.kind === 'member') await award(context, db, place, author.id, 'post', post.id, { communityId: community.id });
      }
      let emailJobId: string | null = null;
      if (input.email === true) {
        if (author.kind === 'member') throw forbidden('Only hosts email a post to the group.');
        emailJobId = await emailPost(context, db, place, { community, channel, body, postId: post.id });
      }
      return { ...(await postOut(db, place, post, contactId, context.now())), emailJobId };
    },
  });

  const update = recordTool({
    name: 'memberships.posts.update',
    title: 'Change a post',
    description:
      "Changes a post or comment: its author edits its text (a held post is checked again, and appears once it passes) or its mature mark; staff pin it and close or open its comments. Undo puts it back as it was.",
    input: z.object({ id: Id, body: z.string().max(20_000).optional(), mature: z.boolean().optional(), pinned: z.boolean().optional(), commentsClosed: z.boolean().optional() }),
    output: PostOut,
    tables: ['membership_posts'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    principals: [...PRINCIPALS, 'member'],
    copy: MEMBER_DATA,
    examples: [{ id: EXAMPLE_ID, pinned: true }, { id: EXAMPLE_ID, commentsClosed: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await postRow(db, place, input.id, true);
      if (!before) throw notFound();
      const member = context.tenant.principal.kind === 'member';
      if (member) {
        const contactId = await memberHere(context, db, place);
        if (!(before.author_kind === 'member' && before.author_id === contactId)) throw notFound();
        await reachWritten(context, db, place, contactId, before);
        if (input.pinned !== undefined || input.commentsClosed !== undefined) throw forbidden('Only staff pin posts and close comments.');
      } else {
        const author = authorOf(context);
        if ((input.body !== undefined || input.mature !== undefined) && !(before.author_kind === 'user' && before.author_id === author.id)) throw forbidden('Only its author edits a post; staff can hide it instead.');
      }
      const patch: PostPatch = {};
      if (input.body !== undefined) {
        patch.body = input.body.trim();
        if (before.author_kind === 'member' && (before.status === 'held' || before.status === 'visible') && before.community_id !== null) {
          const community = await getObject<Partial<CommunityData>>(db, place, 'community', before.community_id);
          const row = await groupMember(db, place, community.id, before.author_id);
          const held = heldBy(communityData(community).rules, patch.body, row?.joined_at ?? null, context.now());
          patch.status = held ? 'held' : 'visible';
          patch.heldReason = held?.reason ?? null;
        }
      }
      if (input.mature !== undefined) patch.mature = input.mature;
      if (input.pinned !== undefined) patch.pinned = input.pinned;
      if (input.commentsClosed !== undefined) patch.commentsClosed = input.commentsClosed;
      const same =
        (patch.body === undefined || patch.body === before.body) &&
        (patch.mature === undefined || patch.mature === before.mature) &&
        (patch.pinned === undefined || patch.pinned === before.pinned) &&
        (patch.commentsClosed === undefined || patch.commentsClosed === before.comments_closed) &&
        (patch.status === undefined || patch.status === before.status);
      const viewer = member ? context.tenant.principal.id : null;
      if (same) return kept(context, await postOut(db, place, before, viewer, context.now()));
      const after = await updatePost(db, place, before, context.now(), patch);
      logPost(context, before, after);
      return await postOut(db, place, after, viewer, context.now());
    },
  });

  const comment = recordTool({
    name: 'memberships.comments.create',
    title: 'Comment on a post or a lesson',
    description:
      "Comments on a post in a group (where the post's comments are open, and the writer may see it; an announcement's too), or on a lesson where the course has comments on (a Member while the lesson is open to them; staff reply from the main app). A Member's comment passes the group's filter first.",
    input: z.object({ postId: Id.optional(), lessonId: Id.optional(), parentId: Id.optional(), body: z.string().max(20_000), acceptTerms: z.boolean().optional() }),
    output: PostOut,
    tables: ['membership_posts', 'membership_points'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'create' },
    principals: [...PRINCIPALS, 'member'],
    copy: MEMBER_DATA,
    examples: [{ postId: EXAMPLE_ID, body: 'Great idea' }, { lessonId: EXAMPLE_ID, body: 'Thanks!' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const author = authorOf(context);
      const body = input.body.trim();
      if (body === '') throw invalid('body', 'The comment needs text.');
      const viewer = author.kind === 'member' ? author.id : null;
      if (input.lessonId !== undefined) {
        let courseOk: boolean;
        if (author.kind === 'member') {
          await memberPart(db, place, 'courses');
          const contactId = await memberHere(context, db, place);
          const { course } = await openLesson(context, db, place, contactId, input.lessonId);
          courseOk = courseData(course).comments;
        } else {
          const lesson = await getObject(db, place, 'lesson', input.lessonId);
          const module = await findObject(db, place, 'module', lesson.parent_id ?? '');
          const course = module ? await findObject(db, place, 'course', module.parent_id ?? '') : null;
          if (!course) throw notFound();
          courseOk = courseData(course).comments;
        }
        if (!courseOk) throw forbidden('Comments are off on this course.');
        let parentId: string | null = null;
        if (input.parentId !== undefined) {
          const parent = await postRow(db, place, input.parentId);
          if (!parent || parent.lesson_id !== input.lessonId) throw notFound();
          parentId = parent.id;
        }
        const made = await insertPost(db, place, context.now(), {
          communityId: null,
          channelId: null,
          lessonId: input.lessonId,
          parentId,
          kind: 'comment',
          authorKind: author.kind,
          authorId: author.id,
          body,
          poll: null,
          attachments: [],
          mentions: [],
          mature: false,
          status: 'visible',
          heldReason: null,
        });
        logPost(context, null, made);
        context.activity.event({ type: COMMENT_CREATED, schemaVersion: 1, recordKind: POST_LINE, recordId: made.id, data: { commentId: made.id, lessonId: input.lessonId, parentId, author } });
        return await postOut(db, place, made, viewer, context.now());
      }
      if (input.postId === undefined) throw invalid('postId', 'Name the post or the lesson to comment on.');
      const { post, community, contactId, row } = await reachPost(context, db, place, input.postId);
      if (post.comments_closed) throw forbidden('Comments are closed on this post.');
      if (author.kind === 'member' && contactId !== null) await termsAccepted(context, db, place, community, contactId, input.acceptTerms === true);
      const held = author.kind === 'member' ? heldBy(communityData(community).rules, body, row?.joined_at ?? null, context.now()) : null;
      const made = await insertPost(db, place, context.now(), {
        communityId: community.id,
        channelId: post.channel_id,
        lessonId: null,
        parentId: post.id,
        kind: 'comment',
        authorKind: author.kind,
        authorId: author.id,
        body,
        poll: null,
        attachments: [],
        mentions: [],
        mature: false,
        status: held ? 'held' : 'visible',
        heldReason: held?.reason ?? null,
      });
      logPost(context, null, made);
      if (!held) {
        context.activity.event({ type: COMMENT_CREATED, schemaVersion: 1, recordKind: POST_LINE, recordId: made.id, data: { commentId: made.id, postId: post.id, communityId: community.id, author } });
        if (author.kind === 'member') await award(context, db, place, author.id, 'comment', made.id, { communityId: community.id });
      }
      return await postOut(db, place, made, viewer, context.now());
    },
  });

  const react = recordTool({
    name: 'memberships.reactions.set',
    title: 'React to a post',
    description: "Sets the caller's reaction to a post or comment (one each), or takes it away (emoji null). A reaction earns its post's author points under the group's rules; reacting to your own post earns nothing.",
    input: z.object({ postId: Id, emoji: z.string().min(1).max(32).nullable() }),
    output: z.object({ postId: Id, emoji: z.string().nullable(), reactions: z.record(z.string(), z.number().int()) }),
    tables: ['membership_reactions', 'membership_points'],
    actionClass: 'compensatable',
    undo: { none: 'Set the reaction again, or take it away.' },
    permission: { module: MEMBERSHIPS, action: 'create' },
    principals: [...PRINCIPALS, 'member'],
    copy: MEMBER_DATA,
    examples: [{ postId: EXAMPLE_ID, emoji: '👍' }, { postId: EXAMPLE_ID, emoji: null }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const author = authorOf(context);
      const target = await postRow(db, place, input.postId);
      if (!target) throw notFound();
      if (context.tenant.principal.kind === 'member') await reachWritten(context, db, place, await memberHere(context, db, place), target);
      else if (target.lesson_id === null) await reachPost(context, db, place, target.kind === 'comment' && target.parent_id !== null ? target.parent_id : target.id);
      const was = await rows<{ emoji: string }>(db, 'SELECT emoji FROM membership_reactions WHERE sub_account_id = $1 AND account_id = $2 AND post_id = $3 AND by_id = $4', [place.subAccountId, place.accountId, target.id, author.id]);
      const before = was[0]?.emoji ?? null;
      const counts = async () =>
        Object.fromEntries(
          (await rows<{ emoji: string; n: string }>(db, 'SELECT emoji, count(*)::text AS n FROM membership_reactions WHERE sub_account_id = $1 AND account_id = $2 AND post_id = $3 GROUP BY emoji', [place.subAccountId, place.accountId, target.id])).map((r) => [
            r.emoji,
            Number(r.n),
          ]),
        );
      if (before === input.emoji) return kept(context, { postId: target.id, emoji: before, reactions: await counts() });
      if (input.emoji === null) {
        await db.query('DELETE FROM membership_reactions WHERE sub_account_id = $1 AND account_id = $2 AND post_id = $3 AND by_id = $4', [place.subAccountId, place.accountId, target.id, author.id]);
      } else {
        await db.query(
          `INSERT INTO membership_reactions (sub_account_id, account_id, post_id, by_id, emoji, created_at) VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (sub_account_id, account_id, post_id, by_id) DO UPDATE SET emoji = EXCLUDED.emoji`,
          [place.subAccountId, place.accountId, target.id, author.id, input.emoji, new Date(context.now())],
        );
      }
      context.activity.change({ recordKind: 'membership-reaction', recordId: lineId(target.id, author.id), before: before === null ? null : { emoji: before }, after: input.emoji === null ? null : { emoji: input.emoji }, versionBefore: before === null ? null : 1, versionAfter: 1 });
      context.activity.event({ type: 'memberships.reaction.set', schemaVersion: 1, data: { postId: target.id, by: author, emoji: input.emoji } });
      const own = target.author_kind === author.kind && target.author_id === author.id;
      if (input.emoji !== null && before === null && !own && target.author_kind === 'member') {
        await award(context, db, place, target.author_id, 'reaction-received', `${target.id}:${author.id}`, { communityId: target.community_id });
      }
      return { postId: target.id, emoji: input.emoji, reactions: await counts() };
    },
  });

  const vote = recordTool({
    name: 'memberships.posts.vote',
    title: 'Vote in a poll',
    description: "A Member votes once in a post's poll; voting again changes their choice.",
    input: z.object({ postId: Id, choice: z.number().int().min(0).max(9) }),
    output: PostOut,
    tables: ['membership_votes'],
    actionClass: 'compensatable',
    undo: { none: 'Vote again to change the choice.' },
    permission: { module: MEMBERSHIPS, action: 'create' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    examples: [{ postId: EXAMPLE_ID, choice: 0 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { post, contactId } = await reachPost(context, db, place, input.postId);
      if (post.poll === null || contactId === null) throw notFound();
      if (input.choice >= post.poll.choices.length) throw invalid('choice', `The poll has ${post.poll.choices.length} choices.`);
      const was = await rows<{ choice: number }>(db, 'SELECT choice FROM membership_votes WHERE sub_account_id = $1 AND account_id = $2 AND post_id = $3 AND contact_id = $4', [place.subAccountId, place.accountId, post.id, contactId]);
      if (was[0]?.choice === input.choice) return kept(context, await postOut(db, place, post, contactId, context.now()));
      await db.query(
        `INSERT INTO membership_votes (sub_account_id, account_id, post_id, contact_id, choice, created_at) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (sub_account_id, account_id, post_id, contact_id) DO UPDATE SET choice = EXCLUDED.choice`,
        [place.subAccountId, place.accountId, post.id, contactId, input.choice, new Date(context.now())],
      );
      context.activity.change({ recordKind: 'membership-vote', recordId: lineId(post.id, contactId), before: was[0] ? { choice: was[0].choice } : null, after: { choice: input.choice }, versionBefore: was[0] ? 1 : null, versionAfter: 1 });
      context.activity.event({ type: 'memberships.poll.voted', schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { postId: post.id } });
      return await postOut(db, place, post, contactId, context.now());
    },
  });

  const list = recordTool({
    name: 'memberships.posts.list',
    title: "List a channel's posts",
    description:
      "A channel's posts, pinned first then newest, each with its comments: for a Member only a channel open to them, without held or hidden posts but their own, posts by Members they blocked, or mature posts until they turned those on; staff see everything. A lesson's comments with lessonId.",
    input: z.object({ channelId: Id.optional(), lessonId: Id.optional(), limit: z.coerce.number().int().min(1).max(100).optional() }),
    output: z.object({ posts: z.array(PostOut.extend({ comments: z.array(PostOut) })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: [...PRINCIPALS, 'member'],
    copy: MEMBER_DATA,
    examples: [{ channelId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const limit = input.limit ?? 50;
      let posts: PostRow[];
      let viewer: string | null = null;
      if (input.lessonId !== undefined) {
        if (context.tenant.principal.kind === 'member') {
          await memberPart(db, place, 'courses');
          viewer = await memberHere(context, db, place);
          await openLesson(context, db, place, viewer, input.lessonId);
        } else await getObject(db, place, 'lesson', input.lessonId);
        posts = await rows<PostRow>(db, `SELECT ${POST_COLUMNS} FROM membership_posts p WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.lesson_id = $3 AND p.parent_id IS NULL AND p.deleted_at IS NULL ORDER BY p.created_at DESC LIMIT ${limit}`, [
          place.subAccountId,
          place.accountId,
          input.lessonId,
        ]);
      } else {
        if (input.channelId === undefined) throw invalid('channelId', 'Name the channel or the lesson.');
        const { channel, contactId } = await reachChannel(context, db, place, input.channelId);
        viewer = contactId;
        posts = await rows<PostRow>(
          db,
          `SELECT ${POST_COLUMNS} FROM membership_posts p WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.channel_id = $3 AND p.kind = 'post' AND p.deleted_at IS NULL ORDER BY p.pinned DESC, p.created_at DESC LIMIT ${limit}`,
          [place.subAccountId, place.accountId, channel.id],
        );
      }
      let keep: (p: PostRow) => boolean = () => true;
      if (viewer !== null) {
        const blocked = await blockedBy(db, place, viewer);
        const showMature = (await memberRow(db, place, viewer))?.profile['showMature'] === true;
        const who = viewer;
        keep = (p) => memberSees(p, who, blocked, showMature);
      }
      posts = posts.filter(keep);
      const comments = (await commentsOf(db, place, posts.map((p) => p.id))).filter(keep);
      const outPosts = await postsOut(db, place, posts, viewer, context.now());
      const outComments = await postsOut(db, place, comments, viewer, context.now());
      return { posts: outPosts.map((p) => ({ ...p, comments: outComments.filter((c) => c.parentId === p.id) })) };
    },
  });

  const search = recordTool({
    name: 'memberships.posts.search',
    title: 'Search posts',
    description: "Finds posts and comments by their words: for a Member only in channels they may see, never held or hidden ones but their own or ones by Members they blocked; staff search every group.",
    input: z.object({ query: z.string().min(1).max(200), communityId: Id.optional() }),
    output: z.object({ results: z.array(PostOut) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: [...PRINCIPALS, 'member'],
    copy: MEMBER_DATA,
    examples: [{ query: 'stretching' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const words = input.query
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((w) => w.length > 0)
        .slice(0, 10);
      if (words.length === 0) return { results: [] };
      const tsquery = words.map((w) => `${w.replace(/'/g, "''")}:*`).join(' & ');
      const values: unknown[] = [place.subAccountId, place.accountId, tsquery];
      let where = '';
      if (input.communityId !== undefined) {
        values.push(input.communityId);
        where = `AND p.community_id = $${values.length}`;
      }
      const found = await rows<PostRow>(
        db,
        `SELECT ${POST_COLUMNS} FROM membership_posts p
           JOIN membership_objects ch ON ch.sub_account_id = p.sub_account_id AND ch.account_id = p.account_id AND ch.id = p.channel_id AND ch.deleted_at IS NULL
          WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.deleted_at IS NULL AND p.search @@ to_tsquery('simple', $3) ${where}
          ORDER BY p.created_at DESC LIMIT 200`,
        values,
      );
      if (context.tenant.principal.kind !== 'member') return { results: await postsOut(db, place, found.slice(0, 50), null, context.now()) };
      await memberPart(db, place, 'communities');
      const contactId = await memberHere(context, db, place);
      const opened = await openedFor(db, place, contactId, context.now());
      const blocked = await blockedBy(db, place, contactId);
      const showMature = (await memberRow(db, place, contactId))?.profile['showMature'] === true;
      const channels = new Map<string, boolean>();
      const visible: PostRow[] = [];
      for (const p of found) {
        if (p.channel_id === null || p.community_id === null) continue;
        if (!channels.has(p.channel_id)) {
          const channel = await findObject<Partial<ChannelData>>(db, place, 'channel', p.channel_id);
          const row = await groupMember(db, place, p.community_id, contactId);
          channels.set(p.channel_id, channel !== null && inGroup(row, opened, p.community_id) && channelOpenTo(channel, contactId, opened));
        }
        if (channels.get(p.channel_id) === true && memberSees(p, contactId, blocked, showMature)) visible.push(p);
      }
      return { results: await postsOut(db, place, visible.slice(0, 50), contactId, context.now()) };
    },
  });

  const replied = recordTool({
    name: 'memberships.comments.tell',
    title: "Tell a Member staff replied to their lesson comment",
    description:
      "The platform's own job: once staff reply from the main app to a Member's comment on a lesson, sends that Member one email with the reply and a link to their portal, in its own informational category (portal replies) they can turn off; once per reply. A reply that is gone, hidden or a Member's own, or a Member who left or has no email, gets none.",
    input: EventJobInput,
    output: z.object({ sent: z.boolean(), skipped: z.string().nullable() }),
    tables: ['messages'],
    actionClass: 'irreversible',
    undo: { none: 'A message sent cannot be taken back.' },
    principals: ['system'],
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: MEMBER_DATA,
    onEvents: [COMMENT_CREATED],
    platformCalls: ['conversations.send', ...PORTAL_URL_CALLS],
    examples: [{ eventId: EXAMPLE_ID, type: COMMENT_CREATED, recordKind: POST_LINE, recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const nothing = (skipped: string) => kept(context, { sent: false, skipped });
      if (input.recordKind !== POST_LINE || input.recordId === null) return nothing('The event names no comment.');
      const posted = await postRow(db, place, input.recordId);
      if (!posted || posted.lesson_id === null || posted.parent_id === null || posted.author_kind === 'member') return nothing('Not a staff reply to a lesson comment.');
      if (posted.status !== 'visible') return nothing('The reply is not shown.');
      const parent = await postRow(db, place, posted.parent_id);
      if (!parent || parent.author_kind !== 'member') return nothing("The comment is not a Member's.");
      const contactId = parent.author_id;
      await holdRecords(db, place, [contactId]);
      const reply = await postRow(db, place, posted.id);
      if (!reply || reply.status !== 'visible') return nothing('The reply is not shown.');
      if (!(await postRow(db, place, parent.id))) return nothing("The comment is not a Member's.");
      if (!isMember(await memberRow(db, place, contactId))) return nothing('The Member left the portal.');
      const portal = await portalOfPlace(db, place);
      if (!portal.settings.enabled || !portal.published) return nothing('The portal is off.');
      const reach = (await standardValues(db, place, 'contact', [contactId], ['email'])).get(contactId) ?? {};
      if (typeof reach['email'] !== 'string' || reach['email'] === '') return nothing('The Member has no email.');
      const lesson = await findObject(db, place, 'lesson', posted.lesson_id);
      const name = await businessName(context, portal);
      const first = (await memberName(db, place, contactId))?.split(' ')[0] ?? '';
      const base = ((await portalUrl(context, portal)) ?? '').replace(/\/$/, '');
      const quoted = reply.body.length > 1_000 ? `${reply.body.slice(0, 1_000)}...` : reply.body;
      const on = lesson ? ` on "${lesson.name}"` : '';
      const body = `${first ? `Hi ${first},\n\n` : ''}${name} replied to your comment${on}:\n\n${quoted}\n\nOpen your portal to see it:\n\n${base}`;
      const result = await context.tools.call(
        'conversations.send',
        { contactId, channel: 'email', subject: `${name} replied to your comment`, body, purpose: REPLIES_PURPOSE, system: {} },
        { key: `comment-reply-${reply.id}` },
      );
      if (!result.ok) return { sent: false, skipped: result.error.message };
      return { sent: true, skipped: null };
    },
  });

  return [create, update, comment, react, vote, list, search, replied];
}

