// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { marketingReady } from './attack-email.ts';
import { template } from './attack-email-marketing.ts';
import { entryOf, ok, rest } from './attack-records.ts';

const original = 'https://kitchen.example.com/news.xml';
const replacement = 'https://orchard.example.com/digest.xml';
interface Digest {
  id: string; feedUrl: string; feedTitle: string; lastCheckedAt: string | null;
  lastError: string | null; failingSince: string | null; nextCheckAt: string; bulkJobIds: string[];
}

function xml(title: string, item: string) {
  return { status: 200, headers: { 'content-type': 'application/rss+xml' }, body: '<rss version="2.0"><channel><title>' + title + '</title><link>https://workshop.example.com/</link><item><guid>' + item + '</guid><title>' + item + '</title><link>https://workshop.example.com/' + item + '</link></item></channel></rss>' };
}

async function campaign(h: Harness) {
  await marketingReady(h);
  h.fakes.http.serve(new URL(original).hostname, () => xml('Kitchen notes', 'herbs'));
  h.fakes.http.serve(new URL(replacement).hostname, () => xml('Orchard news', 'plums'));
  const layout = await template(h, 'Community garden digest');
  const member = ok<{ id: string }>(await rest(h).call('contacts.create', { firstName: 'Robin', email: 'robin.garden@example.com' }), 'create the excluded club member');
  return ok<Digest>(await rest(h).call('email-campaigns.rss.create', {
    name: 'Garden digest', feedUrl: original, templateId: layout.id, audience: { contactIds: [member.id], exclude: { contactIds: [member.id] } }, mode: 'digest', schedule: { every: 'day', time: '09:00' },
  }), 'schedule the digest for an empty group');
}

const read = async (h: Harness, id: string) => ok<Digest>(await rest(h).call('email-campaigns.rss.get', { id }), 'read the digest');
const switchFeed = async (h: Harness, id: string) => ok<Digest>(await rest(h).call('email-campaigns.rss.update', { id, feedUrl: replacement }), 'switch the daily digest to the orchard');

it.each([false, true])('restores the original URL and its available feed title on Undo (historical activity line: %s)', async historical => {
  const h = await boot({ engine: true });
  try {
    const made = await campaign(h);
    expect(made).toMatchObject({ feedUrl: original, feedTitle: 'Kitchen notes' });
    expect(await switchFeed(h, made.id)).toMatchObject({ feedUrl: replacement, feedTitle: 'Orchard news' });
    const entryId = await entryOf(h, 'email-campaigns.rss.update', made.id);
    if (historical) {
      const line = await h.pools.admin.query("UPDATE activity_log_lines SET before=before-'feed_title', after=after-'feed_title' WHERE entry_id=$1 AND record_id=$2", [entryId, made.id]);
      expect(line.rowCount).toBe(1);
    }
    ok(await rest(h).call('activity-log.undo', { entryId }), 'undo the staff edit');
    expect(await read(h, made.id)).toMatchObject({ feedUrl: original, feedTitle: historical ? '' : 'Kitchen notes' });
  } finally { await h.close(); }
}, 120_000);

it.each(['item', 'failure'] as const)('a delayed old-feed %s leaves the replacement digest and its next daily check intact', async outcome => {
  const h = await boot({ engine: true });
  try {
    const made = await campaign(h);
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    h.fakes.http.serve(new URL(original).hostname, async () => {
      entered.resolve();
      await finish.promise;
      return outcome === 'item' ? xml('Yesterday’s feed', 'obsolete-story') : { status: 503, body: 'Maintenance' };
    });
    const seen = async () => (await h.pools.admin.query<{ item_key: string }>('SELECT item_key FROM email_rss_items WHERE campaign_id=$1 ORDER BY item_key', [made.id])).rows.map(r => r.item_key);
    const due = h.clock.advance(Date.parse(made.nextCheckAt) - h.clock.now() + 1_000);
    let before: string[] = [];
    try {
      await entered.promise;
      await switchFeed(h, made.id);
      before = await seen();
    } finally {
      finish.resolve();
      await due;
    }
    const state = await read(h, made.id);
    const timers = await h.pools.admin.query("SELECT key FROM engine.scheduled_event WHERE type='email-campaigns.rss.check-due' AND data->>'campaignId'=$1 AND run_at>now()", [made.id]);
    expect({ title: state.feedTitle, lastChecked: state.lastCheckedAt, failing: state.failingSince, error: state.lastError, keys: await seen(), timers: timers.rowCount, future: Date.parse(state.nextCheckAt) > h.clock.now() })
      .toEqual({ title: 'Orchard news', lastChecked: null, failing: null, error: null, keys: before, timers: 1, future: true });

    let checks = 0;
    h.fakes.http.serve(new URL(replacement).hostname, () => {
      checks++;
      return xml('Orchard news', 'new-pears');
    });
    await h.clock.advance(Date.parse(state.nextCheckAt) - h.clock.now() + 1_000);
    expect(checks).toBe(1);
    const checked = await read(h, made.id);
    expect(checked.lastCheckedAt).not.toBeNull();
    expect({ keys: await seen(), error: checked.lastError, status: checked.failingSince }).toEqual({ keys: [...before, 'new-pears'].sort(), error: null, status: null });
    expect(h.fakes.email.sent).toHaveLength(0);
  } finally { await h.close(); }
}, 120_000);
