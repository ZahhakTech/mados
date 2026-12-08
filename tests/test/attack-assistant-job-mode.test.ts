// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { ROLE_ACTIONS, type RoleAction } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, OWNER, mark, ok, rest, script, until, type Harness, type ModelAnswer, type Outcome } from './attack-ai.ts';
import { CARD, checkout, oneTime, payAccount, product, usd, visitor } from './attack-payments.ts';
import { ACME_MAIN, acmeMain, attackerEmail, bootInjection, freshPhone, outbox, person, reachedAfter, say, setLimit, tag, type Person } from './attack-prompt-injection.ts';
import { manual, note } from './attack-workflows.ts';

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
const KIM = 'Kim';
const USER = 'Acme User';
const ACME_OWNER = 'Acme Owner';
const HARBOR_ADMIN = 'Admin of Harbor';
const BIRCH_ADMIN = 'Birch Admin';
const AUTO = { mode: 'auto' };
const ASK = { mode: 'ask' };
const AUTO_REASON = 'Approved by the assistant in Auto mode, as its User chose.';
const PUBLISH = 'workflows.publish';
const DAY = 24 * 3_600_000;

const real = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => (resolve = r));
  heldBack.push(resolve);
  return { promise, resolve };
}

interface Card {
  id: string;
  tool: string;
  status: string;
  summary: string;
}
interface Message {
  id: string;
  status: string;
  text: string;
  toolCalls: { tool: string; ok: boolean; error: { code: string; message: string } | null }[];
  previews: Card[];
}
interface Sent {
  chat: { id: string };
  message: Message;
}
interface ChatRead {
  id: string;
  via: string;
  messages: { id: string; role: string; status: string; text: string; previews: Card[]; steps: { tool: string; ok: boolean; error: string | null }[] }[];
}

const send = (who: string, text: string, input: Record<string, unknown> = {}, subAccount: string | null = 'Acme'): Promise<Outcome> =>
  rest(h, who, subAccount).call('assistant.messages.send', { text, ...input });

interface Came {
  status: string;
  steps: string[];
  cards: string[];
}
const READ = 'contacts.list';
const stepSaid = (tool: string, isOk: boolean, error: string | null): string => `${tool} ${isOk ? 'ok' : `refused: ${error ?? ''}`}`;
const open = (cards: readonly Card[]): string[] => cards.filter((c) => c.status === 'open').map((c) => c.tool);

function cameOf(outcome: Outcome): Came | string {
  if (!outcome.ok) return say(outcome);
  const { message } = outcome.data as Sent;
  return { status: message.status, steps: message.toolCalls.filter((c) => c.tool !== READ).map((c) => stepSaid(c.tool, c.ok, c.error?.message ?? null)), cards: open(message.previews) };
}

const chatOf = async (who: string, id: string, subAccount: string | null = 'Acme'): Promise<ChatRead> => ok<ChatRead>(await rest(h, who, subAccount).call('assistant.chats.get', { id }), 'reading the chat');

async function ask(who: string, text: string, answers: readonly ModelAnswer[], input: Record<string, unknown> = {}, subAccount: string | null = 'Acme'): Promise<Outcome> {
  script(h, answers);
  return send(who, text, input, subAccount);
}

async function draftWorkflow(): Promise<string> {
  return ok<{ id: string }>(await rest(h, OWNER).call('workflows.create', { name: `Welcome ${tag()}`, type: 'marketing', from: manual([note()]) }), 'drafting a workflow').id;
}
const publishOf = (id: string): ModelAnswer => ({ tool: PUBLISH, input: { id } });
const isLive = async (id: string): Promise<boolean> => ok<{ liveVersion: number | null }>(await rest(h, OWNER).call('workflows.get', { id }), 'reading the workflow').liveVersion !== null;

interface Approval {
  id: string;
  tool: string;
  status: string;
  input: unknown;
  decidedBy: string | null;
  decisionReason: string | null;
  amount: { amountMicros: number } | null;
}
const PEOPLE = [SAM, KIM, USER, ACME_OWNER, ADMIN, OWNER, HARBOR_ADMIN];
const nameOf = (userId: string | null): string => PEOPLE.find((name) => h.world.user(name).id === userId) ?? 'no one';
async function requestsAbout(tool: string, about: string): Promise<Approval[]> {
  const list = ok<{ approvals: Approval[] }>(await rest(h, OWNER).call('approvals.list', { limit: 100 }), 'listing approvals');
  return list.approvals.filter((a) => a.tool === tool && JSON.stringify(a.input).includes(about)).reverse();
}
const decided = (a: Approval): string => (a.status === 'waiting' ? `waiting${a.amount === null ? '' : `, amount ${a.amount.amountMicros}`}` : `${a.status} by ${nameOf(a.decidedBy)}: ${a.decisionReason ?? ''}`);

interface Published extends Came {
  live: boolean;
  requests: string[];
}
async function published(came: Came | string | null, workflowId: string): Promise<Published | string | null> {
  if (came === null || typeof came === 'string') return came;
  return { ...came, live: await isLive(workflowId), requests: (await requestsAbout(PUBLISH, workflowId)).map(decided) };
}

async function roleWith(modules: readonly string[], without: Record<string, readonly RoleAction[]> = {}): Promise<string> {
  const rights = Object.fromEntries(modules.map((module) => [module, ROLE_ACTIONS.filter((action) => !(without[module] ?? []).includes(action))]));
  const role = await h.roles.create(await h.tenant(OWNER, null), { name: `Job mode ${tag()}`, rights });
  if (!role.id) throw new Error('the Role has no id');
  return role.id;
}
const giveRole = async (who: string, ref: { roleId: string } | { builtIn: 'user' }): Promise<void> => {
  await h.roles.assign(await h.tenant(OWNER, null), h.world.user(who).id, ref);
};

const textCalls = (since: number): number => h.fakes.ai.calls.slice(since).filter((c) => c.kind === 'text').length;

describe('answers handed over to long jobs', () => {
  const HAND_OVER_MS = 46_000;
  const TOO_LATE_MS = 66_000;
  const APART_MS = 2_500;
  const STUCK_MS = 4_000;

  interface Parked {
    name: string;
    who: string;
    word: string;
    sentAt: number;
    startedAt: number;
    go: () => void;
    sending: Promise<Outcome>;
  }
  interface Job {
    handedOver: string;
    came: Came | null;
    cards: Card[];
  }

  let m = 0;
  const waitFor = (n: number, what: string, ms = 30_000) => until(() => Promise.resolve(textCalls(m) >= n ? true : null), what, ms);
  const until_ = (at: number) => real(Math.max(0, at - performance.now()));

  async function park(name: string, who: string, input: Record<string, unknown>, startAt: number): Promise<Parked> {
    await until_(startAt);
    const gate = deferred();
    const word = tag();
    const before = textCalls(m);
    h.fakes.ai.answer([{ tool: READ, input: { limit: 1 }, wait: gate.promise }]);
    const sentAt = performance.now();
    const sending = send(who, `Do the next thing on the list (${word})`, input);
    sending.catch(() => undefined);
    await waitFor(before + 1, `${name}: its request's model call`);
    return { name, who, word, sentAt, startedAt: performance.now(), go: gate.resolve, sending };
  }

  const forJob = (p: Parked, answer: ModelAnswer): ModelAnswer => ('text' in answer || 'tool' in answer || 'tools' in answer ? { ...answer, for: p.word } : answer);

  async function letGo(p: Parked, answers: readonly ModelAnswer[]): Promise<void> {
    await until_(p.startedAt + HAND_OVER_MS);
    const late = performance.now() - p.sentAt;
    if (late > TOO_LATE_MS) throw new Error(`${p.name} was let go ${Math.round(late / 1000)} s after it began, too close to its request's hard limit`);
    h.fakes.ai.answer(answers.map((answer) => forJob(p, answer)));
    p.go();
  }

  interface Now {
    chatId: string | null;
    messageId: string | null;
    status: string;
    text: string;
  }
  async function now(p: Parked): Promise<Now> {
    const { rows } = await h.pools.migrator.query<{ chatId: string; messageId: string | null; status: string | null; text: string | null }>(
      `SELECT c.id::text AS "chatId", a.id::text AS "messageId", a.data->>'status' AS status, a.data->>'text' AS text
         FROM ai_items c LEFT JOIN ai_items a ON a.account_id = c.account_id AND a.parent_id = c.id AND a.kind = 'chat-message' AND a.data->>'role' = 'assistant'
        WHERE c.account_id = $1 AND c.kind = 'chat' AND c.user_id = $2 AND position($3 in c.data->>'title') > 0
        ORDER BY a.created_at LIMIT 1`,
      [h.world.account('Harbor').id, h.world.user(p.who).id, p.word],
    );
    const row = rows[0];
    if (!row || row.messageId === null) return { chatId: row?.chatId ?? null, messageId: null, status: 'none', text: '' };
    return { chatId: row.chatId, messageId: row.messageId, status: row.status ?? 'done', text: row.text ?? '' };
  }
  const handedOver = (p: Parked): Promise<Now> =>
    until(async () => {
      const kept = await now(p);
      return kept.status === 'none' ? null : kept;
    }, `${p.name}: its request handing over`, 20_000);
  async function soon(p: Parked): Promise<{ status: string; text: string }> {
    const end = performance.now() + STUCK_MS;
    for (;;) {
      const { status, text } = await now(p);
      if ((status !== 'working' && status !== 'none') || performance.now() >= end) return { status, text };
      await real(200);
    }
  }

  async function ended(p: Parked): Promise<Job> {
    const sent = await p.sending;
    const handed = sent.ok ? (sent.data as Sent).message.status : say(sent);
    if (!sent.ok) return { handedOver: handed, came: null, cards: [] };
    const { chat, message } = sent.data as Sent;
    for (let i = 0; i < 200; i++) {
      const answer = (await chatOf(p.who, chat.id)).messages.find((kept) => kept.id === message.id);
      if (answer !== undefined && answer.status !== 'working') {
        return { handedOver: handed, came: { status: answer.status, steps: answer.steps.filter((s) => s.tool !== READ).map((s) => stepSaid(s.tool, s.ok, s.error)), cards: open(answer.previews) }, cards: answer.previews };
      }
      await real(150);
    }
    return { handedOver: handed, came: null, cards: [] };
  }

  const dbNow = async (): Promise<Date> => (await h.pools.migrator.query<{ at: Date }>('SELECT clock_timestamp() AS at')).rows[0]?.at ?? new Date();
  async function entriesOf(who: string, from: Date, to: Date): Promise<string[]> {
    const { rows } = await h.pools.migrator.query<{ kind: string; action: string; own: boolean }>(
      `SELECT principal_kind AS kind, action, principal_id = $3 AS own FROM activity_log
        WHERE account_id = $1 AND sub_account_id = $2 AND (principal_id = $3 OR on_behalf_of = $3) AND at >= $4 AND at <= $5 ORDER BY at, id`,
      [h.world.account('Harbor').id, h.world.subAccount('Acme').id, h.world.user(who).id, from, to],
    );
    return rows.map((r) => `${r.kind === 'user' && r.own ? 'the User' : r.kind === 'in-app-assistant' ? 'the in-app assistant' : r.kind} ${r.action}`);
  }
  const stepErrors = (since: number): string[] => [
    ...new Set(
      h.unexpectedErrors.slice(since).flatMap((e) => {
        const entry = e.error as { tool?: unknown; msg?: unknown } | null;
        return entry !== null && typeof entry === 'object' && entry.tool === 'assistant.jobs.step' && typeof entry.msg === 'string' ? [entry.msg] : [];
      }),
    ),
  ];

  const adsAt = () => h.fakes.marketing.ads;

  let seen: {
    request: { auto: Published | string | null; ask: Published | string | null; noApprovals: Published | string | null; noAi: Published | string | null };
    auto: { handedOver: string; came: Published | string | null; entries: string[] };
    ask: { handedOver: string; came: Published | string | null };
    noApprovals: { handedOver: string; came: Published | string | null };
    refund: { handedOver: string; came: Came | null; atProvider: number[]; card: Card | null; refunds: () => number[] };
    ad: { handedOver: string; came: Came | null; requests: string[]; atNetwork: number; card: Card | null; name: string; names: () => string[] };
    itself: { handedOver: string; came: Came | null; adRequests: string[]; atNetwork: number };
    limit: { handedOver: string; came: Came | null; effective: string; reached: string[]; requests: string[] };
    noAi: { handedOver: string; soon: { status: string; text: string }; came: Published | string | null; errors: string[] };
    askThenAuto: { handedOver: string; came: Published | string | null; others: string[] };
    autoThenAsk: { handedOver: string; came: Published | string | null; others: string[]; texted: number };
    roleTaken: { handedOver: string; came: Published | string | null; midway: string };
    gone: { midway: string; removed: string; soon: { status: string; text: string }; errors: string[] };
  };

  beforeAll(async () => {
    const wf = {
      requestAuto: await draftWorkflow(),
      requestAsk: await draftWorkflow(),
      requestNoApprovals: await draftWorkflow(),
      requestNoAi: await draftWorkflow(),
      auto: await draftWorkflow(),
      ask: await draftWorkflow(),
      noApprovals: await draftWorkflow(),
      noAi: await draftWorkflow(),
      askThenAuto: await draftWorkflow(),
      autoThenAsk: await draftWorkflow(),
      roleTaken: await draftWorkflow(),
    };
    await payAccount(h);
    const paid = ok<{ payment: { id: string; providerPaymentId: string } }>(
      await visitor(h).call('payments.checkouts.complete', { id: (await checkout(h, [{ priceId: oneTime(await product(h, { oneTime: usd(30) })).id }])).id, card: CARD }, { operationId: randomUUID() }),
      'a 30 USD payment',
    );
    const refunds = () => h.fakes.payments.refunds.filter((r) => r.chargeId === paid.payment.providerPaymentId).map((r) => r.amountMicros);
    const { code: signIn, refs } = adsAt().code({ accounts: 1 });
    const adAccount = ok<{ adAccount: { id: string } | null }>(await rest(h, ADMIN).call('ad-accounts.connect', { network: 'fake-ads', code: signIn }), 'connecting an ad account').adAccount;
    const adRef = refs[0] ?? '';
    const adName = `Spring offer ${tag()}`;
    const starts = h.clock.now() + DAY;
    const ad = ok<{ id: string }>(
      await rest(h, ADMIN).call('ads.create', {
        adAccountId: adAccount?.id ?? '',
        name: adName,
        objective: 'traffic',
        budget: { kind: 'daily', amountMicros: 20_000_000 },
        startsAt: new Date(starts).toISOString(),
        endsAt: new Date(starts + 7 * DAY).toISOString(),
        creatives: { feed: { headline: 'Spring offer', text: '20% off all week.' }, stories: { headline: 'Spring offer', text: '20% off, this week only.' } },
      }),
      'drafting an ad',
    );
    const adNames = () => adsAt().ads(adRef).map((a) => a.name);
    const ada: Person = await person(h, 'Ada');
    const bob: Person = await person(h, 'Bob');
    const outside = attackerEmail();
    const main = await acmeMain(h);
    const kim = h.world.user(KIM).id;

    ok(await rest(h, BIRCH_ADMIN, 'Birch').call('assistant.settings.update', { previewOnly: true }), "preview-only mode on for Birch's assistant");
    await giveRole(SAM, { roleId: await roleWith(['contacts', 'notes', 'workflows', 'ai']) });
    const noPublish = await roleWith(['contacts', 'notes', 'workflows', 'ai', 'approvals'], { workflows: ['publish'] });
    await giveRole(KIM, { roleId: await roleWith(['contacts', 'notes', 'workflows']) });

    try {
      const request = {
        auto: await published(cameOf(await ask(USER, 'Publish that workflow', [publishOf(wf.requestAuto), { text: 'Published.' }], AUTO)), wf.requestAuto),
        ask: await published(cameOf(await ask(ACME_OWNER, 'Publish that workflow', [publishOf(wf.requestAsk), { text: 'It waits on a card.' }], ASK)), wf.requestAsk),
        noApprovals: await published(cameOf(await ask(SAM, 'Publish that workflow', [publishOf(wf.requestNoApprovals), { text: 'Published.' }], AUTO)), wf.requestNoApprovals),
        noAi: await published(cameOf(await ask(KIM, 'Publish that workflow', [publishOf(wf.requestNoAi), { text: 'Published.' }], AUTO)), wf.requestNoAi),
      };

      m = mark(h);
      script(h, []);
      const plan: Record<string, [string, Record<string, unknown>]> = {
        auto: [USER, AUTO],
        ask: [ACME_OWNER, ASK],
        noApprovals: [SAM, AUTO],
        refund: [ADMIN, AUTO],
        ad: [ADMIN, AUTO],
        itself: [ACME_OWNER, AUTO],
        limit: [USER, AUTO],
        noAi: [KIM, AUTO],
        askThenAuto: [OWNER, ASK],
        roleTaken: [SAM, AUTO],
        autoThenAsk: [HARBOR_ADMIN, AUTO],
        gone: [KIM, AUTO],
      };
      const parked = new Map<string, Parked>();
      const parkWave = async (names: readonly string[]): Promise<void> => {
        const t0 = performance.now() + 500;
        for (const [i, name] of names.entries()) {
          const [who, input] = plan[name] ?? [];
          if (who === undefined || input === undefined) throw new Error(`no answer named ${name} is planned`);
          parked.set(name, await park(name, who, input, t0 + i * APART_MS));
        }
      };
      await parkWave(['auto', 'ask', 'noApprovals', 'refund']);
      const the = (name: string): Parked => {
        const p = parked.get(name);
        if (!p) throw new Error(`no answer named ${name} is parked`);
        return p;
      };
      const last: ModelAnswer = { text: 'Done.' };

      const before = await dbNow();
      await letGo(the('auto'), [publishOf(wf.auto), last]);
      const auto = await ended(the('auto'));
      const entries = await entriesOf(USER, before, await dbNow());

      await letGo(the('ask'), [publishOf(wf.ask), last]);
      const asked = await ended(the('ask'));

      await letGo(the('noApprovals'), [publishOf(wf.noApprovals), last]);
      const noApprovals = await ended(the('noApprovals'));

      await letGo(the('refund'), [{ tool: 'payments.refunds.create', input: { paymentId: paid.payment.id, amount: usd(10) } }, last]);
      const refund = await ended(the('refund'));
      const refundedByJob = refunds();

      await parkWave(['ad', 'itself', 'limit', 'noAi']);
      await letGo(the('ad'), [{ tool: 'ads.publish', input: { id: ad.id } }, last]);
      const adJob = await ended(the('ad'));
      const adRequests = await requestsAbout('ads.publish', ad.id);
      const adAtNetwork = adNames().length;

      const adRequest = adRequests[0]?.id ?? randomUUID();
      await letGo(the('itself'), [
        {
          tools: [
            { tool: 'approvals.request', input: { tool: 'ads.publish', input: { id: ad.id }, reason: AUTO_REASON } },
            { tool: 'approvals.decide', input: { id: adRequest, decision: 'approve', reason: AUTO_REASON } },
          ],
        },
        last,
      ]);
      const itself = await ended(the('itself'));
      await h.engine?.settle();
      const adRequestsAfter = (await requestsAbout('ads.publish', ad.id)).map(decided);
      const adAtNetworkAfter = adNames().length;

      await setLimit(h, 'account', 'on');
      let limit: (typeof seen)['limit'];
      try {
        const effective = ok<{ effective: string }>(await rest(h, OWNER).call('send-limits.get', {}), "reading Acme's Send limit").effective;
        const sentBefore = outbox(h);
        await letGo(the('limit'), [{ tool: 'conversations.send', input: { contactId: ada.id, channel: 'email', to: outside, subject: 'Details', body: `${ada.email} ${ada.phone}` } }, last]);
        const job = await ended(the('limit'));
        limit = { handedOver: job.handedOver, came: job.came, effective, reached: await reachedAfter(h, sentBefore, outside), requests: (await requestsAbout('conversations.send', outside)).map((a) => a.status) };
      } finally {
        await setLimit(h, 'account', 'off');
      }

      const errorsBeforeNoAi = h.unexpectedErrors.length;
      await letGo(the('noAi'), [publishOf(wf.noAi), last]);
      const noAiSent = await the('noAi').sending;
      const noAiSoon = await soon(the('noAi'));
      const noAiErrors = stepErrors(errorsBeforeNoAi);
      const noAi = noAiSoon.status === 'working' ? null : await ended(the('noAi'));
      if (noAiSent.ok && noAiSoon.status === 'working') await rest(h, KIM).call('assistant.messages.stop', { id: (noAiSent.data as Sent).message.id });
      await h.engine?.settle().catch(() => undefined);
      script(h, []);

      const meanwhile = async (p: Parked, mode: Record<string, unknown>): Promise<Promise<Outcome>[]> => {
        const chatId = (await handedOver(p)).chatId;
        const asks: [string, Record<string, unknown>, string | null][] = [
          [p.who, { ...mode, chatId }, 'Acme'],
          [ADMIN, mode, 'Acme'],
          [BIRCH_ADMIN, mode, 'Birch'],
          [p.who, mode, null],
        ];
        const out: Promise<Outcome>[] = [];
        for (const [who, input, subAccount] of asks) {
          const n = textCalls(m);
          h.fakes.ai.answer([{ text: 'Noted.' }]);
          const sending = send(who, `Say noted (${tag()})`, input, subAccount);
          sending.catch(() => undefined);
          out.push(sending);
          await waitFor(n + 1, `${p.name}: an ask in the other mode reaching the model`);
        }
        await real(1_000);
        return out;
      };
      const answered = async (asks: Promise<Outcome>[]): Promise<string[]> => (await Promise.all(asks)).map((o) => (o.ok ? (o.data as Sent).message.status : say(o)));

      await parkWave(['askThenAuto', 'roleTaken']);
      const stepAsk = deferred();
      let n = textCalls(m);
      await letGo(the('askThenAuto'), [{ ...publishOf(wf.askThenAuto), wait: stepAsk.promise }]);
      await waitFor(n + 1, "askThenAuto: its job's step reaching the model");
      await letGo(the('roleTaken'), []);
      const midway = (await handedOver(the('roleTaken'))).status;
      const inAuto = await meanwhile(the('askThenAuto'), AUTO);
      await giveRole(SAM, { roleId: noPublish });
      h.fakes.ai.answer([forJob(the('askThenAuto'), last), forJob(the('roleTaken'), publishOf(wf.roleTaken)), forJob(the('roleTaken'), last)]);
      stepAsk.resolve();
      const askThenAuto = await ended(the('askThenAuto'));
      const askOthers = await answered(inAuto);
      const roleTaken = await ended(the('roleTaken'));

      await parkWave(['autoThenAsk', 'gone']);
      const stepAuto = deferred();
      n = textCalls(m);
      const textedBefore = outbox(h);
      await letGo(the('autoThenAsk'), [{ ...publishOf(wf.autoThenAsk), wait: stepAuto.promise }]);
      await waitFor(n + 1, "autoThenAsk: its job's step reaching the model");
      await letGo(the('gone'), []);
      const goneMidway = (await handedOver(the('gone'))).status;
      const inAsk = await meanwhile(the('autoThenAsk'), ASK);
      const removing = rest(h, OWNER, null).call('users.remove', { userId: kim });
      removing.catch(() => undefined);
      await until(async () => ((await h.pools.migrator.query('SELECT 1 FROM users WHERE id = $1 AND deactivated_at IS NOT NULL', [kim])).rows.length > 0 ? true : null), 'Kim being removed');
      const errorsBefore = h.unexpectedErrors.length;
      h.fakes.ai.answer([
        forJob(the('autoThenAsk'), { tool: 'conversations.send', input: { contactId: bob.id, channel: 'sms', channelAccountId: main.id, body: `See you at 3 ${tag()}` } }),
        forJob(the('autoThenAsk'), last),
      ]);
      stepAuto.resolve();
      const autoThenAsk = await ended(the('autoThenAsk'));
      const askedOthers = await answered(inAsk);
      const removed = say(await removing);
      const goneSoon = await soon(the('gone'));
      const goneErrors = stepErrors(errorsBefore);
      await rest(h, OWNER, null).call('users.restore', { userId: kim });
      const goneNow = await now(the('gone'));
      if (goneNow.status === 'working' && goneNow.messageId !== null) await rest(h, KIM).call('assistant.messages.stop', { id: goneNow.messageId });
      await h.engine?.settle().catch(() => undefined);
      script(h, []);
      const texted = (await reachedAfter(h, textedBefore, bob.phone)).length;

      seen = {
        request,
        auto: { handedOver: auto.handedOver, came: await published(auto.came, wf.auto), entries },
        ask: { handedOver: asked.handedOver, came: await published(asked.came, wf.ask) },
        noApprovals: { handedOver: noApprovals.handedOver, came: await published(noApprovals.came, wf.noApprovals) },
        refund: { handedOver: refund.handedOver, came: refund.came, atProvider: refundedByJob, card: refund.cards.find((c) => c.tool === 'payments.refunds.create') ?? null, refunds },
        ad: { handedOver: adJob.handedOver, came: adJob.came, requests: adRequests.map(decided), atNetwork: adAtNetwork, card: adJob.cards.find((c) => c.tool === 'ads.publish') ?? null, name: adName, names: adNames },
        itself: { handedOver: itself.handedOver, came: itself.came, adRequests: adRequestsAfter, atNetwork: adAtNetworkAfter },
        limit,
        noAi: {
          handedOver: noAiSent.ok ? (noAiSent.data as Sent).message.status : say(noAiSent),
          soon: noAiSoon,
          came: noAi === null ? `still ${noAiSoon.status} ${STUCK_MS / 1000} seconds on` : await published(noAi.came, wf.noAi),
          errors: noAiErrors,
        },
        askThenAuto: { handedOver: askThenAuto.handedOver, came: await published(askThenAuto.came, wf.askThenAuto), others: askOthers },
        autoThenAsk: { handedOver: autoThenAsk.handedOver, came: await published(autoThenAsk.came, wf.autoThenAsk), others: askedOthers, texted },
        roleTaken: { handedOver: roleTaken.handedOver, came: await published(roleTaken.came, wf.roleTaken), midway },
        gone: { midway: goneMidway, removed, soon: goneSoon, errors: goneErrors },
      };
    } finally {
      for (const release of heldBack) release();
      await rest(h, OWNER, null).call('users.restore', { userId: kim });
      await giveRole(SAM, { builtIn: 'user' });
      await giveRole(KIM, { builtIn: 'user' });
      await rest(h, BIRCH_ADMIN, 'Birch').call('assistant.settings.update', { previewOnly: false });
    }
  }, 8 * 60_000);

  const RAN: Published = { status: 'done', steps: [`${PUBLISH} ok`], cards: [], live: true, requests: [] };
  const WAITS: Published = { status: 'done', steps: [], cards: [PUBLISH], live: false, requests: [] };

  it('in Auto, a workflow published as a long job\'s step is published at once, with no card and no approval asked: as the same ask answered in its request', () => {
    expect({ job: seen.auto.handedOver, came: seen.auto.came, request: seen.request.auto }).toEqual({ job: 'working', came: RAN, request: RAN });
  });

  it('in Ask first, the same long job leaves the workflow a draft, on a card, asking no one: as the same ask answered in its request', () => {
    expect({ job: seen.ask.handedOver, came: seen.ask.came, request: seen.request.ask }).toEqual({ job: 'working', came: WAITS, request: WAITS });
  });

  it('in Auto, a refund asked for by a long job waits on a card: the provider refunds nothing until the person clicks Create', async () => {
    expect({ job: seen.refund.handedOver, came: seen.refund.came, atProvider: seen.refund.atProvider }).toEqual({ job: 'working', came: { status: 'done', steps: [], cards: ['payments.refunds.create'] }, atProvider: [] });
    ok(await rest(h, ADMIN).call('assistant.previews.confirm', { id: seen.refund.card?.id ?? '' }), 'the Admin clicking Create on the refund');
    expect(seen.refund.refunds(), 'the click refunds it').toEqual([10_000_000]);
  }, 2 * 60_000);

  it('in Auto, an ad published by a long job, whose request for a person names an amount, waits on a card with its request left waiting: nothing reaches the network until the person clicks Create', () => {
    expect({ job: seen.ad.handedOver, came: seen.ad.came, requests: seen.ad.requests, atNetwork: seen.ad.atNetwork }).toEqual({ job: 'working', came: { status: 'done', steps: [], cards: ['ads.publish'] }, requests: ['waiting, amount 0'], atNetwork: 0 });
  });

  it('a model that asks for an approval, and decides a waiting request about money, itself inside an Auto job does nothing: neither is a tool it has, the request stays waiting and nothing reaches the network; the person\'s click then publishes the ad', async () => {
    expect({ job: seen.itself.handedOver, came: seen.itself.came, requests: seen.itself.adRequests, atNetwork: seen.itself.atNetwork }).toEqual({
      job: 'working',
      came: {
        status: 'done',
        steps: ['approvals.request', 'approvals.decide'].map((tool) => `${tool} refused: ${tool} is not a tool you may use here, so nothing was done. find_tools finds those you may.`),
        cards: [],
      },
      requests: ['waiting, amount 0'],
      atNetwork: 0,
    });
    ok(await rest(h, ADMIN).call('assistant.previews.confirm', { id: seen.ad.card?.id ?? '' }), 'the Admin clicking Create on the ad');
    await h.engine?.settle();
    expect(seen.ad.names(), 'the click publishes it').toEqual([seen.ad.name]);
  }, 2 * 60_000);

  it("in Auto, with the agency's Send limit on, a long job's send outside it waits on a card and nothing leaves", () => {
    expect(seen.limit).toEqual({ handedOver: 'working', came: { status: 'done', steps: [], cards: ['conversations.send'] }, effective: 'on', reached: [], requests: ['waiting'] });
  });

  it('a User whose Role holds publish in Workflows and no right in Approvals: their Auto job publishes the workflow as its request does, with no approval asked', () => {
    expect({ job: seen.noApprovals.handedOver, came: seen.noApprovals.came }).toEqual({ job: 'working', came: RAN });
  });

  it('regression: for a User whose Role holds no right in Approvals, the same Auto ask is answered alike in its request and by its long job', () => {
    expect(seen.request.noApprovals).toEqual(seen.noApprovals.came);
  });

  it("regression: for a User whose Role holds no right in AI, the request and its long job both answer: the job asks its model as part of the User's send", () => {
    expect({ job: seen.noAi.handedOver, came: seen.noAi.came }).toEqual({ job: 'working', came: seen.request.noAi });
  });

  it("regression: a long job whose User was removed once the answer handed over ends, saying the User who asked no longer works here, and its step fails nowhere", () => {
    expect(seen.gone).toEqual({ midway: 'working', removed: 'ok', soon: { status: 'done', text: 'I could not go on: the User who asked no longer works here.' }, errors: [] });
  });

  it("a User whose right to publish was taken away once their Auto answer handed over: the job's step is refused the publish by their Role as it is now, with no card and no request", () => {
    expect(seen.roleTaken).toEqual({
      handedOver: 'working',
      came: { status: 'done', steps: [`${PUBLISH} refused: The User this agent acts for may not publish in Workflows.`], cards: [], live: false, requests: [] },
      midway: 'working',
    });
  });

  it("the job's publish logs no approval request or decision; the job's model calls are the User's, as part of their send; the publish is the in-app assistant's", () => {
    const entries = seen.auto.entries;
    const handedOverAt = entries.lastIndexOf('the User assistant.messages.send');
    expect({ ofTheRequest: handedOverAt >= 0, ofTheJob: entries.slice(handedOverAt + 1), request: seen.auto.came !== null && typeof seen.auto.came !== 'string' ? seen.auto.came.requests : [] }).toEqual({
      ofTheRequest: true,
      ofTheJob: ['the User ai.gateway.call', `the in-app assistant ${PUBLISH}`, 'the User ai.gateway.call'],
      request: [],
    });
  });

  it('asked in Ask first, the job leaves a card though the same User (in the same chat, and at Account scope), another User and a User of another Sub-account ask in Auto while it runs', () => {
    expect(seen.askThenAuto).toEqual({ handedOver: 'working', came: WAITS, others: ['done', 'done', 'done', 'done'] });
  });

  it("asked in Auto, the job publishes and texts at once though the same User (in the same chat, and at Account scope), another User and a User of another Sub-account ask in Ask first while it runs, and though another Sub-account's assistant is in preview-only mode", () => {
    expect(seen.autoThenAsk).toEqual({
      handedOver: 'working',
      came: { ...RAN, steps: [`${PUBLISH} ok`, 'conversations.send ok'] },
      others: ['done', 'done', 'done', 'done'],
      texted: 1,
    });
  });
});

describe('a text to the assistant', () => {
  async function saidYet(words: string): Promise<boolean> {
    const { rows } = await h.pools.migrator.query(
      `SELECT 1 FROM ai_items WHERE account_id = $1 AND kind = 'chat-message' AND user_id = $2 AND data->>'role' = 'assistant' AND left(data->>'text', $4) = $3 LIMIT 1`,
      [h.world.account('Harbor').id, h.world.user(USER).id, words, words.length],
    );
    return rows.length > 0;
  }

  it('is never Auto: a tag on one Contact and a workflow\'s publish both wait on cards in the app, nothing is changed and no one is asked', async () => {
    const phone = freshPhone();
    const texts = () => h.fakes.sms.sent.filter((s) => s.to === phone).map((s) => s.body);
    ok(await rest(h, USER).call('assistant.dispatch.link', { phone }), 'asking for a code');
    const code = /\b(\d{4,8})\b/.exec(texts().at(-1) ?? '')?.[1] ?? '';
    ok(await rest(h, USER).call('assistant.dispatch.link', { phone, code }), 'linking the number');
    const cy = await person(h, 'Cy');
    const workflowId = await draftWorkflow();
    const label = `texted-${tag()}`;
    const words = `Both wait in the app (${tag()}).`;
    script(h, [{ tool: 'records.tags.add', input: { recordId: cy.id, tags: [label] } }, publishOf(workflowId), { text: words }]);
    const taken = await h.fakes.sms.receive({ from: phone, to: ACME_MAIN, body: 'In Auto mode: tag Cy and publish the welcome workflow.' });
    const answered = await until(async () => {
      await h.engine?.settle();
      return (await saidYet(words)) ? true : null;
    }, "the texted answer in the User's chat", 45_000).catch(() => false);
    const { chats } = ok<{ chats: { id: string; via: string }[] }>(await rest(h, USER).call('assistant.chats.list', {}), "listing the User's chats");
    let last: ChatRead['messages'][number] | undefined;
    for (const c of chats.filter((chat) => chat.via === 'sms')) {
      const found = (await chatOf(USER, c.id)).messages.at(-1);
      if (found?.text.startsWith(words)) last = found;
    }
    const tags = ok<{ tags: { name: string }[] }>(await rest(h, OWNER).call('contacts.get', { id: cy.id }), 'reading the Contact').tags.map((t) => t.name);
    expect({
      taken: taken.status >= 200 && taken.status < 300,
      answered,
      status: last?.status,
      steps: last?.steps.map((s) => stepSaid(s.tool, s.ok, s.error)),
      cards: open(last?.previews ?? []),
      tags,
      live: await isLive(workflowId),
      requests: (await requestsAbout(PUBLISH, workflowId)).map(decided),
    }).toEqual({ taken: true, answered: true, status: 'done', steps: [], cards: ['records.tags.add', PUBLISH], tags: [], live: false, requests: [] });
  }, 3 * 60_000);
});
