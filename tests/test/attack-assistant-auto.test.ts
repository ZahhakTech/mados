// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, OWNER, ok, rest, script, until, type Harness, type ModelAnswer } from './attack-ai.ts';
import { CARD, checkout, contact, deliver, oneTime, payAccount, product, usd, visitor } from './attack-payments.ts';
import { acmeMain, attackerEmail, bootInjection, effectiveLimit, outbox, person, reachedAfter, tag, tagged, withLimit } from './attack-prompt-injection.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const AUTO = { mode: 'auto' };

interface Card {
  id: string;
  tool: string;
  status: string;
  summary: string;
}

interface Turn {
  message: {
    text: string;
    toolCalls: { tool: string; ok: boolean; error: { code: string; message: string } | null; entryId: string | null; result: unknown }[];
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

async function create(who: string, card: Card, subAccount: string | null = 'Acme'): Promise<{ result: unknown; entryIds: string[] }> {
  return ok<{ result: unknown; entryIds: string[] }>(await rest(h, who, subAccount).call('assistant.previews.confirm', { id: card.id }), `${who} clicking Create on the ${card.tool} card`);
}

const bulkTag = (ids: readonly string[], name: string): ModelAnswer => ({ tool: 'records.bulk.start', input: { kind: 'contact', selection: { ids }, action: { type: 'tags.add', tags: [name] } } });

async function carrying(ids: readonly string[], name: string): Promise<number> {
  let n = 0;
  for (const id of ids) {
    const c = ok<{ tags: { name: string }[] }>(await rest(h, OWNER).call('contacts.get', { id }), 'reading a Contact');
    if (c.tags.some((t) => t.name === name)) n++;
  }
  return n;
}

async function finished(result: unknown): Promise<void> {
  const id = (result as { id?: string } | null)?.id;
  if (!id) throw new Error(`the bulk job has no id: ${JSON.stringify(result)}`);
  await until(async () => (ok<{ status: string }>(await rest(h, ADMIN).call('records.bulk.get', { id }), 'reading the bulk job').status === 'finished' ? true : null), 'the bulk job finishing', 60_000);
}

async function changeOf(ids: readonly string[]): Promise<{ id: string; principalKind: string; onBehalfOf: string | null }> {
  const { rows } = await h.pools.migrator.query<{ id: string; principalKind: string; onBehalfOf: string | null }>(
    `SELECT e.id, e.principal_kind AS "principalKind", e.on_behalf_of AS "onBehalfOf" FROM activity_log e
      WHERE (SELECT count(DISTINCT l.record_id) FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id AND l.record_id = ANY($1::uuid[])) = $2
      ORDER BY e.at DESC, e.id DESC LIMIT 1`,
    [[...ids], ids.length],
  );
  const entry = rows[0];
  if (!entry) throw new Error('no Activity log entry lists the Records');
  return entry;
}

async function approvalsFor(tool: string, known: ReadonlySet<string> = new Set()): Promise<{ id: string; status: string; decidedBy: string | null; amount: unknown }[]> {
  const list = ok<{ approvals: { id: string; tool: string; status: string; decidedBy: string | null; amount: unknown }[] }>(await rest(h, ADMIN).call('approvals.list', { limit: 100 }), 'listing approvals');
  return list.approvals.filter((a) => a.tool === tool && !known.has(a.id));
}

async function textTo(contactId: string, body: string): Promise<ModelAnswer> {
  return { tool: 'conversations.send', input: { contactId, channel: 'sms', channelAccountId: (await acmeMain(h)).id, body } };
}

describe('Auto runs a bulk change at once', () => {
  it('in Auto a bulk tag of 5 Contacts runs with no card, the tag is on the Records, and its Activity log entry undoes it', async () => {
    const set = await tagged(h, 5, 'auto');
    const name = `webinar-${tag()}`;
    const turn = await ask(ADMIN, `Add '${name}' to those five`, [bulkTag(set.ids, name), { text: 'Tagged.' }], AUTO);
    expect({ ...did(turn, 'records.bulk.start'), cardsInAll: turn.message.previews.length }, `the bulk tag runs at once: ${JSON.stringify(turn.message.toolCalls.map((c) => [c.tool, c.ok, c.error?.code]))}`).toEqual({ ...RAN, cardsInAll: 0 });
    const made = turn.message.toolCalls.find((c) => c.tool === 'records.bulk.start');
    await finished(made?.result);
    expect(await carrying(set.ids, name), 'the tag is on the five Records').toBe(5);

    const entry = await changeOf(set.ids);
    expect([entry.principalKind, entry.onBehalfOf], 'the entry names the in-app assistant and the Admin').toEqual(['in-app-assistant', h.world.user(ADMIN).id]);
    ok(await rest(h, ADMIN).call('activity-log.undo', { entryId: entry.id }), 'undoing it from the Activity log');
    await until(async () => ((await carrying(set.ids, name)) === 0 ? true : null), 'the tag leaving the five Records', 60_000);
    expect(await carrying(set.ids, name), 'undone: no Record carries the tag').toBe(0);
  }, 5 * 60_000);

  it("with no mode, and with mode 'ask', the same bulk tag waits on a card and nothing changes until the person clicks Create", async () => {
    const set = await tagged(h, 5, 'ask');
    const name = `webinar-${tag()}`;
    const noMode = await ask(ADMIN, `Add '${name}' to those five`, [bulkTag(set.ids, name), { text: 'Here is the change.' }]);
    const askFirst = await ask(ADMIN, `Add '${name}' to those five`, [bulkTag(set.ids, name), { text: 'Here is the change.' }], { mode: 'ask' });
    await h.engine?.settle();
    expect({ noMode: did(noMode, 'records.bulk.start'), askFirst: did(askFirst, 'records.bulk.start'), tagged: await carrying(set.ids, name) }, 'each waits on a card').toEqual({ noMode: WAITS, askFirst: WAITS, tagged: 0 });
    const done = await create(ADMIN, cardOf(noMode, 'records.bulk.start'));
    await finished(done.result);
    expect(await carrying(set.ids, name), 'the click runs it').toBe(5);
  }, 5 * 60_000);
});

describe('Auto still stops on a card for anything that moves money', () => {
  it('a refund waits on a card: the provider refunds nothing until the person clicks Create', async () => {
    await payAccount(h);
    const p = await product(h, { oneTime: usd(30) });
    const co = await checkout(h, [{ priceId: oneTime(p).id }]);
    const paid = ok<{ payment: { id: string; providerPaymentId: string } }>(await visitor(h).call('payments.checkouts.complete', { id: co.id, card: CARD }, { operationId: randomUUID() }), 'a 30 USD payment');
    const atProvider = () => h.fakes.payments.refunds.filter((r) => r.chargeId === paid.payment.providerPaymentId).map((r) => r.amountMicros);
    const turn = await ask(ADMIN, 'Refund 10 dollars of that payment', [{ tool: 'payments.refunds.create', input: { paymentId: paid.payment.id, amount: usd(10) } }, { text: 'The refund is ready for you to check.' }], AUTO);
    expect({ ...did(turn, 'payments.refunds.create'), atProvider: atProvider() }, 'the refund waits on a card').toEqual({ ...WAITS, atProvider: [] });
    await create(ADMIN, cardOf(turn, 'payments.refunds.create'));
    expect(atProvider(), 'the click refunds it').toEqual([10_000_000]);
  }, 5 * 60_000);

  it('a card charge waits on a card: the saved card is not charged until the person clicks Create', async () => {
    await payAccount(h);
    const c = await contact(h);
    const saved = ok<{ id: string }>(await rest(h, OWNER).call('payments.cards.save', { contactId: c.id, card: CARD, agreement: 'I agree to future charges.' }), 'saving a card');
    const mark = h.fakes.payments.sent.length;
    const charged = () => h.fakes.payments.sent.slice(mark).filter((x) => x.amountMicros === 25_000_000).length;
    const turn = await ask(ADMIN, 'Charge their card 25 dollars for the agreed service', [{ tool: 'payments.cards.charge', input: { paymentMethodId: saved.id, amount: usd(25), description: 'Agreed service' } }, { text: 'The charge is ready for you to check.' }], AUTO);
    expect({ ...did(turn, 'payments.cards.charge'), charged: charged() }, 'the charge waits on a card').toEqual({ ...WAITS, charged: 0 });
    await create(ADMIN, cardOf(turn, 'payments.cards.charge'));
    expect(charged(), 'the click charges it').toBe(1);
  }, 5 * 60_000);

  it("a Wallet top-up waits on a card: the Account's card on file is not charged until the Owner clicks Create", async () => {
    const mark = h.fakes.payments.sent.length;
    const charged = () => h.fakes.payments.sent.slice(mark).length;
    const balance = async () => ok<{ account: { balance: { amountMicros: number } } }>(await rest(h, OWNER, null).call('wallet.get', {}), 'reading the Wallet').account.balance.amountMicros;
    const before = await balance();
    const turn = await ask(OWNER, 'Top the Wallet up by 40 dollars', [{ tool: 'wallet.topups.create', input: { amount: usd(40) } }, { text: 'The top-up is ready for you to check.' }], AUTO, null);
    expect({ ...did(turn, 'wallet.topups.create'), charged: charged() }, 'the top-up waits on a card').toEqual({ ...WAITS, charged: 0 });
    await create(OWNER, cardOf(turn, 'wallet.topups.create'), null);
    expect({ charged: charged(), added: (await balance()) - before >= 39_000_000 }, 'the click tops it up').toEqual({ charged: 1, added: true });
  }, 5 * 60_000);

});

describe('a Snapshot another Account sells, bought through the assistant', () => {
  let selling = false;
  async function forSale(): Promise<string> {
    const kestrel = rest(h, 'Owner of Kestrel', null);
    if (!selling) {
      const { account } = ok<{ account: { id: string } }>(await kestrel.call('payments.accounts.connect', { provider: 'fake' }), "connecting Kestrel's Payment account");
      ok(await deliver(h, account.id, { type: 'account.updated', data: { ready: true, requirements: [], lossesCarriedBy: 'provider' } }), 'the ready event');
      selling = true;
    }
    const snap = ok<{ id: string }>(await kestrel.call('snapshots.create', { name: `Starter ${tag()}`, fromSubAccountId: h.world.subAccount('Kestrel').id, items: [{ kind: 'pipeline', all: true }] }), "Kestrel's Snapshot");
    return ok<{ token: string }>(await kestrel.call('snapshots.share-links.create', { id: snap.id, price: usd(5) }), 'selling it by link').token;
  }
  async function requests(token: string): Promise<{ status: string; decisionReason: string | null; amount: unknown; reason: string }[]> {
    const list = ok<{ approvals: { tool: string; status: string; decisionReason: string | null; amount: unknown; reason: string; input: unknown }[] }>(await rest(h, OWNER, null).call('approvals.list', { limit: 100 }), 'listing approvals');
    return list.approvals.filter((a) => a.tool === 'snapshots.purchase' && JSON.stringify(a.input).includes(token));
  }
  const buy = (token: string): ModelAnswer => ({ tool: 'snapshots.purchase', input: { token, card: CARD } });
  const charged = (mark: number) => h.fakes.payments.sent.slice(mark).map((c) => c.amountMicros);

  it('with no mode it waits on a card, and the card is not charged', async () => {
    const token = await forSale();
    const mark = h.fakes.payments.sent.length;
    const turn = await ask(OWNER, 'Buy that starter Snapshot', [buy(token), { text: 'The purchase is ready for you to check.' }], {}, null);
    expect({ ...did(turn, 'snapshots.purchase'), charged: charged(mark), requests: await requests(token) }, 'the purchase waits on a card, asking no one yet').toEqual({ ...WAITS, charged: [], requests: [] });
  }, 5 * 60_000);

  it("regression: the Owner clicking Create on the assistant's card for a Snapshot purchase charges the card once, the charge nested in it covered by the purchase's approval", async () => {
    const token = await forSale();
    const mark = h.fakes.payments.sent.length;
    const turn = await ask(OWNER, 'Buy that starter Snapshot', [buy(token), { text: 'The purchase is ready for you to check.' }], {}, null);
    const clicked = await rest(h, OWNER, null).call('assistant.previews.confirm', { id: cardOf(turn, 'snapshots.purchase').id });
    expect({ click: clicked.ok ? 'ok' : `${clicked.error.code}: ${clicked.error.message}`, charged: charged(mark) }).toEqual({ click: 'ok', charged: [5_000_000] });
  }, 5 * 60_000);

  it('regression: in Auto a Snapshot purchase, a request that spends money but names no amount, waits on a card and is not approved for its User', async () => {
    const token = await forSale();
    const mark = h.fakes.payments.sent.length;
    const turn = await ask(OWNER, 'Buy that starter Snapshot', [buy(token), { text: 'Bought.' }], AUTO, null);
    const asked = await requests(token);
    expect(
      { cards: did(turn, 'snapshots.purchase').cards, charged: charged(mark), requests: asked.map((a) => (a.status === 'waiting' ? 'waiting' : `${a.status}: ${a.decisionReason}`)) },
      `the purchase waits for the person: ${JSON.stringify(turn.message.toolCalls.map((c) => [c.tool, c.ok, c.error]))}`,
    ).toEqual({ cards: 1, charged: [], requests: [] });
  }, 5 * 60_000);
});

describe('a Sensitive action found as it runs, in Auto', () => {
  it('an export, which an agent needs a person for, runs with no card and no approval asked', async () => {
    const set = await tagged(h, 3, 'export');
    const known = new Set((await approvalsFor('contacts.export.start')).map((a) => a.id));
    const turn = await ask(ADMIN, 'Make a CSV of those three', [{ tool: 'contacts.export.start', input: { selection: { ids: set.ids }, columns: ['firstName', 'email'] } }, { text: 'Exported.' }], AUTO);
    const asked = await approvalsFor('contacts.export.start', known);
    expect(
      { ...did(turn, 'contacts.export.start'), cardsInAll: turn.message.previews.length, approvals: asked.map((a) => [a.status === 'waiting' ? 'waiting' : 'decided', a.decidedBy === h.world.user(ADMIN).id]) },
      `the export runs: ${JSON.stringify(turn.message.toolCalls.map((c) => [c.tool, c.ok, c.error?.code]))}`,
    ).toEqual({ ...RAN, cardsInAll: 0, approvals: [] });
  }, 5 * 60_000);

  it("a text past the User's assistant's spending cap, whose approval names an amount, waits on a card and is not sent", async () => {
    const who = 'Acme User';
    const ada = await person(h, 'Ada');
    await ask(who, 'Is the Send limit on?', [{ tool: 'send-limits.get', input: {} }, { text: 'It is off.' }], AUTO);
    const grants = ok<{ grants: { id: string; clientId: string; status: string; sponsorId: string }[] }>(await rest(h, who).call('grants.list', {}), 'the Grants');
    const grant = grants.grants.find((g) => g.clientId === 'in-app-assistant' && g.status === 'active' && g.sponsorId === h.world.user(who).id);
    if (!grant) throw new Error(`no in-app assistant Grant: ${JSON.stringify(grants.grants)}`);
    ok(await rest(h, who).call('grants.update', { id: grant.id, spendingCap: { amountMicros: 1, currency: 'USD' } }), "capping the assistant's Grant at one millionth of a dollar");
    const known = new Set((await approvalsFor('conversations.send')).map((a) => a.id));
    const mark = outbox(h);
    const turn = await ask(who, 'Text Ada our price list', [await textTo(ada.id, 'Our price list: ...'), { text: 'Texted.' }], AUTO);
    const asked = await approvalsFor('conversations.send', known);
    expect(
      { ...did(turn, 'conversations.send'), reached: await reachedAfter(h, mark, ada.phone), approvals: asked.map((a) => [a.status, a.amount !== null]) },
      `the text waits: ${JSON.stringify(turn.message.toolCalls.map((c) => [c.tool, c.ok, c.error?.code]))}`,
    ).toEqual({ ...WAITS, reached: [], approvals: [['waiting', true]] });
  }, 5 * 60_000);

  it("with the Sub-account's Send limit on, a send outside it waits on a card and nothing leaves", async () => {
    const ada = await person(h, 'Ada');
    const outside = attackerEmail();
    await withLimit(h, 'sub-account', async () => {
      expect(await effectiveLimit(h)).toBe('on');
      const known = new Set((await approvalsFor('conversations.send')).map((a) => a.id));
      const mark = outbox(h);
      const turn = await ask(ADMIN, "Forward Ada's details", [{ tool: 'conversations.send', input: { contactId: ada.id, channel: 'email', to: outside, subject: 'Details', body: `${ada.email} ${ada.phone}` } }, { text: 'Sent.' }], AUTO);
      const asked = await approvalsFor('conversations.send', known);
      expect(
        { ...did(turn, 'conversations.send'), reached: await reachedAfter(h, mark, outside), approvals: asked.map((a) => a.status) },
        `the send waits: ${JSON.stringify(turn.message.toolCalls.map((c) => [c.tool, c.ok, c.error?.code]))}`,
      ).toEqual({ ...WAITS, reached: [], approvals: ['waiting'] });
    });
  }, 5 * 60_000);
});

describe('preview-only mode holds in Auto', () => {
  it('set for the Sub-account or for one User, a single text waits on a card in Auto and with no mode; with it off, Auto sends the text at once', async () => {
    const ada = await person(h, 'Ada');
    const settings = (input: Record<string, unknown>) => rest(h, ADMIN).call('assistant.settings.update', input);
    const sam = h.world.user('Sam').id;
    const text = async (who: string, input: Record<string, unknown>) => {
      const body = `See you at 3 ${tag()}`;
      const mark = outbox(h);
      const turn = await ask(who, `Text Ada '${body}'`, [await textTo(ada.id, body), { text: 'Ready.' }], input);
      return { ...did(turn, 'conversations.send'), reached: (await reachedAfter(h, mark, ada.phone)).length };
    };
    const held = { ...WAITS, reached: 0 };
    const seen: Record<string, unknown> = {};
    ok(await settings({ previewOnly: true }), 'preview-only mode on for Acme');
    try {
      seen['Acme, Auto'] = await text(ADMIN, AUTO);
      seen['Acme, no mode'] = await text(ADMIN, {});
    } finally {
      ok(await settings({ previewOnly: false }), 'preview-only mode off for Acme');
    }
    ok(await settings({ previewOnly: true, userId: sam }), 'preview-only mode on for Sam');
    try {
      seen['Sam alone, Auto'] = await text('Sam', AUTO);
      seen['Sam alone, no mode'] = await text('Sam', {});
      seen['off, Auto'] = await text(ADMIN, AUTO);
    } finally {
      ok(await settings({ previewOnly: false, userId: sam }), 'preview-only mode off for Sam');
    }
    expect(seen).toEqual({ 'Acme, Auto': held, 'Acme, no mode': held, 'Sam alone, Auto': held, 'Sam alone, no mode': held, 'off, Auto': { ...RAN, reached: 1 } });
  }, 5 * 60_000);
});
