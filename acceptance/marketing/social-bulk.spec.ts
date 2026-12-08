// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as R from '../contracts/records.ts';
import { waits } from '../_support/platform.ts';
import { DAY, HOUR, M, SAM, after, assistantOf, call, connectPages, done, entries, lacking, noOtherAccounts, now, page, pass, refused, rest, sentTo, withRole } from './helpers.ts';

export const uses: BindingFile['uses'] = {
  'marketing.social.bulk.ac1': ['social-accounts.connect', 'social.posts.get'],
  'marketing.social.bulk.ac2': ['social-accounts.connect', 'social.posts.list'],
  'marketing.social.bulk.ac3': ['social-accounts.connect'],
  'marketing.social.bulk.ac4': ['social-accounts.connect', 'social-accounts.list', 'social-accounts.disconnect'],
  'marketing.social.bulk.ac5': ['social-accounts.connect', 'social.posts.get', 'activity-log.undo'],
  'marketing.social.bulk.ac6': ['social-accounts.connect', 'social.posts.list', 'approvals.get'],
};

function rows(h: Parameters<typeof rest>[0], n: number, accountIds: readonly string[], change: (i: number) => Partial<{ time: string; accounts: string }> = () => ({})): string {
  const lines = ['text,time,accounts'];
  for (let i = 0; i < n; i++) {
    const row = { text: `Imported post ${i + 1} ${now(h)}`, time: after(h, (i + 1) * HOUR), accounts: accountIds.join(';'), ...change(i) };
    lines.push([row.text, row.time, row.accounts].join(','));
  }
  return lines.join('\n');
}

export default {
  'marketing.social.bulk.ac1': async ({ h, expect }) => {
    const { accounts } = await connectPages(h, expect, 2);
    const out = await done(expect, rest(h, SAM), M.PostImport, { csv: rows(h, 50, accounts.map((a) => a.id)) }, 'importing 50 rows');
    expect.equal([out.scheduled, out.rejected, out.rows.length], [50, 0, 50], '50 posts are scheduled, with a result per row');
    expect.ok(out.rows.every((r) => r.status === 'scheduled' && r.postId !== null && r.at !== null), 'each at its time');
    const ids = out.rows.map((r) => r.postId ?? '');
    const log = await entries(h, ids);
    expect.equal(new Set(log.map((e) => e.id)).size, 1, 'and one Activity log entry');
  },

  'marketing.social.bulk.ac3': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const csv = rows(h, 50, [account.id], (i) => (i < 3 ? { time: after(h, -(i + 1) * DAY) } : i < 5 ? { accounts: 'Nobody page' } : {}));
    const out = await done(expect, rest(h, SAM), M.PostImport, { csv }, 'importing 50 rows');
    expect.equal([out.scheduled, out.rejected], [45, 5], '45 posts are scheduled and 5 rows rejected');
    const file = out.rejectedCsv ?? '';
    const lines = file.trim().split('\n');
    expect.equal(lines.length, 6, 'the rejected rows are in a downloadable file, under its header');
    expect.ok(out.rows.filter((r) => r.status === 'rejected').every((r) => (r.reason ?? '').length > 0), 'each with its reason');
    expect.ok(/reason/i.test(lines[0] ?? '') || lines.slice(1).every((l) => l.split(',').length > 3), `the file carries each row's reason (${lines[0] ?? ''})`);
  },

  'marketing.social.bulk.ac4': async ({ h, expect }) => {
    await noOtherAccounts(h, expect);
    const { account, ref } = await page(h, expect);
    const posts = ['Tip one.', 'Tip two.', 'Tip three.'];
    await done(expect, rest(h, SAM), M.QueueCreate, { name: `tips ${now(h)}`, accountIds: [account.id], slots: [{ weekday: 1, time: '10:00' }, { weekday: 4, time: '10:00' }], posts: posts.map((text) => ({ text })), recycle: true }, "a queue 'tips' set to start again");
    let sent = 0;
    for (let day = 0; day < 15 && sent < 4; day++) {
      await pass(h, DAY);
      sent = sentTo(h, ref).length;
    }
    expect.equal(sentTo(h, ref).slice(0, 4).map((p) => p.text), ['Tip one.', 'Tip two.', 'Tip three.', 'Tip one.'], 'the posts go out in order, and the fourth slot publishes the first again');
  },

  'marketing.social.bulk.ac5': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const csv = rows(h, 50, [account.id], (i) => ({ time: after(h, 3 * HOUR + i * HOUR) }));
    const out = await done(expect, rest(h, SAM), M.PostImport, { csv }, 'importing 50 posts');
    const ids = out.rows.map((r) => r.postId ?? '');
    await pass(h, HOUR);
    const entry = (await entries(h, ids))[0];
    await done(expect, rest(h, SAM), R.ActivityUndo, { entryId: entry?.id ?? '' }, 'undoing the import');
    const left = [];
    for (const id of ids) {
      const got = await call(rest(h, SAM), M.PostGet, { id });
      if (got.ok && (got.data as { status?: string }).status !== 'cancelled') left.push(id);
    }
    expect.equal(left.length, 0, 'all 50 are removed in one step');
  },

  'marketing.social.bulk.ac6': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const { driver } = assistantOf(h);
    const id = waits(expect, await call(driver, M.PostImport, { csv: rows(h, 50, [account.id]) }), 'the assistant importing the file');
    const approval = await done(expect, rest(h, 'Acme Admin'), R.ApprovalGet, { id }, 'reading the approval');
    expect.equal(approval.count, 50, 'one approval names the 50 posts');
    const listed = await done(expect, rest(h, SAM), M.PostList, { accountId: account.id }, "listing the page's posts");
    expect.equal(listed.posts.length, 0, 'nothing is scheduled until a person approves');
  },
  'marketing.social.bulk.ac2': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    await withRole(h, SAM, lacking('marketing', ['create']), async () => refused(expect, await call(rest(h, SAM), M.PostImport, { csv: rows(h, 50, [account.id]) }), 'forbidden', 'importing 50 rows'));
    const listed = await done(expect, rest(h, SAM), M.PostList, { accountId: account.id }, "listing the page's posts");
    expect.equal(listed.posts.length, 0, 'nothing is scheduled');
  },

} satisfies Bindings;

export const failing: Bindings = {};
