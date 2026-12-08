// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ dispatch: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const check = <T>(name: string, on: Harness = h) => attackCheck<T>('client-create.ts', name, { h: on, expect: acceptanceExpect });

type Left = { clients: number; trashed: number; subscriptions: number; pages: number };
type Attempt = { code: string; paths: string[]; message: string; left: Left; named: number };
type Details = { phone: string | null; website: string | null; email: string | null; contactName: string | null };
const NOTHING: Left = { clients: 0, trashed: 0, subscriptions: 0, pages: 0 };
const NONE: Details = { phone: null, website: null, email: null, contactName: null };
const DANA: Details = { phone: '+14155550123', website: 'https://lakesidephysio.example', email: 'dana.whitfield@lakesidephysio.example', contactName: 'Dana Whitfield' };

function nothingMade(out: Attempt, code: string, what: string): void {
  expect({ code: out.code, left: out.left, named: out.named }, `${what}: ${out.message}`).toEqual({ code, left: NOTHING, named: 0 });
}

function notStarted(out: Attempt, what: string, cause: RegExp): void {
  nothingMade(out, 'invalid_input', what);
  expect(out.paths, what).toContain('clientPlanId');
  expect(out.message, what).toMatch(/not created/i);
  expect(out.message, what).toMatch(cause);
}

describe('a Sub-account created on a Client plan', () => {
  type Terms = { status: string; clientPlanId: string; price: { amountMicros: number; currency: string }; seats: number | null; coupon: unknown; paymentAccountId: string };
  type OnPlan = {
    planId: string;
    plan: { price: { amountMicros: number; currency: string }; seats: number | null };
    answered: { clientPlanId: string | null; page: boolean };
    samePageHost: boolean;
    read: string | null;
    listed: { clientPlanId: string | null; billing: { state: string; clientPlanId: string | null } | null } | null;
    subscription: Terms | null;
    assigned: Terms | null;
    atProvider: string[];
    entries: { action: string; lines: string[] }[];
    subscriptionEntries: string[];
    oneEntry: boolean;
  };
  let out: OnPlan;
  beforeAll(async () => {
    out = await check<OnPlan>('a Sub-account created on a Client plan, beside one assigned to it');
  }, 120_000);

  it("the answer names the plan and the provider's page for its subscription, on the host client-plans.assign answers", () => {
    expect({ answered: out.answered, samePageHost: out.samePageHost }).toEqual({ answered: { clientPlanId: out.planId, page: true }, samePageHost: true });
  });

  it("its subscription awaits payment at the plan's price (79) and seats (4), with no coupon, exactly as one client-plans.assign made, and the provider runs one page for it", () => {
    expect(out.subscription).toEqual({ status: 'awaiting-payment', clientPlanId: out.planId, price: { amountMicros: 79_000_000, currency: 'USD' }, seats: 4, coupon: null, paymentAccountId: out.assigned?.paymentAccountId });
    expect(out.subscription).toEqual(out.assigned);
    expect(out.atProvider).toEqual(['runs']);
  });

  it('clients.get and clients.list show the plan, and the list its billing state awaiting payment', () => {
    expect({ read: out.read, listed: out.listed }).toEqual({ read: out.planId, listed: { clientPlanId: out.planId, billing: { state: 'awaiting-payment', clientPlanId: out.planId } } });
  });

  it("exactly one Activity log entry, clients.create's, holds the Sub-account's line and the subscription's, and the subscription has no entry of its own", () => {
    expect({ entries: out.entries, subscriptionEntries: out.subscriptionEntries, oneEntry: out.oneEntry }).toEqual({
      entries: [{ action: 'clients.create', lines: ['its subscription', 'the Sub-account'] }],
      subscriptionEntries: ['clients.create'],
      oneEntry: true,
    });
  });

  it('a Sub-account created on no plan is answered a null paymentRequestUrl', async () => {
    expect(await check('a Sub-account created on no plan')).toEqual({ has: true, paymentRequestUrl: null, clientPlanId: null });
  });

  it("create takes no coupon and makes nothing when sent one; client-plans.assign afterwards takes it: 20% off 79 is 63.20", async () => {
    const coupon = await check<{ onCreate: { code: string; left: Left }; assigned: string; price: number | null; coupon: unknown }>('a coupon on create, and on client-plans.assign afterwards');
    expect(coupon).toEqual({ onCreate: { code: 'invalid_input', left: NOTHING }, assigned: 'ok', price: 63_200_000, coupon: { code: 'WELCOME20', monthsLeft: null } });
  });
});

describe('all or nothing: a plan that cannot be started makes no Sub-account', () => {
  it("a Role with create in Clients but no edit in Client plans is refused as forbidden, and creates one on no plan", async () => {
    const out = await check<{ onPlan: Attempt; withoutPlan: string }>('a creation on a plan by a Role that lacks edit in Client plans');
    nothingMade(out.onPlan, 'forbidden', 'on the plan');
    expect(out.withoutPlan).toBe('ok');
  });

  it("a plan whose Brand has no Payment account: invalid_input at clientPlanId, saying it was not created and why", async () => {
    notStarted(await check<Attempt>('a creation on a plan whose Brand has no Payment account'), 'no Payment account', /no Payment account/i);
  });

  it("a plan whose provider runs no subscription page: invalid_input at clientPlanId, saying it was not created", async () => {
    const none = await boot({ payments: { subscriptionPages: false } });
    try {
      notStarted(await check<Attempt>('a creation on a plan whose provider runs no subscription page', none), 'no subscription page', /no page to pay on/i);
    } finally {
      await none.close();
    }
  }, 10 * 60_000);

  it("another Brand's plan and a plan that does not exist are each invalid_input at clientPlanId", async () => {
    const out = await check<{ anotherBrands: Attempt; unknown: Attempt }>("a creation on another Brand's plan, and on a plan that does not exist");
    for (const [what, attempt] of Object.entries(out)) {
      nothingMade(attempt, 'invalid_input', what);
      expect(attempt.paths, what).toContain('clientPlanId');
    }
  });

  it("a Connected assistant's creation on a plan is answered as its own client-plans.assign is: where that waits for a person nothing is made until the approval, and then, or at once where it does not wait, exactly one Sub-account is made on the plan, its subscription awaiting payment, the entry the assistant's", async () => {
    type Assistant = { planId: string; asked: { assignAlone: string; code: string; left: Omit<Left, 'trashed'> }; waited: boolean; waiting?: string; decided?: string; approved: string | null; named: number; made: { clientPlanId: string | null; subscription: string | null; by: string[] } | null };
    const out = await check<Assistant>("a Connected assistant's creation on a plan");
    expect(['ok', 'approval_required'], JSON.stringify(out)).toContain(out.asked.assignAlone);
    expect(out.asked.code, JSON.stringify(out)).toBe(out.asked.assignAlone);
    if (out.asked.code === 'approval_required') {
      expect({ left: out.asked.left, waited: out.waited, waiting: out.waiting, decided: out.decided, approved: out.approved }, JSON.stringify(out)).toEqual({ left: { clients: 0, subscriptions: 0, pages: 0 }, waited: true, waiting: 'waiting', decided: 'ok', approved: 'ok' });
    } else {
      expect(out.asked.left, JSON.stringify(out)).toEqual({ clients: 1, subscriptions: 1, pages: 1 });
    }
    expect({ named: out.named, made: out.made }, JSON.stringify(out)).toEqual({ named: 1, made: { clientPlanId: out.planId, subscription: 'awaiting-payment', by: ['connected-assistant'] } });
  });
});

describe('the creation on a plan undone', () => {
  type Point = { trashed: boolean; subscription: string | null; atProvider: string[]; plan: string | null };
  type Undone = { planId: string; created: Point; undo: string; undoConflicts: string[]; undoOf: boolean; undone: Point; redo: { code: string; message: string } | null; redoConflicts: string[]; redone: Point };
  let out: Undone;
  beforeAll(async () => {
    out = await check<Undone>('a creation on a plan undone, then done again');
  }, 120_000);

  it('the undo, one entry of its own with no conflict, trashes the Sub-account and ends the subscription that awaited payment', () => {
    expect(out.created).toEqual({ trashed: false, subscription: 'awaiting-payment', atProvider: ['runs'], plan: out.planId });
    expect({ undo: out.undo, undoOf: out.undoOf, conflicts: out.undoConflicts, trashed: out.undone.trashed, subscription: out.undone.subscription }).toEqual({ undo: 'ok', undoOf: true, conflicts: [], trashed: true, subscription: 'ended' });
  });

  it("regression: the undo closes the subscription's page at the provider: the provider no longer runs it", () => {
    expect(out.undone.atProvider).toEqual(['now']);
  });

  describe('a plain client-plans.assign undone', () => {
    type Point = { subscription: string | null; atProvider: string[]; plan: string | null };
    let assign: { planId: string; before: Point; undo: string; after: Point };
    beforeAll(async () => {
      assign = await check<typeof assign>('a plain assignment undone');
    }, 300_000);

    it('the undo ends the subscription that was awaiting payment and takes the Sub-account off the plan', () => {
      expect(assign.before).toEqual({ subscription: 'awaiting-payment', atProvider: ['runs'], plan: assign.planId });
      expect({ undo: assign.undo, subscription: assign.after.subscription, plan: assign.after.plan }).toEqual({ undo: 'ok', subscription: 'ended', plan: null });
    });

    it("regression: the undo of a plain assignment closes its page at the provider: the provider no longer runs it", () => {
      expect(assign.after.atProvider).toEqual(['now']);
    });
  });

  it('the undo undone brings the Sub-account out of the trash, and its subscription is back awaiting payment or named as a conflict, never left ended in silence', () => {
    expect({ redo: out.redo?.code, trashed: out.redone.trashed }, JSON.stringify(out)).toEqual({ redo: 'ok', trashed: false });
    if (out.redone.subscription === 'awaiting-payment') expect(out.redone.plan, JSON.stringify(out)).toBe(out.planId);
    else expect({ subscription: out.redone.subscription, conflicts: out.redoConflicts.length, named: out.redoConflicts.every((c) => c.startsWith('its subscription')) }, JSON.stringify(out)).toEqual({ subscription: 'ended', conflicts: 1, named: true });
  });
});

describe("a Sub-account's contact details", () => {
  it('created with an address and all four, on no plan and on a plan: clients.get answers them, and no email, text or invitation goes out', async () => {
    type Kept = { kept: unknown; given: unknown; sent: { emails: number; texts: number; invitations: number }; toTheAddress: number };
    const out = await check<{ dispatcher: boolean; 'on no plan': Kept; 'on a plan': Kept }>('a Sub-account created with its contact details: what is kept and what is sent');
    expect(out.dispatcher, 'the harness runs the dispatcher').toBe(true);
    for (const what of ['on no plan', 'on a plan'] as const) {
      expect(out[what].kept, what).toEqual(out[what].given);
      expect({ sent: out[what].sent, toTheAddress: out[what].toTheAddress }, what).toEqual({ sent: { emails: 0, texts: 0, invitations: 0 }, toTheAddress: 0 });
    }
  });

  it('each malformed phone, website and email and each blank or over-long contactName is invalid_input naming its field, on create (nothing made) and on update (nothing changed); 200 characters are taken, and spaces around a name trimmed', async () => {
    type Row = { field: string; value: string; create: string; createAt: boolean; update: string; updateAt: boolean };
    const out = await check<{ rows: Row[]; made: number; kept: Details; longest: string; longestKept: number | null; spaced: string; spacedKept: string | null }>('malformed contact details on create and on update');
    expect(out.rows.length).toBe(18);
    expect(out.rows.filter((r) => !(r.create === 'invalid_input' && r.createAt && r.update === 'invalid_input' && r.updateAt))).toEqual([]);
    expect({ made: out.made, kept: out.kept }).toEqual({ made: 0, kept: DANA });
    expect({ longest: out.longest, longestKept: out.longestKept, spaced: out.spaced, spacedKept: out.spacedKept }).toEqual({ longest: 'ok', longestKept: 200, spaced: 'ok', spacedKept: 'Dana Whitfield' });
  });

  it('null clears the one it names and an absent one is left, each a logged change', async () => {
    const out = await check<{ points: { after: string; details: Details; logged: number }[] }>('null clears a contact detail and an absent one is left');
    expect(out.points).toEqual([
      { after: 'the phone sent as null', details: { ...DANA, phone: null }, logged: 1 },
      { after: 'the website alone changed', details: { ...DANA, phone: null, website: 'http://lakeside-physio.example/contact' }, logged: 1 },
      { after: 'all four sent as null', details: NONE, logged: 1 },
    ]);
  });

  type Unchanged = { out: Record<string, { code: string; logged: number }>; kept: Details };
  const KEPT = { code: 'ok', logged: 0 };

  it('an update that changes no contact detail is kept: the same four again, the id alone, a name with spaces around it and null for one not held each succeed and log nothing', async () => {
    const { out, kept } = await check<Unchanged>('an update that changes nothing');
    const details = Object.fromEntries(Object.entries(out).filter(([what]) => what !== 'the same address again'));
    expect({ details, kept }).toEqual({
      details: { 'the same details again': KEPT, 'its id alone': KEPT, 'its contactName with spaces around it': KEPT, 'null for a detail it does not hold': KEPT },
      kept: DANA,
    });
  });

  it('the address a Sub-account already holds, sent again unchanged, is kept and logs nothing', async () => {
    const { out } = await check<Unchanged>('an update that changes nothing');
    expect(out['the same address again']).toEqual(KEPT);
  });

  it("an update's entry holds the details before and after, its undo puts the earlier ones back, and the first update's undo leaves none", async () => {
    const out = await check<{ holds: { before: boolean; after: boolean }; undoSecond: string; afterSecond: Details; undoFirst: string; afterFirst: Details }>('an update of the contact details undone');
    expect(out).toEqual({ first: DANA, holds: { before: true, after: true }, undoSecond: 'ok', afterSecond: DANA, undoFirst: 'ok', afterFirst: NONE });
  });

  it('a state logged before the contact details existed restores with all four null', async () => {
    const out = await check<{ rewritten: number | string; undo?: { code: string; message: string }; named?: boolean; details?: Details }>('an entry logged before the contact details existed, undone');
    expect({ rewritten: out.rewritten, undo: out.undo?.code, named: out.named, details: out.details }, JSON.stringify(out)).toEqual({ rewritten: 1, undo: 'ok', named: true, details: NONE });
  });

  it("a Sub-account's own Admin changes and clears them from its own session under a locked address, and is refused the address, alone or beside a detail, told the Account manages it", async () => {
    type Inside = { locked: string[]; details: string; readInside: Details | string; address: { code: string; message: string }; both: string; cleared: string; kept: Details & { address: unknown }; by: { kind: string; admin: boolean } | null };
    const out = await check<Inside>("Acme's own Admin changes its contact details under a locked address");
    expect({ ...out, address: out.address.code }, JSON.stringify(out)).toEqual({
      locked: ['address'],
      details: 'ok',
      readInside: DANA,
      address: 'forbidden',
      both: 'forbidden',
      cleared: 'ok',
      kept: { ...DANA, website: null, address: { lines: ['14 Quay Street'], city: 'Bristol', postalCode: 'BS1 4DJ', country: 'GB' } },
      by: { kind: 'user', admin: true },
    });
    expect(out.address.message).toMatch(/Harbor/);
  });
});
