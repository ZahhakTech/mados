// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { closeDuty, openDuty } from '@mados/engine';
import { operatorOnDuty } from '@mados/shared';
import { EXAMPLE_ID, PRINCIPALS, dbOf, forbidden, invalid, kept, notFound, one, placeOf, recordTool, rows } from '@mados/record-core';
import { fixPage, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { heldMemberHere } from '../access.ts';
import { liveMember } from '../members.ts';
import { Rule, communityData, groupMember, heldBy, logGroupMember, putGroupMember, type CommunityData } from '../community.ts';
import { POST_COLUMNS, logPost, postRow, updatePost, type PostRow } from '../posts.ts';
import { CONFIG_COPY, MEMBERSHIPS, MEMBER_DATA, getObject, logObject, patchHolds, updateObject } from '../store.ts';
import { Id, Instant, MEMBER, heldContacts, requireContacts } from './common.ts';
import { memberPart } from './portal.ts';

export const OPERATOR_AFTER_MS = 24 * 3_600_000;

const HIDE_TOOL = 'memberships.posts.hide';

const ReportOut = z.object({
  id: Id,
  communityId: Id.nullable(),
  target: z.object({ kind: z.enum(['post', 'member', 'dm']), id: Id }),
  reason: z.string(),
  note: z.string().nullable(),
  status: z.enum(['open', 'dismissed', 'actioned']),
  createdAt: Instant,
  context: z.array(z.object({ id: Id, from: Id, body: z.string(), at: Instant })),
  post: z.object({ id: Id, body: z.string(), authorId: Id, status: z.string() }).nullable(),
});

interface ReportRow {
  id: string;
  reporter_id: string;
  community_id: string | null;
  target_kind: 'post' | 'member' | 'dm';
  target_id: string;
  reason: string;
  note: string | null;
  status: 'open' | 'dismissed' | 'actioned';
  created_at: Date;
}


const reviewKey = (postId: string) => `memberships.review:${postId}`;

export function moderationTools(): AnyTool[] {
  const rulesUpdate = recordTool({
    name: 'memberships.moderation.rules.update',
    title: "Set a group's moderation rules",
    description: "Sets a group's moderation rules, each on or off: words it holds posts for, and links from Members who joined within some days. Try a rule in memberships.moderation.rules.test before turning it on.",
    input: z.object({ communityId: Id, rules: z.array(Rule).max(50) }),
    output: z.object({ communityId: Id, rules: z.array(Rule) }),
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: CONFIG_COPY,
    examples: [{ communityId: EXAMPLE_ID, rules: [{ id: 'links', kind: 'links-from-new-members', days: 7, on: false }] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await getObject<Partial<CommunityData>>(db, place, 'community', input.communityId, { lock: true });
      const ids = input.rules.map((r) => r.id);
      if (new Set(ids).size !== ids.length) throw invalid('rules', 'Each rule needs its own id.');
      const patch = { data: { ...communityData(before), rules: input.rules } };
      if (patchHolds(before, patch)) return kept(context, { communityId: before.id, rules: communityData(before).rules });
      const after = await updateObject(db, place, before, context.now(), patch);
      logObject(context, before, after);
      return { communityId: after.id, rules: input.rules };
    },
  });

  const rulesTest = recordTool({
    name: 'memberships.moderation.rules.test',
    title: "Try a group's moderation rules",
    description: "The 'try your rules' box: whether a post with this text, from a Member who joined some days ago, would be held, and by which rule, whether or not the rule is on yet.",
    input: z.object({ communityId: Id, text: z.string().max(20_000), joinedDaysAgo: z.number().int().min(0).max(10_000).optional() }),
    output: z.object({ held: z.boolean(), rule: z.string().nullable(), reason: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: CONFIG_COPY,
    examples: [{ communityId: EXAMPLE_ID, text: 'see my site at example.com' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const community = await getObject<Partial<CommunityData>>(db, place, 'community', input.communityId);
      const joined = new Date(context.now() - (input.joinedDaysAgo ?? 0) * 86_400_000);
      const hit = heldBy(communityData(community).rules, input.text, joined, context.now(), false);
      return { held: hit !== null, rule: hit?.rule ?? null, reason: hit?.reason ?? null };
    },
  });

  const reportCreate = recordTool({
    name: 'memberships.reports.create',
    title: 'Report a post, a Member or a message',
    description: "A Member reports a post or comment, a Member or a direct message they received, with a reason. It reaches the group's moderators at once; one still open after 24 hours reaches our Operators too. A Member reports the same thing once.",
    input: z.object({
      postId: Id.optional(),
      contactId: Id.optional(),
      dmId: Id.optional(),
      reason: z.enum(['harassment', 'spam', 'hate', 'violence', 'sexual', 'self-harm', 'other']),
      note: z.string().max(2000).optional(),
    }),
    output: z.object({ id: Id, received: z.literal(true) }),
    tables: ['membership_reports', 'operator_duties'],
    actionClass: 'irreversible',
    undo: { none: 'A report stays once made; staff dismiss it.' },
    permission: { module: MEMBERSHIPS, action: 'create' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    examples: [{ postId: EXAMPLE_ID, reason: 'harassment' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await memberPart(db, place, 'communities');
      const contactId = await heldMemberHere(context, db, place, input.contactId === undefined ? [] : [input.contactId]);
      const targets = [input.postId, input.contactId, input.dmId].filter((t) => t !== undefined);
      if (targets.length !== 1) throw invalid('postId', 'Report one thing: a post, a Member or a message.');
      let target: { kind: 'post' | 'member' | 'dm'; id: string; communityId: string | null };
      if (input.postId !== undefined) {
        const post = await postRow(db, place, input.postId);
        if (!post) throw notFound();
        target = { kind: 'post', id: post.id, communityId: post.community_id };
      } else if (input.dmId !== undefined) {
        const dm = await one<{ id: string; to_contact_id: string; community_id: string | null }>(db, 'SELECT id, to_contact_id, community_id FROM membership_dms WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
          place.subAccountId,
          place.accountId,
          input.dmId,
        ]);
        if (!dm || dm.to_contact_id !== contactId) throw notFound();
        target = { kind: 'dm', id: dm.id, communityId: dm.community_id };
      } else {
        const [other] = await requireContacts(context, db, place, [input.contactId ?? '']);
        await liveMember(db, place, other ?? '');
        target = { kind: 'member', id: other ?? '', communityId: null };
      }
      const already = await one<{ id: string }>(db, 'SELECT id FROM membership_reports WHERE sub_account_id = $1 AND account_id = $2 AND reporter_id = $3 AND target_kind = $4 AND target_id = $5', [
        place.subAccountId,
        place.accountId,
        contactId,
        target.kind,
        target.id,
      ]);
      if (already) throw invalid(input.postId !== undefined ? 'postId' : input.dmId !== undefined ? 'dmId' : 'contactId', 'You already reported this; the moderators have it. No second report is made.');
      const id = uuidv7();
      await db.query(
        `INSERT INTO membership_reports (sub_account_id, account_id, id, reporter_id, community_id, target_kind, target_id, reason, note, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [place.subAccountId, place.accountId, id, contactId, target.communityId, target.kind, target.id, input.reason, input.note ?? null, new Date(context.now())],
      );
      const hosts = target.communityId === null ? [] : communityData(await getObject<Partial<CommunityData>>(db, place, 'community', target.communityId, { trash: true })).hostIds;
      context.activity.change({ recordKind: 'membership-report', recordId: id, before: null, after: { target: target.kind, targetId: target.id, reason: input.reason }, versionBefore: null, versionAfter: 1 });
      if (target.kind === 'post') {
        await openDuty(db, { tool: HIDE_TOOL, objectId: target.id, input: { id: target.id, neutralOnly: true }, title: 'A reported post open for 24 hours', opensAt: new Date(context.now() + OPERATOR_AFTER_MS) });
      }
      context.activity.event({
        type: 'memberships.report.created',
        schemaVersion: 1,
        data: { reportId: id, communityId: target.communityId, target: target.kind, reason: input.reason, notify: { userIds: hosts, title: 'A report needs a look', body: `A Member reported a ${target.kind} as ${input.reason}.` } },
      });
      return { id, received: true as const };
    },
  });

  const reportsList = recordTool({
    name: 'memberships.reports.list',
    title: 'List reports',
    description: "Reports for the business's moderators, open first: the reported post, or for a reported message that message and the two before it in its thread, and nothing else of Members' messages.",
    input: z.object({ status: z.enum(['open', 'dismissed', 'actioned']).optional(), communityId: Id.optional() }),
    output: z.object({ reports: z.array(ReportOut) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: MEMBER_DATA,
    examples: [{}, { status: 'open' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const values: unknown[] = [place.subAccountId, place.accountId];
      const where: string[] = [];
      if (input.status !== undefined) {
        values.push(input.status);
        where.push(`status = $${values.length}`);
      }
      if (input.communityId !== undefined) {
        values.push(input.communityId);
        where.push(`community_id = $${values.length}`);
      }
      const found = await rows<ReportRow>(
        db,
        `SELECT id, reporter_id, community_id, target_kind, target_id, reason, note, status, created_at FROM membership_reports WHERE sub_account_id = $1 AND account_id = $2 ${where.map((w) => `AND ${w}`).join(' ')}
          ORDER BY (status = 'open') DESC, created_at LIMIT 500`,
        values,
      );
      const out = [];
      for (const r of found) {
        let contextDms: { id: string; from: string; body: string; at: string }[] = [];
        let post: { id: string; body: string; authorId: string; status: string } | null = null;
        if (r.target_kind === 'dm') {
          const dm = await one<{ from_contact_id: string; to_contact_id: string; created_at: Date }>(db, 'SELECT from_contact_id, to_contact_id, created_at FROM membership_dms WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
            place.subAccountId,
            place.accountId,
            r.target_id,
          ]);
          if (dm) {
            const thread = await rows<{ id: string; from_contact_id: string; body: string; created_at: Date }>(
              db,
              `SELECT id, from_contact_id, body, created_at FROM membership_dms WHERE sub_account_id = $1 AND account_id = $2
                 AND least(from_contact_id, to_contact_id) = least($3::uuid, $4::uuid) AND greatest(from_contact_id, to_contact_id) = greatest($3::uuid, $4::uuid)
                 AND (created_at, id) <= ($5, $6::uuid) ORDER BY created_at DESC, id DESC LIMIT 3`,
              [place.subAccountId, place.accountId, dm.from_contact_id, dm.to_contact_id, dm.created_at, r.target_id],
            );
            contextDms = thread.reverse().map((m) => ({ id: m.id, from: m.from_contact_id, body: m.body, at: m.created_at.toISOString() }));
          }
        }
        if (r.target_kind === 'post') {
          const p = await one<PostRow>(db, `SELECT ${POST_COLUMNS} FROM membership_posts p WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.id = $3`, [place.subAccountId, place.accountId, r.target_id]);
          if (p) post = { id: p.id, body: p.body, authorId: p.author_id, status: p.status };
        }
        out.push({ id: r.id, communityId: r.community_id, target: { kind: r.target_kind, id: r.target_id }, reason: r.reason, note: r.note, status: r.status, createdAt: r.created_at.toISOString(), context: contextDms, post });
      }
      return { reports: out };
    },
  });

  const reportsDecide = recordTool({
    name: 'memberships.reports.decide',
    title: 'Decide on a report',
    description: 'A moderator decides a report: dismiss it, or act on it (hide the reported post, or ban the reported Member from the group). Undo reopens it.',
    input: z.object({ id: Id, action: z.enum(['dismiss', 'hide', 'ban']) }),
    output: ReportOut.pick({ id: true, status: true }),
    tables: ['membership_reports', 'membership_posts', 'membership_group_members', 'operator_duties'],
    actionClass: 'compensatable',
    undo: { none: 'Show the post again or lift the ban through their own tools.' },
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: MEMBER_DATA,
    examples: [{ id: EXAMPLE_ID, action: 'dismiss' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const report = await one<ReportRow>(db, 'SELECT id, reporter_id, community_id, target_kind, target_id, reason, note, status, created_at FROM membership_reports WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [
        place.subAccountId,
        place.accountId,
        input.id,
      ]);
      if (!report) throw notFound();
      const status: 'dismissed' | 'actioned' = input.action === 'dismiss' ? 'dismissed' : 'actioned';
      if (report.status === status) return kept(context, { id: report.id, status });
      if (input.action === 'hide') {
        if (report.target_kind !== 'post') throw invalid('action', 'Only a reported post can be hidden.');
        const before = await postRow(db, place, report.target_id, true);
        if (before && before.status !== 'hidden') {
          const after = await updatePost(db, place, before, context.now(), { status: 'hidden' });
          logPost(context, before, after);
        }
      }
      if (input.action === 'ban') {
        const post = report.target_kind === 'post' ? await postRow(db, place, report.target_id) : null;
        const who = report.target_kind === 'member' ? report.target_id : post?.author_kind === 'member' ? post.author_id : null;
        if (!who || report.community_id === null) throw invalid('action', 'Only a Member reported in a group can be banned from it; a host or staff post is hidden instead.');
        await banFromGroup(context, report.community_id, who);
      }
      await db.query('UPDATE membership_reports SET status = $4, decision = $5::jsonb, decided_at = $6, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        report.id,
        status,
        JSON.stringify({ action: input.action }),
        new Date(context.now()),
      ]);
      context.activity.change({ recordKind: 'membership-report', recordId: report.id, before: { status: report.status }, after: { status }, versionBefore: 1, versionAfter: 2 });
      if (report.target_kind === 'post') {
        const open = await one<{ n: string }>(db, "SELECT count(*)::text AS n FROM membership_reports WHERE sub_account_id = $1 AND account_id = $2 AND target_kind = 'post' AND target_id = $3 AND status = 'open'", [
          place.subAccountId,
          place.accountId,
          report.target_id,
        ]);
        if (Number(open?.n ?? 0) === 0) {
          context.activity.event({ type: 'memberships.post.reviewed', schemaVersion: 1, data: { postId: report.target_id, attentionResolved: reviewKey(report.target_id) } });
          await closeDuty(db, { tool: HIDE_TOOL, objectId: report.target_id });
        }
      }
      return { id: report.id, status };
    },
  });

  async function banFromGroup(context: ToolContext, communityId: string, contactId: string): Promise<void> {
    const db = dbOf(context);
    const place = placeOf(context.tenant);
    const before = await groupMember(db, place, communityId, contactId, true);
    if (before?.status === 'banned') return;
    const after = await putGroupMember(db, place, context.now(), communityId, contactId, {
      status: 'banned',
      answers: before?.answers ?? [],
      termsAcceptedAt: before?.terms_accepted_at ?? null,
      joinedAt: before?.joined_at ?? null,
      leftAt: new Date(context.now()),
      welcomedAt: before?.welcomed_at ?? null,
    });
    logGroupMember(context, before, after);
    const posts = await rows<PostRow>(
      db,
      `SELECT ${POST_COLUMNS} FROM membership_posts p WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.community_id = $3 AND p.author_kind = 'member' AND p.author_id = $4 AND p.status = 'visible' AND p.deleted_at IS NULL FOR UPDATE`,
      [place.subAccountId, place.accountId, communityId, contactId],
    );
    for (const p of posts) {
      const hidden = await updatePost(db, place, p, context.now(), { status: 'hidden' });
      logPost(context, p, hidden);
    }
  }

  const blocksCreate = recordTool({
    name: 'memberships.blocks.create',
    title: 'Block a Member',
    description: "A Member blocks another Member (or unblocks them: blocked false): the blocked Member's posts, comments and messages are hidden from them everywhere, and the blocked Member is not told.",
    input: z.object({ contactId: Id, blocked: z.boolean().optional() }),
    output: z.object({ contactId: Id, blocked: z.boolean() }),
    tables: ['membership_blocks'],
    actionClass: 'compensatable',
    undo: { none: 'Unblock with blocked: false.' },
    permission: { module: MEMBERSHIPS, action: 'create' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    examples: [{ contactId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const me = await heldMemberHere(context, db, place, [input.contactId]);
      const [other] = await requireContacts(context, db, place, [input.contactId]);
      if (other === undefined || other === me) throw invalid('contactId', 'You cannot block yourself.');
      await liveMember(db, place, other);
      const want = input.blocked !== false;
      const has = await one<{ blocked_id: string }>(db, 'SELECT blocked_id FROM membership_blocks WHERE sub_account_id = $1 AND account_id = $2 AND blocker_id = $3 AND blocked_id = $4', [
        place.subAccountId,
        place.accountId,
        me,
        other,
      ]);
      if (Boolean(has) === want) return kept(context, { contactId: input.contactId, blocked: want });
      if (want) await db.query('INSERT INTO membership_blocks (sub_account_id, account_id, blocker_id, blocked_id, created_at) VALUES ($1, $2, $3, $4, $5)', [place.subAccountId, place.accountId, me, other, new Date(context.now())]);
      else await db.query('DELETE FROM membership_blocks WHERE sub_account_id = $1 AND account_id = $2 AND blocker_id = $3 AND blocked_id = $4', [place.subAccountId, place.accountId, me, other]);
      context.activity.change({ recordKind: 'membership-block', recordId: other, before: { blocked: !want }, after: { blocked: want }, versionBefore: 1, versionAfter: 1 });
      return { contactId: input.contactId, blocked: want };
    },
  });

  const bansCreate = recordTool({
    name: 'memberships.bans.create',
    title: 'Ban a Member from a group',
    description: 'Bans a Member from a group: they lose access at once, their posts there are hidden, and they cannot ask to join again. Undo lifts the ban and shows their posts again.',
    input: z.object({ communityId: Id, contactId: Id }),
    output: z.object({ communityId: Id, contactId: Id, status: z.literal('banned') }),
    tables: ['membership_group_members', 'membership_posts'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: MEMBER_DATA,
    examples: [{ communityId: EXAMPLE_ID, contactId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await getObject(db, place, 'community', input.communityId);
      await heldContacts(context, db, place, [input.contactId]);
      const before = await groupMember(db, place, input.communityId, input.contactId);
      if (before?.status === 'banned') return kept(context, { communityId: input.communityId, contactId: input.contactId, status: 'banned' as const });
      await banFromGroup(context, input.communityId, input.contactId);
      return { communityId: input.communityId, contactId: input.contactId, status: 'banned' as const };
    },
  });

  const hide = recordTool({
    name: HIDE_TOOL,
    title: 'Hide a post',
    description:
      "Staff hide a post or comment (or show it again: hidden false): it disappears for Members, and undo shows it again. Members report a post instead. Our Operators may only hide a post from the neutral member apps (neutralOnly), and only once a Member's report on it has been open for 24 hours; that is logged and puts a review in the business's Needs attention.",
    input: z.object({ id: Id, hidden: z.boolean().optional(), neutralOnly: z.boolean().optional() }),
    output: z.object({ id: Id, status: z.enum(['visible', 'held', 'hidden', 'removed']), hiddenFromNeutralApps: z.boolean() }),
    tables: ['membership_posts'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    principals: [...PRINCIPALS, 'member', 'operator'],
    copy: MEMBER_DATA,
    limitedObject: (input) => input.id,
    examples: [{ id: EXAMPLE_ID }, { id: EXAMPLE_ID, hidden: false }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const kind = operatorOnDuty(context.tenant.principal) === null ? context.tenant.principal.kind : 'operator';
      if (kind === 'member') throw forbidden('Only staff hide posts; report it instead (memberships.reports.create).');
      const before = await postRow(db, place, input.id, true);
      if (!before) throw notFound();
      const out = (p: PostRow) => ({ id: p.id, status: p.status, hiddenFromNeutralApps: p.hidden_neutral_at !== null });
      if (kind === 'operator' || input.neutralOnly === true) {
        if (kind === 'operator') {
          const open = await one<{ created_at: Date }>(
            db,
            "SELECT min(created_at) AS created_at FROM membership_reports WHERE sub_account_id = $1 AND account_id = $2 AND target_kind = 'post' AND target_id = $3 AND status = 'open' HAVING count(*) > 0",
            [place.subAccountId, place.accountId, before.id],
          );
          if (!open || context.now() - open.created_at.getTime() < OPERATOR_AFTER_MS) throw forbidden("The business's moderators have the first 24 hours of a report; nothing changed.");
        }
        const want = input.hidden !== false;
        if ((before.hidden_neutral_at !== null) === want) return kept(context, out(before));
        const after = await updatePost(db, place, before, context.now(), { hiddenNeutralAt: want ? new Date(context.now()) : null });
        logPost(context, before, after);
        if (kind === 'operator' && want) {
          const hosts = before.community_id === null ? [] : communityData(await getObject<Partial<CommunityData>>(db, place, 'community', before.community_id, { trash: true })).hostIds;
          context.activity.event({
            type: 'memberships.post.hidden-neutral',
            schemaVersion: 1,
            data: {
              postId: before.id,
              attention: {
                key: reviewKey(before.id),
                kind: 'memberships-review',
                title: 'Review a reported post',
                detail: 'Our support team hid a post from the neutral member apps after its report waited 24 hours.',
                about: { kind: 'membership-post', id: before.id },
                fix: { label: 'Open the reports and decide', tool: null, input: null, url: fixPage(context.tenant.subAccountId, before.community_id === null ? 'memberships/communities' : `memberships/communities/${before.community_id}?section=moderation`) },
                deadline: null,
                right: { module: MEMBERSHIPS, action: 'edit' },
              },
              notify: { userIds: hosts, title: 'A reported post needs a review' },
            },
          });
        }
        return out(after);
      }
      const status = input.hidden === false ? 'visible' : 'hidden';
      if (before.status === status) return kept(context, out(before));
      const after = await updatePost(db, place, before, context.now(), { status });
      logPost(context, before, after);
      return out(after);
    },
  });

  return [rulesUpdate, rulesTest, reportCreate, reportsList, reportsDecide, blocksCreate, bansCreate, hide];
}

