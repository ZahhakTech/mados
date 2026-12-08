// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Driver, type Harness } from '../src/index.ts';
import { allDay, book, calendar, contact, freshDay, getBooking, instant, resource, userId, type BookingOut } from './attack-calendars.ts';
import { connectNumber, phone, type MessageOut } from './attack-conversations.ts';
import { fund, readySender, signInState } from './attack-email.ts';
import { deliver, paidInvoice, readInvoice } from './attack-payments.ts';
import { entryOf, tagNamesOf } from './attack-records.ts';
import { enrol, key, live, manual, tag } from './attack-workflows.ts';
import {
  CEDAR,
  CEDAR_ADMIN,
  HOUR,
  DAY,
  MINUTE,
  OWNER,
  account,
  approvedAtOnce,
  autoRuns,
  bringBack,
  cedarId,
  connect,
  connectionRow,
  inTrash,
  ok,
  rest,
  sleep,
  statusOf,
  trash,
  until,
  usd,
  whileInTrash,
} from './attack-deleted-sub-account.ts';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAwPCfAUIBABvyA/3MQfc+AAAAAElFTkSuQmCC';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * MINUTE);
afterAll(async () => {
  await h?.close();
});
afterEach(async () => {
  if (await inTrash(h)) await bringBack(h);
});

let cedarNumber: ReturnType<typeof connectNumber> | null = null;
const numberOfCedar = () => (cedarNumber ??= connectNumber(h, CEDAR));

const errorsSince = (mark: number) => h.unexpectedErrors.slice(mark).map((e) => `${e.tool}: ${e.error instanceof Error ? e.error.message : JSON.stringify(e.error)}`);

const JUNIPER_OWNER = 'Owner of Juniper';
const word = (what: string) => `${what}${randomUUID().slice(0, 6)}`;
const daily = () => {
  const first = Math.ceil((h.clock.now() + HOUR) / HOUR) * HOUR;
  const at = new Date(first).toISOString();
  return { first, rule: { rule: 'FREQ=DAILY', timeZone: 'UTC', startsOn: at.slice(0, 10), startsAt: at.slice(11, 16) } };
};
const nextDaily = (first: number) => first + DAY * Math.max(1, Math.ceil((h.clock.now() - first) / DAY));

const TRASH_WORDS = 'Not sent: its Sub-account was in the trash when it was due to go.';
const PAUSE_WORDS = 'Not sent: its Sub-account was paused when it was due to go.';

async function dueOf(table: 'pending' | 'scheduled_event' | 'dispatch', id: string): Promise<string | null> {
  const match = { pending: 'enrollment_id = $1::uuid', scheduled_event: 'position($1::text in key) > 0', dispatch: 'id = $1::uuid' }[table];
  const { rows } = await h.pools.admin.query<{ due: string }>(`SELECT run_at::text AS due FROM engine.${table} WHERE ${match}`, [id]);
  return rows[0]?.due ?? null;
}
const stepDue = (enrollmentId: string) => dueOf('pending', enrollmentId);
const eventDue = (objectId: string) => dueOf('scheduled_event', objectId);
const sendDue = (messageId: string) => dueOf('dispatch', messageId);

async function waiting(driver: Driver, place: string, who = OWNER) {
  const mark = word('thawed');
  const tagId = key('tag');
  const wf = await live(h, manual([{ id: key('wait'), kind: 'wait', for: { amount: 1, unit: 'hours' } }, tag(mark, tagId)]), driver);
  const contactId = await contact(h, {}, place, who);
  const enrolled = await enrol(h, wf.id, contactId, driver);
  await h.engine?.settle();
  return {
    id: enrolled.id,
    tagged: async () => (await tagNamesOf(h, contactId)).includes(mark),
    state: async () => {
      const { rows } = await h.pools.admin.query<{ status: string; log: { stepId: string; outcome: string }[] }>('SELECT status, log FROM workflow_enrollments WHERE id = $1', [enrolled.id]);
      return { status: rows[0]?.status ?? null, tag: (rows[0]?.log ?? []).filter((entry) => entry.stepId === tagId).map((entry) => entry.outcome) };
    },
  };
}

async function scheduledText(driver: Driver, numberId: string, at: number) {
  const to = phone();
  const who = ok<{ id: string }>(await driver.call('contacts.create', { firstName: 'Later', phone: to }), 'adding a Contact to text later');
  const body = word('Scheduled ');
  const message = ok<MessageOut>(await driver.call('conversations.send', { contactId: who.id, channel: 'sms', channelAccountId: numberId, body, scheduledAt: new Date(at).toISOString() }), 'scheduling a text');
  return {
    id: message.id,
    reached: () => h.fakes.sms.sent.filter((m) => m.to === to && m.body.startsWith(body)).length,
    stands: async () => {
      const m = ok<MessageOut>(await driver.call('conversations.messages.get', { id: message.id }), 'reading the scheduled text');
      return { status: m.status, statusDetail: m.statusDetail };
    },
  };
}

async function dailyReport(driver: Driver) {
  const to = `${word('reports-')}@outside.example`;
  const sections = [{ kind: 'figure', title: 'New Contacts', widget: { type: 'number', title: 'New Contacts', metric: 'contacts.new', period: { preset: 'this-month' } } }];
  const report = ok<{ id: string }>(await driver.call('reports.create', { name: word('Daily '), sections }), 'a report');
  const { first, rule } = daily();
  const schedule = ok<{ id: string }>(await driver.call('reports.schedules.create', { reportId: report.id, rule, recipients: { userIds: [], emails: [to] } }), 'its daily schedule');
  return {
    id: schedule.id,
    first,
    runs: () => runsOf(schedule.id),
    mailed: () => h.fakes.email.sent.filter((m) => m.to.some((address) => address.toLowerCase() === to)).length,
    done: async () => {
      ok(await driver.call('reports.schedules.delete', { id: schedule.id }), 'deleting the schedule');
    },
  };
}

async function runsOf(scheduleId: string): Promise<{ outcome: string; sent: number; reason: string | null }[]> {
  const { rows } = await h.pools.admin.query<{ outcome: string; sent: number; reason: string | null }>('SELECT outcome, sent, reason FROM report_schedule_runs WHERE schedule_id = $1 ORDER BY due_at', [scheduleId]);
  return rows;
}

describe("a deleted Sub-account's waiting texts", () => {
  interface Text extends MessageOut {
    scheduledFor: string | null;
  }
  const text = async (d: Driver, numberId: string, scheduledAt?: number): Promise<Text & { to: string }> => {
    const to = phone();
    const who = ok<{ id: string }>(await d.call('contacts.create', { firstName: 'Volume', phone: to }), 'adding a Contact to text');
    const input = { contactId: who.id, channel: 'sms', channelAccountId: numberId, body: `Volume ${randomUUID().slice(0, 8)}`, ...(scheduledAt === undefined ? {} : { scheduledAt: new Date(scheduledAt).toISOString() }) };
    const operationId = randomUUID();
    for (let attempt = 1; ; attempt++) {
      const answer = await d.call('conversations.send', input, { operationId });
      if (answer.ok || answer.error.code !== 'operation_in_progress' || attempt >= 10) return { ...ok<Text>(answer, 'sending a text'), to };
      await sleep(Math.max(answer.error.retryAfterSeconds ?? 1, 0.2) * 1000);
    }
  };

  it("its waiting texts leave the Account's texts due today, and another Sub-account's text goes on a day they alone had filled", async () => {
    await fund(h, CEDAR);
    await fund(h, 'Acme');
    const acme = rest(h, OWNER, 'Acme');
    const cedar = rest(h, OWNER, CEDAR);
    const cedarLine = await numberOfCedar();
    const acmeLine = await connectNumber(h, 'Acme');
    const volume = async () => ok<{ newAccount: boolean; perDay: number | null; dueToday: number; nextDayAt: string | null }>(await acme.call('conversations.texting-volume.get', {}), "reading Harbor's texting volume in Acme");
    let now = await volume();
    expect(now.newAccount, 'guard: Harbor is a new Account, so its texts a day are counted').toBe(true);
    if (Date.parse(now.nextDayAt ?? '') - h.clock.now() < 3 * MINUTE) {
      await sleep(Date.parse(now.nextDayAt ?? '') - h.clock.now() + 2_000);
      now = await volume();
    }
    const dayEnds = Date.parse(now.nextDayAt ?? '');
    const cap = now.dueToday + 2;
    const harbor = h.world.account('Harbor').id;
    await h.pools.admin.query(
      `INSERT INTO conversations_text_ramps (account_id, per_day, note) VALUES ($1, $2, 'attack-deleted-sub-account')
       ON CONFLICT (account_id) DO UPDATE SET per_day = EXCLUDED.per_day, note = EXCLUDED.note`,
      [harbor, [cap]],
    );
    const waiting: Text[] = [];
    try {
      const later = Math.min(h.clock.now() + 10 * MINUTE, dayEnds - MINUTE);
      waiting.push(await text(cedar, cedarLine.id, later), await text(cedar, cedarLine.id, later));
      expect({ waiting: waiting.map((m) => m.status), dueToday: (await volume()).dueToday - cap }, "guard: Cedar's two texts wait for later today and fill Harbor's day").toEqual({ waiting: ['scheduled', 'scheduled'], dueToday: 0 });
      const held = await text(acme, acmeLine.id);
      waiting.push(held);
      expect(held.status === 'scheduled' && held.scheduledFor !== null && Date.parse(held.scheduledFor) >= dayEnds, `guard: while Cedar stands, Acme's text waits for a later day (${held.status}, ${held.scheduledFor})`).toBe(true);

      await whileInTrash(h, async () => {
        expect((await volume()).dueToday - cap, "in the trash, Cedar's two waiting texts are off Harbor's texts due today").toBe(-2);
        const sent = await text(acme, acmeLine.id);
        expect(sent.status, "Acme's text goes today, on the day only Cedar's waiting texts had filled").not.toBe('scheduled');
        await until(() => h.fakes.sms.sent.find((m) => m.to === sent.to && m.body.startsWith(sent.body)) ?? null, "Acme's text reaching its phone");
        expect((await volume()).dueToday - cap, "and is counted on Harbor's day").toBe(-1);
      });
    } finally {
      if (await inTrash(h)) await bringBack(h);
      for (const m of waiting) await (m.channelAccountId === cedarLine.id ? cedar : acme).call('conversations.scheduled.cancel', { messageId: m.id });
      await h.pools.admin.query('DELETE FROM conversations_text_ramps WHERE account_id = $1', [harbor]);
    }
  }, 8 * MINUTE);
});

describe("a deleted Sub-account's outside calendars", () => {
  const outside = (days: number) => {
    const start = h.clock.now() + days * DAY;
    return { title: `Outside ${days}`, start: new Date(start).toISOString(), end: new Date(start + HOUR).toISOString(), busy: true };
  };

  it("a change in a User's outside calendar is read for a live Sub-account, not while it is in the trash, and again once it is restored", async () => {
    const who = userId(h, CEDAR_ADMIN);
    const connection = await connect(rest(h, CEDAR_ADMIN, CEDAR), 'fake-calendar', 'calendar', approvedAtOnce);
    const first = await h.fakes.calendar.addEvent(who, outside(2));
    expect((await connectionRow(h, connection)).busy, "guard: while Cedar stands, the provider's notice has the connection read again").toEqual([first.id]);
    const second = await whileInTrash(h, async () => {
      const added = await h.fakes.calendar.addEvent(who, outside(3));
      await h.fakes.calendar.reconcile();
      expect((await connectionRow(h, connection)).busy, 'in the trash, neither a notice nor a reconciliation reads its connection from the provider').toEqual([first.id]);
      return added;
    });
    await h.fakes.calendar.reconcile();
    expect((await connectionRow(h, connection)).busy, 'restored, the next reconciliation reads what it missed').toEqual([first.id, second.id].sort());
  }, 5 * MINUTE);

  it("the provider's word that access was taken away is kept while the Sub-account is in the trash: its connection is broken", async () => {
    const who = userId(h, 'Cedar Owner');
    const connection = await connect(rest(h, 'Cedar Owner', CEDAR), 'fake-calendar', 'calendar', approvedAtOnce);
    expect((await connectionRow(h, connection)).status, 'guard: connected while Cedar stands').toBe('connected');
    await whileInTrash(h, async () => {
      await h.fakes.calendar.revoke(who);
      expect((await connectionRow(h, connection)).status, 'the access taken away while Cedar was in the trash').toBe('broken');
    });
  }, 5 * MINUTE);

  it('a booking not yet written outside gets no meeting while its Sub-account is in the trash, and gets it once restored', async () => {
    const d = rest(h, CEDAR_ADMIN, CEDAR);
    const host = userId(h, CEDAR_ADMIN);
    ok(await d.call('calendars.schedules.set', { userId: host, hours: allDay('UTC') }), "setting the host's hours in Cedar");
    await connect(d, 'fake-video', 'video', approvedAtOnce);
    const cal = await calendar(h, { timeZone: 'UTC', hours: allDay('UTC'), assignment: { mode: 'one', userIds: [host], bookerPicks: false }, locations: [{ kind: 'video' }] }, d);
    const day = freshDay(1);
    const meetingOf = (bookingId: string) => h.fakes.video.meetings.find((m) => m.bookingId === bookingId)?.id ?? null;
    const outsideWork = async (bookingId: string) => {
      const { rows } = await h.pools.admin.query<{ done: boolean; tries: number }>('SELECT synced_at IS NOT NULL AS done, sync_attempts AS tries FROM bookings WHERE id = $1', [bookingId]);
      return { done: rows[0]?.done ?? false, tries: rows[0]?.tries ?? 0 };
    };
    const standing = await book(d, { calendarId: cal.id, contactId: await contact(h, {}, CEDAR), start: instant(day, '10:00', 'UTC') }, 'a video booking in Cedar');
    await until(() => meetingOf(standing.id), "guard: a booking's meeting while Cedar stands");

    const provider = h.fakes.video.provider;
    const real = provider.meeting.bind(provider);
    let refused = 0;
    provider.meeting = () => {
      refused++;
      return Promise.reject(Object.assign(new Error('The video provider is down.'), { kind: 'unavailable' }));
    };
    let waiting: BookingOut;
    try {
      waiting = await book(d, { calendarId: cal.id, contactId: await contact(h, {}, CEDAR), start: instant(day, '12:00', 'UTC') }, 'a second video booking in Cedar');
      const id = waiting.id;
      await until(async () => (refused >= 1 && (await outsideWork(id)).tries >= 1 ? true : null), 'the first try, refused by the provider that is down');
    } finally {
      provider.meeting = real;
    }
    const bookingId = waiting.id;
    await whileInTrash(h, async () => {
      await h.pools.migrator.query(`UPDATE bookings SET sync_claimed_until = now() - interval '1 second' WHERE id = $1`, [bookingId]);
      await sleep(2_500);
      expect({ meeting: meetingOf(bookingId), ...(await outsideWork(bookingId)) }, 'in the trash its booking is not tried again and gets no meeting').toEqual({ meeting: null, done: false, tries: 1 });
    });
    await until(() => meetingOf(bookingId), 'the meeting, once Cedar is restored');
    await until(async () => ((await outsideWork(bookingId)).done ? true : null), 'the outside work done, once Cedar is restored');
  }, 6 * MINUTE);

  it("an iCloud sign-in is polled for a live Sub-account, left alone while it is in the trash, and polled again once restored", async () => {
    const asks = () => h.fakes.calendarApis.network.requests.filter((r) => new URL(r.url).hostname.endsWith('icloud.com')).length;
    const asksOver = async (ms: number) => {
      const from = asks();
      await sleep(ms);
      return asks() - from;
    };
    const mark = h.unexpectedErrors.length;
    try {
      await connect(rest(h, OWNER, CEDAR), 'icloud', 'calendar', (url) => h.fakes.calendarApis.icloud.approve(url, userId(h, OWNER)));
    } catch (error) {
      const why = h.unexpectedErrors.slice(mark).map((e) => `${e.tool}: ${e.error instanceof Error ? (e.error.stack ?? e.error.message) : JSON.stringify(e.error)}`);
      throw new Error(`${error instanceof Error ? error.message : String(error)}; what the runtime could not explain meanwhile: ${why.length ? why.join('\n') : 'nothing'}`, { cause: error });
    }
    expect(await asksOver(3_000), "guard: the round asks iCloud for the calendar's changes while Cedar stands").toBeGreaterThan(0);
    await whileInTrash(h, async () => {
      await sleep(1_500);
      expect(await asksOver(3_000), 'in the trash, the round asks iCloud nothing for its sign-in').toBe(0);
    });
    expect(await asksOver(3_000), 'restored, the round takes it up again').toBeGreaterThan(0);
  }, 5 * MINUTE);
});

describe("a deleted Sub-account's public addresses", () => {
  it('its sites, previews, editor, hosted form, custom domain, builder pages, file links, Media addresses and share links answer while it stands, not while it is in the trash, and again once restored', async () => {
    const d = rest(h, OWNER, CEDAR);
    const tag = randomUUID().slice(0, 8);
    const site = ok<{ id: string }>(await d.call('sites.projects.create', { type: 'website', name: `Cedar home ${tag}` }), 'a website in Cedar');
    const published = ok<{ projects: { id: string; live: { url: string } | null }[] }>(await d.call('sites.projects.publish', { id: site.id }), 'publishing it');
    const preview = ok<{ url: string }>(await d.call('sites.previews.create', { projectId: site.id }), 'a preview link').url;
    const editor = ok<{ url: string }>(await d.call('sites.editor.open', { projectId: site.id }), 'opening its editor').url;
    const form = ok<{ id: string }>(await d.call('sites.forms.create', { name: `Quote ${tag}`, fields: [{ key: 'email', label: 'Email', type: 'email' }] }), 'a form in Cedar');
    const hosted = ok<{ url: string | null }>(await d.call('sites.forms.update', { id: form.id, publish: true }), 'publishing the form').url;
    const host = `www.cedar-${tag}.example`;
    const domain = ok<{ id: string; records: { type: string; host: string; value: string }[] }>(await d.call('sites.domains.add', { projectId: site.id, host }), `adding ${host}`);
    h.fakes.dns.publish(domain.records);
    ok(await d.call('sites.domains.verify', { id: domain.id }), `verifying ${host}`);
    const share = ok<{ token: string | null }>(await d.call('sites.projects.share', { id: site.id, on: true }), 'sharing the website').token;
    const page = { format: 1, kind: 'web', body: [{ type: 'section', props: {}, children: [{ type: 'heading', props: { text: 'Hello from Cedar' } }] }] };
    const built = ok<{ id: string }>(await d.call('builder.projects.create', { name: `Cedar page ${tag}`, kind: 'web', pages: [{ path: 'index', document: page }] }), 'a builder page in Cedar');
    const builtLive = ok<{ live: { url: string } | null }>(await d.call('builder.projects.publish', { id: built.id }), 'publishing the builder page').live;
    const builtPreview = ok<{ url: string }>(await d.call('builder.previews.create', { projectId: built.id }), "the builder page's preview link").url;
    const file = ok<{ id: string }>(await d.call('records.files.upload', { recordId: await contact(h, {}, CEDAR), name: 'note.txt', contentType: 'text/plain', contentBase64: Buffer.from('hello').toString('base64') }), 'a file on a Record');
    const fileLink = ok<{ url: string }>(await d.call('records.files.link', { fileId: file.id }), "the file's link").url;
    const media = ok<{ publicUrl: string }>(await d.call('media.files.upload', { name: 'logo.png', contentType: 'image/png', contentBase64: PNG }), 'a Media file').publicUrl;

    const addresses: Record<string, string> = {
      'published site': published.projects.find((p) => p.id === site.id)?.live?.url ?? '',
      'site preview': preview,
      'editor host': new URL('/puck.css', editor).toString(),
      'hosted form': hosted ?? '',
      'custom domain': `https://${host}/`,
      'builder site': builtLive?.url ?? '',
      'builder preview': builtPreview,
      'file link': fileLink,
      'Media address': media,
    };
    const served = async (): Promise<Record<string, boolean>> => {
      const out: Record<string, boolean> = {};
      for (const [what, url] of Object.entries(addresses)) out[what] = (await statusOf(h, url)) === 200;
      out['share link'] = (await rest(h, 'Birch Admin', 'Birch').call('sites.projects.copy', { shareToken: share ?? '', name: `Copy ${randomUUID().slice(0, 6)}` })).ok;
      return out;
    };
    const each = (value: boolean) => Object.fromEntries([...Object.keys(addresses), 'share link'].map((what) => [what, value]));

    expect(await served(), 'guard: every address answers while Cedar stands').toEqual(each(true));
    await whileInTrash(h, async () => {
      expect(await served(), 'in the trash, none of them answers').toEqual(each(false));
    });
    expect(await served(), 'restored, every address answers again').toEqual(each(true));
  }, 8 * MINUTE);
});

describe("a deleted Sub-account's Wallet", () => {
  const setting = (threshold: number, on = true) =>
    account(h).call('wallet.auto-recharge.update', { subAccountId: cedarId(h), on, threshold: usd(threshold), amount: usd(20), monthlyLimit: usd(500) });

  beforeAll(async () => {
    const owner = account(h);
    const made = ok<{ account: { id: string } }>(await owner.call('payments.accounts.connect', { provider: 'fake' }), "connecting Harbor's Payment account");
    ok(await deliver(h, made.account.id, { type: 'account.updated', data: { requirements: [], ready: true, lossesCarriedBy: 'provider' } }), 'the Payment account ready');
    ok(await owner.call('brands.payment-account.set', { brandId: h.world.brand('Harbor Digital').id, paymentAccountId: made.account.id }), 'Harbor Digital sells through it');
    ok(await owner.call('rebilling.set', { target: { subAccountId: cedarId(h) }, item: 'texts', rebill: true, markupBps: 20_000, currency: 'USD' }), 'Harbor rebills Cedar, which opens its Sub-account Wallet');
    ok(await owner.call('wallet.billing-card.set', { subAccountId: cedarId(h), token: 'tok_fake_visa' }), "saving Cedar's card");
  }, 5 * MINUTE);

  it("automatic top-up charges its client's card while it stands, claims no new run while it is in the trash, and charges again once restored", async () => {
    try {
      ok(await setting(10), 'automatic top-up on, with the Wallet under its threshold');
      await h.clock.advance(61_000);
      expect((await autoRuns(h)).map((r) => r.state), "guard: while Cedar stands, a run is charged to its client's card and posted").toEqual(['posted']);

      ok(await setting(1_000), 'a threshold its balance is under again');
      const before = await whileInTrash(h, async () => {
        const runs = await autoRuns(h);
        const charges = h.fakes.payments.sent.length;
        await h.clock.advance(61_000);
        await h.clock.advance(61_000);
        expect({ runs: await autoRuns(h), charged: h.fakes.payments.sent.length - charges }, 'in the trash, no run is claimed and no card is charged').toEqual({ runs, charged: 0 });
        return runs.length;
      });
      await h.clock.advance(61_000);
      expect((await autoRuns(h)).length, 'restored, the sweep charges the next run').toBeGreaterThan(before);
    } finally {
      ok(await setting(1_000, false), 'automatic top-up off');
    }
  }, 6 * MINUTE);

  it('a top-up run already claimed when the Sub-account is deleted still settles: the sweep asks the provider again and posts it', async () => {
    h.fakes.payments.behaveNext('timeout-until-settled');
    ok(await setting(1_000), 'automatic top-up on, with the Wallet under its threshold');
    try {
      await h.clock.advance(1_000);
      const claimed = (await autoRuns(h)).at(-1);
      expect(claimed?.state, 'guard: a run claimed, its charge not known').toBe('charging');
      await whileInTrash(h, async () => {
        h.fakes.payments.settleUnknown();
        await h.clock.advance(61_000);
        await h.clock.advance(61_000);
        expect((await autoRuns(h)).find((r) => r.key === claimed?.key)?.state, 'in the trash, the run it had claimed is asked for again and posted').toBe('posted');
      });
    } finally {
      h.fakes.payments.settleUnknown();
      ok(await setting(1_000, false), 'automatic top-up off');
    }
  }, 6 * MINUTE);

  it('usage it ran up before it was deleted still settles: the next hour close posts its lines while it is in the trash', async () => {
    const unposted = async () => {
      const { rows } = await h.pools.admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM wallet.line l JOIN wallet.balance_row b ON b.kind = 'slice' AND b.sub_account_id = l.sub_account_id AND b.account_id = l.account_id
         WHERE l.sub_account_id = $1 AND l.seq > b.posted_through`,
        [cedarId(h)],
      );
      return rows[0]?.n ?? 0;
    };
    await h.clock.advance(1_000);
    await connectNumber(h, CEDAR);
    await h.engine?.settle();
    expect(await unposted(), 'guard: Cedar has used what the hour close has not posted yet').toBeGreaterThan(0);
    await whileInTrash(h, async () => {
      await h.clock.advance(HOUR);
      expect(await unposted(), 'in the trash, the next hour close posts what it had used').toBe(0);
    });
  }, 6 * MINUTE);
});

describe("a deleted Sub-account's Activity log", () => {
  it("the Account's Activity log leaves out what was changed in a Sub-account while it is in the trash and lists all of it again once it is restored; the entry of the deletion itself shows throughout, with who, when and which Sub-account", async () => {
    const made = [await contact(h, { firstName: 'Logged' }, CEDAR), await contact(h, { firstName: 'Logged too' }, CEDAR)];
    const entries = [await entryOf(h, 'contacts.create', made[0] ?? '', CEDAR), await entryOf(h, 'contacts.create', made[1] ?? '', CEDAR)];
    interface Listed {
      id: string;
      at: string;
      action: string;
      principal: { kind: string; id: string };
      subAccountId?: string | null;
      lines: { recordKind: string; recordId: string }[];
    }
    const list = async (input: Record<string, unknown>) => ok<{ entries: Listed[] }>(await account(h).call('activity-log.list', { wholeAccount: true, ...input }), "reading the Account's Activity log").entries;
    const listed = async () => [(await list({ recordId: made[0] })).map((e) => e.id), (await list({ recordId: made[1] })).map((e) => e.id)];
    const deletion = async () => (await list({ action: 'clients.delete', limit: 50 })).find((e) => e.lines.some((line) => line.recordId === cedarId(h)));
    const whole = async () => (await list({ limit: 200 })).filter((e) => entries.includes(e.id)).length;
    expect({ each: await listed(), inTheWholeLog: await whole() }, 'guard: both are listed while Cedar stands').toEqual({ each: [[entries[0]], [entries[1]]], inTheWholeLog: 2 });

    const before = Date.now();
    const seenInTheTrash = await whileInTrash(h, async () => ({ each: await listed(), inTheWholeLog: await whole(), deletion: await deletion() }));
    const of = seenInTheTrash.deletion;
    expect(
      {
        each: seenInTheTrash.each,
        inTheWholeLog: seenInTheTrash.inTheWholeLog,
        deletion: of === undefined ? 'not listed' : { who: of.principal, when: Date.parse(of.at) >= before - MINUTE && Date.parse(of.at) <= Date.now(), which: of.lines.some((line) => line.recordId === cedarId(h)) },
      },
      `in the trash, neither is listed, and the deletion is: ${JSON.stringify(of)}`,
    ).toEqual({ each: [[], []], inTheWholeLog: 0, deletion: { who: { kind: 'user', id: h.world.user(OWNER).id }, when: true, which: true } });

    expect({ each: await listed(), inTheWholeLog: await whole(), deletion: (await deletion())?.id }, 'restored, both are listed again, and the deletion still is').toEqual({ each: [[entries[0]], [entries[1]]], inTheWholeLog: 2, deletion: of?.id });
  }, 5 * MINUTE);
});

describe("a deleted Sub-account's connected mailboxes", () => {
  it('a Gmail mailbox is checked for a live Sub-account, left alone while it is in the trash even when Gmail pushes new mail, and checked again once restored', async () => {
    const address = `cedar.${randomUUID().slice(0, 8)}@cedar-mail.example`;
    const gmail = h.fakes.gmail;
    const box = ok<{ id: string }>(await rest(h, CEDAR_ADMIN, CEDAR).call('mailboxes.connect', { provider: 'gmail', credentials: { code: gmail.consent(address), state: await signInState(rest(h, CEDAR_ADMIN, CEDAR), 'gmail') } }), 'connecting a Gmail mailbox in Cedar');
    const checked = async () => {
      const { rows } = await h.pools.migrator.query<{ at: Date | null }>('SELECT s.checked_at AS at FROM email_mailboxes mb JOIN mail_sync.sign_ins s ON s.ref = mb.credential_ref WHERE mb.id = $1', [box.id]);
      return rows[0]?.at?.getTime() ?? 0;
    };
    const over = async (ms: number) => {
      const from = { asked: gmail.requests.length, checked: await checked() };
      await sleep(ms);
      return { asked: gmail.requests.length - from.asked, checked: (await checked()) !== from.checked };
    };
    const mail = (n: number) => ({ from: `writer.${n}@example.com`, subject: `Note ${n}`, text: `Note ${n}` });

    await gmail.deliver(address, mail(1));
    const standing = await over(6_000);
    expect({ asked: standing.asked > 0, checked: standing.checked }, 'guard: while Cedar stands, its mailbox is checked and Gmail is asked for its mail').toEqual({ asked: true, checked: true });
    await whileInTrash(h, async () => {
      await sleep(3_000);
      await gmail.deliver(address, mail(2));
      expect(await over(6_000), "in the trash, its mailbox is not checked and Gmail's push starts no pull").toEqual({ asked: 0, checked: false });
    });
    const restored = await over(6_000);
    expect({ asked: restored.asked > 0, checked: restored.checked }, 'restored, the next round takes it up').toEqual({ asked: true, checked: true });
  }, 5 * MINUTE);
});

describe("a deleted Sub-account at Account scope", () => {
  it("an approval waiting in it is in the Account's Needs attention while it stands, left out while it is in the trash, and back once restored", async () => {
    const asked = await h.assistant(OWNER, { subAccount: CEDAR }).driver('mcp').call('media.trash.empty', {});
    const approvalId = asked.ok ? undefined : asked.error.approval?.id;
    if (approvalId === undefined) throw new Error(`the assistant's call in Cedar asked for no approval: ${JSON.stringify(asked)}`);
    const waiting = async () =>
      ok<{ items: { id: string; subAccountId: string | null }[] }>(await account(h).call('needs-attention.list', { wholeAccount: true }), "reading the Account's Needs attention")
        .items.filter((item) => item.id === `approval:${approvalId}`)
        .map((item) => item.subAccountId);
    expect(await waiting(), "guard: while Cedar stands, the Account's list holds its waiting approval").toEqual([cedarId(h)]);
    await whileInTrash(h, async () => {
      expect(await waiting(), 'in the trash, its waiting approval is left out').toEqual([]);
    });
    expect(await waiting(), 'restored, it is listed again').toEqual([cedarId(h)]);
  }, 5 * MINUTE);

  it("an Account rollup over it is emailed while it stands, reads nothing of it while it is in the trash (the run is skipped), and is emailed again once restored", async () => {
    const tag = randomUUID().slice(0, 8);
    const to = `rollup-${tag}@outside.example`;
    const sections = [{ kind: 'figure', title: 'New Contacts', widget: { type: 'number', title: 'New Contacts', metric: 'contacts.new', period: { preset: 'this-month' } } }];
    const report = ok<{ id: string }>(await account(h).call('reports.create', { name: `Rollup of Cedar ${tag}`, sections }), "Harbor's rollup report");
    const first = Math.ceil((h.clock.now() + HOUR) / HOUR) * HOUR;
    const at = new Date(first).toISOString();
    const rule = { rule: 'FREQ=DAILY', timeZone: 'UTC', startsOn: at.slice(0, 10), startsAt: at.slice(11, 16) };
    const schedule = ok<{ id: string }>(await account(h).call('reports.schedules.create', { reportId: report.id, rule, recipients: { userIds: [], emails: [to] }, clientIds: [cedarId(h)] }), 'its daily schedule over Cedar alone');
    const runs = async () => {
      const { rows } = await h.pools.admin.query<{ outcome: string }>('SELECT outcome FROM report_schedule_runs WHERE schedule_id = $1 ORDER BY due_at', [schedule.id]);
      return rows.map((r) => r.outcome);
    };
    const ran = async (n: number, what: string) => until(async () => ((await runs()).length >= n ? true : null), what);
    const mailed = () => h.fakes.email.sent.filter((m) => m.to.some((address) => address.toLowerCase() === to)).length;
    try {
      await h.clock.advance(first - h.clock.now() + MINUTE);
      await ran(1, "the first day's run");
      expect({ runs: await runs(), mailed: mailed() }, "guard: while Cedar stands, the rollup sums it and is emailed").toEqual({ runs: ['sent'], mailed: 1 });
      await whileInTrash(h, async () => {
        await h.clock.advance(DAY);
        await ran(2, "the second day's run");
        expect({ runs: await runs(), mailed: mailed() }, 'in the trash, the rollup reaches no Sub-account: the run is skipped and nothing is emailed').toEqual({ runs: ['sent', 'skipped'], mailed: 1 });
      });
      await h.clock.advance(DAY);
      await ran(3, "the third day's run");
      expect({ runs: await runs(), mailed: mailed() }, 'restored, the rollup sums it again and is emailed').toEqual({ runs: ['sent', 'skipped', 'sent'], mailed: 2 });
    } finally {
      ok(await account(h).call('reports.schedules.delete', { id: schedule.id }), 'deleting the schedule');
    }
  }, 6 * MINUTE);
});

describe('a Sub-account in the trash is frozen: nothing runs, and nothing is lost', () => {
  let number: { id: string; number: string };
  let from = '';
  const d = () => rest(h, OWNER, CEDAR);
  const person = async (firstName: string) => {
    const to = phone();
    const id = ok<{ id: string }>(await d().call('contacts.create', { firstName, phone: to, email: `${word('p')}@example.com` }), `adding ${firstName} in Cedar`).id;
    return { id, phone: to };
  };

  interface Due {
    id: string;
    dueAt: number;
    happened(): Promise<boolean>;
    done(): Promise<void>;
  }
  type Scenario = () => Promise<() => Promise<Due>>;

  beforeAll(async () => {
    await fund(h, CEDAR);
    number = await numberOfCedar();
    const sender = await readySender(h, CEDAR);
    ok(await rest(h, CEDAR_ADMIN, CEDAR).call('email-senders.update', { id: sender.id, default: 'sub-account' }), "making it Cedar's default sender");
    from = sender.address;
  }, 5 * MINUTE);

  const workflowWait: Scenario = async () => {
    const mark = word('thawed');
    const wf = await live(h, manual([{ id: key('wait'), kind: 'wait', for: { amount: 1, unit: 'hours' } }, tag(mark)]), d());
    const standing = await contact(h, {}, CEDAR);
    await enrol(h, wf.id, standing, d());
    await h.clock.advance(2 * HOUR);
    expect(await tagNamesOf(h, standing), 'guard: while Cedar stands, the step after the wait runs when the hour is up').toContain(mark);
    return async () => {
      const frozen = await contact(h, {}, CEDAR);
      const enrolled = await enrol(h, wf.id, frozen, d());
      return { id: enrolled.id, dueAt: h.clock.now() + HOUR, happened: async () => (await tagNamesOf(h, frozen)).includes(mark), done: () => Promise.resolve() };
    };
  };

  const routineRun: Scenario = async () => {
    const { first, rule } = daily();
    const made = ok<{ id: string }>(await d().call('routines.create', { name: word('Daily list '), task: "List yesterday's new Contacts.", schedule: rule, grant: { tools: ['contacts.list'] } }), 'a daily Routine in Cedar');
    h.fakes.ai.script([{ text: 'Nobody new yesterday.' }]);
    await h.clock.advance(first - h.clock.now() + MINUTE);
    await until(async () => (ok<{ runs: { status: string }[] }>(await d().call('routines.get', { id: made.id }), 'opening the Routine').runs.some((r) => r.status === 'done') ? true : null), 'guard: the first daily run while Cedar stands');
    return () => {
      const calls = h.fakes.ai.calls.length;
      h.fakes.ai.script([{ text: 'Nobody new yesterday.' }]);
      return Promise.resolve({
        id: made.id,
        dueAt: nextDaily(first),
        happened: () => Promise.resolve(h.fakes.ai.calls.length > calls),
        done: async () => {
          h.fakes.ai.script([]);
          ok(await d().call('routines.delete', { id: made.id }), 'deleting the Routine');
        },
      });
    };
  };

  const reportSchedule: Scenario = async () => {
    const to = `${word('reports-')}@outside.example`;
    const sections = [{ kind: 'figure', title: 'New Contacts', widget: { type: 'number', title: 'New Contacts', metric: 'contacts.new', period: { preset: 'this-month' } } }];
    const report = ok<{ id: string }>(await d().call('reports.create', { name: word('Daily '), sections }), 'a report in Cedar');
    const { first, rule } = daily();
    const schedule = ok<{ id: string }>(await d().call('reports.schedules.create', { reportId: report.id, rule, recipients: { userIds: [], emails: [to] } }), 'its daily schedule');
    const mailed = () => h.fakes.email.sent.filter((m) => m.to.some((address) => address.toLowerCase() === to)).length;
    await h.clock.advance(first - h.clock.now() + MINUTE);
    await until(() => (mailed() === 1 ? true : null), 'guard: the first daily run emailed while Cedar stands');
    return () => {
      const before = mailed();
      return Promise.resolve({
        id: schedule.id,
        dueAt: nextDaily(first),
        happened: () => Promise.resolve(mailed() > before),
        done: async () => {
          ok(await d().call('reports.schedules.delete', { id: schedule.id }), 'deleting the schedule');
        },
      });
    };
  };

  const bookingReminder: Scenario = async () => {
    const room = await resource(h, 'UTC', allDay('UTC'), d());
    const cal = await calendar(h, { timeZone: 'UTC', resources: { pick: 'all', resourceIds: [room] } }, d());
    const mark = word('remind');
    ok(await d().call('calendars.reminders.set', { calendarId: cal.id, reminders: [{ minutesBefore: 60, channel: 'sms', channelAccountId: number.id, body: `Reminder ${mark}` }], window: null }), 'a text reminder an hour before');
    const texts = (to: string) => h.fakes.sms.sent.filter((m) => m.to === to && m.body.includes(mark)).length;
    const booked = async (who: { id: string }) => {
      const start = new Date(Math.ceil((h.clock.now() + 3 * HOUR) / HOUR) * HOUR).toISOString();
      return book(d(), { calendarId: cal.id, contactId: who.id, start }, 'a booking in Cedar');
    };
    const ada = await person('Ada');
    const first = await booked(ada);
    await h.clock.advance(Date.parse(first.start) - HOUR - h.clock.now() + 5 * MINUTE);
    expect(texts(ada.phone), 'guard: while Cedar stands, the reminder goes an hour before').toBe(1);
    return async () => {
      const bea = await person('Bea');
      const second = await booked(bea);
      return { id: second.id, dueAt: Date.parse(second.start) - HOUR, happened: () => Promise.resolve(texts(bea.phone) > 0), done: () => Promise.resolve() };
    };
  };

  it('nothing of its own runs while it is in the trash: no workflow step, no Routine run, no report email and no booking reminder that comes due then', async () => {
    const routine = await routineRun();
    const report = await reportSchedule();
    const reminder = await bookingReminder();
    const step = await workflowWait();
    const due = { routine: await routine(), report: await report(), reminder: await reminder(), step: await step() };
    try {
      await whileInTrash(h, async () => {
        const times = Object.values(due).map((x) => x.dueAt).sort((a, b) => a - b);
        for (const at of times) await h.clock.advance(Math.max(0, at - h.clock.now()) + 5 * MINUTE);
        await sleep(2_000);
        expect(
          { step: await due.step.happened(), routine: await due.routine.happened(), report: await due.report.happened(), reminder: await due.reminder.happened() },
          'in the trash, nothing that came due ran',
        ).toEqual({ step: false, routine: false, report: false, reminder: false });
      });
    } finally {
      for (const x of Object.values(due)) await x.done();
    }
  }, 8 * MINUTE);

  it('regression: an Enrollment whose step comes due while its Sub-account is in the trash waits at that step, with nothing run, skipped or sent meanwhile, and goes on from it once the Sub-account is restored and resumed', async () => {
    const step = await waiting(d(), CEDAR);
    const errors = h.unexpectedErrors.length;
    const sent = () => h.fakes.sms.sent.length + h.fakes.email.sent.length;
    const before = sent();
    expect({ ...(await step.state()), parked: (await stepDue(step.id)) === 'infinity' }, 'guard: while Cedar stands, the Enrollment waits out its hour on a timer').toEqual({ status: 'active', tag: [], parked: false });
    await whileInTrash(h, async () => {
      await h.clock.advance(HOUR + 5 * MINUTE);
      await sleep(1_000);
      expect({ ...(await step.state()), due: await stepDue(step.id), sent: sent() - before }, 'in the trash, its hour up, the Enrollment waits at its step: nothing run, skipped or sent').toEqual({ status: 'active', tag: [], due: 'infinity', sent: 0 });
    });
    await h.engine?.settle();
    await until(async () => ((await step.state()).status === 'active' ? null : true), 'the Enrollment going on once Cedar works again');
    expect({ ...(await step.state()), tagged: await step.tagged(), left: await stepDue(step.id) }, 'restored and resumed, it goes on from that step: the Contact is tagged, once, and the Enrollment is finished').toEqual({ status: 'finished', tag: ['done'], tagged: true, left: null });
    expect(errorsSince(errors), 'and neither the engine nor the dispatcher met an error on the way').toEqual([]);
  }, 5 * MINUTE);

  it('regression: a Routine whose daily time passes three times while its Sub-account is in the trash runs nothing late once it is restored, keeps one run for the time it missed (not one for each), and runs once at its next time', async () => {
    const due = await (await routineRun())();
    const errors = h.unexpectedErrors.length;
    const calls = h.fakes.ai.calls.length;
    const runs = async () => (await h.pools.admin.query<{ status: string }>('SELECT status FROM ai_routine_runs WHERE routine_id = $1 ORDER BY started_at', [due.id])).rows.map((r) => r.status);
    const seen = async () => ({ runs: await runs(), asked: h.fakes.ai.calls.length - calls });
    try {
      expect(await runs(), 'guard: its first daily run, while Cedar stood').toEqual(['done']);
      await whileInTrash(h, async () => {
        await h.clock.advance(due.dueAt - h.clock.now() + 2 * DAY + 5 * MINUTE);
        await sleep(1_000);
        expect({ ...(await seen()), due: await eventDue(due.id) }, 'in the trash, three of its daily times passed: nothing ran, and its due event waits').toEqual({ runs: ['done'], asked: 0, due: 'infinity' });
      });
      await h.engine?.settle();
      await until(async () => ((await eventDue(due.id)) === 'infinity' ? null : true), 'its due event put back once Cedar works again');
      await h.clock.advance(5 * MINUTE);
      await sleep(2_000);
      expect(await seen(), 'restored and resumed, it runs nothing late: one run is kept as not run for the time it missed, not one for each, and the model is not asked').toEqual({ runs: ['done', 'refused'], asked: 0 });
      await h.clock.advance(nextDaily(due.dueAt) - h.clock.now() + MINUTE);
      await until(async () => ((await runs()).filter((status) => status === 'done').length >= 2 ? true : null), 'its next daily run');
      await sleep(1_000);
      expect(await seen(), 'and it runs once at its next daily time').toEqual({ runs: ['done', 'refused', 'done'], asked: 1 });
      expect(errorsSince(errors), 'with no engine or dispatcher error on the way').toEqual([]);
    } finally {
      await due.done();
    }
  }, 6 * MINUTE);

  it('regression: a Routine keeps one run for the time it missed while its Sub-account was in the trash, not run and saying why, and asks no model for it', async () => {
    const due = await (await routineRun())();
    const calls = h.fakes.ai.calls.length;
    try {
      await whileInTrash(h, async () => {
        await h.clock.advance(due.dueAt - h.clock.now() + 5 * MINUTE);
      });
      await h.engine?.settle();
      await until(async () => ((await eventDue(due.id)) === 'infinity' ? null : true), 'its due event put back once Cedar works again');
      await h.clock.advance(MINUTE);
      const kept = ok<{ runs: { status: string }[] }>(await d().call('routines.get', { id: due.id }), 'opening the Routine').runs;
      const missed = kept.filter((run) => run.status !== 'done');
      expect(
        { asked: h.fakes.ai.calls.length - calls, runs: kept.length, missed: missed.map((run) => run.status), saysWhy: missed.every((run) => /in the trash or paused/.test(JSON.stringify(run))) },
        `one run is kept for the missed time, which did not run and says why: ${JSON.stringify(missed).slice(0, 500)}`,
      ).toEqual({ asked: 0, runs: 2, missed: ['refused'], saysWhy: true });
    } finally {
      await due.done();
    }
  }, 6 * MINUTE);

  it('regression: a report schedule whose daily time passes three times while its Sub-account is in the trash keeps one skipped run saying why, emails nothing late, and emails once at its next time', async () => {
    const due = await (await reportSchedule())();
    const errors = h.unexpectedErrors.length;
    const runs = () => runsOf(due.id);
    try {
      expect(await runs(), 'guard: its first daily run, while Cedar stood').toEqual([{ outcome: 'sent', sent: 1, reason: null }]);
      await whileInTrash(h, async () => {
        await h.clock.advance(due.dueAt - h.clock.now() + 2 * DAY + 5 * MINUTE);
        await sleep(1_000);
        expect({ runs: (await runs()).length, emailed: await due.happened(), due: await eventDue(due.id) }, 'in the trash, three of its daily times passed: nothing ran, and its due event waits').toEqual({ runs: 1, emailed: false, due: 'infinity' });
      });
      await h.engine?.settle();
      await until(async () => ((await runs()).length >= 2 ? true : null), 'the missed run kept once Cedar works again');
      await h.clock.advance(5 * MINUTE);
      await sleep(2_000);
      expect({ runs: await runs(), emailed: await due.happened() }, 'restored and resumed: one skipped run for the three times it missed, saying why, and no report emailed late').toEqual({
        runs: [
          { outcome: 'sent', sent: 1, reason: null },
          { outcome: 'skipped', sent: 0, reason: expect.stringMatching(/in the trash/) as unknown },
        ],
        emailed: false,
      });
      await h.clock.advance(nextDaily(due.dueAt) - h.clock.now() + MINUTE);
      await until(async () => ((await runs()).length >= 3 && (await due.happened()) ? true : null), 'its next daily run, emailed');
      expect((await runs()).map((run) => `${run.outcome} ${run.sent}`), 'and it goes on from its next daily time, emailed once').toEqual(['sent 1', 'skipped 0', 'sent 1']);
      expect(errorsSince(errors), 'with no engine or dispatcher error on the way').toEqual([]);
    } finally {
      await due.done();
    }
  }, 6 * MINUTE);

  it("regression: a booking's reminder whose time passes while its Sub-account is in the trash is dropped, and kept as dropped with why: it is not sent late, with the booking still ahead", async () => {
    const due = await (await bookingReminder())();
    const errors = h.unexpectedErrors.length;
    const reminders = async () => (await getBooking(h, due.id, d())).reminders.map((r) => ({ status: r.status, detail: r.detail }));
    expect(await reminders(), 'guard: its reminder waits for an hour before the booking').toEqual([{ status: 'queued', detail: null }]);
    await whileInTrash(h, async () => {
      await h.clock.advance(due.dueAt - h.clock.now() + 5 * MINUTE);
      await sleep(1_000);
      expect({ texted: await due.happened(), due: await eventDue(due.id) }, "in the trash, the reminder's time passed: no text, and its due event waits").toEqual({ texted: false, due: 'infinity' });
    });
    await h.engine?.settle();
    const settled = await until(async () => {
      const now = await reminders();
      return now.some((r) => r.status === 'queued') ? null : now;
    }, 'the missed reminder settled once Cedar works again');
    await h.clock.advance(5 * MINUTE);
    await sleep(2_000);
    expect({ reminders: settled, texted: await due.happened(), left: await eventDue(due.id) }, 'restored and resumed with the booking still ahead: the reminder is kept as dropped, saying why, and no text goes late').toEqual({
      reminders: [{ status: 'dropped', detail: expect.stringMatching(/in the trash/) as unknown }],
      texted: false,
      left: null,
    });
    expect(errorsSince(errors), 'with no engine or dispatcher error on the way').toEqual([]);
  }, 6 * MINUTE);

  it("regression: an opt-out texted to its number while the Sub-account is in the trash is taken (the carrier is not answered an error) and is in the Contact's ledger once restored", async () => {
    const withdrawn = async (contactId: string) =>
      ok<{ entries: { kind: string }[] }>(await d().call('consent.list', { contactId }), 'reading the consent ledger').entries.some((e) => e.kind === 'withdrawal');
    const stop = async (sender: string) => (await h.fakes.sms.receive({ from: sender, to: number.number, body: 'STOP' })).status;
    const ada = await person('Ada');
    await stop(ada.phone);
    expect(await withdrawn(ada.id), "guard: while Cedar stands, a STOP is written to the Contact's ledger").toBe(true);

    const bea = await person('Bea');
    const answered = await whileInTrash(h, () => stop(bea.phone));
    await h.clock.advance(5 * MINUTE);
    expect({ carrierAnsweredOk: answered >= 200 && answered < 300, inLedger: await withdrawn(bea.id) }, `restored, the STOP that arrived in the trash (answered ${answered}) is in her ledger`).toEqual({ carrierAnsweredOk: true, inLedger: true });
  }, 6 * MINUTE);

  it('regression: a bounce its email provider reports while the Sub-account is in the trash suppresses the address, as seen once restored', async () => {
    const send = async (to: string) => {
      ok(await d().call('email.send', { to, from, subject: 'Hello', text: 'Hello there.', purpose: 'informational:notice' }), `emailing ${to} from Cedar`);
      return (await until(() => h.fakes.email.sent.find((m) => m.to.includes(to)) ?? null, `the provider taking the email to ${to}`)).id;
    };
    const bounced = async (to: string) =>
      ok<{ suppressions: { reason: string }[] }>(await d().call('email-suppressions.list', { address: to }), `listing ${to}'s suppressions`).suppressions.some((x) => x.reason === 'bounce');
    const first = `${word('bounce-')}@example.com`;
    await h.fakes.email.report(await send(first), 'bounced', { bounce: 'permanent-other' });
    expect(await bounced(first), 'guard: while Cedar stands, a hard bounce suppresses the address').toBe(true);

    const second = `${word('bounce-')}@example.com`;
    const providerId = await send(second);
    await whileInTrash(h, () => h.fakes.email.report(providerId, 'bounced', { bounce: 'permanent-other' }));
    await h.clock.advance(5 * MINUTE);
    expect(await bounced(second), 'restored, the bounce that arrived in the trash suppresses the address').toBe(true);
  }, 6 * MINUTE);

  it("regression: a refund its payment provider reports while the Sub-account is in the trash is taken, and is on the invoice once restored", async () => {
    const refundOf = (payment: { providerPaymentId: string | null; paymentAccountId: string | null; amount: { amountMicros: number; currency: string } }) =>
      deliver(h, payment.paymentAccountId ?? '', { type: 'refund.succeeded', data: { paymentId: payment.providerPaymentId, refundId: `re_dashboard_${randomUUID()}`, amountMicros: payment.amount.amountMicros, currency: payment.amount.currency } });
    const refunded = async (id: string) => (await readInvoice(h, id, CEDAR)).amountRefunded.amountMicros;
    const first = await paidInvoice(h, { subAccount: CEDAR });
    ok(await refundOf(first.payment), "the provider's refund event while Cedar stands");
    await h.engine?.settle();
    expect(await refunded(first.invoice.id), "guard: while Cedar stands, a refund made in the provider's dashboard is on the invoice").toBe(first.payment.amount.amountMicros);

    const second = await paidInvoice(h, { subAccount: CEDAR });
    const taken = await whileInTrash(h, () => refundOf(second.payment));
    ok(taken, "the provider's refund event while Cedar is in the trash");
    await h.clock.advance(5 * MINUTE);
    expect(await refunded(second.invoice.id), 'restored, the refund that arrived in the trash is on the invoice').toBe(second.payment.amount.amountMicros);
  }, 6 * MINUTE);

  const pause = async () => ok(await account(h).call('clients.pause', { id: cedarId(h) }), 'pausing Cedar');
  const resume = async () => ok(await account(h).call('clients.resume', { id: cedarId(h) }), 'resuming Cedar');
  const standing = async () => {
    if (await inTrash(h)) await bringBack(h);
    else await resume();
  };

  const trio = async () => {
    const step = await waiting(d(), CEDAR);
    const text = await scheduledText(d(), number.id, h.clock.now() + 30 * MINUTE);
    const report = await dailyReport(d());
    return {
      step,
      text,
      report,
      dueBy: report.first + MINUTE,
      ran: async () => ({ step: (await step.state()).tag, texted: text.reached(), runs: (await report.runs()).map((run) => run.outcome), emailed: report.mailed() }),
      due: async () => ({ step: await stepDue(step.id), text: await sendDue(text.id), report: await eventDue(report.id) }),
      wentOn: async () => ((await step.state()).status !== 'active' && (await report.runs()).length >= 1 && !['scheduled', 'queued'].includes((await text.stands()).status) ? true : null),
    };
  };
  const NOTHING_RAN = { step: [], texted: 0, runs: [], emailed: 0 };
  const ALL_PARKED = { step: 'infinity', text: 'infinity', report: 'infinity' };

  it('a scheduled text whose time passes while its Sub-account is in the trash is not sent late: it ends blocked, saying why; one whose time comes later is not touched and goes at its time', async () => {
    const errors = h.unexpectedErrors.length;
    const laterAt = h.clock.now() + 12 * HOUR;
    const soon = await scheduledText(d(), number.id, h.clock.now() + 30 * MINUTE);
    const later = await scheduledText(d(), number.id, laterAt);
    await whileInTrash(h, async () => {
      await h.clock.advance(35 * MINUTE);
      await sleep(1_000);
      expect({ soon: soon.reached(), later: later.reached(), soonDue: await sendDue(soon.id), laterParked: (await sendDue(later.id)) === 'infinity' }, "in the trash, the first text's time passed: neither went, the first waits and the later one is not touched").toEqual({
        soon: 0,
        later: 0,
        soonDue: 'infinity',
        laterParked: false,
      });
    });
    await h.engine?.settle();
    const stopped = await until(async () => {
      const now = await soon.stands();
      return now.status === 'scheduled' || now.status === 'queued' ? null : now;
    }, 'the missed text settled once Cedar works again');
    expect({ ...stopped, reached: soon.reached(), left: await sendDue(soon.id) }, 'restored and resumed, the text that missed its time is blocked, saying why, and never sent').toEqual({ status: 'blocked', statusDetail: TRASH_WORDS, reached: 0, left: null });
    expect({ status: (await later.stands()).status, reached: later.reached() }, 'the later one still waits for its time').toEqual({ status: 'scheduled', reached: 0 });
    await h.clock.advance(laterAt - h.clock.now() + MINUTE);
    await until(() => (later.reached() === 1 ? true : null), 'the later text going at its time');
    expect({ soon: soon.reached(), later: later.reached(), laterStatus: (await later.stands()).status === 'blocked' ? 'blocked' : 'went' }, 'and goes at its time, once').toEqual({ soon: 0, later: 1, laterStatus: 'went' });
    expect(errorsSince(errors), 'with no engine or dispatcher error on the way').toEqual([]);
  }, 5 * MINUTE);

  it("a paused Sub-account's due work waits as in the trash: nothing runs while it is paused, and once resumed its Enrollment goes on, its text is blocked as due while it was paused, and its report keeps one skipped run and goes on from its next time", async () => {
    const errors = h.unexpectedErrors.length;
    const work = await trio();
    try {
      await pause();
      await h.clock.advance(work.dueBy - h.clock.now());
      await sleep(1_000);
      expect({ ran: await work.ran(), due: await work.due() }, 'paused, with all three past due: nothing ran, and each waits').toEqual({ ran: NOTHING_RAN, due: ALL_PARKED });
      await resume();
      await h.engine?.settle();
      await until(work.wentOn, "Cedar's work going on once it is resumed");
      expect({ ran: await work.ran(), text: await work.text.stands(), why: (await work.report.runs())[0]?.reason }, 'resumed: the step ran, the text is blocked saying it was paused, and the report kept its missed run as skipped').toEqual({
        ran: { step: ['done'], texted: 0, runs: ['skipped'], emailed: 0 },
        text: { status: 'blocked', statusDetail: PAUSE_WORDS },
        why: expect.stringMatching(/paused/) as unknown,
      });
      await h.clock.advance(nextDaily(work.report.first) - h.clock.now() + MINUTE);
      await until(() => (work.report.mailed() === 1 ? true : null), "the report's next daily run, emailed");
      expect((await work.report.runs()).map((run) => run.outcome), 'and the report goes on from its next daily time').toEqual(['skipped', 'sent']);
      expect(errorsSince(errors), 'with no engine or dispatcher error on the way').toEqual([]);
    } finally {
      await standing();
      await work.report.done();
    }
  }, 6 * MINUTE);

  it("regression: an App's event webhook goes from a paused Sub-account, once, while its own scheduled text, past due, waits", async () => {
    const hook = word('paused-hook-');
    const subscription = ok<{ id: string }>(await d().call('webhooks.subscriptions.create', { events: ['contact.created'], url: h.fakes.hooks.url(hook) }), "subscribing an address to Cedar's new Contacts");
    const delivered = () => h.fakes.hooks.received(hook).length;
    try {
      await person('Ada');
      await until(() => (delivered() >= 1 ? true : null), 'guard: while Cedar stands, a Contact added there is delivered to the address');
      const text = await scheduledText(d(), number.id, h.clock.now() + 10 * MINUTE);
      await pause();
      await h.clock.advance(15 * MINUTE);
      const before = delivered();
      await person('Bea');
      await h.engine?.settle();
      await sleep(3_000);
      expect({ delivered: delivered() - before, texted: text.reached(), due: await sendDue(text.id) }, 'delivered once while Cedar is paused, as its own scheduled text, past due, waits').toEqual({ delivered: 1, texted: 0, due: 'infinity' });
    } finally {
      await standing();
      await d().call('webhooks.subscriptions.delete', { id: subscription.id });
    }
  }, 5 * MINUTE);

  it('restored from the trash but not resumed, a Sub-account is still paused: nothing runs and its work stays parked; resumed, the Enrollment goes on, the text is blocked as due in the trash, and the report keeps one skipped run', async () => {
    const errors = h.unexpectedErrors.length;
    const work = await trio();
    try {
      await trash(h);
      await h.clock.advance(work.dueBy - h.clock.now());
      await sleep(1_000);
      expect({ ran: await work.ran(), due: await work.due() }, 'guard: in the trash, with all three past due: nothing ran, and each waits').toEqual({ ran: NOTHING_RAN, due: ALL_PARKED });
      ok(await account(h).call('clients.restore', { id: cedarId(h) }), 'restoring Cedar, which leaves it paused');
      await h.clock.advance(10 * MINUTE);
      await sleep(2_000);
      expect({ ran: await work.ran(), due: await work.due() }, 'restored and not resumed: still nothing ran, and each still waits').toEqual({ ran: NOTHING_RAN, due: ALL_PARKED });
      await resume();
      await h.engine?.settle();
      await until(work.wentOn, "Cedar's work going on once it is resumed");
      expect({ ran: await work.ran(), text: await work.text.stands(), parked: Object.values(await work.due()).filter((due) => due === 'infinity').length }, 'resumed: the step ran, the text is blocked saying it was due in the trash, the report kept its missed run as skipped, and nothing is left parked').toEqual({
        ran: { step: ['done'], texted: 0, runs: ['skipped'], emailed: 0 },
        text: { status: 'blocked', statusDetail: TRASH_WORDS },
        parked: 0,
      });
      expect(errorsSince(errors), 'with no engine or dispatcher error on the way').toEqual([]);
    } finally {
      await standing();
      await work.report.done();
    }
  }, 6 * MINUTE);

  it("only the Sub-account in the trash waits: an Enrollment in another Sub-account of its Account and one in another Account go on at their time, nothing of theirs is parked, and Cedar's goes on once Cedar works again", async () => {
    const errors = h.unexpectedErrors.length;
    const cedar = await waiting(d(), CEDAR);
    const acme = await waiting(rest(h, OWNER, 'Acme'), 'Acme');
    const juniper = await waiting(rest(h, JUNIPER_OWNER, 'Juniper'), 'Juniper', JUNIPER_OWNER);
    const parkedIn = async (name: string) => {
      const { rows } = await h.pools.admin.query<{ n: number }>(
        `SELECT ((SELECT count(*) FROM engine.pending WHERE sub_account_id = $1 AND run_at = 'infinity')
               + (SELECT count(*) FROM engine.scheduled_event WHERE sub_account_id = $1 AND run_at = 'infinity')
               + (SELECT count(*) FROM engine.dispatch WHERE sub_account_id = $1 AND run_at = 'infinity'))::int AS n`,
        [h.world.subAccount(name).id],
      );
      return rows[0]?.n ?? 0;
    };
    const RAN = { status: 'finished', tag: ['done'] };
    await whileInTrash(h, async () => {
      await h.clock.advance(HOUR + 5 * MINUTE);
      await sleep(1_000);
      expect({ cedar: await stepDue(cedar.id), acme: await acme.state(), juniper: await juniper.state(), parkedInAcme: await parkedIn('Acme'), parkedInJuniper: await parkedIn('Juniper') }, "with Cedar in the trash and every hour up: Cedar's Enrollment waits, Acme's and Juniper's ran, and nothing of theirs is parked").toEqual({
        cedar: 'infinity',
        acme: RAN,
        juniper: RAN,
        parkedInAcme: 0,
        parkedInJuniper: 0,
      });
    });
    await h.engine?.settle();
    await until(async () => ((await cedar.state()).status === 'active' ? null : true), "Cedar's Enrollment going on once Cedar works again");
    expect({ cedar: await cedar.state(), acme: await acme.state(), juniper: await juniper.state() }, "Cedar's goes on in Cedar, and nothing ran again in Acme or Juniper").toEqual({ cedar: RAN, acme: RAN, juniper: RAN });
    expect(errorsSince(errors), 'with no engine or dispatcher error on the way').toEqual([]);
  }, 5 * MINUTE);
});

describe("a purge takes a Sub-account's parked work with it", () => {
  it('work parked for a Sub-account in the trash is removed when the Sub-account is purged 30 days on: its parked step, due event and send are gone, and nothing of them runs', async () => {
    const birch = h.world.subAccount('Birch').id;
    const driver = rest(h, OWNER, 'Birch');
    const line = await connectNumber(h, 'Birch');
    const step = await waiting(driver, 'Birch');
    const text = await scheduledText(driver, line.id, h.clock.now() + 30 * MINUTE);
    const report = await dailyReport(driver);
    const errors = h.unexpectedErrors.length;
    const held = async () => {
      const { rows } = await h.pools.admin.query<{ steps: number; events: number; sends: number }>(
        `SELECT (SELECT count(*) FROM engine.pending WHERE sub_account_id = $1)::int AS steps,
                (SELECT count(*) FROM engine.scheduled_event WHERE sub_account_id = $1)::int AS events,
                (SELECT count(*) FROM engine.dispatch WHERE sub_account_id = $1)::int AS sends`,
        [birch],
      );
      return rows[0];
    };
    ok(await account(h).call('clients.delete', { id: birch, confirmName: 'Birch' }), "moving Birch to the Account's trash");
    await h.clock.advance(report.first - h.clock.now() + MINUTE);
    await sleep(1_000);
    expect({ step: await stepDue(step.id), text: await sendDue(text.id), report: await eventDue(report.id) }, 'guard: in the trash, with all three past due, each waits').toEqual({ step: 'infinity', text: 'infinity', report: 'infinity' });
    expect(errorsSince(errors), 'guard: parked with no engine or dispatcher error').toEqual([]);
    await h.clock.advance(31 * DAY);
    await until(
      async () => {
        const { rows } = await h.pools.admin.query<{ purged: boolean }>('SELECT purged_at IS NOT NULL AS purged FROM sub_accounts WHERE id = $1', [birch]);
        return rows.length === 0 || rows[0]?.purged === true ? true : null;
      },
      'Birch purged, 31 days on',
      2 * MINUTE,
    );
    expect(await held(), "the purge took what the engine held for Birch, parked or not").toEqual({ steps: 0, events: 0, sends: 0 });
    await h.clock.advance(HOUR);
    expect({ tagged: await step.tagged(), texted: text.reached(), emailed: report.mailed() }, 'and nothing of it ran').toEqual({ tagged: false, texted: 0, emailed: 0 });
  }, 8 * MINUTE);
});
