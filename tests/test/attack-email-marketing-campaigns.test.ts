// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { DAY, GREETING, HOUR, MINUTE, SAM, allSettled, bootMarketing, campaign, code, delivered, get, later, mailsTo, ok, readers, report, rest, results, sendNow, sender, sentMails, template, type OutboundEmail, type Readers, type Sent } from './attack-email-marketing.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootMarketing();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const mcp = () => h.assistant(SAM, { subAccount: 'Acme' }).driver('mcp');
const cli = () => h.as(SAM, { subAccount: 'Acme' }).driver('cli');
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function hiddenAtTheTop(html: string | undefined, words: string, firstWords: string): boolean {
  if (html === undefined) return false;
  const hidden = new RegExp(`<(div|span|td|p)[^>]*style="[^"]*display:\\s*none[^"]*"[^>]*>\\s*${escaped(words)}`, 'i').exec(html);
  const first = html.indexOf(firstWords);
  return hidden !== null && first !== -1 && hidden.index < first;
}

describe('a Campaign whose every email went', () => {
  const seen = { mails: 0, sends: [] as unknown[], rest: '', mcp: '', cli: '', list: '' as string | undefined, again: '', againMails: 0, afterCancel: '', cancel: '', cancelSends: [] as unknown[] };
  beforeAll(async () => {
    const to = await readers(h, 2);
    const c = await campaign(h, 'Spring menu launch', to);
    const { mails } = await sendNow(h, c, to);
    seen.mails = mails.length;
    seen.sends = (await results(h, c.id)).sends.map((s) => [s.status, s.done, s.total]);
    seen.rest = (await get(h, c.id)).status;
    seen.mcp = (await get(h, c.id, mcp())).status;
    seen.cli = (await get(h, c.id, cli())).status;
    const list = ok<{ campaigns: { id: string; status: string }[] }>(
      await rest(h, SAM).call('campaigns.list', { from: new Date(h.clock.now() - DAY).toISOString(), to: new Date(h.clock.now() + DAY).toISOString(), types: ['email'], limit: 1000 }),
      'listing the calendar',
    );
    seen.list = list.campaigns.find((x) => x.id === c.id)?.status;
    const mark = sentMails(h).length;
    seen.again = ok<Sent>(await rest(h, SAM).call('email-campaigns.schedule', { id: c.id }), 'sending it a second time').status;
    await later(h, MINUTE);
    seen.againMails = mailsTo(h, mark, to).length;

    const others = await readers(h, 2);
    const done = await campaign(h, 'Easter brunch bookings', others);
    await sendNow(h, done, others);
    const cancelled = await rest(h, SAM).call('email-campaigns.cancel', { id: done.id });
    seen.cancel = code(cancelled);
    seen.afterCancel = (await get(h, done.id)).status;
    seen.cancelSends = (await results(h, done.id)).sends.map((s) => [s.status, s.done, s.total]);
  }, 8 * 60_000);

  it('regression: its one send reads finished with 2 of 2 done, both emails reached the provider, and sending it again sends nothing and answers sent', () => {
    expect({ mails: seen.mails, sends: seen.sends, again: seen.again, againMails: seen.againMails }).toEqual({ mails: 2, sends: [['finished', 2, 2]], again: 'sent', againMails: 0 });
  });

  it('regression: email-campaigns.get answers sending for good once every email of the Campaign went, over REST, MCP and the CLI', () => {
    expect({ rest: seen.rest, mcp: seen.mcp, cli: seen.cli }).toEqual({ rest: 'sent', mcp: 'sent', cli: 'sent' });
  });

  it('regression: campaigns.list shows a Campaign whose every email went as sending', () => {
    expect(seen.list).toBe('sent');
  });

  it('regression: cancelling a Campaign whose every email already went turns it into a cancelled one', () => {
    expect({ sends: seen.cancelSends, status: seen.afterCancel }).toEqual({ sends: [['finished', 2, 2]], status: 'sent' });
  });
});

describe("a Campaign's preview text", () => {
  const PREVIEW = 'Fresh bread from six every morning, {{contact.first_name|friend}}.';
  const filled = (name: string) => `Fresh bread from six every morning, ${name}.`;
  const B_PREVIEW = 'Two soups a day, made in house.';
  const seen = {
    stored: '',
    mails: [] as { name: string; html: string | undefined }[],
    preview: { previewText: '', html: '' },
    ab: { a: [] as (string | undefined)[], b: [] as (string | undefined)[], rest: [] as (string | undefined)[], winner: '' as string | null | undefined, storedB: '' as string | null | undefined },
  };
  beforeAll(async () => {
    const to = await readers(h, 2);
    const c = await campaign(h, 'Bakery opening hours', to, { previewText: PREVIEW });
    seen.stored = ok<{ previewText: string }>(await rest(h, SAM).call('email-campaigns.get', { id: c.id }), 'reading it').previewText;
    seen.preview = ok<{ previewText: string; html: string }>(await rest(h, SAM).call('email-campaigns.preview', { id: c.id, contactId: to.people[0]?.id }), 'previewing it for the first reader');
    const { mails } = await sendNow(h, c, to);
    seen.mails = to.people.map((p) => ({ name: p.firstName, html: mails.find((m) => m.to.includes(p.email))?.html }));

    const four = await readers(h, 4);
    const tested = await campaign(h, 'Soup of the day', four, { subject: 'Soup of the day', previewText: PREVIEW });
    const set = ok<{ abTest: { variant: { previewText: string | null } } | null }>(
      await rest(h, SAM).call('email-campaigns.ab-test.set', { id: tested.id, variant: { subject: 'Two soups today', previewText: B_PREVIEW }, testPercent: 50, waitHours: 1, judgeBy: 'opens' }),
      'adding the second version',
    );
    seen.ab.storedB = set.abTest?.variant.previewText;
    const mark = sentMails(h).length;
    const sent = ok<Sent>(await rest(h, SAM).call('email-campaigns.schedule', { id: tested.id }), 'sending the test');
    await allSettled(h, sent);
    const test = mailsTo(h, mark, four);
    const a = test.filter((m) => m.subject === 'Soup of the day');
    const b = test.filter((m) => m.subject === 'Two soups today');
    await delivered(h, test);
    await report(h, b, 'opened');
    await later(h, HOUR + MINUTE);
    const end = Date.now() + 60_000;
    let all = await results(h, tested.id);
    while (all.sends.length < 3 && Date.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      all = await results(h, tested.id);
    }
    await allSettled(h, all);
    const rest_: OutboundEmail[] = mailsTo(h, mark, four).filter((m) => !test.includes(m));
    seen.ab = { a: a.map((m) => m.html), b: b.map((m) => m.html), rest: rest_.map((m) => m.html), winner: (await get(h, tested.id)).abTest?.winner, storedB: seen.ab.storedB };
  }, 10 * 60_000);

  it('regression: the preview text is kept on the Campaign and on its second version, the preview fills its merge field, and the test sends one email of each version and the winner to the other two', () => {
    expect({ stored: seen.stored, previewed: seen.preview.previewText, storedB: seen.ab.storedB, a: seen.ab.a.length, b: seen.ab.b.length, rest: seen.ab.rest.length, winner: seen.ab.winner, mails: seen.mails.every((m) => m.html?.includes(GREETING) === true) }).toEqual({
      stored: PREVIEW,
      previewed: filled('Marisol'),
      storedB: B_PREVIEW,
      a: 1,
      b: 1,
      rest: 2,
      winner: 'b',
      mails: true,
    });
  });

  it("regression: a Campaign's emails do not carry its preview text: the hidden line at the top is missing from both", () => {
    expect(seen.mails.map((m) => hiddenAtTheTop(m.html, filled(m.name), `Hi ${m.name}`))).toEqual([true, true]);
  });

  it("regression: email-campaigns.preview's HTML leaves the preview text out", () => {
    expect(hiddenAtTheTop(seen.preview.html, filled('Marisol'), 'Hi Marisol')).toBe(true);
  });

  it("regression: an A/B test's versions go without their preview texts, and so does the winner's send to the rest", () => {
    const has = (words: string) => (html: string | undefined) => html !== undefined && new RegExp(`display:\\s*none[^>]*>\\s*${escaped(words)}`, 'i').test(html);
    expect({ a: seen.ab.a.map(has('Fresh bread from six every morning')), b: seen.ab.b.map(has(B_PREVIEW)), rest: seen.ab.rest.map(has(B_PREVIEW)) }).toEqual({ a: [true], b: [true], rest: [true, true] });
  });
});

describe('a trigger link in an email', () => {
  interface Link {
    id: string;
    shortUrl: string;
  }
  const BROWSER = { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Safari/605.1.15' };
  const hitsOf = async (linkId: string) => (await h.pools.migrator.query<{ contact_id: string | null }>('SELECT contact_id FROM link_hits WHERE link_id = $1', [linkId])).rows.map((r) => r.contact_id);
  const personalIn = (text: string | undefined | null, link: Link) => [...new Set((text ?? '').match(new RegExp(`${escaped(link.shortUrl)}/[A-Za-z0-9_.~-]+`, 'g')) ?? [])];
  const makeLink = async (name: string) => {
    const out = ok<{ link: Link | null }>(await rest(h, SAM).call('links.create', { name, kind: 'trigger', destination: { url: 'https://acme.example/book-a-table' } }), `the trigger link ${name}`);
    if (!out.link) throw new Error('links.create made no link');
    return out.link;
  };
  const linked = (link: Link) => [
    { type: 'text', props: { text: `Hi {{contact.first_name|there}}, book your table for the tasting evening: ${link.shortUrl}` } },
    { type: 'button', props: { text: 'Book a table', href: link.shortUrl } },
  ];
  const seen = {
    conversation: { status: '', personal: [] as string[], opened: 0, names: false },
    campaign: { shared: [] as boolean[], personal: [] as string[][], hits: [] as (string | null)[] },
    direct: { status: '', shared: false, personal: [] as string[] },
  };
  let people: Readers;
  beforeAll(async () => {
    people = await readers(h, 3);
    const [first, second, third] = people.people;
    if (!first || !second || !third) throw new Error('three readers');
    const from = await sender(h);

    const inMessage = await makeLink('Tasting evening by message');
    const mark = sentMails(h).length;
    const message = await rest(h, SAM).call('conversations.send', { contactId: third.id, channel: 'email', from, subject: 'Your table', body: `Hi Ingrid, book here: ${inMessage.shortUrl}`, purpose: 'marketing' });
    seen.conversation.status = code(message);
    await h.engine?.settle();
    await later(h, MINUTE);
    const carried = sentMails(h)
      .slice(mark)
      .find((m) => m.to.includes(third.email));
    seen.conversation.personal = personalIn(`${carried?.text ?? ''} ${carried?.html ?? ''}`, inMessage);
    const own = seen.conversation.personal[0];
    if (own !== undefined) {
      seen.conversation.opened = (await h.fetch(own, { method: 'GET', headers: BROWSER })).status;
      await h.engine?.settle();
      seen.conversation.names = (await hitsOf(inMessage.id)).includes(third.id);
    }

    const inCampaign = await makeLink('Tasting evening by Campaign');
    const t = await template(h, 'Tasting evening', linked(inCampaign), 'A table at our tasting evening');
    const two = { ...people, ids: [first.id, second.id], emails: [first.email, second.email] };
    const c = await campaign(h, 'Tasting evening invitations', people, { templateId: t.id, subject: 'A table at our tasting evening', audience: { contactIds: two.ids } });
    const { mails } = await sendNow(h, c, two);
    const ofReader = [first, second].map((p) => mails.find((m) => m.to.includes(p.email)));
    seen.campaign.shared = ofReader.map((m) => m?.html?.includes(inCampaign.shortUrl) === true);
    seen.campaign.personal = ofReader.map((m) => personalIn(m?.html, inCampaign));
    for (const m of ofReader) {
      const address = personalIn(m?.html, inCampaign)[0] ?? inCampaign.shortUrl;
      await h.fetch(address, { method: 'GET', headers: BROWSER });
    }
    await h.engine?.settle();
    seen.campaign.hits = await hitsOf(inCampaign.id);

    const inDirect = await makeLink('Tasting evening by template');
    const t2 = await template(h, 'Tasting evening reminder', linked(inDirect), 'Your table is waiting');
    const sent = await rest(h, SAM).call('email.send', { to: first.email, contactId: first.id, from, templateId: t2.id, purpose: 'marketing' });
    seen.direct.status = code(sent);
    if (sent.ok) {
      const row = (await h.pools.admin.query<{ html: string | null }>('SELECT html FROM email_messages WHERE id = $1', [(sent.data as { id: string }).id])).rows[0];
      seen.direct.shared = row?.html?.includes(inDirect.shortUrl) === true;
      seen.direct.personal = personalIn(row?.html, inDirect);
    }
  }, 10 * 60_000);

  it("regression: a trigger link written in a conversation's email goes out as the Contact's own address, and opening it names them", () => {
    expect({ ...seen.conversation, personal: seen.conversation.personal.length }).toEqual({ status: 'ok', personal: 1, opened: 302, names: true });
  });

  it('regression: the Campaign and the template email carry the link, and each click on it is counted', () => {
    expect({ campaign: seen.campaign.shared, hits: seen.campaign.hits.length, direct: [seen.direct.status, seen.direct.shared] }).toEqual({ campaign: [true, true], hits: 2, direct: ['ok', true] });
  });

  it("regression: a Campaign's email carries a trigger link as the shared address, so its clicks name no Contact", () => {
    const [first, second] = people.people;
    expect({ personal: seen.campaign.personal.map((p) => p.length), differ: seen.campaign.personal[0]?.[0] !== seen.campaign.personal[1]?.[0], named: [...seen.campaign.hits].sort() }).toEqual({ personal: [1, 1], differ: true, named: [first?.id, second?.id].sort() });
  });

  it("regression: email.send of a template to a Contact leaves the template's trigger link as the shared address", () => {
    expect(seen.direct.personal.length).toBe(1);
  });
});
