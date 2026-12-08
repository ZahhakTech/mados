// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, ok, rest } from './attack-records.ts';

async function review(h: Harness, business: string) {
  const staff = rest(h, OWNER, business);
  const fixture = h.fakes.marketing.social.account({ name: business + ' community page' });
  const connected = ok<{ accounts: { id: string }[] }>(await staff.call('social-accounts.connect', {
    network: 'fake-social', code: fixture.code,
  }), 'connect the business’s isolated social page');
  const page = connected.accounts[0];
  if (!page) throw new Error('Expected the connected social page');
  const text = business + ' open day announcement';
  const post = ok<{ id: string }>(await staff.call('social.posts.create', { accountIds: [page.id], text }), 'draft an announcement');
  const share = ok<{ url: string }>(await staff.call('campaigns.review-links.create', {
    id: post.id, email: 'reviewer@example.com',
  }), 'share the current version with a client');
  const link = new URL(share.url).pathname.split('/').pop();
  if (!link) throw new Error('The client needs a review link');
  const visitor = h.anonymous('Harbor Digital', business).driver('rest');
  const approve = () => visitor.call('campaigns.approval.decide', { id: post.id, decision: 'approve', link });
  return { id: post.id, text, staff, approve };
}

it('expires the deleted business with a signed post and preserves the other business’s pending client decision', async () => {
  const h = await boot({ template: await acceptanceTemplate(), engine: true });
  try {
    const expired = await review(h, 'Birch');
    const retained = await review(h, 'Acme');
    ok(await expired.approve(), 'Birch client signs off');
    const birch = h.world.subAccount('Birch').id;
    ok(await rest(h, OWNER, null).call('clients.delete', { id: birch, confirmName: 'Birch' }), 'move Birch to Trash');
    await h.pools.admin.query("UPDATE sub_accounts SET deleted_at = now() - interval '40 days' WHERE id = $1", [birch]);
    async function purged() {
      const { rows } = await h.pools.admin.query<{ done: boolean }>('SELECT purged_at IS NOT NULL AS done FROM sub_accounts WHERE id = $1', [birch]);
      return rows.length === 0 || rows[0]?.done === true;
    }
    for (let attempt = 0; attempt < 30 && !(await purged()); attempt++) {
      await h.pools.admin.query('SELECT engine.raise_platform_due(100)');
      await h.clock.advance(5000);
    }
    expect(await purged(), 'the ordinary retention worker completes').toBe(true);
    const remaining = await h.pools.admin.query<{ count: number }>(`
      SELECT (
        (SELECT count(*) FROM campaigns WHERE sub_account_id = $1) +
        (SELECT count(*) FROM campaign_approvals WHERE sub_account_id = $1) +
        (SELECT count(*) FROM campaign_review_links WHERE sub_account_id = $1)
      )::int AS count`, [birch]);
    expect(remaining.rows[0]?.count).toBe(0);
    ok(await retained.approve(), 'Acme client can still sign off using the original link');
    const post = ok(await retained.staff.call('social.posts.get', { id: retained.id }), 'Acme post survives');
    expect(post).toMatchObject({ text: retained.text, approval: 'approved' });
  } finally {
    await h.close();
  }
}, 180_000);
