// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { castAccount } from '../_support/channels.ts';
import { CAST_SENDER, mailbox, mailToSam, sender } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { KIM, USER, V, channelAccount, fresh, sms, texted } from '../_support/messaging.ts';
import { ringIn } from '../_support/phone.ts';
import { ADMIN, R, done as doneC, poll, rest, userId, withRole } from '../_support/steps.ts';
import { live, manual, run, sms as smsStep, stepLog } from '../_support/workflows.ts';
import { person, talker } from '../conversations/people.ts';

const MIN = 60_000;
const tag = () => randomUUID().slice(0, 8);

interface Row {
  id: string;
  contactId: string;
  channel: string;
  lastActivityAt: string;
  waitingSince: string | null;
  sla: 'none' | 'within' | 'due-soon' | 'overdue';
}
interface Listed {
  conversations: Row[];
  count: number;
  cursor: string | null;
  views: { id: string; unreadCount: number }[];
}
interface Policy {
  conversationResponseMinutes: number | null;
  conversationDueSoonMinutes: number | null;
  conversationChannelMinutes: Record<string, number>;
  countAutomation: boolean;
  countAi: boolean;
}
interface Report {
  waits: number;
  answered: number;
  stillWaiting: number;
  withinTarget: number;
  breached: number;
  medianSeconds: number | null;
  averageSeconds: number | null;
  byResponder: { authorKind: string; authorId: string; answered: number; medianSeconds: number | null }[];
  byChannel: { channel: string; waits: number; answered: number; breached: number; medianSeconds: number | null }[];
  byDay: { day: string; waits: number }[];
}

const code = (o: Outcome) => (o.ok ? 'ok' : o.error.code);

async function policy(h: Harness, expect: Expect, input: Partial<Policy>, what = 'the Admin sets the SLA policy'): Promise<Policy> {
  return expect.done<Policy>(await rest(h, ADMIN).call('sla-policies.set', input), what);
}

const PLAIN: Partial<Policy> = { conversationResponseMinutes: 30, conversationDueSoonMinutes: 10, conversationChannelMinutes: {}, countAutomation: false, countAi: true };

async function opened(h: Harness, expect: Expect, id: string, who = USER, d: Driver = rest(h, who)): Promise<Row> {
  return expect.done<Row>(await d.call('conversations.get', { id, markRead: false }), `${who} reads the conversation`);
}

async function list(h: Harness, expect: Expect, who: string, input: Record<string, unknown>, what: string, d: Driver = rest(h, who)): Promise<Listed> {
  return expect.done<Listed>(await d.call('conversations.list', { limit: 100, ...input }), what);
}

async function every(expect: Expect, d: Driver, input: Record<string, unknown>, what: string, limit = 6): Promise<{ rows: Row[]; count: number }> {
  const rows: Row[] = [];
  let cursor: string | null = null;
  let count = -1;
  for (let pages = 0; pages < 400; pages++) {
    const page: Listed = expect.done<Listed>(await d.call('conversations.list', { ...input, limit, ...(cursor ? { cursor } : {}) }), `${what}, page ${pages + 1}`);
    if (count < 0) count = page.count;
    rows.push(...page.conversations);
    cursor = page.cursor;
    if (!cursor) break;
  }
  return { rows, count };
}

async function settle(h: Harness): Promise<void> {
  await h.engine?.settle();
  await h.dispatch?.settle();
  await h.engine?.settle();
}

async function later(h: Harness, minutes: number): Promise<void> {
  await h.clock.advance(minutes * MIN);
}

async function mark(h: Harness, expect: Expect, id: string, who = USER): Promise<{ sla: string; waiting: boolean }> {
  const got = await opened(h, expect, id, who);
  return { sla: got.sla, waiting: got.waitingSince !== null };
}

const checks: AttackChecks = {
  async 'the SLA policy keeps due soon, per-Channel targets and what counts, refuses a late due soon, and undoes'({ h, expect }) {
    const admin = rest(h, ADMIN);
    const set = await policy(h, expect, { conversationResponseMinutes: 60, conversationDueSoonMinutes: 15, conversationChannelMinutes: { sms: 20, email: 240 }, countAutomation: true, countAi: false });
    expect.equal(
      [set.conversationResponseMinutes, set.conversationDueSoonMinutes, set.conversationChannelMinutes, set.countAutomation, set.countAi],
      [60, 15, { sms: 20, email: 240 }, true, false],
      'the policy keeps every new field',
    );
    const got = expect.done<Policy>(await admin.call('sla-policies.get', {}), 'reading the policy');
    expect.equal(got.conversationChannelMinutes, { sms: 20, email: 240 }, 'get shows the per-Channel targets');
    const mcp = expect.done<Policy>(await h.assistant(ADMIN, { subAccount: 'Acme' }).driver('mcp').call('sla-policies.get', {}), 'reading it over MCP');
    expect.equal([mcp.conversationDueSoonMinutes, mcp.countAi], [15, false], 'MCP reads the same');
    for (const [input, what] of [
      [{ conversationDueSoonMinutes: 60 }, 'due soon equal to the common target'],
      [{ conversationDueSoonMinutes: 25 }, 'due soon after the SMS target'],
      [{ conversationChannelMinutes: { 'live-chat': 10 } }, 'a Channel target before the due-soon mark'],
      [{ conversationResponseMinutes: 15 }, 'a common target equal to due soon'],
      [{ conversationChannelMinutes: { sms: 0 } }, 'a Channel target of 0'],
      [{ conversationChannelMinutes: { pigeon: 30 } }, 'a Channel that does not exist'],
    ] as const) {
      expect.equal(code(await admin.call('sla-policies.set', input)), 'invalid_input', `${what} is refused`);
    }
    const kept = expect.done<Policy>(await admin.call('sla-policies.get', {}), 'reading the policy again');
    expect.equal([kept.conversationResponseMinutes, kept.conversationDueSoonMinutes, kept.conversationChannelMinutes], [60, 15, { sms: 20, email: 240 }], 'a refused change changes nothing');
    const changed = await admin.call('sla-policies.set', { conversationDueSoonMinutes: 5, conversationChannelMinutes: { sms: 8 }, countAutomation: false, countAi: true });
    expect.ok(changed.ok, `the Admin changes the policy: ${code(changed)}`);
    const entryId = changed.ok ? (changed.operation?.entryId ?? null) : null;
    expect.ok(entryId !== null, 'the change leaves an entry');
    expect.done(await admin.call(R.ActivityUndo.name, { entryId }), 'the Admin undoes the change');
    const back = expect.done<Policy>(await admin.call('sla-policies.get', {}), 'reading the policy after the undo');
    expect.equal(
      [back.conversationDueSoonMinutes, back.conversationChannelMinutes, back.countAutomation, back.countAi],
      [15, { sms: 20, email: 240 }, true, false],
      'the undo restores due soon, the Channel targets and what counts',
    );
    expect.equal(code(await rest(h, USER).call('sla-policies.set', { conversationDueSoonMinutes: 5 })), 'forbidden', 'Sam without manage-settings may not set it');
  },

  async 'with due soon and no overdue target, the mark and the filter agree'({ h, expect }) {
    const set = await rest(h, ADMIN).call('sla-policies.set', { conversationResponseMinutes: null, conversationDueSoonMinutes: 5, conversationChannelMinutes: {} });
    if (!set.ok) {
      expect.equal(code(set), 'invalid_input', 'due soon with no overdue target is refused');
      return;
    }
    const ada = await talker(h, expect, 'Ada Lovelace', fresh('Is my order ready'));
    await later(h, 7);
    const row = await opened(h, expect, ada.conversation.id);
    const filtered = (await list(h, expect, USER, { filter: { sla: 'due-soon' } }, 'Sam lists what is due soon')).conversations.some((c) => c.id === ada.conversation.id);
    expect.equal({ mark: row.sla, inDueSoonFilter: filtered }, { mark: filtered ? 'due-soon' : row.sla, inDueSoonFilter: row.sla === 'due-soon' }, `the mark (${row.sla}) and the due-soon filter (${filtered ? 'lists it' : 'does not'}) agree`);
    await policy(h, expect, PLAIN);
  },

  async 'waitingSince and the mark move with the clock; a reply stops them and a comment never does'({ h, expect }) {
    await policy(h, expect, PLAIN);
    const ada = await talker(h, expect, 'Ada Lovelace', fresh('Can you fit me in today'));
    const id = ada.conversation.id;
    const first = await opened(h, expect, id);
    expect.equal(first.waitingSince, ada.message.at, 'it waits since her text');
    expect.equal(first.sla, 'within', 'within the target at first');
    await texted(h, expect, ada.contact, fresh('Any time after 2pm works'));
    expect.equal((await opened(h, expect, id)).waitingSince, ada.message.at, 'a second text keeps the first as the start');
    expect.done(await rest(h, USER).call('conversations.comments.add', { conversationId: id, body: 'Kim, can you take this?', mentionIds: [] }), 'Sam comments');
    await later(h, 11);
    expect.equal(await mark(h, expect, id), { sla: 'due-soon', waiting: true }, 'after 11 minutes, with only a comment since, it is due soon');
    await later(h, 20);
    expect.equal(await mark(h, expect, id), { sla: 'overdue', waiting: true }, 'after 31 minutes it is overdue');
    expect.equal(await mark(h, expect, id, KIM), { sla: 'overdue', waiting: true }, 'and so for Kim');
    const viaMcp = await opened(h, expect, id, USER, h.assistant(USER, { subAccount: 'Acme' }).driver('mcp'));
    expect.equal(viaMcp.sla, 'overdue', 'and over MCP');
    const listed = (await list(h, expect, USER, { filter: { contactId: ada.contact.id } }, "Sam lists Ada's")).conversations.find((c) => c.id === id);
    expect.equal([listed?.sla, listed?.waitingSince], ['overdue', ada.message.at], 'the list says the same');
    await sms(h, expect, ada.contact.id, fresh('Yes, 3pm is free'));
    expect.equal(await mark(h, expect, id), { sla: 'none', waiting: false }, 'a reply stops the clock');
    const again = await texted(h, expect, ada.contact, fresh('Great, see you then'));
    expect.equal((await opened(h, expect, id)).waitingSince, again.message.at, 'a text after the reply starts a new wait');
  },

  async 'a per-Channel target wins over the common one'({ h, expect }) {
    await policy(h, expect, { conversationResponseMinutes: 60, conversationDueSoonMinutes: 3, conversationChannelMinutes: { sms: 5 } });
    const ada = await talker(h, expect, 'Ada Lovelace', fresh('Do you have a table now'));
    await later(h, 6);
    expect.equal((await opened(h, expect, ada.conversation.id)).sla, 'overdue', 'a text is overdue at the SMS target, before the common one');
    await policy(h, expect, { conversationChannelMinutes: { email: 5 } });
    expect.equal((await opened(h, expect, ada.conversation.id)).sla, 'due-soon', 'with the target on email instead, the text goes by the common one');
    await policy(h, expect, PLAIN);
  },

  async 'a reply scheduled, cancelled or blocked, and private synced mail, stop nothing'({ h, expect }) {
    await policy(h, expect, PLAIN);
    const ada = await talker(h, expect, 'Ada Lovelace', fresh('When is my next visit'));
    const id = ada.conversation.id;
    const main = await channelAccount(h, expect, 'Acme main number');
    const later3 = new Date(h.clock.now() + 3 * 3_600_000).toISOString();
    const scheduled = expect.done<{ id: string }>(
      await rest(h, USER).call('conversations.send', { conversationId: id, channel: 'sms', channelAccountId: main.id, body: fresh('Next Tuesday at 10'), scheduledAt: later3 }),
      'Sam schedules a reply',
    );
    expect.ok((await opened(h, expect, id)).waitingSince !== null, 'a scheduled reply stops nothing');
    expect.done(await rest(h, USER).call('conversations.scheduled.cancel', { messageId: scheduled.id }), 'Sam cancels it');
    expect.ok((await opened(h, expect, id)).waitingSince !== null, 'a cancelled reply stops nothing');
    await sender(h, expect);
    await mailbox(h, expect);
    const grace = await person(h, expect, 'Ada Lovelace', true);
    const sent = await doneC(expect, rest(h, ADMIN), V.Send, { contactId: grace.id, channel: 'email', from: CAST_SENDER, subject: fresh('Your quote'), body: 'Here is your quote.' }, 'the Admin emails her');
    await mailToSam(h, expect, grace.id, grace.email ?? '', fresh('Thanks, one question'));
    const emailConv = await opened(h, expect, sent.conversationId, KIM);
    expect.equal(emailConv.waitingSince, null, "for Kim, Ada's mail into Sam's private Gmail starts no wait");
  },

  async "a workflow's reply counts only with countAutomation, a Live AI agent's only with countAi"({ h, expect }) {
    await policy(h, expect, { ...PLAIN, countAutomation: false, countAi: true });
    const main = await channelAccount(h, expect, 'Acme main number');
    const ada = await talker(h, expect, 'Ada Lovelace', fresh('Can I change my booking'));
    const step = smsStep('Thanks, we got your message and will reply soon.', main.id);
    const w = await live(h, expect, `Auto reply ${tag()}`, manual([step]));
    const e = await run(h, expect, w.id, ada.contact.id);
    expect.equal(stepLog(expect, e, step.id, 'the text step').outcome, 'done', "the workflow's text went");
    await settle(h);
    expect.ok((await opened(h, expect, ada.conversation.id)).waitingSince !== null, "a workflow's text stops nothing by default");
    await policy(h, expect, { countAutomation: true });
    expect.equal((await opened(h, expect, ada.conversation.id)).waitingSince, null, "with countAutomation the workflow's text is the reply");
    const bob = await talker(h, expect, 'Bob', fresh('Is the shop open Sunday'));
    const agent = h.liveAgent('Acme', { tools: ['conversations.send'], talkingTo: bob.contact.id }).driver('internal');
    expect.done(await agent.call('conversations.send', { conversationId: bob.conversation.id, body: 'Yes, from 10am to 4pm.' }), 'the Live AI agent answers Bob');
    await settle(h);
    expect.equal((await opened(h, expect, bob.conversation.id)).waitingSince, null, "a Live AI agent's reply stops the clock by default");
    await policy(h, expect, { countAi: false });
    expect.ok((await opened(h, expect, bob.conversation.id)).waitingSince !== null, "without countAi the agent's reply stops nothing");
    await policy(h, expect, PLAIN);
  },

  async "the chat widget's away message answers nothing"({ h, expect }) {
    await policy(h, expect, PLAIN);
    const widget = await castAccount(h, expect, 'Acme chat widget');
    const configure = (officeHours: unknown, what: string) => rest(h, ADMIN).call('live-chat.widgets.configure', { channelAccountId: widget.id, officeHours }).then((o) => expect.done(o, what));
    await configure({ timeZone: 'UTC', weekly: [], exceptions: [] }, 'the Admin closes the widget all week');
    try {
      const chat = fake(h, 'chat');
      const visitor = await chat.open('Acme chat widget');
      const said = fresh('Do you ship to Ireland');
      await chat.write(visitor, said);
      await settle(h);
      const found = await poll(async () => {
        const l = await list(h, expect, USER, { filter: { channel: 'live-chat' } }, 'Sam lists the chats');
        for (const c of l.conversations) {
          const page = expect.done<{ messages: { body: string; direction: string; author?: { kind: string } | null }[] }>(await rest(h, USER).call('conversations.messages.list', { conversationId: c.id, limit: 50 }), 'reading the chat');
          if (page.messages.some((m) => m.body === said) && page.messages.some((m) => m.direction === 'outbound')) return { c, messages: page.messages };
        }
        return null;
      }, 'the chat with its away message', 30_000);
      const away = found.messages.find((m) => m.direction === 'outbound');
      expect.equal(away?.author?.kind ?? null, 'live-chat', `the outbound entry is the widget's away message (${JSON.stringify(away).slice(0, 200)})`);
      const got = await opened(h, expect, found.c.id);
      expect.ok(got.waitingSince !== null, 'the away message stops no clock');
      const waiting = (await list(h, expect, USER, { filter: { lastDirection: 'inbound', channel: 'live-chat' } }, 'Sam lists chats waiting on a reply')).conversations.some((c) => c.id === found.c.id);
      const answered = (await list(h, expect, USER, { filter: { lastDirection: 'outbound', channel: 'live-chat' } }, 'Sam lists answered chats')).conversations.some((c) => c.id === found.c.id);
      expect.equal({ waiting, answered }, { waiting: true, answered: false }, 'lastDirection keeps the chat waiting, not answered by the away message');
    } finally {
      await configure(null, 'the Admin opens the widget again');
    }
  },

  async 'the sla filter and a saved view list what the marks say'({ h, expect }) {
    await policy(h, expect, PLAIN);
    const ada = await talker(h, expect, 'Ada Lovelace', fresh('Do you do weekend repairs'));
    await later(h, 31);
    const bob = await talker(h, expect, 'Bob', fresh('Where are you based'));
    await later(h, 11);
    const cy = await talker(h, expect, 'Cy', fresh('Thanks for yesterday'));
    await sms(h, expect, cy.contact.id, fresh('You are welcome'));
    const marks = { ada: (await opened(h, expect, ada.conversation.id)).sla, bob: (await opened(h, expect, bob.conversation.id)).sla, cy: (await opened(h, expect, cy.conversation.id)).sla };
    expect.equal(marks, { ada: 'overdue', bob: 'due-soon', cy: 'none' }, 'Ada is overdue, Bob due soon, Cy answered');
    for (const sla of ['waiting', 'due-soon', 'overdue'] as const) {
      const filtered = await every(expect, rest(h, USER), { filter: { sla } }, `Sam lists sla ${sla}`, 100);
      const all = await every(expect, rest(h, USER), {}, 'Sam lists everything', 100);
      const want = all.rows.filter((r) => (sla === 'waiting' ? r.waitingSince !== null : r.sla === sla)).map((r) => r.id).sort();
      expect.equal(filtered.rows.map((r) => r.id).sort(), want, `sla ${sla} lists exactly the rows whose marks say so`);
      expect.equal(filtered.count, filtered.rows.length, `sla ${sla}: the count is the rows`);
      const name = `SLA ${sla} ${tag()}`;
      const view = expect.done<{ id: string; filter: Record<string, unknown> }>(await rest(h, USER).call('conversations.views.save', { name, filter: { sla } }), `Sam saves '${name}'`);
      expect.equal(view.filter, { sla }, 'the view keeps the filter');
      const viewed = await every(expect, rest(h, USER), { viewId: view.id }, `Sam opens '${name}'`, 100);
      expect.equal(viewed.rows.map((r) => r.id).sort(), want, `the view '${name}' lists what the filter lists`);
      const unread = await list(h, expect, USER, { filter: { sla, unread: true } }, `unread with sla ${sla}`);
      const shown = (await list(h, expect, USER, { limit: 1 }, 'reading the views')).views.find((v) => v.id === view.id);
      expect.equal(shown?.unreadCount, unread.count, `the view's unread count follows sla ${sla}`);
    }
    expect.ok((await list(h, expect, USER, { filter: { sla: 'overdue' } }, 'overdue over MCP', h.assistant(USER, { subAccount: 'Acme' }).driver('mcp'))).conversations.some((c) => c.id === ada.conversation.id), "MCP's overdue filter has Ada's");
    await sms(h, expect, ada.contact.id, fresh('Yes, Saturdays until noon'));
    await sms(h, expect, bob.contact.id, fresh('Leeds city centre'));
  },

  async 'sort waiting puts the longest waiting first, then the rest newest first, each once'({ h, expect }) {
    await policy(h, expect, PLAIN);
    await talker(h, expect, 'Ada Lovelace', fresh('First question'));
    await later(h, 2);
    const bob = await talker(h, expect, 'Bob', fresh('Second question'));
    expect.done(await rest(h, USER).call('records.followers.add', { recordId: bob.contact.id, userIds: [userId(h, KIM)] }), 'Kim follows Bob');
    await later(h, 2);
    const cy = await talker(h, expect, 'Cy', fresh('Third question'));
    await sms(h, expect, cy.contact.id, fresh('Answered'));
    const check = async (who: string, d: Driver) => {
      const sorted = await every(expect, d, { sort: 'waiting' }, `${who}, waiting first`);
      const newest = await every(expect, d, {}, `${who}, newest first`);
      const ids = sorted.rows.map((r) => r.id);
      expect.equal(new Set(ids).size, ids.length, `${who}: no conversation twice`);
      expect.equal([sorted.count, sorted.rows.length], [newest.count, newest.rows.length], `${who}: the same count and rows as newest first`);
      expect.equal([...ids].sort(), newest.rows.map((r) => r.id).sort(), `${who}: the same conversations as newest first`);
      const firstIdle = sorted.rows.findIndex((r) => r.waitingSince === null);
      const waiting = firstIdle === -1 ? sorted.rows : sorted.rows.slice(0, firstIdle);
      const idle = firstIdle === -1 ? [] : sorted.rows.slice(firstIdle);
      expect.ok(idle.every((r) => r.waitingSince === null), `${who}: every waiting conversation comes before every other`);
      const since = waiting.map((r) => Date.parse(r.waitingSince ?? ''));
      expect.ok(since.every((t, i) => i === 0 || t >= (since[i - 1] ?? 0)), `${who}: the waiting ones go longest waiting first`);
      const at = idle.map((r) => Date.parse(r.lastActivityAt));
      expect.ok(at.every((t, i) => i === 0 || t <= (at[i - 1] ?? Infinity)), `${who}: the rest go newest first`);
      return ids;
    };
    await check('Sam', rest(h, USER));
    await check("Sam's assistant over MCP", h.assistant(USER, { subAccount: 'Acme' }).driver('mcp'));
    await withRole(h, KIM, 'assigned', async () => {
      const plain = new Set((await every(expect, rest(h, KIM), {}, 'Kim on an assigned-only Role', 100)).rows.map((r) => r.id));
      const ids = await check('Kim on an assigned-only Role', rest(h, KIM));
      expect.ok(ids.every((id) => plain.has(id)) && ids.includes(bob.conversation.id), 'Kim sees only her own, Bob among them');
      const overdue = await every(expect, rest(h, KIM), { filter: { sla: 'waiting' } }, 'Kim lists what waits', 100);
      expect.ok(overdue.rows.every((r) => plain.has(r.id)), 'the sla filter shows Kim nothing extra');
    });
  },

  async 'the response report counts waits, answers and breaches for what the caller sees'({ h, expect }) {
    await policy(h, expect, PLAIN);
    await channelAccount(h, expect, 'Acme main number');
    await later(h, 60);
    const from = new Date(h.clock.now()).toISOString();
    const ada = await talker(h, expect, 'Ada Lovelace', fresh('Can I bring my bike in'));
    await later(h, 2);
    await sms(h, expect, ada.contact.id, fresh('Yes, any time today'));
    const bob = await talker(h, expect, 'Bob', fresh('Is my bike ready'));
    expect.done(await rest(h, USER).call('records.followers.add', { recordId: bob.contact.id, userIds: [userId(h, KIM)] }), 'Kim follows Bob');
    const cy = await talker(h, expect, 'Cy', fresh('Buy cheap watches now'));
    expect.done(await rest(h, USER).call('conversations.mark-spam', { id: cy.conversation.id }), "Sam marks Cy's spam");
    expect.done(await rest(h, USER).call('conversations.comments.add', { conversationId: bob.conversation.id, body: 'Checking with the workshop', mentionIds: [] }), 'Sam comments on Bob');
    await later(h, 40);
    const to = new Date(h.clock.now()).toISOString();
    const report = expect.done<Report>(await rest(h, USER).call('conversations.response-report', { from, to }), 'Sam reads the response report');
    expect.equal(
      { waits: report.waits, answered: report.answered, stillWaiting: report.stillWaiting, withinTarget: report.withinTarget, breached: report.breached },
      { waits: 2, answered: 1, stillWaiting: 1, withinTarget: 1, breached: 1 },
      "Ada's answered in 2 minutes, Bob's still waiting past 30, Cy's spam left out",
    );
    expect.ok(report.medianSeconds !== null && Math.abs(report.medianSeconds - 120) < 15 && Math.abs((report.averageSeconds ?? 0) - 120) < 15, `the median and average are about 120 seconds: ${report.medianSeconds}, ${report.averageSeconds}`);
    expect.equal(report.byResponder.map((r) => [r.authorKind, r.authorId, r.answered]), [['user', userId(h, USER), 1]], 'Sam answered one');
    expect.equal(report.byChannel.map((c) => [c.channel, c.waits, c.answered, c.breached]), [['sms', 2, 1, 1]], 'both on SMS');
    expect.equal(report.byDay.reduce((n, d) => n + d.waits, 0), 2, 'the days add up to the waits');
    const mcp = expect.done<Report>(await h.assistant(USER, { subAccount: 'Acme' }).driver('mcp').call('conversations.response-report', { from, to }), 'the report over MCP');
    expect.equal([mcp.waits, mcp.answered, mcp.breached], [2, 1, 1], 'MCP reads the same');
    await withRole(h, KIM, 'assigned', async () => {
      const kims = expect.done<Report>(await rest(h, KIM).call('conversations.response-report', { from, to }), 'Kim, on an assigned-only Role, reads the report');
      expect.equal([kims.waits, kims.answered, kims.stillWaiting], [1, 0, 1], "Kim's report holds Bob's wait alone");
      expect.equal(kims.byResponder, [], 'and no answer by anyone');
    });
    await sms(h, expect, bob.contact.id, fresh('Ready this afternoon'));
  },

  async "the response report leaves out a private mailbox's synced mail"({ h, expect }) {
    await policy(h, expect, PLAIN);
    await sender(h, expect);
    await mailbox(h, expect);
    const ada = await person(h, expect, 'Ada Lovelace', true);
    await doneC(expect, rest(h, ADMIN), V.Send, { contactId: ada.id, channel: 'email', from: CAST_SENDER, subject: fresh('Your booking'), body: 'Your booking is confirmed.' }, 'the Admin emails Ada');
    await later(h, 60);
    const from = new Date(h.clock.now()).toISOString();
    await mailToSam(h, expect, ada.id, ada.email ?? '', fresh('Can I move it'));
    await later(h, 5);
    const to = new Date(h.clock.now()).toISOString();
    for (const who of [USER, KIM]) {
      const report = expect.done<Report>(await rest(h, who).call('conversations.response-report', { from, to }), `${who} reads the report`);
      expect.equal(report.waits, 0, `${who}'s report counts no wait from Sam's private mail`);
    }
  },

  async 'a voicemail is judged by the same target in the inbox and the report'({ h, expect }) {
    await policy(h, expect, { conversationResponseMinutes: 60, conversationDueSoonMinutes: 3, conversationChannelMinutes: { sms: 5 } });
    const ada = await talker(h, expect, 'Ada Lovelace', fresh('I will call you later'));
    await sms(h, expect, ada.contact.id, fresh('Sure, call any time'));
    await later(h, 60);
    const from = new Date(h.clock.now()).toISOString();
    const { carrierId } = await ringIn(h, expect, ada.contact, 'Acme main number');
    await fake(h, 'voice').noAnswer(carrierId);
    await fake(h, 'voice').leaveVoicemail(carrierId, 15, 'Please call me back about my booking.');
    await fake(h, 'voice').hangup(carrierId);
    await settle(h);
    const id = ada.conversation.id;
    await poll(async () => ((await opened(h, expect, id)).waitingSince !== null ? true : null), "the voicemail starting a wait in Ada's conversation", 30_000);
    for (const minutes of [10, 55]) {
      await later(h, minutes);
      const got = await opened(h, expect, id);
      const report = expect.done<Report>(await rest(h, USER).call('conversations.response-report', { from, to: new Date(h.clock.now()).toISOString() }), 'Sam reads the report');
      const channel = report.byChannel.map((c) => c.channel);
      expect.equal(channel.length, 1, `the report files the voicemail's wait under one Channel: ${JSON.stringify(report.byChannel)}`);
      expect.equal(report.breached === 1, got.sla === 'overdue', `the inbox (${got.sla}) and the report (breached ${report.breached}) agree on whether the voicemail is past its target`);
      expect.equal([got.sla, report.breached], ['overdue', 1], `${minutes === 10 ? 10 : 65} minutes on, the voicemail in a text thread is past the SMS thread's 5-minute target in both`);
    }
    await sms(h, expect, ada.contact.id, fresh('Calling you back now'));
    await policy(h, expect, PLAIN);
  },
};

export default checks;
