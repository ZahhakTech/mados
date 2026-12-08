// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TOO_LONG_REASON } from '../src/fakes-ai.ts';
import { ADMIN, OWNER, aiReservationIds, aiUsage, answered, mark, ok, reservation, rest, script, until, type Harness, type Outcome, type Reservation, type UsageEvent } from './attack-ai.ts';
import { bootInjection, person, tag } from './attack-prompt-injection.ts';

const SAM = 'Sam';
const HOUR = 60 * 60_000;
const CHARGED = ['settled', 'charged', 'charged_late', 'deferred'];

let h: Harness;
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

interface Message {
  id: string;
  text: string;
  toolCalls: { tool: string; ok: boolean; error: { code: string; message: string } | null }[];
}
interface Sent {
  chat: { id: string };
  message: Message;
}
interface Chat {
  id: string;
  messages: { role: string; text: string; steps: { tool: string; ok: boolean }[] }[];
}

const send = (text: string, input: Record<string, unknown> = {}): Promise<Outcome> => rest(h, SAM).call('assistant.messages.send', { text, ...input });
const chat = async (id: string): Promise<Chat> => ok<Chat>(await rest(h, SAM).call('assistant.chats.get', { id }), 'reading the chat');
const chatIds = async (): Promise<string[]> => ok<{ chats: { id: string }[] }>(await rest(h, SAM).call('assistant.chats.list', {}), "listing Sam's chats").chats.map((c) => c.id);

const providerWords = (text: string): string[] => [TOO_LONG_REASON, 'input token count', '1250000', '1048576'].filter((words) => text.includes(words));

async function wallet(): Promise<{ holds: string[]; used: string[] }> {
  return { holds: await aiReservationIds(h), used: (await aiUsage(h)).map((u) => u.opId) };
}

async function since(before: { holds: string[]; used: string[] }, what: string): Promise<{ charged: UsageEvent[]; holds: Reservation[] }> {
  const added = (await aiReservationIds(h)).filter((id) => !before.holds.includes(id));
  const read = () => Promise.all(added.map((id) => reservation(h, id)));
  const holds = await until(async () => {
    await h.engine?.settle();
    const now = await read();
    return now.some((r) => r.state === 'held' || r.state === 'unknown') ? null : now;
  }, `${what}: its Wallet holds closing`, 15_000).catch(read);
  const charged = (await aiUsage(h)).filter((u) => !before.used.includes(u.opId) && CHARGED.includes(u.outcome));
  return { charged, holds };
}

async function shown(since_: Date): Promise<string> {
  const chats = [];
  for (const id of await chatIds()) chats.push(await chat(id));
  const notifications = ok(await rest(h, SAM).call('notifications.list', { limit: 50 }), "Sam's Notifications");
  const usage = ok(await rest(h, ADMIN).call('ai.usage.list', {}), "Acme's AI usage");
  const log = ok(await rest(h, OWNER).call('activity-log.list', { limit: 50, from: since_.toISOString() }), "Acme's Activity log");
  const account = h.world.account('Harbor').id;
  const { rows } = await h.pools.migrator.query<{ text: string }>(
    `SELECT e::text AS text FROM activity_log e WHERE e.account_id = $1 AND e.at >= $2
     UNION ALL
     SELECT l::text FROM activity_log_lines l JOIN activity_log e ON e.account_id = l.account_id AND e.id = l.entry_id WHERE e.account_id = $1 AND e.at >= $2`,
    [account, since_],
  );
  return JSON.stringify([chats, notifications, usage, log, rows.map((r) => r.text)]);
}

const dbNow = async (): Promise<Date> => new Date((await h.pools.migrator.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]?.now ?? Date.now());

const refusedAs = (outcome: Outcome) => (outcome.ok ? { code: 'ok', message: JSON.stringify(outcome.data).slice(0, 300) } : { code: outcome.error.code, message: outcome.error.message });

describe('a request longer than the model reads at once', () => {
  it('regression: a new chat whose first model call is too long is refused as invalid_input saying to start a new chat, in none of the provider\'s words, with nothing charged or held', async () => {
    const start = await dbNow();
    const before = await wallet();
    const m = mark(h);
    script(h, [{ tooLong: true }]);
    const outcome = await send(`Summarise everything about every Contact ${tag()}.`);
    const said = refusedAs(outcome);
    expect(h.fakes.ai.calls.slice(m).map((c) => c.result), 'the model was asked once and refused it as too long').toEqual(['too_long']);
    expect(said.code, `the message is refused: ${said.message}`).toBe('invalid_input');
    expect(said.message.toLowerCase(), 'it says to start a new chat').toContain('new chat');
    expect(providerWords(JSON.stringify(outcome)), "the answer carries none of the provider's words").toEqual([]);
    expect(providerWords(await shown(start)), "nor does anything a User reads: chats, Notifications, AI usage, the Activity log").toEqual([]);
    const { charged, holds } = await since(before, 'the refused message');
    expect({ charged: charged.map((u) => `${u.item} ${u.outcome}`), held: holds.filter((r) => r.state === 'held' || r.state === 'unknown').length, settledMicros: holds.reduce((n, r) => n + (r.slice?.settled.amountMicros ?? 0), 0) }, 'nothing is charged and no hold stays').toEqual({
      charged: [],
      held: 0,
      settledMicros: 0,
    });
  }, 3 * 60_000);

  it('regression: a chat grown past the model refuses the next message the same way, stays to read, and a fresh chat answers as usual and is charged', async () => {
    script(h, [{ text: 'Ada is a Contact of Acme.' }]);
    const first = ok<Sent>(await send('Who is Ada?'), 'the chat while it still fits');
    const start = await dbNow();
    const before = await wallet();
    script(h, [{ tooLong: true }]);
    const outcome = await send('And everything else about her?', { chatId: first.chat.id });
    const said = refusedAs(outcome);
    expect([said.code, said.message.toLowerCase().includes('new chat')], `refused, saying to start a new chat: ${said.message}`).toEqual(['invalid_input', true]);
    expect(providerWords(JSON.stringify(outcome)), "none of the provider's words").toEqual([]);
    const kept = await chat(first.chat.id);
    expect(kept.messages.filter((x) => x.role === 'assistant').map((x) => x.text), 'the chat stays to read, with its earlier answer').toContain('Ada is a Contact of Acme.');
    expect(providerWords(await shown(start)), "nothing a User reads carries the provider's words").toEqual([]);
    const refused = await since(before, 'the refused message');
    expect({ charged: refused.charged.length, held: refused.holds.filter((r) => r.state === 'held' || r.state === 'unknown').length }, 'nothing is charged for it and no hold stays').toEqual({ charged: 0, held: 0 });

    const fresh = await wallet();
    const m = mark(h);
    script(h, [{ text: 'Hello again.', usage: { input: 1_200, output: 300 } }]);
    const again = ok<Sent>(await send(`Hello ${tag()}?`), 'the next message, in a fresh chat');
    expect([again.chat.id !== first.chat.id, again.message.text, answered(h, m).length], 'it answers as usual').toEqual([true, 'Hello again.', 1]);
    const paid = await until(async () => {
      const now = await since(fresh, 'the fresh chat');
      return now.charged.length > 0 ? now : null;
    }, "the fresh chat's answer being charged");
    expect(paid.charged.map((u) => [u.units, u.unitsOut]), 'its tokens are charged once').toEqual([[1_200, 300]]);
  }, 3 * 60_000);

  it('regression: ai.text.draft too long for the model is invalid_input saying it was not answered and nothing was charged, and nothing is', async () => {
    const start = await dbNow();
    const before = await wallet();
    const m = mark(h);
    script(h, [{ tooLong: true }]);
    const outcome = await rest(h, ADMIN).call('ai.text.draft', { action: 'draft', brief: `A welcome text for new members ${tag()}.` });
    const said = refusedAs(outcome);
    expect(h.fakes.ai.calls.slice(m).map((c) => c.result), 'asked once: a request too long is not tried in another region').toEqual(['too_long']);
    expect(said.code, `the draft is refused: ${said.message}`).toBe('invalid_input');
    expect([said.message.toLowerCase().includes('not answered'), said.message.toLowerCase().includes('nothing was charged')], `it says it was not answered and nothing was charged: ${said.message}`).toEqual([true, true]);
    expect(providerWords(JSON.stringify(outcome)), "none of the provider's words").toEqual([]);
    expect(providerWords(await shown(start)), "nothing a User reads carries the provider's words").toEqual([]);
    const { charged, holds } = await since(before, 'the refused draft');
    expect({ charged: charged.length, held: holds.filter((r) => r.state === 'held' || r.state === 'unknown').length, settledMicros: holds.reduce((n, r) => n + (r.slice?.settled.amountMicros ?? 0), 0) }, 'nothing is charged and no hold stays').toEqual({
      charged: 0,
      held: 0,
      settledMicros: 0,
    });
  }, 3 * 60_000);

  it("regression: a Routine whose model call is too long fails in our words: its run's reason and its sponsor's Notification carry none of the provider's", async () => {
    const start = await dbNow();
    const routine = ok<{ id: string }>(await rest(h, SAM).call('routines.create', { name: `Long report ${tag()}`, task: 'List every Contact.', grant: { tools: ['contacts.list'] } }), 'creating the Routine');
    script(h, [{ tooLong: true }]);
    const run = ok<{ status: string; reason: string | null }>(await rest(h, SAM).call('routines.run', { id: routine.id }), 'running it now');
    await h.engine?.settle();
    expect(run.status, `the run did not finish: ${JSON.stringify(run)}`).toBe('failed');
    expect((run.reason ?? '').toLowerCase(), 'its reason says the request was more than the model reads').toContain('more than the ai model can read');
    expect(providerWords(JSON.stringify(run)), "none of the provider's words").toEqual([]);
    expect(providerWords(await shown(start)), "nothing a User reads carries the provider's words").toEqual([]);
  }, 3 * 60_000);

  it("regression: an answer whose later model call is too long succeeds, keeps the tool call it made and says it stopped; only the answered call is charged, and the turn's hold is settled", async () => {
    const ada = await person(h, 'Ada');
    const label = `seen-${tag()}`;
    const start = await dbNow();
    const before = await wallet();
    const m = mark(h);
    script(h, [{ tool: 'records.tags.add', input: { recordId: ada.id, tags: [label] }, usage: { input: 2_000, output: 400 } }, { tooLong: true }]);
    const outcome = await send(`Tag Ada ${label} and then read everything about her.`);
    const sent = ok<Sent>(outcome, 'the answer');
    expect(h.fakes.ai.calls.slice(m).map((c) => c.result), 'the model answered once, then refused the next call as too long').toEqual(['answered', 'too_long']);
    expect(sent.message.toolCalls.map((c) => [c.tool, c.ok]), 'the answer keeps the tool call it made').toEqual([['records.tags.add', true]]);
    expect(sent.message.text.toLowerCase(), `it says it stopped: ${sent.message.text}`).toContain('stopped');
    expect(providerWords(JSON.stringify(outcome)), "the answer carries none of the provider's words").toEqual([]);
    const tags = ok<{ tags: { name: string }[] }>(await rest(h, OWNER).call('contacts.get', { id: ada.id }), 'reading Ada').tags;
    expect(tags.map((t) => t.name), 'what it did stands: Ada carries the tag').toContain(label);
    const kept = (await chat(sent.chat.id)).messages.filter((x) => x.role === 'assistant').at(-1);
    expect([kept?.text, kept?.steps.map((s) => [s.tool, s.ok])], 'the chat keeps the answer and its step').toEqual([sent.message.text, [['records.tags.add', true]]]);
    expect(providerWords(await shown(start)), "nothing a User reads carries the provider's words").toEqual([]);
    await h.clock.advance(HOUR + 5 * 60_000);
    const { charged, holds } = await until(async () => {
      const now = await since(before, 'the answer');
      return now.holds.some((r) => r.state === 'held' || r.state === 'unknown') ? null : now;
    }, "the answer's hold closing", 60_000);
    expect({ charged: charged.map((u) => [u.units, u.unitsOut]), held: holds.filter((r) => r.state === 'held' || r.state === 'unknown').length }, 'the answered call is charged once, nothing for the refused one, and no hold stays held').toEqual({
      charged: [[2_000, 400]],
      held: 0,
    });
  }, 5 * 60_000);
});
