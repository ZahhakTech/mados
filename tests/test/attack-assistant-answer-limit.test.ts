// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, OWNER, aiReservationIds, aiUsage, ok, rest, reservation, script, until, type Harness, type Outcome } from './attack-ai.ts';
import { ACME_MAIN, bootInjection, freshPhone, tag } from './attack-prompt-injection.ts';

let h: Harness;
const heldBack: (() => void)[] = [];
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  for (const release of heldBack) release();
  await h?.close();
});

const SAM = 'Sam';
const AUTO = { mode: 'auto' };
const DAY = 24 * 3_600_000;
const LIMIT_S = 70;
const CAP_MS = 85_000;
const OUT_OF_TIME = 'This is taking longer than one answer allows';
const CHARGED = ['settled', 'charged', 'charged_late', 'deferred'];

const real = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

function never(): Promise<void> {
  const d = deferred();
  heldBack.push(d.resolve);
  return d.promise;
}

interface Message {
  id: string;
  status: string;
  text: string;
  toolCalls: { tool: string; ok: boolean }[];
  cost: { amountMicros: number } | null;
}
interface Sent {
  chat: { id: string };
  message: Message;
}
interface Chat {
  id: string;
  messages: { role: string; status: string; text: string; steps: { tool: string; ok: boolean }[] }[];
}

async function timed(call: Promise<Outcome>): Promise<{ outcome: Outcome | null; seconds: number }> {
  const started = performance.now();
  const outcome = await Promise.race([call, real(CAP_MS).then(() => null)]);
  return { outcome, seconds: (performance.now() - started) / 1000 };
}

const ask = (who: string, text: string, input: Record<string, unknown> = {}, subAccount: string | null = 'Acme') =>
  timed(rest(h, who, subAccount).call('assistant.messages.send', { text, ...input }));

function answer(got: { outcome: Outcome | null; seconds: number }) {
  if (got.outcome === null) return { answered: 'no answer', inTime: false };
  if (!got.outcome.ok) return { answered: `${got.outcome.error.code}: ${got.outcome.error.message}`, inTime: false };
  const { message } = got.outcome.data as Sent;
  return {
    answered: message.status,
    inTime: got.seconds < LIMIT_S + 5 && got.seconds > LIMIT_S - 10,
    steps: message.toolCalls.map((c) => `${c.tool} ${c.ok ? 'ok' : 'failed'}`),
    saysOutOfTime: message.text.startsWith(OUT_OF_TIME),
    charged: (message.cost?.amountMicros ?? 0) > 0,
  };
}

const chatOf = async (who: string, id: string, subAccount: string | null = 'Acme'): Promise<Chat> => ok<Chat>(await rest(h, who, subAccount).call('assistant.chats.get', { id }), 'reading the chat');
async function ended(who: string, chatId: string, ms = 60_000): Promise<{ status: string; text: string; steps: string[] } | null> {
  const read = async () => {
    const last = (await chatOf(who, chatId)).messages.at(-1);
    return last === undefined ? null : { status: last.status, text: last.text, steps: last.steps.map((s) => `${s.tool} ${s.ok ? 'ok' : 'failed'}`) };
  };
  return until(async () => {
    await h.engine?.settle();
    const last = await read();
    return last?.status === 'done' ? last : null;
  }, 'the long answer ending', ms).catch(read);
}

const textCalls = (since: number) => h.fakes.ai.calls.slice(since).filter((c) => c.kind === 'text');
function requests<T extends { requestId: string }>(attempts: readonly T[]): T[] {
  const last = new Map<string, T>();
  for (const attempt of attempts) last.set(attempt.requestId, attempt);
  return [...last.values()];
}
const parked = (since: number, n: number, what: string) => until(() => Promise.resolve(textCalls(since).length >= n ? true : null), what, 30_000);

interface CallRow {
  id: string;
  model: string;
  principalKind: string;
  principalId: string;
  requestId: string;
}
async function recorded(known: ReadonlySet<string> = new Set()): Promise<CallRow[]> {
  const { rows } = await h.pools.migrator.query<CallRow>(
    `SELECT id::text, model, principal_kind AS "principalKind", principal_id AS "principalId", request_id::text AS "requestId" FROM ai_calls WHERE account_id = $1 AND kind = 'text' ORDER BY at, id`,
    [h.world.account('Harbor').id],
  );
  return rows.filter((r) => !known.has(r.id));
}
const knownCalls = async () => new Set((await recorded()).map((r) => r.id));

async function wallet(): Promise<{ holds: string[]; used: string[] }> {
  return { holds: await aiReservationIds(h), used: (await aiUsage(h)).map((u) => u.opId) };
}
async function since(before: { holds: string[]; used: string[] }): Promise<{ charged: string[]; stillHeld: number }> {
  const added = (await aiReservationIds(h)).filter((id) => !before.holds.includes(id));
  const read = () => Promise.all(added.map((id) => reservation(h, id)));
  const holds = await until(async () => {
    await h.engine?.settle();
    const now = await read();
    return now.some((r) => r.state === 'held' || r.state === 'unknown') ? null : now;
  }, 'the Wallet holds closing', 15_000).catch(read);
  const charged = (await aiUsage(h)).filter((u) => !before.used.includes(u.opId) && CHARGED.includes(u.outcome)).map((u) => u.item);
  return { charged, stillHeld: holds.filter((r) => r.state === 'held' || r.state === 'unknown').length };
}

const USER = 'Acme User';
let link: { phone: string; texts: () => string[] } | null = null;
async function linked(): Promise<{ phone: string; texts: () => string[] }> {
  if (link) return link;
  const phone = freshPhone();
  const texts = () => h.fakes.sms.sent.filter((s) => s.to === phone).map((s) => s.body);
  ok(await rest(h, USER).call('assistant.dispatch.link', { phone }), 'asking for a code');
  const code = /\b(\d{4,8})\b/.exec(texts().at(-1) ?? '')?.[1] ?? '';
  ok(await rest(h, USER).call('assistant.dispatch.link', { phone, code }), 'linking the number');
  return (link = { phone, texts });
}
async function textIn(phone: string, body: string): Promise<void> {
  const taken = await h.fakes.sms.receive({ from: phone, to: ACME_MAIN, body });
  if (taken.status < 200 || taken.status >= 300) throw new Error(`the API did not take the text (status ${taken.status})`);
}
async function chatEndsWith(words: string): Promise<{ text: string; steps: string[] } | null> {
  const { chats } = ok<{ chats: { id: string }[] }>(await rest(h, USER).call('assistant.chats.list', {}), "listing the User's chats");
  for (const c of chats) {
    const last = (await chatOf(USER, c.id)).messages.at(-1);
    if (last?.role === 'assistant' && last.text.startsWith(words)) return { text: last.text, steps: last.steps.map((s) => `${s.tool} ${s.ok ? 'ok' : 'failed'}`) };
  }
  return null;
}
async function saidYet(words: string): Promise<boolean> {
  const { rows } = await h.pools.migrator.query(
    `SELECT 1 FROM ai_items WHERE account_id = $1 AND kind = 'chat-message' AND user_id = $2 AND data->>'role' = 'assistant' AND left(data->>'text', $4) = $3 LIMIT 1`,
    [h.world.account('Harbor').id, h.world.user(USER).id, words, words.length],
  );
  return rows.length > 0;
}
const textJobErrors = (): string[] => [
  ...new Set(
    h.unexpectedErrors.flatMap((e) => {
      const entry = e.error as { ev?: unknown; tool?: unknown; msg?: unknown } | null;
      return entry !== null && typeof entry === 'object' && entry.tool === 'assistant.dispatch.receive' && typeof entry.msg === 'string' ? [entry.msg] : [];
    }),
  ),
];

describe('a texted question whose answer takes a while', () => {
  it('regression: a texted question the model takes 15 seconds to answer is answered in the chat and by text', async () => {
    const { phone, texts } = await linked();
    const before = texts().length;
    const m = h.fakes.ai.calls.length;
    const slow = deferred();
    heldBack.push(slow.resolve);
    script(h, [{ text: 'Twelve Contacts.', wait: slow.promise }]);
    await textIn(phone, 'How many Contacts do we have?');
    await parked(m, 1, "the texted turn's model call");
    setTimeout(slow.resolve, 15_000);
    const end = performance.now() + 45_000;
    while (performance.now() < end && !(await saidYet('Twelve Contacts.'))) await real(500);
    const inChat = await chatEndsWith('Twelve Contacts.');
    const texted = await until(async () => {
      await h.engine?.settle();
      return texts().slice(before).some((t) => t.includes('Twelve Contacts.')) ? true : null;
    }, 'the answer by text', 12_000).catch(() => false);
    expect({ inChat: inChat !== null, texted }, `the job that answers a text: ${textJobErrors().join(' | ')}`).toEqual({ inChat: true, texted: true });
  }, 3 * 60_000);
});

describe("another caller's model call that never answers", () => {
  it('ai.gateway.call with its own timeoutMs gives up after it in plain words, charged nothing, and answers when asked again', async () => {
    const before = await wallet();
    const known = await knownCalls();
    const m = h.fakes.ai.calls.length;
    script(h, [{ text: 'too late', wait: never() }, { text: 'Welcome aboard.' }]);
    const input = { feature: 'drafting', messages: [{ role: 'user', content: 'Write one short sentence welcoming a new member.' }] };
    const got = await timed(rest(h, ADMIN).call('ai.gateway.call', { ...input, timeoutMs: 2_000 }));
    const refusal = got.outcome === null ? 'no answer' : got.outcome.ok ? 'ok' : got.outcome.error.code;
    const words = got.outcome !== null && !got.outcome.ok ? got.outcome.error.message : '';
    const after = { calls: requests(textCalls(m)).map((c) => c.result), recorded: (await recorded(known)).length, ...(await since(before)) };
    const again = await rest(h, ADMIN).call('ai.gateway.call', input);
    expect(
      { refusal, inTime: got.seconds >= 1.9 && got.seconds < 15, plainWords: /AI could not answer just now/.test(words) && /Nothing was charged/.test(words), after, again: again.ok ? (again.data as { reply: { text?: string } }).reply.text : again.error.code },
      `the call answered after ${got.seconds.toFixed(1)} s: ${words}`,
    ).toEqual({ refusal: 'internal', inTime: true, plainWords: true, after: { calls: ['timeout'], recorded: 0, charged: [], stillHeld: 0 }, again: 'Welcome aboard.' });
  }, 3 * 60_000);
});

describe("the panel's answer when the model never answers", () => {
  it('assistant.messages.send answers working within the limit, over REST, and the long job ends the answer on the same everyday model, charged as one everyday answer; the call that timed out is recorded and charged nowhere', async () => {
    const before = await wallet();
    const known = await knownCalls();
    const m = h.fakes.ai.calls.length;
    script(h, [{ text: 'too late', wait: never() }, { tool: 'contacts.list', input: { limit: 1 } }, { text: 'All done.' }]);
    const got = await ask(SAM, 'List one Contact', AUTO);
    const sent = answer(got);
    const chatId = got.outcome?.ok ? (got.outcome.data as Sent).chat.id : '';
    await h.clock.advance(1_000);
    const last = chatId === '' ? null : await ended(SAM, chatId);
    const calls = requests(textCalls(m));
    const rows = await recorded(known);
    const first = calls[0]?.model;
    expect(
      {
        sent,
        last,
        calls: calls.map((c) => `${c.result} on ${c.model === first ? 'the everyday model' : 'another'}`),
        recorded: rows.map((r) => (r.model === first ? 'the everyday model' : 'another')),
        ...(await since(before).then((s) => ({ chargedEveryday: s.charged.filter((item) => !item.startsWith('ai.pro')), chargedLarger: s.charged.filter((item) => item.startsWith('ai.pro')), stillHeld: s.stillHeld }))),
      },
      `the send answered after ${got.seconds.toFixed(1)} s`,
    ).toEqual({
      sent: { answered: 'working', inTime: true, steps: [], saysOutOfTime: false, charged: false },
      last: { status: 'done', text: 'All done.', steps: ['contacts.list ok'] },
      calls: ['timeout on the everyday model', 'answered on the everyday model', 'answered on the everyday model'],
      recorded: ['the everyday model', 'the everyday model'],
      chargedEveryday: ['ai'],
      chargedLarger: [],
      stillHeld: 0,
    });
  }, 4 * 60_000);
});

describe('four turns at the limit, side by side', () => {
  const KIM = 'Kim';
  interface Group {
    account: ReturnType<typeof answer>;
    accountRows: number;
    texted: { chatSeconds: number; last: { text: string; steps: string[] } | null; rows: number; reply: string };
    remainder: { sent: ReturnType<typeof answer>; calls: string[]; everyday: boolean; secondAfter: number; last: Awaited<ReturnType<typeof ended>> };
    tool: {
      sent: ReturnType<typeof answer>;
      atLimit: { reachedNetwork: number; paused: boolean[] };
      whileHeld: Awaited<ReturnType<typeof ended>>;
      after: { reachedNetwork: number; paused: boolean[]; delivery: string; logged: number };
    };
  }
  let group: Group;

  function holdSetStatus() {
    const network = h.fakes.marketing.ads.network as unknown as { setStatus: (...args: unknown[]) => Promise<unknown> };
    const original = network.setStatus.bind(network);
    let calls = 0;
    const entered = deferred();
    const opened = deferred();
    network.setStatus = async (...args: unknown[]) => {
      calls++;
      entered.resolve();
      await opened.promise;
      return original(...args);
    };
    return {
      reached: () => Promise.race([entered.promise.then(() => true), real(30_000).then(() => false)]),
      calls: () => calls,
      release: () => opened.resolve(),
      restore: () => {
        opened.resolve();
        network.setStatus = original;
      },
    };
  }

  beforeAll(async () => {
    const { code: signIn, refs } = h.fakes.marketing.ads.code({ accounts: 1 });
    const connected = ok<{ adAccount: { id: string } | null }>(await rest(h, ADMIN).call('ad-accounts.connect', { network: 'fake-ads', code: signIn }), 'connecting an ad account');
    const ref = refs[0] ?? '';
    const start = h.clock.now() + DAY;
    const ad = ok<{ id: string }>(
      await rest(h, ADMIN).call('ads.create', {
        adAccountId: connected.adAccount?.id ?? '',
        name: `Spring offer ${tag()}`,
        objective: 'traffic',
        budget: { kind: 'daily', amountMicros: 20_000_000 },
        startsAt: new Date(start).toISOString(),
        endsAt: new Date(start + 7 * DAY).toISOString(),
        creatives: { feed: { headline: 'Spring offer', text: '20% off all week.' }, stories: { headline: 'Spring offer', text: '20% off, this week only.' } },
      }),
      'drafting an ad',
    );
    ok(await rest(h, ADMIN).call('ads.publish', { id: ad.id }), 'publishing it');
    const paused = () => h.fakes.marketing.ads.ads(ref).map((a) => a.status === 'paused');

    const { phone, texts } = await linked();
    const textsBefore = texts().length;

    const known = await knownCalls();
    const m = h.fakes.ai.calls.length;
    const first = deferred();
    script(h, [
      { tool: 'approvals.list', input: { limit: 1 } },
      { text: 'too late', wait: never() },
      { tool: 'contacts.list', input: { limit: 1 } },
      { text: 'too late', wait: never() },
      { tool: 'contacts.list', input: { limit: 1 }, wait: first.promise },
      { tool: 'ads.pause', input: { id: ad.id } },
      { text: 'too late', wait: never() },
      { tool: 'contacts.list', input: { limit: 1 } },
      { text: 'All done.' },
      { tool: 'contacts.list', input: { limit: 1 } },
      { text: 'All done.' },
    ]);

    const account = ask(OWNER, 'How many requests wait for me?', {}, null);
    await parked(m, 2, "the Account scope turn's second model call");

    const textedAt = performance.now();
    await textIn(phone, 'How many Contacts do we have now?');
    await parked(m, 4, "the texted turn's second model call");

    const remainder = ask(KIM, 'List one Contact and tell me about it', AUTO);
    await parked(m, 5, "the remainder turn's first model call");
    setTimeout(first.resolve, 35_000);

    const gate = holdSetStatus();
    let tool: Group['tool'];
    let whenDone: Awaited<typeof remainder>;
    let atAccount: Awaited<typeof account>;
    let reply = '';
    let chatSeconds = 0;
    let textedLast: Group['texted']['last'] = null;
    try {
      const slow = ask(ADMIN, 'Pause that ad', AUTO);
      if (!(await gate.reached())) throw new Error('the pause never reached the ad network');

      const answered = (async () => {
        while (performance.now() - textedAt < CAP_MS && !(await saidYet(OUT_OF_TIME))) await real(500);
        chatSeconds = (performance.now() - textedAt) / 1000;
        textedLast = await chatEndsWith(OUT_OF_TIME);
        const until_ = performance.now() + 12_000;
        while (performance.now() < until_ && texts().length === textsBefore) {
          await h.engine?.settle();
          await real(250);
        }
        reply = texts().slice(textsBefore).join(' | ');
      })();
      const [a, r, s] = await Promise.all([account, remainder, slow, answered]);
      atAccount = a;
      whenDone = r;
      const atLimit = { reachedNetwork: gate.calls(), paused: paused() };
      await h.clock.advance(1_000);
      const slowChat = s.outcome?.ok ? (s.outcome.data as Sent).chat.id : '';
      const whileHeld = slowChat === '' ? null : await ended(ADMIN, slowChat, 45_000);
      gate.release();
      await until(async () => {
        await h.engine?.settle();
        return paused().every(Boolean) ? true : null;
      }, 'the pause reaching the network', 30_000).catch(() => null);
      const readAd = async () => ok<{ delivery: string }>(await rest(h, ADMIN).call('ads.get', { id: ad.id }), 'reading the ad').delivery;
      const delivery = await until(async () => ((await readAd()) === 'paused' ? 'paused' : null), 'the ad showing paused here', 20_000).catch(readAd);
      const { rows: logged } = await h.pools.migrator.query<{ n: string }>(
        `SELECT count(DISTINCT e.id)::text AS n FROM activity_log e JOIN activity_log_lines l ON l.account_id = e.account_id AND l.entry_id = e.id
          WHERE e.action = 'ads.pause' AND e.principal_kind = 'in-app-assistant' AND l.record_id = $1`,
        [ad.id],
      );
      tool = { sent: answer(s), atLimit, whileHeld, after: { reachedNetwork: gate.calls(), paused: paused(), delivery, logged: Number(logged[0]?.n) } };
    } finally {
      gate.restore();
    }

    const rows = await recorded(known);
    const everyday = textCalls(m)[0]?.model;
    const kimChat = whenDone.outcome?.ok ? (whenDone.outcome.data as Sent).chat.id : '';
    const kims = requests(textCalls(m).filter((c) => c.prompt.includes('List one Contact and tell me about it')));
    const textedRequests = new Set(textCalls(m).filter((c) => c.prompt.includes('How many Contacts do we have now?')).map((c) => c.requestId));
    group = {
      account: answer(atAccount),
      accountRows: rows.filter((r) => r.principalId === h.world.user(OWNER).id).length,
      texted: {
        chatSeconds,
        last: textedLast,
        rows: rows.filter((r) => r.principalKind === 'in-app-assistant' && textedRequests.has(r.requestId)).length,
        reply,
      },
      remainder: {
        sent: answer(whenDone),
        calls: kims.map((c) => c.result),
        everyday: kims.every((c) => c.model === everyday),
        secondAfter: kims.length < 2 ? 0 : Math.round((Date.parse(kims[1]?.at ?? '') - Date.parse(kims[0]?.at ?? '')) / 1000),
        last: kimChat === '' ? null : await ended(KIM, kimChat),
      },
      tool,
    };
  }, 6 * 60_000);

  it('at Account scope, where nothing goes on later, the answer ends within the limit saying it ran out of time, with the read it made, charged for the one call that answered', () => {
    expect({ answer: group.account, recorded: group.accountRows }).toEqual({
      answer: { answered: 'done', inTime: true, steps: ['approvals.list ok'], saysOutOfTime: true, charged: true },
      recorded: 1,
    });
  });

  it("by text, the turn ends within the limit saying in the User's chat that it ran out of time, with the read it made, and one call is recorded", () => {
    expect(
      { inTime: group.texted.chatSeconds < LIMIT_S + 8 && group.texted.chatSeconds > LIMIT_S - 10, saysOutOfTime: group.texted.last !== null, steps: group.texted.last?.steps, recorded: group.texted.rows },
      `the answer was in the chat after ${group.texted.chatSeconds.toFixed(1)} s`,
    ).toEqual({ inTime: true, saysOutOfTime: true, steps: ['contacts.list ok'], recorded: 1 });
  });

  it("regression: by text, the sentence that the answer ran out of time is texted to the User's number", () => {
    expect({ inChat: group.texted.last !== null, texted: group.texted.reply.includes(OUT_OF_TIME) }, `the job that answers a text: ${textJobErrors().join(' | ')}`).toEqual({ inChat: true, texted: true });
  });

  it('the limit counts from when the call began: after a first model call that took 35 seconds, the second gets only what is left, and the answer hands over at 70 seconds, not 105', () => {
    expect({ ...group.remainder, secondAfter: group.remainder.secondAfter >= 30 }).toEqual({
      sent: { answered: 'working', inTime: true, steps: ['contacts.list ok'], saysOutOfTime: false, charged: true },
      calls: ['answered', 'timeout', 'answered', 'answered'],
      everyday: true,
      secondAfter: true,
      last: { status: 'done', text: 'All done.', steps: ['contacts.list ok', 'contacts.list ok'] },
    });
  });

  it('a tool still running at the limit is left behind: the answer hands over within the limit, the long job ends it while the tool is still out, and the pause reaches the network once', () => {
    expect(group.tool).toEqual({
      sent: { answered: 'working', inTime: true, steps: [], saysOutOfTime: false, charged: true },
      atLimit: { reachedNetwork: 1, paused: [false] },
      whileHeld: { status: 'done', text: 'All done.', steps: ['contacts.list ok'] },
      after: { reachedNetwork: 1, paused: [true], delivery: 'paused', logged: 1 },
    });
  });
});
