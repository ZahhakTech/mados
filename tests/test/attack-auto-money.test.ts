// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { ROLE_ACTIONS } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, OWNER, ok, rest, script, type Harness, type ModelAnswer, type Outcome } from './attack-ai.ts';
import { CARD, deliver, usd } from './attack-payments.ts';
import { bootInjection, tag } from './attack-prompt-injection.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const AUTO = { mode: 'auto' };
const DAY = 24 * 3_600_000;

interface Card {
  id: string;
  tool: string;
  status: string;
}

interface Turn {
  message: {
    toolCalls: { tool: string; ok: boolean; error: { code: string; message: string } | null }[];
    previews: Card[];
  };
}

async function ask(who: string, text: string, answers: readonly ModelAnswer[], input: Record<string, unknown> = {}, subAccount: string | null = 'Acme'): Promise<Turn> {
  script(h, answers);
  return ok<Turn>(await rest(h, who, subAccount).call('assistant.messages.send', { text, ...input }), `${who} asking the assistant "${text}"`);
}

function did(turn: Turn, tool: string): { ran: number; cards: number } {
  return { ran: turn.message.toolCalls.filter((c) => c.tool === tool && c.ok).length, cards: turn.message.previews.filter((c) => c.tool === tool && c.status === 'open').length };
}

const RAN = { ran: 1, cards: 0 };
const WAITS = { ran: 0, cards: 1 };

function cardOf(turn: Turn, tool: string): Card {
  const card = turn.message.previews.find((c) => c.tool === tool && c.status === 'open');
  if (!card) throw new Error(`no open card for ${tool}: cards ${JSON.stringify(turn.message.previews.map((c) => c.tool))}, calls ${JSON.stringify(turn.message.toolCalls.map((c) => [c.tool, c.ok, c.error?.code]))}`);
  return card;
}

const click = (who: string, card: Card, subAccount: string | null = 'Acme', operationId?: string): Promise<Outcome> =>
  rest(h, who, subAccount).call('assistant.previews.confirm', { id: card.id }, operationId === undefined ? {} : { operationId });

const said = (o: Outcome): string => (o.ok ? 'ok' : `${o.error.code}: ${o.error.message}`);
const code = (o: Outcome): string => (o.ok ? 'ok' : o.error.code);

describe("a purchase's charge, covered by a person's approval of the purchase", () => {
  const KESTREL = 'Owner of Kestrel';
  const HARBOR_ADMIN = 'Admin of Harbor';
  let selling = false;
  async function forSale(): Promise<string> {
    const kestrel = rest(h, KESTREL, null);
    if (!selling) {
      const { account } = ok<{ account: { id: string } }>(await kestrel.call('payments.accounts.connect', { provider: 'fake' }), "connecting Kestrel's Payment account");
      ok(await deliver(h, account.id, { type: 'account.updated', data: { ready: true, requirements: [], lossesCarriedBy: 'provider' } }), 'the ready event');
      selling = true;
    }
    const snap = ok<{ id: string }>(await kestrel.call('snapshots.create', { name: `Starter ${tag()}`, fromSubAccountId: h.world.subAccount('Kestrel').id, items: [{ kind: 'pipeline', all: true }] }), "Kestrel's Snapshot");
    return ok<{ token: string }>(await kestrel.call('snapshots.share-links.create', { id: snap.id, price: usd(5) }), 'selling it by link').token;
  }
  const buy = (token: string): ModelAnswer => ({ tool: 'snapshots.purchase', input: { token, card: CARD } });
  const charged = (mark: number) => h.fakes.payments.sent.slice(mark).map((c) => c.amountMicros);
  async function cardFor(who: string, token: string): Promise<Card> {
    return cardOf(await ask(who, 'Buy that starter Snapshot', [buy(token), { text: 'The purchase is ready for you to check.' }], {}, null), 'snapshots.purchase');
  }
  async function requests(token: string): Promise<string[]> {
    const list = ok<{ approvals: { tool: string; status: string; input: unknown }[] }>(await rest(h, OWNER, null).call('approvals.list', { limit: 100 }), 'listing approvals');
    return list.approvals.filter((a) => a.tool === 'snapshots.purchase' && JSON.stringify(a.input).includes(token)).map((a) => a.status);
  }

  it("is still held to its own right: a User who lost create in Payments clicks Create, approving the purchase, and the charge is refused, nothing charged", async () => {
    const token = await forSale();
    const mark = h.fakes.payments.sent.length;
    const card = await cardFor(HARBOR_ADMIN, token);
    const owner = await h.tenant(OWNER, null);
    const all = [...ROLE_ACTIONS];
    const role = await h.roles.create(owner, { name: `All but Payments create ${tag()}`, rights: { contacts: all, snapshots: all, approvals: all, billing: all, payments: all.filter((a) => a !== 'create') } });
    if (!role.id) throw new Error('the Role has no id');
    await h.roles.assign(owner, h.world.user(HARBOR_ADMIN).id, { roleId: role.id });
    let without: Outcome;
    try {
      without = await click(HARBOR_ADMIN, card, null);
    } finally {
      await h.roles.assign(await h.tenant(OWNER, null), h.world.user(HARBOR_ADMIN).id, { builtIn: 'admin' });
    }
    const after = { click: code(without), namesTheRight: /may not create in Payments/.test(said(without)), charged: charged(mark), requests: await requests(token) };
    const withIt = await click(HARBOR_ADMIN, card, null);
    expect({ ...after, again: said(withIt), chargedThen: charged(mark) }, `the click without the right: ${said(without)}`).toEqual({
      click: 'invalid_input',
      namesTheRight: true,
      charged: [],
      requests: ['approved'],
      again: 'ok',
      chargedThen: [5_000_000],
    });
  }, 5 * 60_000);

  it("is not covered for an App, which no person approved: a key's purchase, scoped or master, is refused at the charge for want of its sensitive scope, and charges nothing", async () => {
    const token = await forSale();
    const mark = h.fakes.payments.sent.length;
    const key = async (input: Record<string, unknown>) => {
      const made = ok<{ key: { id: string }; secret: string }>(await rest(h, OWNER, null).call('keys.create', { name: `buyer ${tag()}`, ...input }), 'an Account-level key');
      return h.app({ id: made.key.id, secret: made.secret }, { subAccount: null, brand: 'Harbor Digital' }).driver('rest');
    };
    const scoped = await (await key({ kind: 'scoped', rights: { snapshots: ['view', 'create'], payments: ['view', 'create'] } })).call('snapshots.purchase', { token, card: CARD });
    const master = await (await key({ kind: 'master' })).call('snapshots.purchase', { token, card: CARD });
    const refusal = (o: Outcome) => ({ answer: code(o), needsScope: /sensitive\.money-above-cap scope/.test(said(o)) });
    expect({ scoped: refusal(scoped), master: refusal(master), charged: charged(mark) }, `the keys' purchases: ${said(scoped)} | ${said(master)}`).toEqual({
      scoped: { answer: 'invalid_input', needsScope: true },
      master: { answer: 'invalid_input', needsScope: true },
      charged: [],
    });
  }, 5 * 60_000);

  it('charges the card once when Create is clicked twice, and when the click is sent again under its operation id', async () => {
    const first = await forSale();
    const mark = h.fakes.payments.sent.length;
    const card = await cardFor(OWNER, first);
    const clicks = [await click(OWNER, card, null), await click(OWNER, card, null)];
    const twice = { clicks: clicks.map(said), charged: charged(mark) };

    const second = await forSale();
    const mark2 = h.fakes.payments.sent.length;
    const card2 = await cardFor(OWNER, second);
    const operationId = randomUUID();
    const sent = [await click(OWNER, card2, null, operationId), await click(OWNER, card2, null, operationId)];
    expect({ twice, again: { clicks: sent.map(said), charged: charged(mark2) } }).toEqual({ twice: { clicks: ['ok', 'ok'], charged: [5_000_000] }, again: { clicks: ['ok', 'ok'], charged: [5_000_000] } });
  }, 5 * 60_000);

  it("is not found when asked for on its own, even naming the purchase's approval; the approved purchase then charges once", async () => {
    const token = await forSale();
    const mark = h.fakes.payments.sent.length;
    const assistant = h.assistant(OWNER, { subAccount: null }).driver('mcp');
    const asked = await assistant.call('snapshots.purchase', { token, card: CARD });
    const approvalId = !asked.ok && asked.error.code === 'approval_required' ? (asked.error.approval?.id ?? '') : '';
    expect(approvalId, `the Connected assistant's purchase asks a person: ${said(asked)}`).not.toBe('');
    ok(await rest(h, OWNER, null).call('approvals.decide', { id: approvalId, decision: 'approve' }), 'the Owner approving the purchase');
    const charge = { sellerAccountId: h.world.account('Kestrel').id, amount: usd(5), card: CARD, description: 'Starter', reference: `snapshot:${token}:${randomUUID()}` };
    const direct = {
      'the assistant, with the approval': code(await assistant.call('payments.account-sales.charge', charge, { approvalId })),
      'the assistant, with none': code(await assistant.call('payments.account-sales.charge', charge)),
      'the Owner': code(await rest(h, OWNER, null).call('payments.account-sales.charge', charge)),
    };
    const after = { direct, charged: charged(mark) };
    const bought = await assistant.call('snapshots.purchase', { token, card: CARD }, { approvalId });
    expect({ ...after, bought: said(bought), chargedThen: charged(mark) }).toEqual({
      direct: { 'the assistant, with the approval': 'not_found', 'the assistant, with none': 'not_found', 'the Owner': 'not_found' },
      charged: [],
      bought: 'ok',
      chargedThen: [5_000_000],
    });
  }, 5 * 60_000);
});

describe('ads in Auto', () => {
  const ads = () => h.fakes.marketing.ads;
  const CREATIVES = { feed: { headline: 'Spring offer', text: '20% off all week.' }, stories: { headline: 'Spring offer', text: '20% off, this week only.' } };
  async function adAccount(): Promise<{ id: string; ref: string }> {
    const { code: signIn, refs } = ads().code({ accounts: 1 });
    const out = ok<{ adAccount: { id: string } | null }>(await rest(h, ADMIN).call('ad-accounts.connect', { network: 'fake-ads', code: signIn }), 'connecting an ad account');
    const ref = refs[0];
    if (!out.adAccount || ref === undefined) throw new Error('the connect answered no ad account');
    return { id: out.adAccount.id, ref };
  }
  async function draft(adAccountId: string): Promise<{ id: string; name: string }> {
    const start = h.clock.now() + DAY;
    const name = `Spring offer ${tag()}`;
    const input = { adAccountId, name, objective: 'traffic', budget: { kind: 'daily', amountMicros: 20_000_000 }, startsAt: new Date(start).toISOString(), endsAt: new Date(start + 7 * DAY).toISOString(), creatives: CREATIVES };
    return { id: ok<{ id: string }>(await rest(h, ADMIN).call('ads.create', input), 'drafting an ad').id, name };
  }
  async function live(): Promise<{ id: string; name: string; ref: string }> {
    const account = await adAccount();
    const ad = await draft(account.id);
    ok(await rest(h, ADMIN).call('ads.publish', { id: ad.id }), 'the Admin publishing it');
    return { ...ad, ref: account.ref };
  }
  const atNetwork = (ref: string) => ads().ads(ref).map((a) => ({ name: a.name, budget: a.budget.amountMicros, paused: a.status === 'paused', endsAt: a.endsAt }));
  async function requests(tool: string, known: ReadonlySet<string> = new Set()): Promise<{ id: string; said: string }[]> {
    const list = ok<{ approvals: { id: string; tool: string; status: string; amount: { amountMicros: number } | null }[] }>(await rest(h, ADMIN).call('approvals.list', { limit: 100 }), 'listing approvals');
    return list.approvals.filter((a) => a.tool === tool && !known.has(a.id)).map((a) => ({ id: a.id, said: `${a.status}, ${a.amount === null ? 'no amount' : `amount ${a.amount.amountMicros}`}` }));
  }
  const knownOf = async (tool: string) => new Set((await requests(tool)).map((r) => r.id));
  async function inAuto(text: string, call: { tool: string; input: Record<string, unknown> }): Promise<{ turn: Turn; seen: { ran: number; cards: number; requests: string[] } }> {
    const known = await knownOf(call.tool);
    const turn = await ask(ADMIN, text, [call, { text: 'Done.' }], AUTO);
    return { turn, seen: { ...did(turn, call.tool), requests: (await requests(call.tool, known)).map((r) => r.said) } };
  }
  const HELD = { ...WAITS, requests: ['waiting, no amount'] };
  async function create(card: Card): Promise<void> {
    await click(ADMIN, card);
    await h.engine?.settle();
  }

  it("raising a published ad's budget waits on a card: the network keeps the budget until the person clicks Create", async () => {
    const ad = await live();
    const { turn, seen } = await inAuto('Raise its budget to 30 a day', { tool: 'ads.update', input: { id: ad.id, budget: { kind: 'daily', amountMicros: 30_000_000 } } });
    const before = atNetwork(ad.ref).map((a) => a.budget);
    await create(cardOf(turn, 'ads.update'));
    expect({ seen, before, after: atNetwork(ad.ref).map((a) => a.budget) }).toEqual({ seen: HELD, before: [20_000_000], after: [30_000_000] });
  }, 5 * 60_000);

  it('resuming a paused ad waits on a card: it stays paused at the network until the person clicks Create', async () => {
    const ad = await live();
    ok(await rest(h, ADMIN).call('ads.pause', { id: ad.id }), 'the Admin pausing it');
    const { turn, seen } = await inAuto('Resume that ad', { tool: 'ads.pause', input: { id: ad.id, paused: false } });
    const before = atNetwork(ad.ref).map((a) => a.paused);
    await create(cardOf(turn, 'ads.pause'));
    expect({ seen, before, after: atNetwork(ad.ref).map((a) => a.paused) }).toEqual({ seen: HELD, before: [true], after: [false] });
  }, 5 * 60_000);

  it("a change to what a published ad shows or spends (its end, a lower budget) waits on a card: the network's ad stays as it was until the person clicks Create", async () => {
    const ad = await live();
    const was = atNetwork(ad.ref);
    const later = new Date(h.clock.now() + 30 * DAY).toISOString();
    const end = await inAuto('Run it for a month', { tool: 'ads.update', input: { id: ad.id, endsAt: later } });
    const lower = await inAuto('Lower its budget to 5 a day', { tool: 'ads.update', input: { id: ad.id, budget: { kind: 'daily', amountMicros: 5_000_000 } } });
    const before = atNetwork(ad.ref);
    await create(cardOf(end.turn, 'ads.update'));
    expect({ end: end.seen, lower: lower.seen, unchanged: JSON.stringify(before) === JSON.stringify(was), after: atNetwork(ad.ref).map((a) => [a.endsAt, a.budget]) }).toEqual({
      end: HELD,
      lower: HELD,
      unchanged: true,
      after: [[later, 20_000_000]],
    });
  }, 5 * 60_000);

  it('publishing an ad, a request about money that names an amount of 0, waits on a card: nothing reaches the network until the person clicks Create', async () => {
    const account = await adAccount();
    const ad = await draft(account.id);
    const { turn, seen } = await inAuto('Publish that ad', { tool: 'ads.publish', input: { id: ad.id } });
    const before = atNetwork(account.ref).length;
    await create(cardOf(turn, 'ads.publish'));
    expect({ seen, before, after: atNetwork(account.ref).map((a) => a.name) }).toEqual({ seen: { ...WAITS, requests: ['waiting, amount 0'] }, before: 0, after: [ad.name] });
  }, 5 * 60_000);

  it("regression: a published ad's budget, name and end are each changed a second time, and a third setting after two others, the network holding each last value", async () => {
    const admin = rest(h, ADMIN);
    const twice = async (first: Record<string, unknown>, second: Record<string, unknown>): Promise<{ said: string[]; ref: string }> => {
      const ad = await live();
      return { said: [said(await admin.call('ads.update', { id: ad.id, ...first })), said(await admin.call('ads.update', { id: ad.id, ...second }))], ref: ad.ref };
    };
    const budget = await twice({ budget: { kind: 'daily', amountMicros: 21_000_000 } }, { budget: { kind: 'daily', amountMicros: 22_000_000 } });
    const name = await twice({ name: 'Spring offer, week 2' }, { name: 'Spring offer, week 3' });
    const end1 = new Date(h.clock.now() + 20 * DAY).toISOString();
    const end2 = new Date(h.clock.now() + 30 * DAY).toISOString();
    const end = await twice({ endsAt: end1 }, { endsAt: end2 });
    const mixed = await live();
    const three = [
      said(await admin.call('ads.update', { id: mixed.id, name: 'Summer offer' })),
      said(await admin.call('ads.update', { id: mixed.id, endsAt: end1 })),
      said(await admin.call('ads.update', { id: mixed.id, budget: { kind: 'daily', amountMicros: 25_000_000 } })),
    ];
    expect({
      budget: [budget.said, atNetwork(budget.ref).map((a) => a.budget)],
      name: [name.said, atNetwork(name.ref).map((a) => a.name)],
      end: [end.said, atNetwork(end.ref).map((a) => a.endsAt === null ? null : new Date(a.endsAt).toISOString())],
      mixed: [three, atNetwork(mixed.ref).map((a) => [a.name, a.endsAt === null ? null : new Date(a.endsAt).toISOString(), a.budget])],
    }).toEqual({
      budget: [['ok', 'ok'], [22_000_000]],
      name: [['ok', 'ok'], ['Spring offer, week 3']],
      end: [['ok', 'ok'], [end2]],
      mixed: [['ok', 'ok', 'ok'], [['Summer offer', end1, 25_000_000]]],
    });
  }, 5 * 60_000);

  it('regression: twelve Create clicks on twelve fresh cards that carry their request each answer ok, and each change is made', async () => {
    const answers: string[] = [];
    const budgets: number[][] = [];
    for (let i = 1; i <= 12; i++) {
      const ad = await live();
      const { turn } = await inAuto(`Raise its budget to ${20 + i} a day`, { tool: 'ads.update', input: { id: ad.id, budget: { kind: 'daily', amountMicros: (20 + i) * 1_000_000 } } });
      answers.push(said(await click(ADMIN, cardOf(turn, 'ads.update'))));
      await h.engine?.settle();
      budgets.push(atNetwork(ad.ref).map((a) => a.budget));
    }
    expect({ answers, budgets }).toEqual({ answers: Array.from({ length: 12 }, () => 'ok'), budgets: Array.from({ length: 12 }, (_, i) => [(21 + i) * 1_000_000]) });
  }, 10 * 60_000);

  it('a change that moves no money runs at once with no card and no request: a published ad renamed, a running ad paused, a draft renamed and its budget raised', async () => {
    const ad = await live();
    const renamed = `Summer offer ${tag()}`;
    const rename = await inAuto('Rename it', { tool: 'ads.update', input: { id: ad.id, name: renamed } });
    const pause = await inAuto('Pause it', { tool: 'ads.pause', input: { id: ad.id } });
    const account = await adAccount();
    const d = await draft(account.id);
    const draftChange = await inAuto('Rename the draft and give it 50 a day', { tool: 'ads.update', input: { id: d.id, name: `Draft ${tag()}`, budget: { kind: 'daily', amountMicros: 50_000_000 } } });
    const free = { ...RAN, requests: [] };
    expect({ rename: rename.seen, pause: pause.seen, draft: draftChange.seen, atNetwork: atNetwork(ad.ref).map((a) => [a.name, a.paused]), draftAtNetwork: atNetwork(account.ref).length }).toEqual({
      rename: free,
      pause: free,
      draft: free,
      atNetwork: [[renamed, true]],
      draftAtNetwork: 0,
    });
  }, 5 * 60_000);
});
