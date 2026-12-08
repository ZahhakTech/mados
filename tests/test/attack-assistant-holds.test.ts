// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { workspaceRoot } from '@mados/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HARNESS_PRICES } from '../src/modules/wallet.ts';
import { ADMIN, OWNER, mark, ok, rest, script, until, type Harness, type ModelAnswer, type Outcome } from './attack-ai.ts';
import { bootInjection, say, tag } from './attack-prompt-injection.ts';

let h: Harness;
const heldBack: (() => void)[] = [];
let holdsBefore: string[] = [];
beforeAll(async () => {
  h = await bootInjection();
  holdsBefore = await aiHoldIds();
}, 10 * 60_000);
afterAll(async () => {
  for (const release of heldBack) release();
  await h?.close();
});

const SAM = 'Sam';
const KIM = 'Kim';
const LEE = 'Lee';
const USER = 'Acme User';
const CEDAR_ADMIN = 'Cedar Admin';
const AUTO = { mode: 'auto' };
const MIN = 60_000;
const HOUR = 60 * MIN;
const NEW_CLOSES = 'packages/modules/ai/migrations/0024_open_turns_get_their_close_again.sql';

const real = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => (resolve = r));
  heldBack.push(resolve);
  return { promise, resolve };
}

type Item = 'ai' | 'ai.pro';

function priced(item: string, units: number): number {
  const line = HARNESS_PRICES[item];
  if (!line) throw new Error(`the harness's price book has no ${item}`);
  const per = BigInt(line.per ?? 1);
  return Number((BigInt(units) * line.price + per - 1n) / per);
}
const cost = (item: Item, tokensIn: number, tokensOut: number): number => priced(`${item}.in`, tokensIn) + priced(`${item}.out`, tokensOut);
const HOLD: Record<Item, number> = { ai: 27 * cost('ai', 8_000, 1_000), 'ai.pro': 27 * cost('ai.pro', 8_000, 1_000) };
const usage = (input: number, output: number) => ({ usage: { input, output } });

interface Sent {
  chat: { id: string };
  message: { id: string; status: string; text: string; previews: { id: string; tool: string; status: string }[] };
}

const send = (who: string, text: string, input: Record<string, unknown> = {}, subAccount: string | null = 'Acme'): Promise<Outcome> =>
  rest(h, who, subAccount).call('assistant.messages.send', { text, ...input });

function working(outcome: Outcome, what: string): Sent {
  if (!outcome.ok) throw new Error(`the test could not get to its question: ${what} was refused (${say(outcome)})`);
  const sent = outcome.data as Sent;
  if (sent.message.status !== 'working') throw new Error(`the test could not get to its question: ${what} did not hand over to a long job (it answered ${sent.message.status})`);
  return sent;
}

const harbor = (): string => h.world.account('Harbor').id;
const owner = () => rest(h, OWNER, null);

const attempts = (word: string, since: number) => h.fakes.ai.calls.slice(since).filter((c) => c.kind === 'text' && c.prompt.includes(word));
function requests<T extends { requestId: string }>(all: readonly T[]): T[] {
  const last = new Map<string, T>();
  for (const attempt of all) last.set(attempt.requestId, attempt);
  return [...last.values()];
}
const reached = (word: string, since: number, n: number, what: string, ms = 30_000) =>
  until(() => Promise.resolve(requests(attempts(word, since)).length >= n ? true : null), what, ms);

const settle = (): Promise<void> => h.clock.advance(0);

interface Hold {
  item: string;
  state: string;
  reserved: number;
  charged: number;
  released: number;
  held: number;
}
interface Used {
  item: string;
  tokensIn: number;
  tokensOut: number;
  outcome: string;
}

async function aiHoldIds(placeId: string | null = null): Promise<string[]> {
  const { rows } = await h.pools.migrator.query<{ id: string }>(
    `SELECT id::text FROM wallet.reservation WHERE account_id = $1 AND item IN ('ai', 'ai.pro') AND ($2::uuid IS NULL OR sub_account_id = $2) ORDER BY created_at, id`,
    [harbor(), placeId],
  );
  return rows.map((r) => r.id);
}

async function holdIdsOf(word: string, since: number): Promise<string[]> {
  const ids = requests(attempts(word, since)).map((c) => c.requestId);
  if (ids.length === 0) return [];
  const { rows } = await h.pools.migrator.query<{ id: string }>(`SELECT DISTINCT reservation_id::text AS id FROM ai_calls WHERE request_id = ANY($1::uuid[]) AND reservation_id IS NOT NULL`, [ids]);
  return rows.map((r) => r.id);
}

async function holdsBy(ids: readonly string[]): Promise<Hold[]> {
  if (ids.length === 0) return [];
  const { rows } = await h.pools.migrator.query<{ item: string; state: string; reserved: number; charged: number; released: number }>(
    `SELECT r.item, r.state,
            coalesce(sum(l.amount) FILTER (WHERE l.kind = 'reserve'), 0)::int AS reserved,
            coalesce(sum(l.amount) FILTER (WHERE l.kind IN ('settle', 'charge')), 0)::int AS charged,
            coalesce(sum(l.amount) FILTER (WHERE l.kind IN ('release', 'expire')), 0)::int AS released
       FROM wallet.reservation r
       LEFT JOIN wallet.line l ON l.sub_account_id = r.sub_account_id AND l.ledger = 'USD'
        AND (l.op_id = r.op_id OR l.op_id LIKE r.op_id || ':%' OR l.op_id LIKE 'expire:' || r.id::text || ':%'
             OR l.op_id IN (SELECT u.op_id FROM wallet.usage_event u WHERE u.sub_account_id = r.sub_account_id AND u.reservation_id = r.id))
      WHERE r.id = ANY($1::uuid[])
      GROUP BY r.id, r.item, r.state, r.created_at ORDER BY r.created_at, r.id`,
    [ids],
  );
  return rows.map((r) => ({ item: r.item, state: r.state === 'unknown' ? 'held' : r.state, reserved: r.reserved, charged: r.charged, released: r.released, held: r.reserved - r.charged - r.released }));
}

async function usedBy(ids: readonly string[]): Promise<Used[]> {
  if (ids.length === 0) return [];
  const { rows } = await h.pools.migrator.query<Used>(
    `SELECT u.item, u.quantity::int AS "tokensIn", u.quantity_out::int AS "tokensOut", u.outcome
       FROM wallet.usage_event u JOIN wallet.reservation r ON r.id = u.reservation_id
      WHERE u.reservation_id = ANY($1::uuid[]) ORDER BY r.created_at, r.id, u.created_at, u.id`,
    [ids],
  );
  return rows;
}

const OUT_OF_TIME = 'This is taking longer than one answer allows';
function says(text: string): string {
  if (text.startsWith('I could not go on: the User who asked no longer works here')) return 'could not go on: its User left';
  if (text.startsWith('I could not go on: AI could not answer just now')) return 'could not go on: the model failed';
  if (text.startsWith('I could not finish this: AI could not answer just now')) return 'could not finish: the model failed';
  if (text.startsWith(OUT_OF_TIME)) return 'out of time';
  return text;
}

interface Answer {
  id: string;
  chatId: string;
  status: string;
  text: string;
  steps: string[];
}
async function answerTo(word: string): Promise<Answer | null> {
  const { rows } = await h.pools.migrator.query<Answer>(
    `SELECT a.id::text, a.parent_id::text AS "chatId", coalesce(a.data->>'status', 'done') AS status, coalesce(a.data->>'text', '') AS text,
            ARRAY(SELECT (c->>'tool') || CASE WHEN (c->>'ok')::boolean THEN ' ok' ELSE ' failed' END
                    FROM jsonb_array_elements(a.data->'toolCalls') WITH ORDINALITY AS t(c, n) ORDER BY n) AS steps
       FROM ai_items u
       JOIN ai_items a ON a.account_id = u.account_id AND a.parent_id = u.parent_id AND a.kind = 'chat-message' AND a.data->>'role' = 'assistant'
      WHERE u.account_id = $1 AND u.kind = 'chat-message' AND u.data->>'role' = 'user' AND position($2 in u.data->>'text') > 0
      ORDER BY a.created_at DESC LIMIT 1`,
    [harbor(), word],
  );
  return rows[0] ?? null;
}

interface Ask {
  word: string;
  since: number;
  holdIds?: () => Promise<string[]>;
}
interface Seen {
  answer: string;
  steps: string[];
  holds: Hold[];
  used: Used[];
}
async function see(ask: Ask): Promise<Seen> {
  const answer = await answerTo(ask.word);
  const ids = ask.holdIds ? await ask.holdIds() : await holdIdsOf(ask.word, ask.since);
  return { answer: answer === null ? 'no answer kept' : `${answer.status}: ${says(answer.text)}`, steps: answer?.steps ?? [], holds: await holdsBy(ids), used: await usedBy(ids) };
}
type Money = Pick<Seen, 'holds' | 'used'>;

const heldWhole = (item: Item): Hold => ({ item, state: 'held', reserved: HOLD[item], charged: 0, released: 0, held: HOLD[item] });
function settledAt(item: Item, tokensIn: number, tokensOut: number): Hold {
  const spent = cost(item, tokensIn, tokensOut);
  return { item, state: 'settled', reserved: HOLD[item], charged: spent, released: HOLD[item] - spent, held: 0 };
}
const usedAt = (item: Item, tokensIn: number, tokensOut: number): Used => ({ item, tokensIn, tokensOut, outcome: 'settled' });
const open = (item: Item): Money => ({ holds: [heldWhole(item)], used: [] });
const closed = (item: Item, tokensIn: number, tokensOut: number): Money => ({ holds: [settledAt(item, tokensIn, tokensOut)], used: [usedAt(item, tokensIn, tokensOut)] });
const givenBack: Hold = { item: 'ai', state: 'settled', reserved: HOLD.ai, charged: 0, released: HOLD.ai, held: 0 };

const read = (tokensIn: number, tokensOut: number) => ({ tool: 'contacts.list', input: { limit: 1 }, ...usage(tokensIn, tokensOut) });

async function leftOpen(who: string, subAccount: string, input: Record<string, unknown> = AUTO): Promise<Ask & { closeKey: string }> {
  const word = tag();
  const since = mark(h);
  script(h, [read(2_000, 1_000), { fail: true }]);
  const sent = await send(who, `List one Contact (${word})`, input, subAccount);
  if (!sent.ok) throw new Error(`the test could not get to its question: the ask was refused (${say(sent)})`);
  const { rows } = await h.pools.migrator.query<{ key: string }>(`SELECT DISTINCT turn_key::text AS key FROM ai_calls WHERE request_id = ANY($1::uuid[]) AND turn_open`, [requests(attempts(word, since)).map((c) => c.requestId)]);
  const turn = rows[0];
  if (!turn || rows.length !== 1) throw new Error(`the test could not get to its question: the answer left ${rows.length} turns open, not one`);
  return { word, since, closeKey: `ai.turn:${turn.key}` };
}
const lose = async (key: string): Promise<number> => (await h.pools.migrator.query('DELETE FROM engine.scheduled_event WHERE account_id = $1 AND key = $2', [harbor(), key])).rowCount ?? 0;

let waiting: (Ask & { chatId: string }) | null = null;

describe('an answer that ends in its request', () => {
  it('guard: settles its hold at once, at the tokens used and the rest given back: on the everyday model, on the larger one, for each User here, and at Account scope where each model call settles a hold of its own', async () => {
    const got: Record<string, Seen> = {};
    const asks = async (name: string, who: string, subAccount: string | null, input: Record<string, unknown>) => {
      const word = tag();
      const since = mark(h);
      script(h, [subAccount === null ? { tool: 'approvals.list', input: { limit: 1 }, ...usage(2_000, 1_000) } : read(2_000, 1_000), { text: 'One.', ...usage(3_000, 1_000) }]);
      const sent = await send(who, `List one (${word})`, input, subAccount);
      await settle();
      got[name] = sent.ok ? await see({ word, since }) : { answer: say(sent), steps: [], holds: [], used: [] };
    };
    await asks('everyday', SAM, 'Acme', AUTO);
    await asks('larger', SAM, 'Acme', { ...AUTO, largerModel: true });
    for (const who of [KIM, ADMIN, USER]) await asks(who, who, 'Acme', AUTO);
    await asks('in Birch', LEE, 'Birch', AUTO);
    await asks('in Cedar', CEDAR_ADMIN, 'Cedar', AUTO);
    await asks('at Account scope', OWNER, null, {});
    const everyday: Seen = { answer: 'done: One.', steps: ['contacts.list ok'], ...closed('ai', 5_000, 2_000) };
    expect({ hold: HOLD, got }).toEqual({
      hold: { ai: 263_250, 'ai.pro': 2_970_000 },
      got: {
        everyday,
        larger: { ...everyday, ...closed('ai.pro', 5_000, 2_000) },
        [KIM]: everyday,
        [ADMIN]: everyday,
        [USER]: everyday,
        'in Birch': everyday,
        'in Cedar': everyday,
        'at Account scope': { answer: 'done: One.', steps: ['approvals.list ok'], holds: [settledAt('ai', 2_000, 1_000), settledAt('ai', 3_000, 1_000)], used: [usedAt('ai', 2_000, 1_000), usedAt('ai', 3_000, 1_000)] },
      },
    });
  }, 3 * 60_000);

  it('an answer that waits on a card settles its hold when the model answers, with the card still open', async () => {
    const { contacts } = ok<{ contacts: { id: string }[] }>(await rest(h, SAM).call('contacts.list', { limit: 2 }), 'reading two Contacts');
    const word = tag();
    const since = mark(h);
    script(h, [
      { tool: 'records.bulk.start', input: { kind: 'contact', selection: { ids: contacts.map((c) => c.id) }, action: { type: 'tags.add', tags: [`held-${word}`] } }, ...usage(2_000, 1_000) },
      { text: 'It waits on the card.', ...usage(3_000, 1_000) },
    ]);
    const sent = await send(SAM, `Tag those two (${word})`);
    await settle();
    const cards = sent.ok ? (sent.data as Sent).message.previews.map((c) => `${c.tool} ${c.status}`) : [say(sent)];
    waiting = { word, since, chatId: sent.ok ? (sent.data as Sent).chat.id : '' };
    expect({ cards, ...(await see(waiting)) }).toEqual({ cards: ['records.bulk.start open'], answer: 'done: It waits on the card.', steps: [], ...closed('ai', 5_000, 2_000) });
  });

  it("wallet.get shows an answer's hold while it is held and no more: the balance is unchanged and `reserved` and Acme's slice hold $0.26325 more; once the answer ends both are as before and the balance is less by what it cost; the parts add up to the balance each time", async () => {
    const acme = h.world.subAccount('Acme').id;
    interface Amount {
      amountMicros: number;
    }
    interface View {
      balance: Amount;
      row: Amount;
      reserved: Amount;
      slices: { subAccountId: string; available: Amount; reserved: Amount }[];
    }
    const look = async () => {
      await settle();
      const { account } = ok<{ account: View | null }>(await owner().call('wallet.get', {}), "reading Harbor's Wallet");
      if (!account) throw new Error("the test could not get to its question: Harbor's Owner reads no Account Wallet");
      const inSlices = account.slices.reduce((n, s) => n + s.available.amountMicros, 0);
      const { rows } = await h.pools.migrator.query<{ available: number; reserved: number }>(
        `SELECT coalesce(sum(available), 0)::int AS available, coalesce(sum(reserved), 0)::int AS reserved FROM wallet.balance_row WHERE account_id = $1 AND kind = 'slice' AND sub_account_id = $1`,
        [harbor()],
      );
      const own = rows[0] ?? { available: 0, reserved: 0 };
      return {
        balance: account.balance.amountMicros,
        reserved: account.reserved.amountMicros,
        free: account.balance.amountMicros - account.reserved.amountMicros,
        heldInAcme: account.slices.find((s) => s.subAccountId === acme)?.reserved.amountMicros ?? 0,
        unaccounted: account.balance.amountMicros - account.row.amountMicros - inSlices - account.reserved.amountMicros - own.available,
        heldElsewhere: account.reserved.amountMicros - account.slices.reduce((n, s) => n + s.reserved.amountMicros, 0) - own.reserved,
      };
    };
    type Read = Awaited<ReturnType<typeof look>>;
    const since = (now: Read, then: Read) => ({ balance: now.balance - then.balance, reserved: now.reserved - then.reserved, free: now.free - then.free, heldInAcme: now.heldInAcme - then.heldInAcme, unaccounted: now.unaccounted, heldElsewhere: now.heldElsewhere });

    const word = tag();
    const m = mark(h);
    const gate = deferred();
    const before = await look();
    script(h, [read(2_000, 1_000), { text: 'One Contact.', ...usage(3_000, 1_000), wait: gate.promise }]);
    const asked = send(SAM, `List one Contact (${word})`, AUTO);
    await reached(word, m, 2, "the answer's second model call");
    const during = await look();
    gate.resolve();
    const sent = await asked;
    const after = await look();
    const spent = cost('ai', 5_000, 2_000);
    expect({ answered: say(sent), before: { unaccounted: before.unaccounted, heldElsewhere: before.heldElsewhere }, during: since(during, before), after: since(after, before) }).toEqual({
      answered: 'ok',
      before: { unaccounted: 0, heldElsewhere: 0 },
      during: { balance: 0, reserved: HOLD.ai, free: -HOLD.ai, heldInAcme: HOLD.ai, unaccounted: 0, heldElsewhere: 0 },
      after: { balance: -spent, reserved: 0, free: -spent, heldInAcme: 0, unaccounted: 0, heldElsewhere: 0 },
    });
  }, 2 * 60_000);
});

describe('answers that hand over to long jobs, and those beside them, side by side', () => {
  const NAMES = ['finish', 'gone', 'quick', 'stopBetween', 'midCall', 'failed', 'retried', 'died', 'removed', 'many', 'paused', 'trashed', 'lost', 'acct', 'acctFailed', 'inlineFailed'] as const;
  type Name = (typeof NAMES)[number];
  type Looks = Record<Name, Seen>;
  let ended: Looks;
  let hourOn: Looks;
  let dayOn: Looks;
  let after: { given: Seen; paused: Seen; trashed: Seen };
  let facts: {
    callers: { quick: string; gone: string };
    stops: { stopBetween: string; midCall: string; many: string };
    changedAfterStop: boolean;
    retried: { answer: string; askedAgain: number; withinSeconds: number };
    stepErrors: string[];
    lostCloses: number;
    newCloseDueIn: number | null;
    frozen: { hourOn: Record<string, string | null>; dayOn: Record<string, string | null>; whenGiven: Record<string, string | null>; after: Record<string, string | null> };
  };

  const HAND_OVER_MS = 47_000;
  const until_ = (at: number) => real(Math.max(0, at - performance.now()));
  const first = (wait: Promise<void>): ModelAnswer => ({ ...read(2_000, 1_000), wait });
  const last: ModelAnswer = { text: 'All done.', ...usage(4_000, 1_000) };
  const leaves = (call: Promise<Outcome>, ms: number): Promise<'answered' | 'gone'> =>
    Promise.race([call.then(() => 'answered' as const, () => 'answered' as const), real(ms).then(() => 'gone' as const)]);
  const jobKey = (messageId: string): string => `ai.assistant-job:${messageId}`;

  beforeAll(async () => {
    const m = mark(h);
    const T = Object.fromEntries(NAMES.map((name) => [name, tag()])) as Record<Name, string>;
    const go = { quick: deferred(), midCall: deferred(), many: deferred(), rest: deferred(), lane: deferred(), lastOfMany: deferred() };
    const never = deferred();
    const parked = (name: Name, n: number, what: string, ms = 30_000) => reached(T[name], m, n, what, ms);
    const birch = h.world.subAccount('Birch').id;
    const cedar = h.world.subAccount('Cedar').id;
    const frozen = async (): Promise<Record<string, string | null>> => {
      const { rows } = await h.pools.migrator.query<{ birch: string | null; cedar: string | null }>('SELECT engine.place_frozen($1, $2) AS birch, engine.place_frozen($1, $3) AS cedar', [harbor(), birch, cedar]);
      return { Birch: rows[0]?.birch ?? null, Cedar: rows[0]?.cedar ?? null };
    };
    const ownSince = async (known: readonly string[]) => (await aiHoldIds(harbor())).filter((id) => !known.includes(id));
    const ownBefore = await aiHoldIds(harbor());

    script(h, [{ tool: 'approvals.list', input: { limit: 1 }, ...usage(2_000, 1_000) }, { text: 'too late', wait: never.promise }]);
    const acct = send(OWNER, `How many requests wait for me? (${T.acct})`, {}, null);
    await parked('acct', 2, "the Account scope answer's second model call");

    h.fakes.ai.answer([{ text: 'Twelve Contacts.', ...usage(4_000, 1_000), wait: go.quick.promise }]);
    const quick = leaves(send(KIM, `How many Contacts do we have? (${T.quick})`, AUTO), 2_000);
    await parked('quick', 1, "the quick answer's model call");
    setTimeout(go.quick.resolve, 5_000);

    const startedFirst = performance.now();
    h.fakes.ai.answer([first(go.midCall.promise)]);
    const midCall = send(SAM, `Add one Contact (${T.midCall})`, { ...AUTO, largerModel: true });
    await parked('midCall', 1, "the model call of the answer stopped mid-call");
    h.fakes.ai.answer([first(go.many.promise)]);
    const many = send(KIM, `Read one Contact many times (${T.many})`, { ...AUTO, largerModel: true });
    await parked('many', 1, "the long answer's model call");
    const others: readonly (readonly [Name, string, string])[] = [
      ['finish', SAM, 'Acme'],
      ['stopBetween', SAM, 'Acme'],
      ['failed', KIM, 'Acme'],
      ['retried', ADMIN, 'Acme'],
      ['died', ADMIN, 'Acme'],
      ['gone', ADMIN, 'Acme'],
      ['removed', USER, 'Acme'],
      ['paused', LEE, 'Birch'],
      ['trashed', CEDAR_ADMIN, 'Cedar'],
    ];
    h.fakes.ai.answer(others.map(() => first(go.rest.promise)));
    const sends = new Map<Name, Promise<Outcome>>(others.map(([name, who, where]): [Name, Promise<Outcome>] => [name, send(who, `List one Contact (${T[name]})`, AUTO, where)]));
    const sendOf = (name: Name): Promise<Outcome> => {
      const call = sends.get(name);
      if (!call) throw new Error(`no ask named ${name}`);
      return call;
    };
    const gone = leaves(sendOf('gone'), 20_000);
    for (const [name] of others) await parked(name, 1, `the model call of '${name}'`);
    const startedLast = performance.now();
    if (startedLast - startedFirst > 15_000) throw new Error(`the test could not get to its question: parking the requests took ${Math.round((startedLast - startedFirst) / 1000)} s, so the first would pass its own limit before the last hands over`);
    const callers = { quick: await quick, gone: await gone };

    await until_(startedLast + HAND_OVER_MS);
    h.fakes.ai.answer([{ tool: 'contacts.create', input: { firstName: 'Afterstop', email: `afterstop.${tag()}@example.com` }, ...usage(3_000, 1_000), wait: go.lane.promise }]);
    go.midCall.resolve();
    const midCallSent = working(await midCall, 'the answer to be stopped mid-call');
    const moving = h.clock.advance(1_000);
    await parked('midCall', 2, "the first long job's step reaching the model");

    go.rest.resolve();
    const sent = new Map<Name, Sent>();
    for (const [name] of others) if (name !== 'gone') sent.set(name, working(await sendOf(name), `'${name}'`));
    const idOf = (name: Name): string => sent.get(name)?.message.id ?? '';
    const goneAnswer = await until(async () => {
      const answer = await answerTo(T.gone);
      return answer?.status === 'working' ? answer : null;
    }, 'the hand-over of the answer whose caller left');
    go.many.resolve();
    const manySent = working(await many, 'the long answer');

    const stop = async (who: string, id: string) => ok<{ status: string }>(await rest(h, who).call('assistant.messages.stop', { id }), 'stopping the answer').status;
    const stops = { stopBetween: await stop(SAM, idOf('stopBetween')), midCall: await stop(SAM, midCallSent.message.id), many: '' };
    ok(await owner().call('users.remove', { userId: h.world.user(USER).id }), 'removing the User');
    ok(await owner().call('clients.pause', { id: birch }), 'pausing Birch');
    const lost = await leftOpen(CEDAR_ADMIN, 'Cedar');
    ok(await owner().call('clients.delete', { id: cedar, confirmName: 'Cedar' }), "moving Cedar to the Account's trash");
    const lostCloses = await lose(lost.closeKey);
    const died = await h.pools.migrator.query(`UPDATE engine.scheduled_event SET run_at = now() + interval '10 minutes' WHERE account_id = $1 AND key = $2`, [harbor(), jobKey(idOf('died'))]);
    if (died.rowCount !== 1) throw new Error(`the test could not get to its question: ${died.rowCount ?? 0} due events were the long job's next step, not one`);

    const scripts = new Map<string, ModelAnswer[]>([
      [jobKey(idOf('finish')), [last]],
      [jobKey(goneAnswer.id), [last]],
      [jobKey(idOf('failed')), [read(3_000, 1_000), { fail: true }]],
      [jobKey(idOf('retried')), [{ fail: true }]],
    ]);
    const { rows: lane } = await h.pools.migrator.query<{ key: string }>(`SELECT key FROM engine.scheduled_event WHERE account_id = $1 AND key = ANY($2::text[]) ORDER BY run_at, key`, [harbor(), [...scripts.keys()]]);
    if (lane.length !== scripts.size) throw new Error(`the test could not get to its question: ${lane.length} of the ${scripts.size} long jobs' next steps are planned`);
    h.fakes.ai.answer([...lane.flatMap((step) => scripts.get(step.key) ?? []), ...Array.from({ length: 25 }, () => read(1_000, 1_000)), { ...read(1_000, 1_000), wait: go.lastOfMany.promise }]);
    go.lane.resolve();
    await parked('many', 27, "the long answer's 27th model call", 3 * MIN);
    stops.many = await stop(KIM, manySent.message.id);
    const asked = (): number => requests(attempts(T.retried, m)).length;
    const askedBefore = asked();
    h.fakes.ai.outage('all');
    go.lastOfMany.resolve();
    const downSince = performance.now();
    await until(() => Promise.resolve(asked() >= askedBefore + 5 ? true : null), 'the failing step asking the model again', 10_000).catch(() => null);
    const whileDown = await answerTo(T.retried);
    const retried = { answer: whileDown === null ? 'no answer kept' : `${whileDown.status}: ${says(whileDown.text)}`, askedAgain: asked() - askedBefore, withinSeconds: Math.ceil((performance.now() - downSince) / 1000) };
    h.fakes.ai.answer([last]);
    h.fakes.ai.restore();
    await moving;
    await settle();

    await acct;
    const acctHolds = await ownSince(ownBefore);
    const inlineFailed = await leftOpen(SAM, 'Acme');
    const sinceAcctFailed = mark(h);
    script(h, [{ tool: 'approvals.list', input: { limit: 1 }, ...usage(2_000, 1_000) }, { fail: true }]);
    await send(OWNER, `How many requests wait for me? (${T.acctFailed})`, {}, null);
    const acctFailedHolds = await ownSince([...ownBefore, ...acctHolds]);

    const asks: Record<Name, Ask> = {
      ...(Object.fromEntries(NAMES.map((name) => [name, { word: T[name], since: m }])) as Record<Name, Ask>),
      lost,
      inlineFailed,
      acct: { word: T.acct, since: m, holdIds: () => Promise.resolve(acctHolds) },
      acctFailed: { word: T.acctFailed, since: sinceAcctFailed, holdIds: () => Promise.resolve(acctFailedHolds) },
    };
    const looks = async (): Promise<Looks> => {
      await settle();
      const out: Partial<Looks> = {};
      for (const name of NAMES) out[name] = await see(asks[name]);
      return out as Looks;
    };

    ended = await looks();
    const steps = (await answerTo(T.midCall))?.steps ?? [];
    if (steps.includes('contacts.create failed')) throw new Error(`the test could not get to its question: the Contact the stopped answer's model asked for was refused (${steps.join(', ')})`);
    script(h, [last]);
    await h.clock.advance(11 * MIN);
    await h.clock.advance(50 * MIN);
    hourOn = await looks();
    const frozenHourOn = await frozen();
    await h.clock.advance(23 * HOUR);
    dayOn = await looks();
    const frozenDayOn = await frozen();

    let newCloseDueIn: number | null;
    const migrating = await h.pools.migrator.connect();
    try {
      await migrating.query('BEGIN');
      await migrating.query(readFileSync(path.join(workspaceRoot(), NEW_CLOSES), 'utf8'));
      const planned = await migrating.query<{ minutes: number }>('SELECT round(extract(epoch FROM run_at - now()) / 60)::int AS minutes FROM engine.scheduled_event WHERE account_id = $1 AND key = $2', [harbor(), lost.closeKey]);
      newCloseDueIn = planned.rows[0]?.minutes ?? null;
      await migrating.query('COMMIT');
    } catch (error) {
      await migrating.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      migrating.release();
    }
    await h.clock.advance(16 * MIN);
    await settle();
    const given = await see(asks.lost);
    const frozenWhenGiven = await frozen();

    script(h, [last, last]);
    ok(await owner().call('clients.restore', { id: cedar }), 'restoring Cedar');
    ok(await owner().call('clients.resume', { id: cedar }), 'resuming Cedar');
    ok(await owner().call('clients.resume', { id: birch }), 'resuming Birch');
    for (let i = 0; i < 40; i++) {
      await h.clock.advance(1_000);
      if ((await answerTo(T.paused))?.status === 'done' && (await answerTo(T.trashed))?.status === 'done') break;
      await real(250);
    }
    await settle();
    after = { given, paused: await see(asks.paused), trashed: await see(asks.trashed) };
    const stepErrors = [
      ...new Set(
        h.unexpectedErrors.flatMap((e) => {
          const said = e.error instanceof Error ? e.error.message : (JSON.stringify(e.error) ?? '');
          return said.includes('assistant.jobs.step') ? [said.slice(0, 300)] : [];
        }),
      ),
    ].slice(0, 4);
    facts = { callers, stops, changedAfterStop: steps.includes('contacts.create ok'), retried, stepErrors, lostCloses, newCloseDueIn, frozen: { hourOn: frozenHourOn, dayOn: frozenDayOn, whenGiven: frozenWhenGiven, after: await frozen() } };
  }, 8 * 60_000);

  const money = (seen: Seen): Money => ({ holds: seen.holds, used: seen.used });
  const at = (name: Name) => ({ ended: ended[name], hourOn: hourOn[name], dayOn: dayOn[name] });
  const always = (seen: Seen) => ({ ended: seen, hourOn: seen, dayOn: seen });

  it('a long job that finishes settles its one hold when the model answers, at the tokens the request and the step used; so does one whose caller left 25 seconds before the hand-over, and an answer in its request whose caller left before it', () => {
    const handedOver: Seen = { answer: 'done: All done.', steps: ['contacts.list ok'], ...closed('ai', 6_000, 2_000) };
    expect({ callers: facts.callers, finish: at('finish'), gone: at('gone'), quick: at('quick') }).toEqual({
      callers: { quick: 'gone', gone: 'gone' },
      finish: always(handedOver),
      gone: always(handedOver),
      quick: always({ answer: 'done: Twelve Contacts.', steps: [], ...closed('ai', 4_000, 1_000) }),
    });
  });

  it("a long job its User stops keeps its hold while the turn rests, and an hour on is charged what its calls used, the rest given back: stopped between two model calls ($0.26325 held, 5,250 millionths charged), and stopped while a model call of the larger model was under way ($2.97 held, the call that was under way charged too)", () => {
    const stopped = { answer: 'stopped: Stopped.' };
    const midCall = at('midCall');
    expect({
      stops: { stopBetween: facts.stops.stopBetween, midCall: facts.stops.midCall },
      stopBetween: at('stopBetween'),
      midCall: { ended: { answer: midCall.ended.answer, ...money(midCall.ended) }, hourOn: money(midCall.hourOn), dayOn: money(midCall.dayOn) },
    }).toEqual({
      stops: { stopBetween: 'stopped', midCall: 'stopped' },
      stopBetween: {
        ended: { ...stopped, steps: ['contacts.list ok'], ...open('ai') },
        hourOn: { ...stopped, steps: ['contacts.list ok'], ...closed('ai', 2_000, 1_000) },
        dayOn: { ...stopped, steps: ['contacts.list ok'], ...closed('ai', 2_000, 1_000) },
      },
      midCall: { ended: { ...stopped, ...open('ai.pro') }, hourOn: closed('ai.pro', 5_000, 2_000), dayOn: closed('ai.pro', 5_000, 2_000) },
    });
  });

  it('regression: a long job stopped while a model call is under way makes none of the changes that call asks for when it returns', () => {
    expect({ stopped: facts.stops.midCall, changedAfterStop: facts.changedAfterStop }).toEqual({ stopped: 'stopped', changedAfterStop: false });
  });

  it('a long job whose step fails for good, the model failing in every region after a read, keeps its hold while the turn rests and an hour on is charged the two calls that answered, the rest given back; so does one whose User was removed meanwhile, charged its one call', () => {
    const answer = { answer: 'done: could not finish: the model failed', steps: ['contacts.list ok', 'contacts.list ok'] };
    const removed = at('removed');
    expect({ failed: at('failed'), removed: { ended: money(removed.ended), hourOn: money(removed.hourOn), dayOn: money(removed.dayOn) } }).toEqual({
      failed: { ended: { ...answer, ...open('ai') }, hourOn: { ...answer, ...closed('ai', 5_000, 2_000) }, dayOn: { ...answer, ...closed('ai', 5_000, 2_000) } },
      removed: { ended: open('ai'), hourOn: closed('ai', 2_000, 1_000), dayOn: closed('ai', 2_000, 1_000) },
    });
  });

  it("regression: a long job whose step can make no model call ends saying it could not go on: with its User removed, at once and a day on; with the model failing at the step's first call, once, with the model not asked again", () => {
    const removed = at('removed');
    expect(
      { removed: { ended: removed.ended.answer, hourOn: removed.hourOn.answer, dayOn: removed.dayOn.answer }, retried: { answer: facts.retried.answer, askedAgain: facts.retried.askedAgain } },
      `asked again within ${facts.retried.withinSeconds} s; the engine said: ${facts.stepErrors.join(' | ')}`,
    ).toEqual({
      removed: { ended: 'done: could not go on: its User left', hourOn: 'done: could not go on: its User left', dayOn: 'done: could not go on: its User left' },
      retried: { answer: 'done: could not go on: the model failed', askedAgain: 0 },
    });
  });

  it('a long job whose step died is taken up ten minutes on under the same hold, which is settled when the model answers at the tokens both calls used', () => {
    const done: Seen = { answer: 'done: All done.', steps: ['contacts.list ok'], ...closed('ai', 6_000, 2_000) };
    expect(at('died')).toEqual({ ended: { answer: 'working: ', steps: ['contacts.list ok'], ...open('ai') }, hourOn: done, dayOn: done });
  });

  it('an answer on the larger model stopped after 27 model calls: its first hold was settled at its 25th call, and the second, held whole at the stop, is charged its two calls an hour on, the rest given back', () => {
    const first25 = settledAt('ai.pro', 26_000, 25_000);
    const many = at('many');
    expect({
      stop: facts.stops.many,
      ended: { answer: many.ended.answer, steps: many.ended.steps.length, ...money(many.ended) },
      hourOn: money(many.hourOn),
      dayOn: money(many.dayOn),
    }).toEqual({
      stop: 'stopped',
      ended: { answer: 'stopped: Stopped.', steps: 26, holds: [first25, heldWhole('ai.pro')], used: [usedAt('ai.pro', 26_000, 25_000)] },
      hourOn: { holds: [first25, settledAt('ai.pro', 2_000, 2_000)], used: [usedAt('ai.pro', 26_000, 25_000), usedAt('ai.pro', 2_000, 2_000)] },
      dayOn: { holds: [first25, settledAt('ai.pro', 2_000, 2_000)], used: [usedAt('ai.pro', 26_000, 25_000), usedAt('ai.pro', 2_000, 2_000)] },
    });
  });

  it("a turn open when its Sub-account is paused, or put in the Account's trash, is settled an hour after its last call at the tokens used, the rest of the hold given back, with the Sub-account still paused or in the trash", () => {
    const waits = { answer: 'working: ', steps: ['contacts.list ok'] };
    const then = { ended: { ...waits, ...open('ai') }, hourOn: { ...waits, ...closed('ai', 2_000, 1_000) }, dayOn: { ...waits, ...closed('ai', 2_000, 1_000) } };
    expect({ frozen: { hourOn: facts.frozen.hourOn, dayOn: facts.frozen.dayOn }, paused: at('paused'), trashed: at('trashed') }).toEqual({
      frozen: { hourOn: { Birch: 'paused', Cedar: 'trash' }, dayOn: { Birch: 'paused', Cedar: 'trash' } },
      paused: then,
      trashed: then,
    });
  });

  it("a turn in the trash whose close was lost keeps its hold, whole, a day on; the migration's statement gives it a new close due 15 minutes on, and it is settled at the tokens used, the rest given back, with Cedar still in the trash", () => {
    const lost = at('lost');
    const answer = 'done: could not finish: the model failed';
    expect({ lostCloses: facts.lostCloses, newCloseDueIn: facts.newCloseDueIn, inTheTrash: facts.frozen.whenGiven['Cedar'], ended: lost.ended, hourOn: money(lost.hourOn), dayOn: money(lost.dayOn), given: money(after.given) }).toEqual({
      lostCloses: 1,
      newCloseDueIn: 15,
      inTheTrash: 'trash',
      ended: { answer, steps: ['contacts.list ok'], ...open('ai') },
      hourOn: open('ai'),
      dayOn: open('ai'),
      given: closed('ai', 2_000, 1_000),
    });
  });

  it('restored and resumed, the long job goes on under a second hold, settled when the model answers; the first stays as it was settled', () => {
    const done: Seen = {
      answer: 'done: All done.',
      steps: ['contacts.list ok'],
      holds: [settledAt('ai', 2_000, 1_000), settledAt('ai', 4_000, 1_000)],
      used: [usedAt('ai', 2_000, 1_000), usedAt('ai', 4_000, 1_000)],
    };
    expect({ frozen: facts.frozen.after, paused: after.paused, trashed: after.trashed }).toEqual({ frozen: { Birch: null, Cedar: null }, paused: done, trashed: done });
  });

  it('at Account scope nothing is held once the answer ends: ended by its own 70 second limit while the model never answered, or by a model call failing, the call that answered is charged and the other gives its hold back whole', () => {
    const own = { steps: ['approvals.list ok'], holds: [settledAt('ai', 2_000, 1_000), givenBack], used: [usedAt('ai', 2_000, 1_000), { item: 'ai', tokensIn: 0, tokensOut: 0, outcome: 'released' }] };
    expect({ acct: at('acct'), acctFailed: at('acctFailed') }).toEqual({
      acct: always({ answer: 'done: out of time', ...own }),
      acctFailed: always({ answer: 'done: could not finish: the model failed', ...own }),
    });
  });

  it('in a Sub-account an answer ended in its request by a failing model call keeps its hold while the turn rests, and an hour on is charged the call that answered, the rest given back', () => {
    const answer = { answer: 'done: could not finish: the model failed', steps: ['contacts.list ok'] };
    expect(at('inlineFailed')).toEqual({ ended: { ...answer, ...open('ai') }, hourOn: { ...answer, ...closed('ai', 2_000, 1_000) }, dayOn: { ...answer, ...closed('ai', 2_000, 1_000) } });
  });
});

describe('a day and more on', () => {
  it('the card nobody decided is still open, and its answer holds nothing', async () => {
    if (waiting === null || waiting.chatId === '') throw new Error('the test could not get to its question: no card was left waiting');
    const chat = ok<{ messages: { previews: { tool: string; status: string }[] }[] }>(await rest(h, SAM).call('assistant.chats.get', { id: waiting.chatId }), 'reading the chat');
    const seen = await see(waiting);
    expect({ cards: chat.messages.flatMap((message) => message.previews.map((c) => `${c.tool} ${c.status}`)), holds: seen.holds, used: seen.used }).toEqual({ cards: ['records.bulk.start open'], ...closed('ai', 5_000, 2_000) });
  });

  it('none of the AI holds taken above is still held', async () => {
    await settle();
    const { rows } = await h.pools.migrator.query<{ item: string; state: string; n: number }>(
      `SELECT item, state, count(*)::int AS n FROM wallet.reservation WHERE account_id = $1 AND item IN ('ai', 'ai.pro') AND NOT (id = ANY($2::uuid[])) GROUP BY item, state ORDER BY item, state`,
      [harbor(), holdsBefore],
    );
    const taken = rows.reduce((n, r) => n + r.n, 0);
    expect({ stillHeld: rows.filter((r) => r.state === 'held' || r.state === 'unknown'), manyTaken: taken >= 25 }, `${taken} holds: ${rows.map((r) => `${r.n} ${r.item} ${r.state}`).join(', ')}`).toEqual({ stillHeld: [], manyTaken: true });
  });
});

describe('a hold nobody ever settles', () => {
  it('is given back whole by the Wallet itself 72 hours after it was taken, with nothing charged, and not before', async () => {
    const older = await leftOpen(SAM, 'Acme');
    const lostOlder = await lose(older.closeKey);
    await h.clock.advance(30 * MIN);
    const younger = await leftOpen(SAM, 'Acme');
    const lostYounger = await lose(younger.closeKey);
    await h.clock.advance(71 * HOUR + 40 * MIN);
    await until(async () => ((await see(older)).holds.every((hold) => hold.state === 'released_unmatched') ? true : null), 'the Wallet giving the older hold back', 45_000).catch(() => null);
    const [was, is] = [await see(older), await see(younger)];
    expect({ lost: [lostOlder, lostYounger], older: { holds: was.holds, used: was.used }, younger: { holds: is.holds, used: is.used } }).toEqual({
      lost: [1, 1],
      older: { holds: [{ item: 'ai', state: 'released_unmatched', reserved: HOLD.ai, charged: 0, released: HOLD.ai, held: 0 }], used: [] },
      younger: open('ai'),
    });
  }, 3 * 60_000);
});
