// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { marketingReady } from './attack-email.ts';
import { template } from './attack-email-marketing.ts';
import { ok, rest } from './attack-records.ts';

let h: Harness;
let templateId: string;
let smartList: string;
const noMembers = 'evening-garden-club';
const filter = { field: 'tags', op: 'is', value: noMembers };
beforeAll(async () => {
  h = await boot({ engine: true });
  const owner = rest(h);
  await marketingReady(h);
  templateId = (await template(h, 'Garden newsletter')).id;
  ok(await owner.call('tags.create', { name: noMembers }), 'create a valid tag with no members');
  smartList = ok<{ id: string }>(await owner.call('records.smart-lists.save', { kind: 'contact', name: 'Evening garden club', filter }), 'save the matching empty smart list').id;
}, 150_000);
afterAll(async () => { await h?.close(); });

async function preview(audience: Record<string, unknown>) {
  const owner = rest(h);
  const made = ok<{ id: string }>(await owner.call('email-campaigns.create', { name: 'Garden news', templateId, subject: 'Garden workshop', audience }), 'create a draft newsletter');
  return ok<{ recipients: number }>(await owner.call('email-campaigns.preview', { id: made.id }), 'preview the whole audience').recipients;
}

it('counts zero people for a valid unmatched tag or saved smart list', async () => {
  expect(await preview({ tags: [noMembers] })).toBe(0);
  expect(await preview({ smartListIds: [smartList] })).toBe(0);
});

it('unions overlapping matching and empty groups, then applies matching and empty exclusions', async () => {
  const owner = rest(h);
  const matched = 'morning-garden-club';
  const gardener = async (name: string) => {
    const person = ok<{ id: string }>(await owner.call('contacts.create', { firstName: name, email: name.toLowerCase() + '.garden@example.com' }), 'create a garden member');
    ok(await owner.call('records.tags.add', { recordId: person.id, tags: [matched] }), 'tag the participating gardener');
    return person.id;
  };
  const robin = await gardener('Robin');
  const tara = await gardener('Tara');
  expect(await preview({ contactIds: [robin], tags: [noMembers, matched], smartListIds: [smartList], exclude: { tags: [noMembers], smartListIds: [smartList], contactIds: [tara] } })).toBe(1);
});

it('marks a new RSS item checked once for an empty group, without a bulk job or delivered email', async () => {
  const owner = rest(h);
  let changed = false;
  let reads = 0;
  h.fakes.http.serve('orchard-feed.example.com', () => {
    const key = changed ? 'plums' : 'pears';
    reads++;
    return { status: 200, headers: { 'content-type': 'application/rss+xml' }, body: '<rss version="2.0"><channel><title>Orchard</title><link>https://orchard-feed.example.com/</link><item><guid>' + key + '</guid><title>' + key + '</title><link>https://orchard-feed.example.com/' + key + '</link></item></channel></rss>' };
  });
  type Campaign = { id: string; nextCheckAt: string; lastError: string | null; failingSince: string | null; lastSentAt: string | null; bulkJobIds: string[] };
  const made = ok<Campaign>(await owner.call('email-campaigns.rss.create', { name: 'Orchard updates', templateId, feedUrl: 'https://orchard-feed.example.com/news.xml', audience: { tags: [noMembers] }, mode: 'digest', schedule: { every: 'day', time: '09:00' } }), 'schedule the empty-but-valid group');
  changed = true;
  const emailsBefore = h.fakes.email.sent.length;
  const advance = (at: string) => h.clock.advance(Date.parse(at) - h.clock.now() + 1_000);
  await advance(made.nextCheckAt);
  const first = ok<Campaign>(await owner.call('email-campaigns.rss.get', { id: made.id }), 'read the completed daily campaign check');
  expect(first).toMatchObject({ lastError: null, failingSince: null, lastSentAt: null, bulkJobIds: [] });
  await advance(first.nextCheckAt);
  const items = await h.pools.admin.query<{ item_key: string; bulk_job_id: string | null }>('SELECT item_key,bulk_job_id FROM email_rss_items WHERE campaign_id=$1 ORDER BY item_key', [made.id]);
  expect(items.rows).toEqual([{ item_key: 'pears', bulk_job_id: null }, { item_key: 'plums', bulk_job_id: null }]);
  expect(reads).toBe(3);
  expect(h.fakes.email.sent).toHaveLength(emailsBefore);
}, 120_000);

it('continues to refuse a normal bulk change with zero matching records', async () => {
  const result = await rest(h).call('records.bulk.start', { kind: 'contact', selection: { filter }, action: { type: 'tags.add', tags: ['workshop-notified'] } });
  expect(result.ok ? 'ok' : result.error.code).toBe('invalid_input');
  expect(result.ok ? '' : result.error.message).toMatch(/No Records are selected|no records match/i);
});
