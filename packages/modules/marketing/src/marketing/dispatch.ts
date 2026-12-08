// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DispatchPrepared, DispatchRef, DispatchSettlement, type DispatchMessage } from '@mados/engine';
import { EXAMPLE_ID, dbOf, one, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import type { AnyTool, ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { changeRow, type Row } from '../objects.ts';
import type { SocialPayload } from '../providers.ts';
import { accountRevoked } from './accounts.ts';
import { CAMPAIGN, MARKETING, SOCIAL_CHANNEL, SOCIAL_MODULE, TARGET, accountsHere, checkPost, commentTakers, contentOf, versionFor, type Networks } from './common.ts';
import { POST_VALUE_READS, filledPost } from './post-values.ts';

async function targetRow(db: ClientBase, place: Place, id: string, lock = false): Promise<Row | undefined> {
  return one<Row>(db, `SELECT * FROM campaign_targets WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 ${lock ? 'FOR UPDATE' : ''}`, [place.subAccountId, place.accountId, id]);
}

const failedKey = (campaignId: string, accountId: string) => `social-post-failed:campaign:${campaignId}:${accountId}`;

export async function rollUp(context: ToolContext, db: ClientBase, place: Place, campaignId: string, afterOut = false): Promise<void> {
  const post = await one<Row>(db, 'SELECT * FROM campaigns WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, campaignId]);
  const rolled = ['scheduled', 'publishing', 'partly-published', 'failed', ...(afterOut ? ['published'] : [])];
  if (!post || post['deleted_at'] !== null || !rolled.includes(String(post['status']))) return;
  const targets = await rows<{ status: string; published_at: Date | null }>(db, 'SELECT status, published_at FROM campaign_targets WHERE sub_account_id = $1 AND account_id = $2 AND campaign_id = $3', [
    place.subAccountId,
    place.accountId,
    campaignId,
  ]);
  const live = targets.filter((t) => t.status !== 'cancelled' && !(afterOut && t.status === 'removed'));
  const published = live.filter((t) => t.status === 'published' || t.status === 'unknown').length;
  const failed = live.filter((t) => t.status === 'failed').length;
  const open = live.length - published - failed;
  const status = open > 0 ? (published + failed > 0 ? 'publishing' : String(post['status'])) : failed === 0 ? 'published' : published === 0 ? 'failed' : 'partly-published';
  if (status === post['status']) return;
  const firstOut = live.map((t) => t.published_at).filter((d): d is Date => d !== null).sort((a, b) => a.getTime() - b.getTime())[0];
  await changeRow(context, db, place, CAMPAIGN, post, { status, ...(post['published_at'] === null && firstOut ? { published_at: firstOut.toISOString() } : {}) });
  if (status === 'published' || status === 'partly-published') context.activity.event({ type: 'marketing.social-post.published', schemaVersion: 1, data: { postId: campaignId, status } });
}

export function targetFailed(context: ToolContext, account: Row | undefined, networks: Networks, campaignId: string, reason: string, accountId = account?.id ?? '', stopped = false): void {
  const network = account ? networks.get(String(account['network'])) : undefined;
  const name = account ? String(account['name']) : 'an account';
  context.activity.event({
    type: 'marketing.social-post.failed',
    schemaVersion: 1,
    data: {
      postId: campaignId,
      accountId,
      reason,
      attention: {
        key: failedKey(campaignId, accountId),
        kind: 'social-post-failed',
        title: `A post did not go out on ${name}`,
        detail: stopped ? `${reason} Fix the post for this account, then publish it again.` : `${network?.label ?? 'The network'} refused it: ${reason} Fix the post for this account, then publish it again.`,
        about: { kind: CAMPAIGN.kind, id: campaignId },
        fix: { label: 'Publish it again', tool: 'social.posts.publish', input: { id: campaignId, accountIds: [accountId] }, url: null },
        right: { module: MARKETING, action: 'publish' },
      },
    },
  });
}

export function dispatchTools(networks: Networks): AnyTool[] {
  const prepare = recordTool({
    name: `${SOCIAL_MODULE}.dispatch.prepare`,
    title: "Prepare one account's version of a social post",
    description:
      "For the dispatcher only: right before one account's version of a post goes, checks it is still scheduled and approved, the account connected and the version within its network's rules, and answers the version to publish, the Sub-account's custom values filled in; a custom value or business field with nothing to fill it stops it, naming the field.",
    input: DispatchRef,
    output: DispatchPrepared,
    tables: [],
    actionClass: 'read',
    principals: ['system'],
    permission: { module: MARKETING, action: 'publish' },
    platformCalls: POST_VALUE_READS,
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const target = await targetRow(db, place, input.id);
      if (!target || target['status'] !== 'queued') return { dispatch: { gone: { reason: 'Not sent: it was taken back before it went.' } } };
      const post = await one<Row>(db, 'SELECT * FROM campaigns WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, target['campaign_id']]);
      if (!post || post['deleted_at'] !== null || !['scheduled', 'publishing', 'partly-published', 'failed'].includes(String(post['status']))) {
        return { dispatch: { gone: { reason: 'Not sent: the post is no longer scheduled.' } } };
      }
      if (post['approval'] === 'requested' || post['approval'] === 'rejected') return { dispatch: { gone: { reason: 'Not sent: the post waits for approval.' } } };
      const [account] = await accountsHere(db, place, [String(target['social_account_id'])]);
      if (!account) return { dispatch: { stop: { status: 'failed', reason: 'Not sent: its social account was removed.' } } };
      if (account['status'] !== 'connected') return { dispatch: { stop: { status: 'waiting-reconnect', reason: `Not sent yet: ${String(account['name'])} needs to reconnect; it goes once it is.` } } };
      const filled = await filledPost(context, contentOf(post), [account.id], undefined, commentTakers(networks, [account]));
      const content = filled.content;
      const problems = [...filled.problems, ...checkPost(content, [account], networks)];
      if (problems.length > 0) return { dispatch: { stop: { status: 'failed', reason: `Not sent: ${problems.map((p) => p.message).join(' ')}` } } };
      const v = versionFor(content, account.id, networks.get(String(account['network']))?.rules.firstComment ?? false);
      const payload: SocialPayload = {
        network: String(account['network']),
        text: v.text,
        media: v.media.map((m) => ({ url: m.url, kind: m.kind })),
        details: v.media.map((m) => ({ seconds: m.seconds, bytes: m.bytes, name: m.name })),
        link: v.link,
        firstComment: v.firstComment === '' ? null : v.firstComment,
        ...(v.options === undefined ? {} : { options: v.options }),
      };
      const send: DispatchMessage = { channel: SOCIAL_CHANNEL, to: String(account['external_ref']), account: String(account['external_ref']), body: JSON.stringify(payload) };
      const consent = { none: "a post on the Sub-account's own social account reaches no one person" };
      const charge = { none: 'the Wallet charges no social post' };
      return { dispatch: { send, consent, charge } };
    },
  });

  const settle = recordTool({
    name: `${SOCIAL_MODULE}.dispatch.settle`,
    title: "Record what became of one account's version of a social post",
    description: "For the dispatcher only: what the network answered for one account's version of a post: published (with the network's id and link), refused or failed (with its reason, which Needs attention lists with a retry), unknown, or held back as it left.",
    input: DispatchSettlement,
    output: z.object({ id: z.uuid(), status: z.string() }),
    tables: ['campaign_targets', 'campaigns', 'social_accounts', 'social_stages'],
    actionClass: 'irreversible',
    undo: { none: 'What a network answered stays what it answered.' },
    principals: ['system'],
    permission: { module: MARKETING, action: 'publish' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
    examples: [{ id: EXAMPLE_ID, outcome: 'sent', providerId: 'post-1' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const target = await targetRow(db, place, input.id, true);
      if (!target) return { id: input.id, status: 'gone' };
      const account = (await rows<Row>(db, 'SELECT * FROM social_accounts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, target['social_account_id']]))[0];
      const network = account ? networks.get(String(account['network'])) : undefined;
      const campaignId = String(target['campaign_id']);
      let values: Record<string, unknown>;
      switch (input.outcome) {
        case 'sent': {
          const postId = input.providerId ?? null;
          const receipt = await one<{ url: string | null }>(db,
            `DELETE FROM social_stages WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND status = 'committing' AND state @> '{"accepted":true}' RETURNING state->>'url' AS url`,
            [place.subAccountId, place.accountId, target.id],
          );
          values = {
            status: 'published',
            reason: null,
            external_id: postId,
            url: receipt?.url ?? (postId !== null && account && network ? network.postUrl(String(account['external_ref']), postId) : null),
            published_at: new Date(context.now()).toISOString(),
          };
          context.activity.event({ type: 'marketing.social-post.attention-cleared', schemaVersion: 1, data: { postId: campaignId, attentionResolved: failedKey(campaignId, String(target['social_account_id'])) } });
          if (postId !== null) {
            const twin = await one<Row>(db, 'SELECT * FROM campaigns WHERE sub_account_id = $1 AND account_id = $2 AND outside AND external_id = $3 AND deleted_at IS NULL FOR UPDATE', [
              place.subAccountId,
              place.accountId,
              `${String(target['social_account_id'])}:${postId}`,
            ]);
            if (twin) await changeRow(context, db, place, CAMPAIGN, twin, { deleted_at: new Date(context.now()).toISOString() });
          }
          break;
        }
        case 'unknown':
          values = { status: 'unknown', reason: input.reason ?? 'The network did not say whether it took the post; it is not sent again.' };
          break;
        case 'stopped':
          values = input.status === 'waiting-reconnect' ? { status: 'waiting-reconnect', reason: input.reason ?? null } : { status: 'failed', reason: input.reason ?? 'Not sent.' };
          if (values['status'] === 'failed') targetFailed(context, account, networks, campaignId, String(values['reason']), String(target['social_account_id']), true);
          break;
        default: {
          const reason = input.reason ?? 'The network refused the post.';
          if (input.code === 'revoked' && account) {
            await accountRevoked(context, db, place, networks, account, reason);
            values = { status: 'waiting-reconnect', reason };
            break;
          }
          values = { status: 'failed', reason };
          targetFailed(context, account, networks, campaignId, reason, String(target['social_account_id']));
        }
      }
      const { row } = await changeRow(context, db, place, TARGET, target, values);
      await rollUp(context, db, place, campaignId);
      return { id: input.id, status: String(row['status']) };
    },
  });

  return [prepare, settle];
}

