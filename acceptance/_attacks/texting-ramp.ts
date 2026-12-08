// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import * as PL from '../contracts/platform.ts';
import { fake } from '../_support/fakes.ts';
import { LEE, USER, V, channelAccount, fresh, freshPhone, waitMessage, type ChannelAccount, type Message } from '../_support/messaging.ts';
import { ADMIN, C, call, done, rest, shaped } from '../_support/steps.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const harbor = (h: Harness) => h.world.account('Harbor').id;

const volume = (h: Harness, expect: Expect) => done(expect, rest(h, USER), V.TextingVolumeGet, {}, "reading Harbor's texting volume");

async function rampAt(h: Harness, cap: number, note: string): Promise<void> {
  await h.pools.admin.query(
    `INSERT INTO conversations_text_ramps (account_id, per_day, note) VALUES ($1, $2, $3)
     ON CONFLICT (account_id) DO UPDATE SET per_day = EXCLUDED.per_day, note = EXCLUDED.note`,
    [harbor(h), [cap], note],
  );
}

async function roomFor(h: Harness, expect: Expect, places: number, note: string): Promise<{ cap: number; nextDayAt: string }> {
  const now = await volume(h, expect);
  expect.ok(now.newAccount, "Harbor is a new Account, so its daily texting volume ramps up");
  const cap = now.dueToday + places;
  await rampAt(h, cap, note);
  const set = await volume(h, expect);
  expect.equal([set.perDay, set.dueToday], [cap, now.dueToday], `Harbor's day holds ${places} more texts`);
  return { cap, nextDayAt: set.nextDayAt ?? '' };
}

async function someone(h: Harness, expect: Expect, name: string, who = USER, subAccount = 'Acme'): Promise<{ id: string }> {
  return done(expect, rest(h, who, subAccount), C.ContactCreate, { firstName: name, phone: freshPhone() }, `${who} adding ${name} in ${subAccount}`);
}

async function text(h: Harness, expect: Expect, contactId: string, from: ChannelAccount, body: string, d: Driver = rest(h, USER), scheduledAt?: string): Promise<Message> {
  const input = { contactId, channel: 'sms' as const, channelAccountId: from.id, body, ...(scheduledAt === undefined ? {} : { scheduledAt }) };
  const operationId = randomUUID();
  for (let attempt = 1; ; attempt++) {
    const answer = await call(d, V.Send, input, { operationId });
    if (answer.ok || answer.error.code !== 'operation_in_progress' || attempt >= 10) return shaped(expect, V.Send, answer, `sending '${body}'`);
    await new Promise((resolve) => setTimeout(resolve, Math.max(answer.error.retryAfterSeconds ?? 1, 0.2) * 1000));
  }
}

function outcome(m: Message, nextDayAt: string): string {
  if (m.status === 'scheduled') return m.scheduledFor !== null && Date.parse(m.scheduledFor) >= Date.parse(nextDayAt) ? 'a later day' : `scheduled for ${m.scheduledFor}`;
  return m.status === 'blocked' || m.status === 'failed' ? m.status : 'today';
}

const tally = (outcomes: readonly string[]) => Object.fromEntries([...new Set(outcomes)].sort().map((o) => [o, outcomes.filter((x) => x === o).length]));

async function whileDayHeld<T>(h: Harness, day: string, within: number, fn: () => Promise<T>): Promise<{ ms: number | null; value: T | null }> {
  const client = await h.pools.admin.connect();
  try {
    await client.query('BEGIN');
    await client.query(`INSERT INTO conversations_text_days (account_id, day) VALUES ($1, $2::date) ON CONFLICT (account_id, day) DO NOTHING`, [harbor(h), day]);
    await client.query(`SELECT texts FROM conversations_text_days WHERE account_id = $1 AND day = $2::date FOR UPDATE`, [harbor(h), day]);
    const started = Date.now();
    const running = fn().then((value) => ({ value, ms: Date.now() - started }));
    const waited = await Promise.race([running, new Promise<null>((resolve) => setTimeout(() => resolve(null), within))]);
    await client.query('ROLLBACK');
    if (waited !== null) return waited;
    await running.catch(() => undefined);
    return { ms: null, value: null };
  } finally {
    client.release();
  }
}

const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);

const checks: AttackChecks = {
  "texts at once from Acme and Birch on the day's last three places": async ({ h, expect }) => {
    const { cap, nextDayAt } = await roomFor(h, expect, 3, 'attack-texting-ramp: the last three places');
    const acmeMain = await channelAccount(h, expect, 'Acme main number');
    const birchMain = await channelAccount(h, expect, 'Birch main number');
    const acme = [];
    const birch = [];
    for (let i = 1; i <= 4; i++) {
      acme.push(await someone(h, expect, `Acme ${i}`));
      birch.push(await someone(h, expect, `Birch ${i}`, LEE, 'Birch'));
    }
    const sent = await Promise.all([
      ...acme.map((p, i) => text(h, expect, p.id, acmeMain, fresh(`Acme on the last places #${i + 1}`))),
      ...birch.map((p, i) => text(h, expect, p.id, birchMain, fresh(`Birch on the last places #${i + 1}`), rest(h, LEE, 'Birch'))),
    ]);
    const again = await text(h, expect, birch[0]?.id ?? '', birchMain, fresh('Birch again'), rest(h, LEE, 'Birch'));
    return { where: tally(sent.map((m) => outcome(m, nextDayAt))), birchAgain: outcome(again, nextDayAt), dueToday: (await volume(h, expect)).dueToday - cap };
  },

  'a cancelled text gives its place back': async ({ h, expect }) => {
    const { cap, nextDayAt } = await roomFor(h, expect, 2, 'attack-texting-ramp: a cancelled text');
    const main = await channelAccount(h, expect, 'Acme main number');
    const a = await someone(h, expect, 'Later');
    const b = await someone(h, expect, 'Now');
    const c = await someone(h, expect, 'Extra');
    const d = await someone(h, expect, 'After');
    const now = h.clock.now();
    const dayEnds = Date.parse(`${dayOf(now)}T00:00:00Z`) + DAY;
    const later = new Date(Math.min(now + 10 * MINUTE, dayEnds - MINUTE)).toISOString();
    const scheduled = await text(h, expect, a.id, main, fresh('Later today'), rest(h, USER), later);
    const sentNow = await text(h, expect, b.id, main, fresh('Right now'));
    const full = (await volume(h, expect)).dueToday - cap;
    const extra = await text(h, expect, c.id, main, fresh('One too many'));
    await done(expect, rest(h, USER), V.ScheduledCancel, { messageId: scheduled.id }, 'Sam cancelling the text scheduled for later today');
    const freed = (await volume(h, expect)).dueToday - cap;
    const after = await text(h, expect, d.id, main, fresh('Into the freed place'));
    const end = (await volume(h, expect)).dueToday - cap;
    return {
      scheduled: scheduled.status === 'scheduled' && scheduled.scheduledFor !== null && Date.parse(scheduled.scheduledFor) === Date.parse(later) ? 'scheduled for later today' : outcome(scheduled, nextDayAt),
      sentNow: outcome(sentNow, nextDayAt),
      full,
      extra: outcome(extra, nextDayAt),
      freed,
      after: outcome(after, nextDayAt),
      end,
    };
  },

  "undo of a cancelled text whose place in the day was taken": async ({ h, expect }) => {
    const { cap, nextDayAt } = await roomFor(h, expect, 2, 'attack-texting-ramp: undo of a cancelled text');
    const main = await channelAccount(h, expect, 'Acme main number');
    const a = await someone(h, expect, 'Later');
    const b = await someone(h, expect, 'Now');
    const c = await someone(h, expect, 'Into the freed place');
    const now = h.clock.now();
    const dayEnds = Date.parse(`${dayOf(now)}T00:00:00Z`) + DAY;
    const later = new Date(Math.min(now + 10 * MINUTE, dayEnds - 2 * MINUTE)).toISOString();
    const sent = h.fakes.sms.sent.length;
    const scheduled = await text(h, expect, a.id, main, fresh('Later today'), rest(h, USER), later);
    await text(h, expect, b.id, main, fresh('Right now'));
    await done(expect, rest(h, USER), V.ScheduledCancel, { messageId: scheduled.id }, 'Sam cancelling the text scheduled for later today');
    const third = await text(h, expect, c.id, main, fresh('Into the freed place'));
    const full = (await volume(h, expect)).dueToday - cap;
    const { rows } = await h.pools.migrator.query<{ id: string }>(
      "SELECT id FROM activity_log WHERE action = 'conversations.scheduled.cancel' AND account_id = $1 ORDER BY at DESC, id DESC LIMIT 1",
      [harbor(h)],
    );
    const entryId = rows[0]?.id;
    if (!entryId) throw new Error("no Activity log entry for Sam's cancel");
    const undo = await call(rest(h, USER), PL.ActivityUndo, { entryId });
    const back = await waitMessage(h, expect, scheduled.id, () => true, 'reading the cancelled text after the undo');
    const after = (await volume(h, expect)).dueToday - cap;
    await h.clock.advance(Date.parse(later) - h.clock.now() + MINUTE);
    await h.engine?.settle();
    const bodies = new Set(h.fakes.sms.sent.slice(sent).map((m) => m.to));
    return {
      third: outcome(third, nextDayAt),
      full,
      undo: undo.ok ? 'ran' : undo.error.code,
      back: back.status === 'cancelled' ? 'cancelled' : back.status === 'scheduled' && back.scheduledFor !== null && Date.parse(back.scheduledFor) < Date.parse(nextDayAt) ? 'scheduled for today' : outcome(back, nextDayAt),
      after,
      reachedToday: bodies.size,
    };
  },

  'undo of a cancelled text whose place in the day is still free': async ({ h, expect }) => {
    const { cap, nextDayAt } = await roomFor(h, expect, 2, 'attack-texting-ramp: undo of a cancelled text, its place free');
    const main = await channelAccount(h, expect, 'Acme main number');
    const a = await someone(h, expect, 'Later');
    const b = await someone(h, expect, 'Now');
    const now = h.clock.now();
    const dayEnds = Date.parse(`${dayOf(now)}T00:00:00Z`) + DAY;
    const later = new Date(Math.min(now + 10 * MINUTE, dayEnds - 2 * MINUTE)).toISOString();
    const sent = h.fakes.sms.sent.length;
    const scheduled = await text(h, expect, a.id, main, fresh('Later today'), rest(h, USER), later);
    await text(h, expect, b.id, main, fresh('Right now'));
    await done(expect, rest(h, USER), V.ScheduledCancel, { messageId: scheduled.id }, 'Sam cancelling the text scheduled for later today');
    const { rows } = await h.pools.migrator.query<{ id: string }>(
      "SELECT id FROM activity_log WHERE action = 'conversations.scheduled.cancel' AND account_id = $1 ORDER BY at DESC, id DESC LIMIT 1",
      [harbor(h)],
    );
    const undo = await call(rest(h, USER), PL.ActivityUndo, { entryId: rows[0]?.id ?? '' });
    const back = await waitMessage(h, expect, scheduled.id, () => true, 'reading the cancelled text after the undo');
    const after = (await volume(h, expect)).dueToday - cap;
    await h.clock.advance(Date.parse(later) - h.clock.now() + MINUTE);
    await h.engine?.settle();
    return {
      undo: undo.ok ? 'ran' : undo.error.code,
      back: back.status === 'cancelled' ? 'cancelled' : back.status === 'scheduled' && back.scheduledFor !== null && Date.parse(back.scheduledFor) < Date.parse(nextDayAt) ? 'scheduled for today' : outcome(back, nextDayAt),
      after,
      reachedToday: new Set(h.fakes.sms.sent.slice(sent).map((m) => m.to)).size,
    };
  },

  'a text the carrier refuses gives its place back': async ({ h, expect }) => {
    const { cap, nextDayAt } = await roomFor(h, expect, 1, 'attack-texting-ramp: a refused text');
    const main = await channelAccount(h, expect, 'Acme main number');
    const a = await someone(h, expect, 'Refused');
    const b = await someone(h, expect, 'Next');
    h.fakes.sms.failNext({ code: '30007', message: 'Message filtered by the carrier as likely spam.' });
    const refused = await text(h, expect, a.id, main, fresh('Claim your prize now'));
    const failed = await waitMessage(h, expect, refused.id, (m) => m.status === 'failed', 'the refused text to show as failed');
    const freed = (await volume(h, expect)).dueToday - cap;
    const next = await text(h, expect, b.id, main, fresh('After the refused one'));
    return { refused: failed.status, freed, next: outcome(next, nextDayAt), end: (await volume(h, expect)).dueToday - cap };
  },

  "a text over a Sub-account's own carrier account is never counted": async ({ h, expect }) => {
    const own = freshPhone();
    const keys = fake(h, 'carrier').ownAccount('twilio', [own]);
    await done(expect, rest(h, ADMIN), PL.OwnProviderConnect, { kind: 'phone', provider: 'twilio', keys, accepted: { wordingVersion: 'own-phone-carrier-v1' } }, "connecting Acme's own Twilio account");
    const ownAccount = (await done(expect, rest(h, ADMIN), V.ChannelAccountList, {}, 'listing Channel accounts')).channelAccounts.find((a) => a.address === own);
    if (!ownAccount) throw new Error("Acme's own number is not a Channel account");
    const main = await channelAccount(h, expect, 'Acme main number');
    const { cap, nextDayAt } = await roomFor(h, expect, 0, 'attack-texting-ramp: a full day');
    const [a, b] = [await someone(h, expect, 'Own'), await someone(h, expect, 'Ours')];
    const fromOwn = await text(h, expect, a.id, ownAccount, fresh('From our own number'));
    const fromOurs = await text(h, expect, b.id, main, fresh('From a number of ours'));
    return { fromOwn: outcome(fromOwn, nextDayAt), fromOurs: outcome(fromOurs, nextDayAt), dueToday: (await volume(h, expect)).dueToday - cap };
  },

  "a dispatch changed in a transaction not yet committed holds no day's count": async ({ h, expect }) => {
    const { cap, nextDayAt } = await roomFor(h, expect, 1, 'attack-texting-ramp: an open transaction');
    const main = await channelAccount(h, expect, 'Acme main number');
    const p = await someone(h, expect, 'Counted');
    const sent = await text(h, expect, p.id, main, fresh('Counted today'));
    const day = dayOf(Date.parse(nextDayAt) - DAY);
    const open = await h.pools.admin.connect();
    const other = await h.pools.admin.connect();
    let free: boolean | string = false;
    try {
      await open.query('BEGIN');
      const changed = await open.query(`UPDATE message_dispatches SET state = 'cancelled' WHERE account_id = $1 AND message_id = $2`, [harbor(h), sent.id]);
      if (changed.rowCount !== 1) throw new Error(`the text's dispatch was not found (${changed.rowCount})`);
      await other.query('BEGIN');
      await other.query(`SET LOCAL lock_timeout = '5s'`);
      free = await other.query(`UPDATE conversations_text_days SET texts = texts WHERE account_id = $1 AND day = $2::date`, [harbor(h), day]).then(
        () => true,
        (error: unknown) => `refused: ${error instanceof Error ? error.message : String(error)}`,
      );
      await other.query('ROLLBACK');
      await open.query('ROLLBACK');
    } finally {
      other.release();
      open.release();
    }
    return { sent: outcome(sent, nextDayAt), rowChangedMeanwhile: free, dueToday: (await volume(h, expect)).dueToday - cap };
  },

  'a text for another day waits for no hold on today': async ({ h, expect }) => {
    const { nextDayAt } = await roomFor(h, expect, 5, 'attack-texting-ramp: a text for tomorrow');
    const main = await channelAccount(h, expect, 'Acme main number');
    const p = await someone(h, expect, 'Tomorrow');
    const at = new Date(Date.parse(nextDayAt) + 2 * 60 * MINUTE).toISOString();
    const held = await whileDayHeld(h, dayOf(Date.parse(nextDayAt) - DAY), 15_000, () => text(h, expect, p.id, main, fresh('For tomorrow'), rest(h, USER), at));
    const scheduledFor = held.value?.scheduledFor ?? null;
    return { finished: held.ms !== null, scheduledFor: scheduledFor !== null && Date.parse(scheduledFor) === Date.parse(at) ? 'the time asked' : scheduledFor, status: held.value?.status ?? null };
  },

  "an established Account's texts are neither held nor counted": async ({ h, expect }) => {
    const { cap, nextDayAt } = await roomFor(h, expect, 0, 'attack-texting-ramp: an established Account');
    let established: Record<string, unknown> = {};
    const main = await channelAccount(h, expect, 'Acme main number');
    const people = [];
    for (let i = 1; i <= 4; i++) people.push(await someone(h, expect, `Established ${i}`));
    const made = (await h.pools.admin.query<{ created_at: Date }>('SELECT created_at FROM accounts WHERE id = $1', [harbor(h)])).rows[0]?.created_at;
    if (!made) throw new Error("Harbor's Account has no created_at");
    await h.pools.admin.query(`UPDATE accounts SET created_at = now() - interval '100 days' WHERE id = $1`, [harbor(h)]);
    try {
      const said = await volume(h, expect);
      const sent: Message[] = [];
      for (const p of people.slice(0, 3)) sent.push(await text(h, expect, p.id, main, fresh('An established Account')));
      const last = people[3];
      const held = await whileDayHeld(h, dayOf(Date.parse(nextDayAt) - DAY), 15_000, () => text(h, expect, last?.id ?? '', main, fresh('While the day is held')));
      established = {
        volume: { newAccount: said.newAccount, perDay: said.perDay },
        where: tally([...sent, ...(held.value ? [held.value] : [])].map((m) => outcome(m, nextDayAt))),
        heldFinished: held.ms !== null,
      };
    } finally {
      await h.pools.admin.query('UPDATE accounts SET created_at = $2 WHERE id = $1', [harbor(h), made]);
    }
    return { ...established, counted: (await volume(h, expect)).dueToday - cap };
  },
};

export default checks;
