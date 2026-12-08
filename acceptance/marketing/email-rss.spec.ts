// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as RSS from '../contracts/email-rss.ts';
import type { In } from '../contracts/shared.ts';
import { tagList } from './ads-support.ts';
import { E } from '../_support/email.ts';
import { approvalOf, approve, shaped } from '../_support/steps.ts';
import { SEND_TOOLS, audience, campaignSender, later, onceEach, mailsTo, type Audience } from './email-sends.ts';
import { DAY, MINUTE, SAM, asLacking, assistantOf, attentionAbout, call, done, now, refused, rest } from './helpers.ts';
import { fake } from '../_support/fakes.ts';

const MADE = [...SEND_TOOLS, 'email-campaigns.rss.create', 'email-campaigns.rss.get'];

export const uses: BindingFile['uses'] = {
  'marketing.email-campaign.rss.ac1': MADE,
  'marketing.email-campaign.rss.ac2': MADE,
  'marketing.email-campaign.rss.ac3': [...MADE, 'needs-attention.list'],
  'marketing.email-campaign.rss.ac4': MADE,
  'marketing.email-campaign.rss.ac5': MADE,
  'marketing.email-campaign.rss.ac6': [...MADE, 'records.smart-lists.save', 'email-campaigns.rss.list', 'approvals.get', 'approvals.decide'],
};

interface Item {
  key: string;
  title: string;
  date: string;
}

interface Feed {
  url: string;
  items: Item[];
  down: number | null;
}

let made = 0;
const stamp = (h: Harness) => `${now(h).toString(36)}${++made}${Math.random().toString(36).slice(2, 6)}`;

function blog(h: Harness): Feed {
  const host = `blog-${stamp(h)}.example`;
  const feed: Feed = { url: `https://${host}/feed.xml`, items: [{ key: `old-${stamp(h)}`, title: 'Our opening week', date: new Date(now(h) - 30 * DAY).toUTCString() }], down: null };
  h.fakes.http.serve(host, () => {
    if (feed.down !== null) return { status: feed.down, body: 'The blog is down.' };
    const items = feed.items.map((i) => `<item><guid>${i.key}</guid><title>${i.title}</title><link>https://${host}/${i.key}</link><pubDate>${i.date}</pubDate><description>${i.title}, in short.</description></item>`).join('');
    return { status: 200, headers: { 'content-type': 'application/rss+xml' }, body: `<?xml version="1.0"?><rss version="2.0"><channel><title>Acme blog</title><link>https://${host}</link>${items}</channel></rss>` };
  });
  return feed;
}

function post(h: Harness, feed: Feed, title: string): Item {
  const item = { key: `post-${stamp(h)}`, title, date: new Date(now(h)).toUTCString() };
  feed.items.unshift(item);
  return item;
}

async function digestTemplate(h: Harness, expect: Expect): Promise<string> {
  const t = await done(
    expect,
    rest(h, SAM),
    E.TemplateCreate,
    { name: `Blog digest ${stamp(h)}`, subject: 'New on our blog', document: [{ type: 'text', props: { text: 'Hi {{contact.first_name|there}}, new on our blog: {{rss.items}}' } }] },
    'an Email template listing the new items',
  );
  return t.id;
}

async function weekly(h: Harness, expect: Expect, feed: Feed, to: { tags?: string[]; smartListIds?: string[] }): Promise<In<typeof RSS.RssCreate>> {
  return { name: `Weekly blog ${stamp(h)}`, feedUrl: feed.url, templateId: await digestTemplate(h, expect), from: await campaignSender(h, expect), audience: to, mode: 'digest', schedule: { every: 'week', weekday: 1, time: '09:00' } };
}

async function digest(h: Harness, expect: Expect, feed: Feed, to: Audience) {
  return done(expect, rest(h, SAM), RSS.RssCreate, await weekly(h, expect, feed, { tags: [to.tag] }), 'Sam making a weekly RSS digest');
}

async function aWeek(h: Harness, to: Audience, enough: number): Promise<number> {
  const mark = fake(h, 'email').sent.length;
  await later(h, 8 * DAY);
  for (let i = 0; i < 10 && mailsTo(h, mark, to).length < enough; i++) await later(h, MINUTE);
  return mark;
}

const many = new WeakMap<Harness, Promise<Audience>>();
function hundredFifty(h: Harness, expect: Expect): Promise<Audience> {
  let got = many.get(h);
  if (!got) {
    got = audience(h, expect, 150);
    many.set(h, got);
  }
  return got;
}

export default {
  'marketing.email-campaign.rss.ac1': async ({ h, expect }) => {
    const to = await hundredFifty(h, expect);
    const feed = blog(h);
    await digest(h, expect, feed, to);
    const items = [post(h, feed, 'Spring menu is here'), post(h, feed, 'Meet our new baker'), post(h, feed, 'Opening hours for the holidays')];
    const mark = await aWeek(h, to, to.emails.length);
    const { missing, twice } = onceEach(h, mark, to.emails);
    expect.equal([missing.length, twice.length], [0, 0], `each of the 150 Contacts gets one email (missing ${missing.length}, twice ${twice.length})`);
    const one = mailsTo(h, mark, to)[0];
    const body = JSON.stringify(one ?? {});
    expect.ok(items.every((i) => body.includes(i.title)), `listing the 3 items (${body.slice(0, 400)})`);
  },

  'marketing.email-campaign.rss.ac2': async ({ h, expect }) => {
    const to = await audience(h, expect, 1);
    const feed = blog(h);
    const input = await weekly(h, expect, feed, { tags: [to.tag] });
    await asLacking(h, 'marketing', ['create'], async (sam) => refused(expect, await call(sam, RSS.RssCreate, input), 'forbidden', 'making an RSS email Campaign'));
  },

  'marketing.email-campaign.rss.ac3': async ({ h, expect }) => {
    const to = await audience(h, expect, 2);
    const feed = blog(h);
    const rss = await digest(h, expect, feed, to);
    post(h, feed, 'A post nobody can read');
    feed.down = 503;
    const mark = await aWeek(h, to, 1);
    expect.equal(mailsTo(h, mark, to).length, 0, 'nothing is sent');
    const after = await done(expect, rest(h, SAM), RSS.RssGet, { id: rss.id }, 'reading the Campaign');
    expect.ok(after.lastError !== null, `the Campaign keeps the feed's error (${after.lastError ?? 'none'})`);
    const items = await attentionAbout(h, expect, [rss.name]);
    expect.ok(items.length > 0, 'Needs attention lists the Campaign');
    const shown = JSON.stringify(items);
    expect.ok(/503|down|could not|cannot|failed|error/i.test(shown), `with the feed's error (${shown.slice(0, 400)})`);
  },

  'marketing.email-campaign.rss.ac4': async ({ h, expect }) => {
    const to = await audience(h, expect, 2);
    const feed = blog(h);
    const rss = await digest(h, expect, feed, to);
    const mark = await aWeek(h, to, 1);
    expect.equal(mailsTo(h, mark, to).length, 0, 'nothing is sent');
    const after = await done(expect, rest(h, SAM), RSS.RssGet, { id: rss.id }, 'reading the Campaign');
    expect.ok(after.lastCheckedAt !== null, 'the weekly check ran');
    expect.equal(after.bulkJobIds.length, 0, 'and nothing was sent or charged: no send was started');
  },

  'marketing.email-campaign.rss.ac5': async ({ h, expect }) => {
    const to = await audience(h, expect, 2);
    const feed = blog(h);
    await digest(h, expect, feed, to);
    const item = post(h, feed, 'Last week news');
    const first = await aWeek(h, to, to.emails.length);
    expect.equal(mailsTo(h, first, to).length, 2, 'the item went to both last week');
    item.date = new Date(now(h)).toUTCString();
    const second = await aWeek(h, to, 1);
    expect.equal(mailsTo(h, second, to).length, 0, 'republished with a new date, it is not sent again');
  },

  'marketing.email-campaign.rss.ac6': async ({ h, expect }) => {
    const to = await hundredFifty(h, expect);
    const listId = await tagList(h, expect, to.tag);
    const feed = blog(h);
    const input = await weekly(h, expect, feed, { smartListIds: [listId] });
    const { driver } = assistantOf(h, SAM);
    const mark = fake(h, 'email').sent.length;
    const first = await call(driver, RSS.RssCreate, input);
    const approvalId = approvalOf(expect, first, 'the assistant making the weekly RSS email Campaign');
    const before = await done(expect, rest(h, SAM), RSS.RssList, {}, 'listing the RSS email Campaigns');
    expect.ok(!before.campaigns.some((c) => c.name === input.name), 'nothing is set up until a person approves');
    expect.equal(mailsTo(h, mark, to).length, 0, 'and nothing is sent');
    await approve(h, expect, approvalId);
    const made = shaped(expect, RSS.RssCreate, await call(driver, RSS.RssCreate, input, { approvalId }), 'the assistant making it again with the approval');
    expect.equal(made.status, 'active', 'once approved, the Campaign is set up');
  },
} satisfies Bindings;
