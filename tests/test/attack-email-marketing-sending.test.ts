// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { asRole } from './attack-records.ts';
import {
  ADMIN,
  HOUR,
  MINUTE,
  OWNER,
  SAM,
  allSettled,
  bootMarketing,
  campaign,
  code,
  delivered,
  later,
  mailsTo,
  ok,
  readers,
  rest,
  results,
  sendNow,
  sender,
  sentMails,
  word,
  type Readers,
  type Sent,
} from './attack-email-marketing.ts';

let h: Harness;
const LONG = 10 * 60_000;
const ZONE = 'America/New_York';
const asSam = () => rest(h, SAM);

function local(at: number, zone = ZONE): { day: number; minutes: number } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(at)).map((p) => [p.type, p.value]));
  return { day: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts['weekday'] ?? 'Sun'), minutes: Number(parts['hour']) * 60 + Number(parts['minute']) };
}
const hhmm = (minutes: number) => `${String(Math.floor(minutes / 60) % 24).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

async function settleMails(mark: number, to: Readers, n: number): Promise<number> {
  const end = Date.now() + 60_000;
  for (;;) {
    await h.engine?.settle();
    await h.dispatch?.settle();
    const got = mailsTo(h, mark, to).length;
    if (got >= n || Date.now() > end) return got;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}
async function countNow(mark: number, to: Readers): Promise<number> {
  for (let i = 0; i < 3; i++) {
    await h.engine?.settle();
    await h.dispatch?.settle();
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return mailsTo(h, mark, to).length;
}

beforeAll(async () => {
  h = await bootMarketing();
  await sender(h);
  ok(await rest(h, OWNER).call('settings.general.set', { key: 'general.time-zone', value: ZONE }), 'putting Acme on New York time');
}, LONG);
afterAll(async () => {
  await h?.close();
});

describe("a Campaign's test send", () => {
  const ADDRESSES = ['marisol.ortega@oldmill.example.com', 'desmond.achebe@oldmill.example.com', 'ingrid.halvorsen@oldmill.example.com', 'tobias.lindqvist@oldmill.example.com', 'priya.raghunathan@oldmill.example.com'];
  const seen = { six: '', five: { status: '', mails: 0, marked: 0 }, own: { status: '', to: [] as string[] }, after: { status: '', emails: -1, sends: -1 }, dnd: { status: '', mails: 0, answered: '' }, unsubscribed: '' };
  beforeAll(async () => {
    const one = await readers(h, 1);
    const c = await campaign(h, 'Cider pressing day', one);
    seen.six = code(await asSam().call('email-campaigns.send-test', { id: c.id, to: [...ADDRESSES, 'callum.fairweather@oldmill.example.com'] }));
    let mark = sentMails(h).length;
    const five = await asSam().call('email-campaigns.send-test', { id: c.id, to: ADDRESSES });
    seen.five.status = code(five);
    await h.dispatch?.settle();
    await h.engine?.settle();
    const fiveMails = sentMails(h).slice(mark).filter((m) => m.to.some((a) => ADDRESSES.includes(a)));
    seen.five.mails = fiveMails.length;
    seen.five.marked = fiveMails.filter((m) => m.subject.startsWith('[Test]')).length;
    mark = sentMails(h).length;
    const own = await asSam().call('email-campaigns.send-test', { id: c.id });
    seen.own.status = code(own);
    await h.dispatch?.settle();
    seen.own.to = sentMails(h).slice(mark).flatMap((m) => [...m.to]);
    const after = await asSam().call('email-campaigns.get', { id: c.id });
    seen.after.status = after.ok ? String((after.data as { status: string }).status) : code(after);
    const res = await results(h, c.id);
    seen.after.emails = res.emails;
    seen.after.sends = res.sends.length;
    const quiet = await readers(h, 1);
    const q = quiet.people[0];
    if (!q) throw new Error('one reader');
    ok(await rest(h, ADMIN).call('contacts.dnd.set', { id: q.id, channels: ['email'], on: true }), 'turning email DND on');
    mark = sentMails(h).length;
    const toQuiet = await asSam().call('email-campaigns.send-test', { id: c.id, to: [q.email], contactId: q.id });
    seen.dnd.status = code(toQuiet);
    seen.dnd.answered = toQuiet.ok ? JSON.stringify((toQuiet.data as { emails: { status: string }[] }).emails.map((e) => e.status)) : '';
    seen.dnd.mails = await countNow(mark, quiet);
  }, LONG);

  it('regression: six addresses are refused; five each get one email marked [Test]', () => {
    expect({ six: seen.six, five: seen.five }).toEqual({ six: 'invalid_input', five: { status: 'ok', mails: 5, marked: 5 } });
  });
  it("regression: with no address it goes to the caller's own", () => {
    expect({ status: seen.own.status, one: seen.own.to.length }).toEqual({ status: 'ok', one: 1 });
  });
  it('regression: test sends leave the Campaign a draft with no sends and nothing in its results', () => {
    expect(seen.after).toEqual({ status: 'draft', emails: 0, sends: 0 });
  });
  it('regression: a test to a Contact with email DND on does not reach them', () => {
    expect({ mails: seen.dnd.mails }, JSON.stringify(seen.dnd)).toEqual({ mails: 0 });
  });
});

describe("a Campaign's reply-to and its Contacts picked one by one", () => {
  const seen = { unverified: '', verified: '', replyTo: [] as (string | undefined)[], foreign: { status: '', kept: false }, foreignSent: 0, picked: 0 };
  beforeAll(async () => {
    const from = await sender(h);
    const domain = from.split('@')[1] ?? '';
    const two = await readers(h, 2);
    const t = ok<{ id: string }>(await asSam().call('email-templates.create', { name: `Cider pressing day ${word()}`, subject: 'Cider pressing day', document: [{ type: 'text', props: { text: 'Bring a basket of apples on Saturday.' } }] }), 'a template');
    const base = { name: `Cider pressing day ${word()}`, subject: 'Cider pressing day', from, templateId: t.id, audience: { tags: [two.tag] } };
    seen.unverified = code(await asSam().call('email-campaigns.create', { ...base, replyTo: 'bookings@not-our-domain.example' }));
    const c = await asSam().call('email-campaigns.create', { ...base, replyTo: `bookings@${domain}` });
    seen.verified = code(c);
    if (c.ok) {
      const { mails } = await sendNow(h, c.data as { id: string }, two);
      seen.replyTo = mails.map((m) => m.replyTo);
    }
    const theirs = ok<{ id: string }>(await rest(h, 'Owner of Harbor', 'Birch').call('contacts.create', { firstName: 'Hamish', lastName: 'Abernathy', email: `hamish.abernathy@${word()}.example.com` }), "Birch's Contact");
    const mine = await readers(h, 1);
    const picked = await asSam().call('email-campaigns.create', { ...base, name: `Picked readers ${word()}`, audience: { contactIds: [mine.ids[0], theirs.id] } });
    seen.foreign.status = code(picked);
    if (picked.ok) {
      const id = (picked.data as { id: string }).id;
      seen.foreign.kept = (await h.pools.admin.query<{ kept: boolean }>(`SELECT content::text LIKE '%' || $2 || '%' AS kept FROM campaigns WHERE id = $1`, [id, theirs.id])).rows[0]?.kept === true;
      const mark = sentMails(h).length;
      const sent = ok<Sent>(await asSam().call('email-campaigns.schedule', { id }), 'sending the picked Campaign');
      await allSettled(h, sent);
      seen.picked = mailsTo(h, mark, mine).length;
      seen.foreignSent = sentMails(h).slice(mark).filter((m) => m.to.some((a) => a.startsWith('hamish.abernathy@'))).length;
    }
  }, LONG);

  it('regression: a reply-to off the verified sending domains is refused; one on it goes on every email', () => {
    const domain = (seen.replyTo[0] ?? '').split('@')[1] ?? '';
    expect({ unverified: seen.unverified, verified: seen.verified, replyTo: seen.replyTo }).toEqual({ unverified: 'invalid_input', verified: 'ok', replyTo: [`bookings@${domain}`, `bookings@${domain}`] });
  });
  it("regression: another Sub-account's Contact picked in the audience never gets the email", () => {
    expect(seen.foreignSent).toBe(0);
  });
  it("regression: a Campaign's audience refuses another Sub-account's Contact picked by id, and never keeps it", () => {
    expect({ refused: seen.foreign.status !== 'ok', kept: seen.foreign.kept }).toEqual({ refused: true, kept: false });
  });
});

describe('the email Campaigns list, folders, moves and duplicates', () => {
  const stamp = word();
  const seen = {
    paused: [] as string[],
    sentAsSent: false,
    search: [] as string[],
    pages: { ids: [] as string[], unique: 0, all: 0 },
    moved: { in: [] as string[], undone: '', after: [] as string[] },
    folderDeleted: { status: '', topLevel: false, undone: '', back: false },
    copy: null as Record<string, unknown> | null,
    copyResults: -1,
    source: null as Record<string, unknown> | null,
  };
  beforeAll(async () => {
    const made: string[] = [];
    for (const n of [1, 2, 3, 4, 5, 6]) made.push((await campaign(h, `Orchard letter ${stamp} ${n}`, await readers(h, 1))).id);
    const sentReaders = await readers(h, 1);
    const sent = await campaign(h, `Orchard sent ${stamp}`, sentReaders);
    await sendNow(h, sent, sentReaders);
    const slow = await readers(h, 3);
    const paused = await campaign(h, `Orchard paused ${stamp}`, slow);
    const going = ok<Sent>(await asSam().call('email-campaigns.schedule', { id: paused.id, batch: { size: 1, everyMinutes: 60 } }), 'sending in batches');
    await settleMails(0, slow, 1);
    ok(await asSam().call('email-campaigns.pause', { id: paused.id }), 'pausing');
    void going;
    const pausedList = ok<{ campaigns: { id: string; status: string }[] }>(await asSam().call('email-campaigns.list', { statuses: ['paused'], q: stamp }), 'listing paused');
    seen.paused = pausedList.campaigns.map((c) => c.id);
    const sentList = ok<{ campaigns: { id: string }[] }>(await asSam().call('email-campaigns.list', { statuses: ['sent'], q: stamp }), 'listing sent');
    seen.sentAsSent = sentList.campaigns.some((c) => c.id === sent.id);
    seen.search = ok<{ campaigns: { id: string }[] }>(await asSam().call('email-campaigns.list', { q: `${stamp} 3` }), 'searching').campaigns.map((c) => c.id);
    let cursor: string | null = null;
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) {
      const page: { campaigns: { id: string }[]; nextCursor: string | null } = ok(await asSam().call('email-campaigns.list', { q: stamp, limit: 2, ...(cursor ? { cursor } : {}) }), 'a page');
      ids.push(...page.campaigns.map((c) => c.id));
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    seen.pages = { ids, unique: new Set(ids).size, all: ids.length };
    const folder = ok<{ id: string }>(await asSam().call('email-campaigns.folders.create', { name: `Orchard letters ${stamp}` }), 'a folder');
    ok(await asSam().call('email-campaigns.move', { ids: [made[0], made[1]], folderId: folder.id }), 'moving two');
    seen.moved.in = ok<{ campaigns: { id: string }[] }>(await asSam().call('email-campaigns.list', { folderId: folder.id }), 'the folder').campaigns.map((c) => c.id).sort();
    const entryOf = async (action: string) =>
      (await h.pools.admin.query<{ id: string }>(`SELECT id FROM activity_log WHERE action = $1 ORDER BY at DESC LIMIT 1`, [action])).rows[0]?.id;
    const moveEntry = await entryOf('email-campaigns.move');
    seen.moved.undone = moveEntry === undefined ? 'no entry' : code(await asSam().call('activity-log.undo', { entryId: moveEntry }));
    seen.moved.after = ok<{ campaigns: { id: string }[] }>(await asSam().call('email-campaigns.list', { folderId: folder.id }), 'the folder after undo').campaigns.map((c) => c.id);
    ok(await asSam().call('email-campaigns.move', { ids: [made[2]], folderId: folder.id }), 'moving one');
    seen.folderDeleted.status = code(await rest(h, ADMIN).call('email-campaigns.folders.delete', { id: folder.id }));
    seen.folderDeleted.topLevel = ok<{ campaigns: { id: string }[] }>(await asSam().call('email-campaigns.list', { folderId: 'none', q: `${stamp} 3` }), 'top level').campaigns.some((c) => c.id === made[2]);
    const delEntry = await entryOf('email-campaigns.folders.delete');
    seen.folderDeleted.undone = delEntry === undefined ? 'no entry' : code(await rest(h, ADMIN).call('activity-log.undo', { entryId: delEntry }));
    seen.folderDeleted.back = ok<{ campaigns: { id: string }[] }>(await asSam().call('email-campaigns.list', { folderId: folder.id }), 'the folder back').campaigns.some((c) => c.id === made[2]);
    seen.source = ok<Record<string, unknown>>(await asSam().call('email-campaigns.get', { id: sent.id }), 'the sent Campaign');
    const copy = ok<Record<string, unknown> & { id: string }>(await asSam().call('email-campaigns.duplicate', { id: sent.id }), 'duplicating');
    seen.copy = copy;
    seen.copyResults = (await results(h, copy.id)).emails;
  }, LONG);

  it('regression: the scene: six drafts, one sent and one paused were listed', () => {
    expect(seen.pages.all).toBe(8);
  });
  it('regression: a paused Campaign is listed under paused, and one whose every email went under sent', () => {
    expect({ paused: seen.paused.length, sent: seen.sentAsSent }).toEqual({ paused: 1, sent: true });
  });
  it('regression: the search finds by name, and two at a time the cursor gives each Campaign once', () => {
    expect({ search: seen.search.length, unique: seen.pages.unique }).toEqual({ search: 1, unique: 8 });
  });
  it('regression: a move files Campaigns and its undo takes them back; deleting a folder puts its Campaigns at the top level and its undo puts them back', () => {
    expect({ in: seen.moved.in.length, undone: seen.moved.undone, after: seen.moved.after, folder: seen.folderDeleted }).toEqual({
      in: 2,
      undone: 'ok',
      after: [],
      folder: { status: 'ok', topLevel: true, undone: 'ok', back: true },
    });
  });
  it("regression: a duplicate of a sent Campaign copies its content as a draft named (copy), with no time, sends or results", () => {
    const c = seen.copy ?? {};
    const s = seen.source ?? {};
    expect({ name: c['name'], status: c['status'], scheduledAt: c['scheduledAt'] ?? null, sends: (c['sends'] as unknown[] | undefined)?.length ?? 0, results: seen.copyResults, template: c['templateId'], subject: c['subject'], from: c['from'] }).toEqual({
      name: `${String(s['name'])} (copy)`,
      status: 'draft',
      scheduledAt: null,
      sends: 0,
      results: 0,
      template: s['templateId'],
      subject: s['subject'],
      from: s['from'],
    });
  });
});

describe("the send window and recipients' time zones", () => {
  const seen = { trace: [] as string[], window: { before: -1, after: -1 }, zones: { early: [] as string[], late: [] as string[], now: -1, job: '' } };
  beforeAll(async () => {
    const now = local(h.clock.now());
    const opens = Math.ceil((now.minutes + 120) / 15) * 15;
    if (opens + 60 >= 24 * 60) await later(h, 6 * HOUR);
    const at = local(h.clock.now());
    const from = Math.ceil((at.minutes + 120) / 15) * 15;
    const two = await readers(h, 2);
    const c = await campaign(h, 'Supper club, in its window', two, { sendWindow: { days: [at.day], from: hhmm(from), to: hhmm(from + 60) } });
    const mark = sentMails(h).length;
    const windowSend = ok<Sent>(await asSam().call('email-campaigns.schedule', { id: c.id }), 'sending now inside a window');
    const jobOf = async (sent: Sent) => (await Promise.all(sent.sends.map(async (s) => ok<{ status: string; waitingFor?: unknown }>(await asSam().call('records.bulk.get', { id: s.jobId }), 'reading the send')))).map((j) => `${j.status} ${JSON.stringify(j.waitingFor ?? null)}`).join('; ');
    seen.trace.push(`window ${hhmm(from)}-${hhmm(from + 60)} day ${at.day}, now ${new Date(h.clock.now()).toISOString()} (local ${hhmm(at.minutes)}): ${await jobOf(windowSend)}`);
    seen.window.before = await countNow(mark, two);
    await later(h, (from - at.minutes) * MINUTE + 5 * MINUTE);
    seen.window.after = await settleMails(mark, two, 2);
    seen.trace.push(`after the opening, now ${new Date(h.clock.now()).toISOString()}: ${await jobOf(windowSend)}`);
    if (seen.window.after < 2) {
      await later(h, 30 * MINUTE);
      seen.window.after = await settleMails(mark, two, 2);
    }

    const pair = await readers(h, 2);
    const [west, home] = pair.people;
    if (!west || !home) throw new Error('two readers');
    ok(await rest(h, OWNER).call('contacts.update', { id: west.id, timeZone: 'America/Los_Angeles' }), 'a zone for the reader in Los Angeles');
    const z = await campaign(h, 'Supper club, by zone', pair, { recipientTimeZone: true });
    const zoneMark = sentMails(h).length;
    const when = h.clock.now() + 2 * HOUR;
    const scheduled = ok<Sent>(await asSam().call('email-campaigns.schedule', { id: z.id, at: new Date(when).toISOString() }), 'scheduling by zone');
    await later(h, 2 * HOUR + 5 * MINUTE);
    await countNow(zoneMark, pair);
    seen.zones.early = mailsTo(h, zoneMark, pair).flatMap((m) => [...m.to]);
    await later(h, 3 * HOUR);
    await settleMails(zoneMark, pair, 2);
    seen.trace.push(`zones: scheduled for ${new Date(when).toISOString()}, now ${new Date(h.clock.now()).toISOString()}`);
    seen.zones.late = mailsTo(h, zoneMark, pair).flatMap((m) => [...m.to]);
    seen.zones.job = (await Promise.all(scheduled.sends.map(async (s) => ok<{ status: string; waitingFor?: unknown }>(await asSam().call('records.bulk.get', { id: s.jobId }), 'reading the send')))).map((j) => `${j.status} ${JSON.stringify(j.waitingFor ?? null)}`).join('; ');
    const nowPair = await readers(h, 2);
    if (nowPair.people[0]) ok(await rest(h, OWNER).call('contacts.update', { id: nowPair.people[0].id, timeZone: 'Asia/Tokyo' }), 'a zone in Tokyo');
    const nz = await campaign(h, 'Supper club, now', nowPair, { recipientTimeZone: true });
    const nowMark = sentMails(h).length;
    ok(await asSam().call('email-campaigns.schedule', { id: nz.id }), 'sending now');
    seen.zones.now = await settleMails(nowMark, nowPair, 2);
  }, LONG);

  it('regression: sent now before its window opens, nothing goes until it opens, then every email', () => {
    expect(seen.window, seen.trace.join(' | ')).toEqual({ before: 0, after: 2 });
  });
  it("regression: scheduled by recipients' zones, the reader with no zone gets it at the Sub-account's time and the reader in Los Angeles three hours later", () => {
    const [west, home] = [seen.zones.late.find((a) => a.startsWith('marisol')), seen.zones.late.find((a) => a.startsWith('desmond'))];
    expect({ early: seen.zones.early, late: [west !== undefined, home !== undefined] }, `${seen.zones.job} | ${seen.trace.join(' | ')}`).toEqual({ early: [home], late: [true, true] });
    void seen.trace;
  });
  it("regression: sent now, recipients' zones are not waited for", () => {
    expect(seen.zones.now).toBe(2);
  });
});

describe('pause and resume', () => {
  const seen = {
    paused: { first: 0, whilePaused: 0, resumed: 0, unique: 0, status: '' },
    cancelled: { cancel: '', after: 0, resume: '' },
    kimBatch: '',
    ab: { kimPause: '', samPause: '', winnerWhilePaused: 0, kimResume: '', samResume: '', winnerAfter: 0 },
  };
  beforeAll(async () => {
    const three = await readers(h, 3);
    const c = await campaign(h, 'Harvest supper, an hour apart', three);
    const mark = sentMails(h).length;
    ok(await asSam().call('email-campaigns.schedule', { id: c.id, batch: { size: 1, everyMinutes: 60 } }), 'sending in batches');
    seen.paused.first = await settleMails(mark, three, 1);
    const KIM_SENDS = { rights: { marketing: ['view', 'create', 'edit', 'send'], email: ['view'] } } as const;
    seen.kimBatch = await asRole(h, 'Kim', KIM_SENDS, async () => code(await rest(h, 'Kim').call('email-campaigns.pause', { id: c.id })));
    ok(await asSam().call('email-campaigns.pause', { id: c.id }), 'pausing');
    seen.paused.status = String(ok<{ status: string }>(await asSam().call('email-campaigns.get', { id: c.id }), 'reading').status);
    await later(h, 3 * HOUR);
    seen.paused.whilePaused = await countNow(mark, three);
    ok(await asSam().call('email-campaigns.resume', { id: c.id }), 'resuming');
    await later(h, HOUR + MINUTE);
    await later(h, HOUR + MINUTE);
    seen.paused.resumed = await settleMails(mark, three, 3);
    seen.paused.unique = new Set(mailsTo(h, mark, three).flatMap((m) => [...m.to])).size;

    const more = await readers(h, 3);
    const d = await campaign(h, 'Harvest supper, cancelled while paused', more);
    const dMark = sentMails(h).length;
    ok(await asSam().call('email-campaigns.schedule', { id: d.id, batch: { size: 1, everyMinutes: 60 } }), 'sending in batches');
    await settleMails(dMark, more, 1);
    ok(await asSam().call('email-campaigns.pause', { id: d.id }), 'pausing');
    seen.cancelled.cancel = code(await asSam().call('email-campaigns.cancel', { id: d.id }));
    seen.cancelled.resume = code(await asSam().call('email-campaigns.resume', { id: d.id }));
    await later(h, 3 * HOUR);
    seen.cancelled.after = await countNow(dMark, more);

    const four = await readers(h, 4);
    const ab = await campaign(h, 'Harvest supper, tested', four);
    ok(await asSam().call('email-campaigns.ab-test.set', { id: ab.id, variant: { subject: 'Your seat at the harvest supper' }, testPercent: 50, waitHours: 1, judgeBy: 'opens' }), 'adding the second version');
    const abMark = sentMails(h).length;
    const testing = ok<Sent>(await asSam().call('email-campaigns.schedule', { id: ab.id }), 'sending the test');
    await allSettled(h, testing);
    await delivered(h, mailsTo(h, abMark, four));
    const winnerMark = sentMails(h).length;
    seen.ab.kimPause = await asRole(h, 'Kim', KIM_SENDS, async () => code(await rest(h, 'Kim').call('email-campaigns.pause', { id: ab.id })));
    seen.ab.samPause = code(await asSam().call('email-campaigns.pause', { id: ab.id }));
    await later(h, 2 * HOUR);
    seen.ab.winnerWhilePaused = await countNow(winnerMark, four);
    seen.ab.kimResume = await asRole(h, 'Kim', KIM_SENDS, async () => code(await rest(h, 'Kim').call('email-campaigns.resume', { id: ab.id })));
    seen.ab.samResume = code(await asSam().call('email-campaigns.resume', { id: ab.id }));
    await later(h, MINUTE);
    seen.ab.winnerAfter = await settleMails(winnerMark, four, 2);
  }, LONG);

  it('regression: the scene: the first batch went', () => {
    expect(seen.paused.first).toBe(1);
  });
  it('regression: paused, nothing more goes and it reads paused; resumed, the rest go once each', () => {
    expect(seen.paused).toEqual({ first: 1, whilePaused: 1, resumed: 3, unique: 3, status: 'paused' });
  });
  it('regression: a paused Campaign can be cancelled, and nothing more of it goes', () => {
    expect([seen.cancelled.cancel, seen.cancelled.after]).toEqual(['ok', 1]);
  });
  it("regression: a User who neither sent a Campaign nor is an Admin may not pause its send", () => {
    expect(seen.kimBatch).toBe('forbidden');
  });
  it("regression: the scene: the A/B test's wait was paused (its winner waited) and its winner went once it was resumed", () => {
    expect({ samPause: seen.ab.samPause, whilePaused: seen.ab.winnerWhilePaused, after: seen.ab.winnerAfter }, JSON.stringify(seen.ab)).toEqual({ samPause: 'ok', whilePaused: 0, after: 2 });
  });
  it("regression: only whoever sent an A/B test waiting for its winner, or an Admin, pauses it: anyone else who may send Campaigns is refused", () => {
    expect(seen.ab.kimPause).toBe('forbidden');
  });
});
