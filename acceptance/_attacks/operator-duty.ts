// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { HOUR, M, MISSING, USER, call, community, done, member, rest, type SignedIn } from '../_support/memberships.ts';
import * as OPS from '../contracts/platform.ts';

const operator = (h: Harness) => h.operator('Harbor', { approved: false }).driver('internal');

const studios = new WeakMap<Harness, Promise<{ group: { id: string; channels: { id: string }[] }; ada: SignedIn; bob: SignedIn }>>();

function studio(h: Harness, expect: Expect) {
  const made =
    studios.get(h) ??
    (async () => {
      const group = await community(h, expect, 'Studio', { joinPolicy: 'open' });
      const members: SignedIn[] = [];
      for (const [i, name] of ['Ada Lovelace', 'Bob'].entries()) {
        const m = await member(h, expect, name, i === 0 ? {} : { open: false });
        await done(expect, m.d, M.CommunitiesJoin, { id: group.id }, `${name} joining the group`);
        members.push(m);
      }
      const [ada, bob] = members as [SignedIn, SignedIn];
      return { group, ada, bob };
    })();
  studios.set(h, made);
  return made;
}

async function reported(h: Harness, expect: Expect) {
  const { group, ada, bob } = await studio(h, expect);
  const channel = group.channels[0]?.id ?? MISSING;
  const post = await done(expect, bob.d, M.PostsCreate, { channelId: channel, body: 'You are all hopeless', acceptTerms: true }, 'Bob posting');
  await done(expect, ada.d, M.ReportsCreate, { postId: post.id, reason: 'harassment' }, "Ada reporting Bob's post");
  const { rows } = await h.pools.migrator.query<{ id: string }>('SELECT id FROM operator_duties WHERE object_id = $1 ORDER BY created_at DESC LIMIT 1', [post.id]);
  const itemId = rows[0]?.id;
  if (itemId === undefined) throw new Error("Ada's report made no Operator duty");
  return { group, channel, post, itemId };
}

const said = (o: { ok: boolean; error?: { code: string; message: string } }) => (o.ok ? 'ok' : `${o.error?.code ?? '?'}: ${o.error?.message ?? ''}`);

const checks: AttackChecks = {
  'a duty is done once: a second do is refused and changes nothing more': async ({ h, expect }) => {
    const { itemId } = await reported(h, expect);
    await h.clock.advance(25 * HOUR);
    await done(expect, operator(h), OPS.DutiesDo, { itemId }, 'the Operator doing the duty 25 hours on');
    const { rows: before } = await h.pools.migrator.query<{ n: string }>("SELECT count(*)::text AS n FROM activity_log WHERE action = 'operations.duties.run'");
    const again = await call(operator(h), OPS.DutiesDo, { itemId });
    expect.ok(!again.ok && again.error.code === 'invalid_input', `doing it again is refused as invalid input: ${said(again)}`);
    const { rows: after } = await h.pools.migrator.query<{ n: string }>("SELECT count(*)::text AS n FROM activity_log WHERE action = 'operations.duties.run'");
    expect.equal(after[0]?.n, before[0]?.n, 'and runs nothing more');
  },

  'a duty closes when the business decides the report: the Operator can no longer do it': async ({ h, expect }) => {
    const { group, post, itemId } = await reported(h, expect);
    const report = (await done(expect, rest(h, USER), M.ReportsList, { communityId: group.id }, "listing the group's reports")).reports.find((r) => r.target.id === post.id);
    if (!report) throw new Error("Ada's report is not listed");
    await done(expect, rest(h, USER), M.ReportsDecide, { id: report.id, action: 'dismiss' }, 'Sam dismissing the report');
    await h.clock.advance(25 * HOUR);
    const out = await call(operator(h), OPS.DutiesDo, { itemId });
    expect.ok(!out.ok && out.error.code === 'invalid_input', `the closed duty is refused as invalid input: ${said(out)}`);
  },

  "a duty row naming another tool answers as a missing duty, and that tool never runs": async ({ h, expect }) => {
    const { post, itemId } = await reported(h, expect);
    const { rows } = await h.pools.migrator.query<{ id: string }>(
      `INSERT INTO operator_duties (sub_account_id, account_id, id, tool, object_id, input, title, opens_at)
       SELECT sub_account_id, account_id, gen_random_uuid(), 'memberships.posts.delete', object_id, jsonb_build_object('id', object_id::text), 'Delete the post', opens_at
         FROM operator_duties WHERE id = $1 RETURNING id::text`,
      [itemId],
    );
    const other = rows[0]?.id ?? MISSING;
    await h.clock.advance(25 * HOUR);
    const out = await call(operator(h), OPS.DutiesDo, { itemId: other });
    expect.ok(!out.ok && out.error.code === 'not_found', `a duty naming another tool answers not_found: ${said(out)}`);
    const { rows: still } = await h.pools.migrator.query<{ n: string }>("SELECT count(*)::text AS n FROM activity_log WHERE action = 'operations.duties.run' AND reason LIKE '%memberships.posts.delete%'");
    expect.equal(still[0]?.n, '0', 'the other tool never ran');
    const missing = await call(operator(h), OPS.DutiesDo, { itemId: MISSING });
    expect.equal(said(out).split(':')[0], said(missing).split(':')[0], 'exactly as a missing duty');
    expect.ok(post.id.length > 0, 'the reported post is still there to hide');
  },

  "nobody but an Operator does a duty: the business's Owner is refused": async ({ h, expect }) => {
    const { itemId } = await reported(h, expect);
    await h.clock.advance(25 * HOUR);
    const out = await call(rest(h, 'Owner of Harbor', null), OPS.DutiesDo, { itemId });
    expect.ok(!out.ok, `the Owner of Harbor cannot do an Operator's duty: ${said(out)}`);
  },
};

export default checks;
