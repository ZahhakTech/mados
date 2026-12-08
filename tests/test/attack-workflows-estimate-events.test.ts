// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { BRAND, OWNER, code, ok, oneTime, payAccount, product, rest, tokenOf, usd, type Product } from './attack-payments.ts';
import { DAY, HOUR, bootLifecycle, person, type Person } from './attack-payments-lifecycle.ts';
import { key } from './attack-workflows.ts';

const LONG = 5 * 60_000;
const VIEW = 'payments.estimate-pages.view';

let h: Harness;
beforeAll(async () => {
  h = await bootLifecycle();
  await payAccount(h, 'Birch');
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});
let tests = 0;
beforeEach(() => {
  if (h) h.currentStep = `attack-workflows-estimate-events.${++tests}`;
});

const owner = (subAccount = 'Acme') => rest(h, OWNER, subAccount);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const day = (offset: number) => new Date(h.clock.now() + offset * DAY).toISOString().slice(0, 10);
async function settle(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await h.engine?.settle();
    await h.dispatch?.settle();
    await sleep(150);
  }
}

let addresses = 20;
const visitor = (brand = BRAND, subAccount = 'Acme'): Driver => h.visitor({ address: `203.0.113.${addresses++}`, brand, subAccount }).driver;

interface Estimate {
  id: string;
  status: string;
  recipients: { contactId: string; url: string | null }[];
  lines: { id: string; optional: boolean }[];
}

async function drafted(contactIds: string[], p: Product, subAccount = 'Acme'): Promise<Estimate> {
  return ok<Estimate>(
    await owner(subAccount).call('payments.estimates.create', {
      contactIds,
      lines: [{ priceId: oneTime(p).id, quantity: 1 }, { description: 'Site survey', unitAmount: usd(150), quantity: 1 }, { description: 'Extended warranty', unitAmount: usd(90), quantity: 1, optional: true }],
      expiresOn: day(14),
    }),
    'drafting an estimate',
  );
}

async function sendIt(e: Estimate, subAccount = 'Acme'): Promise<Outcome> {
  return owner(subAccount).call('payments.estimates.send', { id: e.id, channels: ['email'] });
}

async function sent(contactIds: string[], p: Product, subAccount = 'Acme'): Promise<Estimate> {
  return ok<{ estimate: Estimate }>(await sendIt(await drafted(contactIds, p, subAccount), subAccount), 'sending the estimate').estimate;
}

function tokenFor(e: Estimate, contactId: string): string {
  const url = e.recipients.find((r) => r.contactId === contactId)?.url;
  if (!url) throw new Error('the recipient has no page');
  return tokenOf(url);
}

const view = (e: Estimate, contactId: string, who: Driver = visitor()): Promise<Outcome> => who.call(VIEW, { token: tokenFor(e, contactId) });
const counted = (outcome: Outcome): boolean | string => (outcome.ok ? (outcome.data as { counted: boolean }).counted : outcome.error.code);

type Event = { type: string; contactId: string; subAccountId: string | null; recordKind: string | null; keys: string[] };
const names = new Map<string, string>();
const who = (p: Person) => {
  names.set(p.id, p.firstName);
  return p.id;
};

async function eventsOf(estimateId: string): Promise<Event[]> {
  const { rows } = await h.pools.admin.query<{ type: string; data: Record<string, unknown>; sub: string | null; kind: string | null }>(
    "SELECT event_type AS type, data, sub_account_id AS sub, record_kind AS kind FROM outbox_events WHERE kind = 'business' AND event_type LIKE 'payments.estimate.%' AND record_id = $1 ORDER BY seq",
    [estimateId],
  );
  return rows.map((r) => ({ type: r.type.replace('payments.estimate.', ''), contactId: String(r.data['contactId']), subAccountId: r.sub, recordKind: r.kind, keys: Object.keys(r.data).sort() }));
}
const said = async (estimateId: string) => (await eventsOf(estimateId)).map((e) => `${e.type} ${names.get(e.contactId) ?? e.contactId.slice(0, 8)}`);

async function marksOf(estimateId: string): Promise<{ marked: string[]; version: number }> {
  const { rows } = await h.pools.admin.query<{ marks: Record<string, string>; version: string }>('SELECT viewed_events AS marks, version FROM payments.estimates WHERE id = $1', [estimateId]);
  return { marked: Object.keys(rows[0]?.marks ?? {}).map((id) => names.get(id) ?? id.slice(0, 8)).sort(), version: Number(rows[0]?.version ?? -1) };
}

describe('who counts as a view', () => {
  it("staff over REST and the CLI, a Connected assistant, the in-app assistant, a Live AI agent, an Import, a routine and an Operator are each refused and mark nothing, so the recipient's own first view after them still counts", async () => {
    const p = await product(h, { oneTime: usd(420) });
    const ada = await person(h, 'Ada', 'Okonkwo');
    const e = await sent([who(ada)], p);
    const token = tokenFor(e, ada.id);
    const callers: Record<string, () => Driver> = {
      'the Owner over REST': () => owner(),
      'the Owner over the CLI': () => h.as(OWNER, { subAccount: 'Acme' }).driver('cli'),
      'Sam over REST': () => rest(h, 'Sam'),
      'a Connected assistant over MCP': () => h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp'),
      'the in-app assistant': () => h.inAppAssistant(OWNER, { subAccount: 'Acme' }).driver('internal'),
      'a Live AI agent holding the tool, talking to the recipient': () => h.liveAgent('Acme', { tools: [VIEW], talkingTo: ada.id }).driver('internal'),
      'an Import': () => h.importer('Acme').driver('internal'),
      'a routine': () => h.routine(OWNER, { subAccount: 'Acme' }).driver('internal'),
      'an Operator': () => h.operator('Harbor').driver('internal'),
    };
    const refusals: Record<string, string> = {};
    for (const [name, driver] of Object.entries(callers)) refusals[name] = code(await driver().call(VIEW, { token }));
    await settle(2);
    const before = { events: await said(e.id), marks: (await marksOf(e.id)).marked };
    const first = counted(await view(e, ada.id));
    expect({ refusals, before, first, after: await said(e.id) }).toEqual({
      refusals: Object.fromEntries(Object.keys(callers).map((name) => [name, 'forbidden'])),
      before: { events: ['sent Ada'], marks: [] },
      first: true,
      after: ['sent Ada', 'viewed Ada'],
    });
  }, LONG);
});

describe('at most once a day for each recipient', () => {
  it("a reload and five pages opened at once raise one viewed for Ada; Bob's first view still counts; a day later Ada's counts again; the mark moves no version; the answer says whether it counted and nothing else", async () => {
    const p = await product(h, { oneTime: usd(1250) });
    const ada = await person(h, 'Ada', 'Okonkwo');
    const bob = await person(h, 'Bob', 'Feldman');
    const e = await sent([who(ada), who(bob)], p);
    const version = (await marksOf(e.id)).version;
    const first = await view(e, ada.id);
    const reload = counted(await view(e, ada.id));
    const atOnce = (await Promise.all(Array.from({ length: 5 }, () => view(e, ada.id)))).map(counted);
    const bobFirst = counted(await view(e, bob.id));
    const marks = await marksOf(e.id);
    await h.clock.advance(DAY + HOUR);
    const nextDay = counted(await view(e, ada.id));
    await settle(2);
    expect({
      first: counted(first),
      answer: first.ok ? Object.keys(first.data as object) : null,
      reload,
      atOnce,
      bobFirst,
      marks,
      nextDay,
      events: await said(e.id),
      keys: [...new Set((await eventsOf(e.id)).flatMap((x) => x.keys))].sort(),
    }).toEqual({
      first: true,
      answer: ['counted'],
      reload: false,
      atOnce: [false, false, false, false, false],
      bobFirst: true,
      marks: { marked: ['Ada', 'Bob'], version },
      nextDay: true,
      events: ['sent Ada', 'sent Bob', 'viewed Ada', 'viewed Bob', 'viewed Ada'],
      keys: ['amount', 'contactId', 'currency', 'estimateId', 'productIds'],
    });
  }, LONG);
});

describe('a view only of the estimate the token names, in its own place', () => {
  it("a draft's token, a token that names nothing and Acme's token on another Account's host are refused, raise nothing and mark nothing; a view of Birch's estimate is Birch's alone whichever Sub-account the request names, and touches nothing of Acme's", async () => {
    const p = await product(h, { oneTime: usd(300) });
    const lena = await person(h, 'Lena', 'Okafor');
    const birchProduct = await product(h, { oneTime: usd(300), subAccount: 'Birch' });
    const marco = await person(h, 'Marco', 'Bellini', 'Birch');
    who(lena);
    who(marco);
    const draft = await drafted([lena.id], p);
    const unknownToken = 'Zk3vQ0m1nR7sT2uW4xY6zA8bC0dE2fG4hJ6kL8mN0pQ';
    const none = code(await visitor().call(VIEW, { token: unknownToken }));
    const acme = await sent([lena.id], p);
    const elsewhere = code(await view(acme, lena.id, visitor('Juniper', 'Juniper')));
    const birch = await sent([marco.id], birchProduct, 'Birch');
    const birchViewNamingAcme = counted(await view(birch, marco.id, visitor(BRAND, 'Acme')));
    await settle(2);
    const birchEvents = (await eventsOf(birch.id)).filter((x) => x.type === 'viewed').map((x) => x.subAccountId);
    expect({
      draftEvents: await said(draft.id),
      none: none !== 'ok',
      elsewhere: elsewhere !== 'ok',
      acmeEvents: await said(acme.id),
      acmeMarks: (await marksOf(acme.id)).marked,
      birchViewNamingAcme,
      birchEvents,
    }).toEqual({
      draftEvents: [],
      none: true,
      elsewhere: true,
      acmeEvents: ['sent Lena'],
      acmeMarks: [],
      birchViewNamingAcme: true,
      birchEvents: [h.world.subAccount('Birch').id],
    });
  }, LONG);
});

describe('sent, accepted and declined', () => {
  it('a draft sent tells each recipient once and sending it again tells none; the first answer tells accepted or declined once on the Contact who gave it, an answer given again tells nothing, and no event holds the decline\'s reason', async () => {
    const p = await product(h, { oneTime: usd(640) });
    const ada = await person(h, 'Ada', 'Okonkwo');
    const bob = await person(h, 'Bob', 'Feldman');
    const cy = await person(h, 'Cy', 'Tanaka');
    const one = await drafted([who(ada), who(bob)], p);
    const first = code(await sendIt(one));
    const again = code(await sendIt(one));
    const accepted = code(await visitor().call('payments.estimates.respond', { token: tokenFor((await getEstimate(one.id)), ada.id), decision: 'accept' }));
    const acceptedAgain = code(await visitor().call('payments.estimates.respond', { token: tokenFor((await getEstimate(one.id)), ada.id), decision: 'accept' }));
    const two = await sent([who(cy)], p);
    const reason = `Too dear for us this spring ${key('r')}`;
    const declined = code(await visitor().call('payments.estimates.respond', { token: tokenFor(two, cy.id), decision: 'decline', reason }));
    await settle(2);
    const { rows } = await h.pools.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM outbox_events WHERE event_type LIKE 'payments.estimate.%' AND data::text LIKE '%' || $1 || '%'", [reason]);
    expect({ first, again, accepted, declined, one: await said(one.id), two: await said(two.id), reasonHeld: rows[0]?.n ?? -1 }, `the answer again: ${acceptedAgain}`).toEqual({
      first: 'ok',
      again: 'ok',
      accepted: 'ok',
      declined: 'ok',
      one: ['sent Ada', 'sent Bob', 'accepted Ada'],
      two: ['sent Cy', 'declined Cy'],
      reasonHeld: 0,
    });
  }, LONG);
});

async function getEstimate(id: string): Promise<Estimate> {
  return ok<Estimate>(await owner().call('payments.estimates.get', { id }), 'reading the estimate');
}

describe('an undo after a view', () => {
  it("undoing a staff change made before Ada's view keeps her mark: her view again that day counts for nothing, and the title goes back", async () => {
    const p = await product(h, { oneTime: usd(980) });
    const ada = await person(h, 'Ada', 'Okonkwo');
    const e = await sent([who(ada)], p);
    const changed = await owner().call('payments.estimates.update', { id: e.id, title: 'Kitchen refit estimate' });
    const entryId = changed.ok ? ((changed.operation as { entryId?: string } | null)?.entryId ?? '') : '';
    const first = counted(await view(e, ada.id));
    const undone = code(await owner().call('activity-log.undo', { entryId }));
    const marks = (await marksOf(e.id)).marked;
    const again = counted(await view(e, ada.id));
    const title = ok<{ title: string | null }>(await owner().call('payments.estimates.get', { id: e.id }), 'reading it').title;
    await settle(2);
    expect({ changed: code(changed), first, undone, marks, again, events: await said(e.id), titleBack: title !== 'Kitchen refit estimate' }).toEqual({
      changed: 'ok',
      first: true,
      undone: 'ok',
      marks: ['Ada'],
      again: false,
      events: ['sent Ada', 'viewed Ada'],
      titleBack: true,
    });
  }, LONG);
});

async function listening(options: Record<string, unknown>): Promise<string> {
  const step = { id: key('tag'), kind: 'tags', action: 'add', tags: [`estimate ${key('g')}`.toLowerCase()], next: null };
  const from = { format: 1, triggers: [{ id: key('t'), kind: 'estimate.changed', options, filter: null, start: step.id }], steps: [step], settings: { reentry: true } };
  const made = ok<{ id: string }>(await owner().call('workflows.create', { name: `Estimate ${JSON.stringify(options)} ${key('w')}`, type: 'marketing', from }), 'making a workflow');
  ok(await owner().call('workflows.publish', { id: made.id }), 'publishing it');
  return made.id;
}

async function runsOf(workflowId: string): Promise<string[]> {
  await settle();
  const list = ok<{ enrollments: { id: string; test: boolean; record: { id: string } | null }[] }>(await owner().call('workflows.enrollments.list', { workflowId, limit: 200 }), 'listing the runs');
  const out: string[] = [];
  for (const e of list.enrollments.filter((x) => !x.test).reverse()) {
    const run = ok<{ log: { stepId: string | null; outcome: string; input: unknown }[] }>(await owner().call('workflows.enrollments.get', { id: e.id }), 'reading a run');
    const input = (run.log.find((l) => l.stepId === null && l.outcome === 'started')?.input ?? {}) as Record<string, unknown>;
    out.push(`${String(input['change'])} ${names.get(e.record?.id ?? '') ?? '?'}`);
  }
  return out;
}

describe('estimate.changed', () => {
  it("starts on the recipient's Contact by its change, each once, and by its product option only for an estimate holding that product", async () => {
    const roof = await product(h, { oneTime: usd(5400) });
    const gutter = await product(h, { oneTime: usd(380) });
    const wf = {
      sent: await listening({ change: 'sent' }),
      sentRoof: await listening({ change: 'sent', productId: roof.id }),
      sentGutter: await listening({ change: 'sent', productId: gutter.id }),
      viewed: await listening({ change: 'viewed' }),
      accepted: await listening({ change: 'accepted' }),
      declined: await listening({ change: 'declined' }),
    };
    const ada = await person(h, 'Ada', 'Okonkwo');
    const bob = await person(h, 'Bob', 'Feldman');
    const e = await sent([who(ada), who(bob)], roof);
    ok(await view(e, ada.id), "Ada's view");
    ok(await view(e, ada.id), "Ada's reload");
    ok(await visitor().call('payments.estimates.respond', { token: tokenFor(e, ada.id), decision: 'accept' }), 'Ada accepts');
    const other = await sent([bob.id], gutter);
    ok(await visitor().call('payments.estimates.respond', { token: tokenFor(other, bob.id), decision: 'decline', reason: 'Not this year' }), 'Bob declines the gutters');
    await settle();
    const got: Record<string, string[]> = {};
    for (const [name, id] of Object.entries(wf)) got[name] = (await runsOf(id)).sort();
    expect(got).toEqual({
      sent: ['sent Ada', 'sent Bob', 'sent Bob'],
      sentRoof: ['sent Ada', 'sent Bob'],
      sentGutter: ['sent Bob'],
      viewed: ['viewed Ada'],
      accepted: ['accepted Ada'],
      declined: ['declined Bob'],
    });
  }, LONG);
});

describe("the recipient's page, in a browser on the Brand's own host", () => {
  it('opening it calls the view once and counts it; the estimate shows; a reload and a second tab count none', async () => {
    const VIEW_PATH = '/api/payments/estimate-pages/view';
    const WAIT = 30_000;
    const p = await product(h, { oneTime: usd(760) });
    const odette = await person(h, 'Odette', 'Vasquez');
    const e = await sent([who(odette)], p);
    const browser = await h.browser();
    const host = h.world.brand(BRAND).host;
    const address = new URL(new URL(e.recipients[0]?.url ?? 'https://x.invalid/').pathname, `https://${host}`).href;
    const statuses: number[] = [];
    const tab = async () => {
      const page = await browser.page({ host });
      const calls = { n: 0 };
      page.on('response', (r) => {
        if (r.request().method() === 'POST' && new URL(r.url()).pathname === VIEW_PATH) {
          calls.n++;
          statuses.push(r.status());
        }
      });
      return { page, calls };
    };
    const answered = (page: Awaited<ReturnType<typeof tab>>['page']) => page.waitForResponse((r) => new URL(r.url()).pathname === VIEW_PATH && r.request().method() === 'POST', { timeout: WAIT });
    const one = await tab();
    const two = await tab();
    const seen: Record<string, unknown> = {};
    try {
      let done = answered(one.page);
      await one.page.goto(address);
      await done;
      await one.page.getByTestId('estimate-lines').waitFor({ timeout: WAIT });
      await one.page.waitForTimeout(1_000);
      seen['first'] = one.calls.n;
      seen['shown'] = (await one.page.getByTestId('estimate-lines').innerText()).includes('Site survey');
      await settle(2);
      seen['afterOpen'] = await said(e.id);
      done = answered(one.page);
      await one.page.reload();
      await done;
      await one.page.waitForTimeout(1_000);
      seen['afterReload'] = one.calls.n;
      done = answered(two.page);
      await two.page.goto(address);
      await done;
      await two.page.waitForTimeout(1_000);
      seen['secondTab'] = two.calls.n;
    } finally {
      await one.page.context().close().catch(() => undefined);
      await two.page.context().close().catch(() => undefined);
    }
    await settle(2);
    expect({ ...seen, statuses, events: await said(e.id) }).toEqual({
      first: 1,
      shown: true,
      afterOpen: ['sent Odette', 'viewed Odette'],
      afterReload: 2,
      secondTab: 1,
      statuses: [200, 200, 200],
      events: ['sent Odette', 'viewed Odette'],
    });
  }, LONG);
});

