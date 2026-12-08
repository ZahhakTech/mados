// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { A, SALE_TOOLS, accountId, actionEntries, brandId, harborPay, lastAction, owner, pro, reportAccount, subId, subscribe } from '../_support/account.ts';
import { ACME_ADMIN, OWNER, accountScope, withoutRight } from '../_support/money.ts';
import { agencyLedger, code, standIn, text } from '../_support/wallet.ts';
import { MISSING, R, approvalOf, call, done, forbidden, mentions, refused, rest } from '../_support/steps.ts';
import type { In, Out } from '../contracts/shared.ts';

type PriceList = Out<typeof A.RebillingGet>;

const today = (): string => new Date().toISOString().slice(0, 10);
const yesterday = (): string => new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);

async function prices(h: Harness, expect: Expect, sub: string): Promise<PriceList> {
  return done(expect, owner(h), A.RebillingGet, { subAccountId: subId(h, sub) }, `${sub}'s price list`);
}

const texts = (list: PriceList) => list.lines.find((l) => l.item === 'texts');

async function rebill(h: Harness, expect: Expect, sub: string, markupBps: number | null, extra: Partial<In<typeof A.RebillingSet>> = {}): Promise<void> {
  await harborPay(h, expect);
  const input: In<typeof A.RebillingSet> =
    markupBps === null
      ? { target: { subAccountId: subId(h, sub) }, item: 'texts', rebill: false, ...extra }
      : { target: { subAccountId: subId(h, sub) }, item: 'texts', rebill: true, markupBps, currency: 'USD', ...extra };
  await done(expect, owner(h), A.RebillingSet, input, markupBps === null ? `${sub}'s texts not rebilled` : `${sub}'s texts at ${markupBps / 10_000} times our price`);
}

async function margin(h: Harness, expect: Expect, sub: string, who = OWNER) {
  const report = await done(expect, accountScope(h, who), A.RebillingReport, { from: yesterday(), to: today(), subAccountId: subId(h, sub), kind: 'texts' }, `${sub}'s margin`);
  const rows = report.rows.filter((r) => r.subAccountId === subId(h, sub) && r.kind === 'texts');
  const add = (pick: (r: (typeof rows)[number]) => number | null) => (rows.some((r) => pick(r) !== null) ? rows.reduce((n, r) => n + (pick(r) ?? 0), 0) : null);
  return { units: add((r) => r.units) ?? 0, cost: add((r) => r.cost.amountMicros) ?? 0, charged: add((r) => r.charged?.amountMicros ?? null), margin: add((r) => r.margin?.amountMicros ?? null) };
}

async function send(h: Harness, expect: Expect, sub: string, n: number, rebilled = false): Promise<void> {
  const s = await standIn(h);
  try {
    await s.set(code.wallet(s.accountId), 50_000_000n);
    if (rebilled) await s.set(code.cw(s.accountId, s.sub(sub)), 5_000_000n, agencyLedger(s.accountId, 'USD'));
    for (let i = 0; i < n; i++) {
      const sent = await text(s, sub, { estimate: 1, billed: 1 });
      expect.equal(sent.reserved.status, 'reserved', `text ${i + 1} of ${n} from ${sub} is reserved`);
    }
    await s.hourClose();
    expect.equal(await s.balanced(), [], 'every ledger adds up and every row equals its ledger');
  } finally {
    await s.close();
  }
}

type Defaults = Out<typeof A.RebillingDefaultsGet>;
type DefaultTarget = In<typeof A.RebillingDefaultsGet>['target'];

async function defaults(h: Harness, expect: Expect, target: DefaultTarget, what: string): Promise<Defaults> {
  return done(expect, owner(h), A.RebillingDefaultsGet, { target }, what);
}

const held = (list: Defaults, item: Defaults['lines'][number]['item']) => {
  const line = list.lines.find((l) => l.item === item);
  return line ? { rebill: line.rebill, markupBps: line.markupBps } : undefined;
};

async function setDefault(h: Harness, expect: Expect, target: DefaultTarget, item: In<typeof A.RebillingSet>['item'], markupBps: number | null, what: string): Promise<void> {
  await harborPay(h, expect);
  await done(expect, owner(h), A.RebillingSet, markupBps === null ? { target, item, rebill: false } : { target, item, rebill: true, markupBps }, what);
}

const NOT_SET = { rebill: null, markupBps: null };

const said = (o: Outcome) => (o.ok ? null : { status: o.status, code: o.error.code, message: o.error.message, fields: o.error.fields ?? [] });

async function clear(h: Harness, expect: Expect, sub: string, item: In<typeof A.RebillingClear>['item'] = 'texts'): Promise<Out<typeof A.RebillingClear>> {
  return done(expect, owner(h), A.RebillingClear, { subAccountId: subId(h, sub), item }, `clearing ${sub}'s own setting for ${item}`);
}

const cleared = async (h: Harness): Promise<number> => (await actionEntries(h, 'rebilling.clear', 'Harbor')).length;

type Listed = Out<typeof A.RebillingList>;

async function rebillingOf(expect: Expect, d: Driver, input: In<typeof A.RebillingList>, what: string): Promise<Listed> {
  return done(expect, d, A.RebillingList, { limit: 200, ...input }, what);
}

async function clientsByName(h: Harness, expect: Expect) {
  return (await done(expect, owner(h), A.ClientsList, { limit: 200 }, 'listing clients')).clients;
}

const lineOfRow = ({ item, rebilled, markupBps, price, ourPrice, from }: Listed['rows'][number]) => ({ item, rebilled, markupBps, price, ourPrice, from });


const REBILLING = [...SALE_TOOLS, 'rebilling.set'];

export const uses: BindingFile['uses'] = {
  'account.rebilling.report.ac1': REBILLING,
  'account.rebilling.set.ac1': [...SALE_TOOLS],
  'account.rebilling.set.ac2': [...SALE_TOOLS],
  'account.rebilling.set.ac3': [...SALE_TOOLS],
  'account.rebilling.set.ac4': [...SALE_TOOLS],
  'account.rebilling.set.ac5': [...SALE_TOOLS],
  'account.rebilling.set.ac6': [...SALE_TOOLS, 'approvals.get'],
  'account.rebilling.set.ac7': [...SALE_TOOLS, 'activity-log.undo'],
  'account.rebilling.set.ac8': [...SALE_TOOLS],
  'account.rebilling.defaults.ac1': [...REBILLING],
  'account.rebilling.defaults.ac2': [...REBILLING],
  'account.rebilling.defaults.ac3': [...REBILLING],
  'account.rebilling.defaults.ac4': [...REBILLING],
  'account.rebilling.defaults.ac7': [...REBILLING, 'activity-log.undo'],
  'account.rebilling.list.ac1': [...REBILLING, 'rebilling.get', 'clients.list'],
  'account.rebilling.list.ac2': ['rebilling.get', 'clients.list'],
  'account.rebilling.list.ac3': [...REBILLING],
  'account.rebilling.list.ac4': [...REBILLING],
  'account.rebilling.list.ac5': [...REBILLING],
  'account.rebilling.list.ac7': ['clients.list'],
  'account.rebilling.list.ac8': ['clients.create', 'clients.delete'],
  'account.rebilling.clear.ac1': [...REBILLING, 'rebilling.get'],
  'account.rebilling.clear.ac2': ['rebilling.get'],
  'account.rebilling.clear.ac3': [...REBILLING, 'rebilling.get'],
  'account.rebilling.clear.ac4': [...REBILLING, 'rebilling.get'],
  'account.rebilling.clear.ac5': [...REBILLING, 'rebilling.get', 'approvals.get'],
  'account.rebilling.clear.ac7': [...REBILLING, 'rebilling.get', 'activity-log.undo'],
  'account.rebilling.clear.ac8': [...REBILLING, 'rebilling.get'],
};

export default {
  'account.rebilling.report.ac1': async ({ h, expect }) => {
    await standIn(h).then((s) => s.close());
    await rebill(h, expect, 'Acme', 20_000);
    const before = await margin(h, expect, 'Acme');
    await send(h, expect, 'Acme', 100, true);
    const after = await margin(h, expect, 'Acme');
    expect.equal(
      { units: after.units - before.units, cost: after.cost - before.cost, charged: (after.charged ?? 0) - (before.charged ?? 0), margin: (after.margin ?? 0) - (before.margin ?? 0) },
      { units: 100, cost: 1_000_000, charged: 2_000_000, margin: 1_000_000 },
      'it shows 100 texts, their cost at our price, the charge at twice that, and the margin',
    );
  },
  'account.rebilling.report.ac2': async ({ h, expect }) => {
    for (const sub of ['Acme', 'Birch', 'Cedar']) await send(h, expect, sub, 1);
    const report = await done(expect, accountScope(h, 'Lee'), A.RebillingReport, { from: yesterday(), to: today() }, 'Lee opens the rebilling margin');
    expect.equal([...new Set(report.rows.map((r) => r.name))].sort(), ['Birch', 'Cedar'], 'only Birch and Cedar are listed');
  },
  'account.rebilling.report.ac3': async ({ h, expect }) => {
    await withoutRight(h, 'rebilling', 'view', async () => {
      for (const d of h.as('Sam', { subAccount: null }).drivers) forbidden(expect, await call(d, A.RebillingReport, { from: yesterday(), to: today() }), `over ${d.surface}`);
    });
  },
  'account.rebilling.report.ac4': async ({ h, expect }) => {
    const cli = h.as(OWNER, { subAccount: null }).driver('cli');
    const outcome = await cli.call(A.RebillingReport.name, { from: yesterday(), to: today(), kind: 'faxes' });
    const message = refused(expect, outcome, 'invalid_input', 'a usage kind that does not exist, through the CLI');
    mentions(expect, message, ['kind'], 'the error names the kind');
  },
  'account.rebilling.report.ac5': async ({ h, expect }) => {
    const before = await margin(h, expect, 'Cedar');
    await send(h, expect, 'Cedar', 10);
    const after = await margin(h, expect, 'Cedar');
    expect.equal([after.units - before.units, after.cost - before.cost], [10, 100_000], 'it shows the cost of the 10 texts');
    expect.equal(after.charged, null, 'and no client charge');
  },
  'account.rebilling.report.ac6': async ({ h, expect }) => {
    for (const d of [rest(h, ACME_ADMIN, 'Acme'), accountScope(h, ACME_ADMIN)]) {
      forbidden(expect, await call(d, A.RebillingReport, { from: yesterday(), to: today() }), "the Admin of Acme opens Harbor's rebilling margin");
    }
  },
  'account.rebilling.set.ac1': async ({ h, expect }) => {
    expect.equal(texts(await prices(h, expect, 'Acme'))?.rebilled ?? false, false, 'Acme is not rebilled');
    await rebill(h, expect, 'Acme', 20_000);
    try {
      const line = texts(await prices(h, expect, 'Acme'));
      expect.ok(line?.rebilled === true && line.markupBps === 20_000, "Acme's price list shows texts rebilled at 20000 basis points");
      expect.equal(line?.price?.amountMicros, (line?.ourPrice.amountMicros ?? 0) * 2, 'at twice our price');
      const entry = await lastAction(h, 'rebilling.set');
      expect.equal({ kind: entry.principalKind, id: entry.principalId }, { kind: 'user', id: h.world.user(OWNER).id }, 'the Activity log names the Owner');
      expect.ok(entry.lines.some((l) => JSON.stringify(l.before) !== JSON.stringify(l.after) && JSON.stringify(l.after).includes('20000')), 'with the before and after settings');
    } finally {
      await rebill(h, expect, 'Acme', null);
    }
  },
  'account.rebilling.set.ac2': async ({ h, expect }) => {
    const p = await pro(h, expect);
    await harborPay(h, expect);
    await done(expect, owner(h), A.RebillingSet, { target: { clientPlanId: p.id }, item: 'texts', rebill: true, markupBps: 20_000 }, "'Pro' rebills texts at twice our price");
    await subscribe(h, expect, 'Acme', p.id);
    await subscribe(h, expect, 'Birch', p.id);
    try {
      await rebill(h, expect, 'Acme', 15_000);
      const acme = texts(await prices(h, expect, 'Acme'));
      const birch = texts(await prices(h, expect, 'Birch'));
      expect.equal([acme?.markupBps, acme?.from], [15_000, 'sub-account'], "Acme's price list shows one and a half times our price");
      expect.equal(acme?.price?.amountMicros, ((acme?.ourPrice.amountMicros ?? 0) * 3) / 2, 'one and a half times our price');
      expect.equal([birch?.markupBps, birch?.from], [20_000, 'client-plan'], "Birch's still shows twice");
    } finally {
      await rebill(h, expect, 'Acme', null);
      await done(expect, owner(h), A.RebillingSet, { target: { clientPlanId: p.id }, item: 'texts', rebill: false }, "'Pro' stops rebilling texts");
    }
  },
  'account.rebilling.set.ac3': async ({ h, expect }) => {
    await harborPay(h, expect);
    const before = await prices(h, expect, 'Acme');
    await withoutRight(h, 'rebilling', 'manage-settings', async () => {
      for (const d of h.as('Sam', { subAccount: null }).drivers) {
        forbidden(expect, await call(d, A.RebillingSet, { target: { subAccountId: subId(h, 'Acme') }, item: 'texts', rebill: true, markupBps: 20_000, currency: 'USD' }), `over ${d.surface}`);
      }
    });
    expect.equal(await prices(h, expect, 'Acme'), before, 'nothing changes');
  },
  'account.rebilling.set.ac4': async ({ h, expect }) => {
    await harborPay(h, expect);
    const before = await prices(h, expect, 'Acme');
    const message = refused(
      expect,
      await call(owner(h), A.RebillingSet, { target: { subAccountId: subId(h, 'Acme') }, item: 'texts', rebill: true, markupBps: 5_000, currency: 'USD' }),
      'invalid_input',
      'a markup below our price',
      'markupBps',
    );
    mentions(expect, message, ['at least', 'our price'], 'the markup must be at least our price');
    expect.equal(await prices(h, expect, 'Acme'), before, 'nothing changes');
  },
  'account.rebilling.set.ac5': async ({ h, expect }) => {
    const account = await harborPay(h, expect);
    await reportAccount(h, expect, account, { ready: true, lossesCarriedBy: 'platform' });
    try {
      const message = refused(
        expect,
        await call(owner(h), A.RebillingSet, { target: { subAccountId: subId(h, 'Acme') }, item: 'texts', rebill: true, markupBps: 20_000, currency: 'USD' }),
        'invalid_input',
        'rebilling while we would carry the Payment account\'s negative balances',
        'rebill',
      );
      mentions(expect, message, ['negative'], 'the error names the setting to change');
      expect.equal(texts(await prices(h, expect, 'Acme'))?.rebilled ?? false, false, 'rebilling stays off');
    } finally {
      await reportAccount(h, expect, account, { ready: true, lossesCarriedBy: 'provider' });
    }
  },
  'account.rebilling.set.ac6': async ({ h, expect }) => {
    await rebill(h, expect, 'Acme', 20_000);
    const before = await prices(h, expect, 'Acme');
    const assistant = h.assistant(OWNER, { subAccount: null }).driver('mcp');
    const approvalId = approvalOf(
      expect,
      await call(assistant, A.RebillingSet, { target: { subAccountId: subId(h, 'Acme') }, item: 'texts', rebill: true, markupBps: 30_000, currency: 'USD' }),
      'the assistant sets three times',
    );
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'it waits in the Approvals list');
    expect.equal(await prices(h, expect, 'Acme'), before, 'nothing changes until then');
  },
  'account.rebilling.set.ac7': async ({ h, expect }) => {
    await rebill(h, expect, 'Acme', 20_000);
    await rebill(h, expect, 'Acme', 30_000);
    const changed = await lastAction(h, 'rebilling.set');
    const undone = await done(expect, owner(h), R.ActivityUndo, { entryId: changed.id }, 'undoing');
    expect.equal(undone.undoOf, changed.id, 'the undo is logged');
    expect.equal(texts(await prices(h, expect, 'Acme'))?.markupBps, 20_000, "Acme's price list shows twice our price again");
  },
  'account.rebilling.set.ac8': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      await rebill(h, expect, 'Acme', 20_000);
      const cw = code.cw(s.accountId, s.sub('Acme'));
      await s.set(cw, 5_000_000n, agencyLedger(s.accountId, 'USD'));
      try {
        const message = refused(
          expect,
          await call(owner(h), A.RebillingSet, { target: { subAccountId: subId(h, 'Acme') }, item: 'texts', rebill: true, markupBps: 20_000, currency: 'EUR' }),
          'invalid_input',
          "switching Acme's rebilling currency to EUR",
          'currency',
        );
        mentions(expect, message, ['Wallet'], 'the error says the Sub-account Wallet holds money');
        expect.equal((await prices(h, expect, 'Acme')).currency, 'USD', 'nothing changes');
      } finally {
        await s.set(cw, 0n, agencyLedger(s.accountId, 'USD'));
      }
    } finally {
      await s.close();
    }
  },
  'account.rebilling.defaults.ac1': async ({ h, expect }) => {
    const brand = { brandId: brandId(h) };
    await setDefault(h, expect, brand, 'texts', 20_000, "'Harbor Digital' rebills texts at twice our price");
    try {
      const list = await defaults(h, expect, brand, "the rebilling default of 'Harbor Digital'");
      expect.equal(list.target, brand, 'it names the Brand');
      expect.equal(list.lines.map((l) => l.item), ['texts', 'calls', 'email', 'ai', 'numbers'], 'it lists texts, calls, email, AI and numbers');
      expect.equal(held(list, 'texts'), { rebill: true, markupBps: 20_000 }, 'texts rebilled at twice our price');
      for (const item of ['calls', 'email', 'ai', 'numbers'] as const) expect.equal(held(list, item), NOT_SET, `${item} as not set`);
    } finally {
      await setDefault(h, expect, brand, 'texts', null, "'Harbor Digital' stops rebilling texts");
    }
  },
  'account.rebilling.defaults.ac2': async ({ h, expect }) => {
    const brand = { brandId: brandId(h) };
    const p = await pro(h, expect);
    for (const item of ['texts', 'calls'] as const) await setDefault(h, expect, brand, item, 20_000, `'Harbor Digital' rebills ${item} at twice our price`);
    await setDefault(h, expect, { clientPlanId: p.id }, 'texts', null, "'Pro' is set not to rebill texts");
    try {
      const list = await defaults(h, expect, { clientPlanId: p.id }, "the rebilling default of 'Pro'");
      expect.equal(list.target, { clientPlanId: p.id }, "it names 'Pro'");
      expect.equal(held(list, 'texts'), { rebill: false, markupBps: null }, 'texts show as set not to rebill, with no markup');
      expect.equal(held(list, 'calls'), NOT_SET, "calls show as not set, not as the Brand's");
    } finally {
      for (const item of ['texts', 'calls'] as const) await setDefault(h, expect, brand, item, null, `'Harbor Digital' stops rebilling ${item}`);
    }
  },
  'account.rebilling.defaults.ac3': async ({ h, expect }) => {
    await setDefault(h, expect, { brandId: brandId(h) }, 'texts', 20_000, "'Harbor Digital' rebills texts");
    try {
      await withoutRight(h, 'rebilling', 'view', async () => {
        for (const d of h.as('Sam', { subAccount: null }).drivers) forbidden(expect, await call(d, A.RebillingDefaultsGet, { target: { brandId: brandId(h) } }), `over ${d.surface}`);
      });
    } finally {
      await setDefault(h, expect, { brandId: brandId(h) }, 'texts', null, "'Harbor Digital' stops rebilling texts");
    }
  },
  'account.rebilling.defaults.ac4': async ({ h, expect }) => {
    await setDefault(h, expect, { brandId: brandId(h) }, 'texts', 20_000, "'Harbor Digital' rebills texts");
    try {
      for (const d of [rest(h, ACME_ADMIN, 'Acme'), accountScope(h, ACME_ADMIN)]) {
        forbidden(expect, await call(d, A.RebillingDefaultsGet, { target: { brandId: brandId(h) } }), "the Admin of Acme reads the rebilling default of 'Harbor Digital'");
      }
    } finally {
      await setDefault(h, expect, { brandId: brandId(h) }, 'texts', null, "'Harbor Digital' stops rebilling texts");
    }
  },
  'account.rebilling.defaults.ac5': async ({ h, expect }) => {
    for (const d of h.as(OWNER, { subAccount: null }).drivers) {
      const message = refused(expect, await d.call(A.RebillingDefaultsGet.name, { target: { subAccountId: subId(h, 'Acme') } }), 'invalid_input', `Acme named as the target, over ${d.surface}`, d.surface === 'rest' ? 'target' : undefined);
      mentions(expect, message, ['target'], `the error names the target, over ${d.surface}`);
    }
  },
  'account.rebilling.defaults.ac6': async ({ h, expect }) => {
    const theirs = h.world.brands.find((b) => b.accountId === accountId(h, 'Juniper'));
    expect.ok(theirs !== undefined, 'Juniper has a Brand of its own');
    const other = await call(owner(h), A.RebillingDefaultsGet, { target: { brandId: theirs?.id ?? MISSING } });
    const none = await call(owner(h), A.RebillingDefaultsGet, { target: { clientPlanId: MISSING } });
    const noBrand = await call(owner(h), A.RebillingDefaultsGet, { target: { brandId: MISSING } });
    refused(expect, other, 'not_found', "Juniper's Brand");
    refused(expect, none, 'not_found', 'a Client plan that does not exist');
    refused(expect, noBrand, 'not_found', 'a Brand that does not exist');
    expect.equal(said(other), said(noBrand), "Juniper's Brand is refused exactly as a Brand that does not exist");
  },
  'account.rebilling.defaults.ac7': async ({ h, expect }) => {
    const brand = { brandId: brandId(h) };
    await setDefault(h, expect, brand, 'texts', 20_000, "'Harbor Digital' rebills texts at twice our price");
    await setDefault(h, expect, brand, 'texts', 30_000, 'then at three times');
    try {
      const changed = await lastAction(h, 'rebilling.set');
      const undone = await done(expect, owner(h), R.ActivityUndo, { entryId: changed.id }, 'undoing');
      expect.equal(undone.undoOf, changed.id, 'the undo is logged');
      expect.equal(held(await defaults(h, expect, brand, "the rebilling default of 'Harbor Digital'"), 'texts'), { rebill: true, markupBps: 20_000 }, 'texts at twice our price again');
    } finally {
      await setDefault(h, expect, brand, 'texts', null, "'Harbor Digital' stops rebilling texts");
    }
  },
  'account.rebilling.list.ac1': async ({ h, expect }) => {
    const brand = { brandId: brandId(h) };
    const p = await pro(h, expect);
    await setDefault(h, expect, brand, 'texts', 20_000, "'Harbor Digital' rebills texts at twice our price");
    await setDefault(h, expect, { clientPlanId: p.id }, 'texts', 30_000, "'Pro' rebills them at three times");
    await subscribe(h, expect, 'Birch', p.id);
    await rebill(h, expect, 'Acme', 15_000);
    try {
      const clients = await clientsByName(h, expect);
      const list = await rebillingOf(expect, owner(h), { item: 'texts' }, 'listing the rebilling of texts');
      expect.equal(list.rows.map((r) => r.name), clients.map((c) => c.name), 'every client is listed in name order');
      expect.equal(list.count, clients.length, 'and counted');
      const seen: Record<string, unknown> = {};
      for (const sub of ['Acme', 'Birch', 'Cedar']) {
        const row = list.rows.find((r) => r.subAccountId === subId(h, sub));
        const c = clients.find((x) => x.id === subId(h, sub));
        expect.ok(row !== undefined && c !== undefined, `${sub} is listed`);
        if (!row || !c) continue;
        expect.equal(lineOfRow(row), texts(await prices(h, expect, sub)), `${sub}'s row is exactly the texts line of its price list`);
        expect.equal([row.name, row.brandId, row.clientPlanId], [sub, c.brandId, c.clientPlanId], `${sub}'s row names it, its Brand and the Client plan it is on`);
        seen[sub] = [row.from, row.markupBps];
      }
      expect.equal(seen, { Acme: ['sub-account', 15_000], Birch: ['client-plan', 30_000], Cedar: ['brand', 20_000] }, "Acme's from its own setting, Birch's from its Client plan, Cedar's from the Brand");
      expect.equal(list.rows.find((r) => r.subAccountId === subId(h, 'Birch'))?.clientPlanId, p.id, "Birch's row names 'Pro'");
    } finally {
      await rebill(h, expect, 'Acme', null);
      await setDefault(h, expect, { clientPlanId: p.id }, 'texts', null, "'Pro' stops rebilling texts");
      await setDefault(h, expect, brand, 'texts', null, "'Harbor Digital' stops rebilling texts");
    }
  },
  'account.rebilling.list.ac2': async ({ h, expect }) => {
    const clients = await clientsByName(h, expect);
    const list = await rebillingOf(expect, owner(h), { item: 'email' }, 'listing the rebilling of email');
    expect.equal(list.rows.map((r) => r.name), clients.map((c) => c.name), 'every client is listed');
    for (const row of list.rows) {
      expect.equal([row.item, row.rebilled, row.markupBps, row.price, row.from], ['email', false, null, null, 'none'], `${row.name} is not rebilled, with no price of the Account's and no setting it follows`);
      const own = (await done(expect, owner(h), A.RebillingGet, { subAccountId: row.subAccountId }, `${row.name}'s price list`)).lines.find((l) => l.item === 'email');
      expect.equal(row.ourPrice, own?.ourPrice, `${row.name} shows our price`);
    }
  },
  'account.rebilling.list.ac3': async ({ h, expect }) => {
    await setDefault(h, expect, { brandId: brandId(h) }, 'texts', 20_000, "'Harbor Digital' rebills texts");
    try {
      for (const d of h.as('Lee', { subAccount: null }).drivers) {
        const list = await rebillingOf(expect, d, { item: 'texts' }, `Lee lists the rebilling of texts over ${d.surface}`);
        expect.equal(list.rows.map((r) => r.name), ['Birch', 'Cedar'], `only Birch and Cedar are listed, over ${d.surface}`);
        expect.equal(list.count, 2, 'and the count is 2');
      }
    } finally {
      await setDefault(h, expect, { brandId: brandId(h) }, 'texts', null, "'Harbor Digital' stops rebilling texts");
    }
  },
  'account.rebilling.list.ac4': async ({ h, expect }) => {
    await withoutRight(h, 'rebilling', 'view', async () => {
      for (const d of h.as('Sam', { subAccount: null }).drivers) forbidden(expect, await call(d, A.RebillingList, { item: 'texts' }), `over ${d.surface}`);
    });
  },
  'account.rebilling.list.ac5': async ({ h, expect }) => {
    for (const d of [rest(h, ACME_ADMIN, 'Acme'), accountScope(h, ACME_ADMIN)]) {
      forbidden(expect, await call(d, A.RebillingList, { item: 'texts' }), 'the Admin of Acme lists the rebilling of texts');
    }
  },
  'account.rebilling.list.ac6': async ({ h, expect }) => {
    const d = owner(h);
    const kind = refused(expect, await d.call(A.RebillingList.name, { item: 'faxes' }), 'invalid_input', 'a kind of usage that does not exist', 'item');
    mentions(expect, kind, ['item'], 'the error names the kind');
    for (const limit of [0, 201]) refused(expect, await d.call(A.RebillingList.name, { item: 'texts', limit }), 'invalid_input', `a page of ${limit}`, 'limit');
  },
  'account.rebilling.list.ac7': async ({ h, expect }) => {
    const clients = await clientsByName(h, expect);
    expect.ok(clients.length >= 3, 'Harbor has at least three clients');
    const first = await done(expect, owner(h), A.RebillingList, { item: 'texts', limit: 1 }, 'the first page of one');
    expect.equal([first.rows.map((r) => r.name), first.count], [[clients[0]?.name], clients.length], 'the first page holds the first client alone, with a count of every client');
    expect.ok(first.cursor !== null, 'and a cursor');
    const second = await done(expect, owner(h), A.RebillingList, { item: 'texts', limit: 1, cursor: first.cursor ?? '' }, 'the page its cursor leads to');
    expect.equal([second.rows.map((r) => r.name), second.count], [[clients[1]?.name], clients.length], 'which holds the next client by name, with the same count');
    expect.equal([clients[0]?.name, clients[1]?.name], ['Acme', 'Birch'], 'Acme, then Birch');
    const found = await rebillingOf(expect, owner(h), { item: 'texts', q: 'bir' }, "searching it for 'bir'");
    expect.equal([found.rows.map((r) => r.name), found.count, found.cursor], [['Birch'], 1, null], 'the search lists Birch alone with a count of 1');
  },
  'account.rebilling.list.ac8': async ({ h, expect }) => {
    const name = `Lakeside Physio ${Math.random().toString(36).slice(2, 7)}`;
    const made = await done(expect, owner(h), A.ClientsCreate, { name, timeZone: 'UTC', brandId: brandId(h) }, 'a new client');
    const before = await rebillingOf(expect, owner(h), { item: 'texts' }, 'listing the rebilling of texts');
    expect.ok(before.rows.some((r) => r.subAccountId === made.id), 'the new client is listed while it is live');
    await done(expect, owner(h), A.ClientsDelete, { id: made.id, confirmName: name }, 'moving it to the trash');
    const after = await rebillingOf(expect, owner(h), { item: 'texts' }, 'listing the rebilling of texts again');
    expect.ok(!after.rows.some((r) => r.subAccountId === made.id), 'the client in the trash is not listed');
    expect.equal(after.count, before.count - 1, 'or counted');
    const searched = await rebillingOf(expect, owner(h), { item: 'texts', q: name }, 'searching for it by name');
    expect.equal([searched.rows, searched.count], [[], 0], 'a search for its name finds nothing');
  },
  'account.rebilling.clear.ac1': async ({ h, expect }) => {
    const p = await pro(h, expect);
    await setDefault(h, expect, { clientPlanId: p.id }, 'texts', 20_000, "'Pro' rebills texts at twice our price");
    await subscribe(h, expect, 'Acme', p.id);
    await rebill(h, expect, 'Acme', 15_000);
    try {
      expect.equal([texts(await prices(h, expect, 'Acme'))?.from, texts(await prices(h, expect, 'Acme'))?.markupBps], ['sub-account', 15_000], "Acme's own texts are at one and a half times");
      const out = await clear(h, expect, 'Acme');
      const line = texts(await prices(h, expect, 'Acme'));
      expect.equal(out, { subAccountId: subId(h, 'Acme'), line }, "the answer is Acme's texts line as its price list now shows it");
      expect.equal([line?.rebilled, line?.markupBps, line?.from], [true, 20_000, 'client-plan'], 'texts at twice our price, from its Client plan');
      expect.equal(line?.price?.amountMicros, (line?.ourPrice.amountMicros ?? 0) * 2, 'at twice our price');
      const entry = await lastAction(h, 'rebilling.clear');
      expect.equal({ kind: entry.principalKind, id: entry.principalId }, { kind: 'user', id: h.world.user(OWNER).id }, 'the Activity log names the Owner');
      expect.equal(entry.lines.length, 1, 'with one line');
      expect.ok(entry.lines[0]?.before !== null && JSON.stringify(entry.lines[0]?.before).includes('15000'), "Acme's own setting before");
      expect.equal(entry.lines[0]?.after ?? null, null, 'and nothing after');
    } finally {
      await setDefault(h, expect, { clientPlanId: p.id }, 'texts', null, "'Pro' stops rebilling texts");
    }
  },
  'account.rebilling.clear.ac2': async ({ h, expect }) => {
    const before = await prices(h, expect, 'Cedar');
    const calls = before.lines.find((l) => l.item === 'calls');
    expect.ok(calls !== undefined && calls.from !== 'sub-account', 'Cedar holds no setting of its own for calls');
    const logged = await cleared(h);
    const out = await clear(h, expect, 'Cedar', 'calls');
    expect.equal(out, { subAccountId: subId(h, 'Cedar'), line: calls }, "it succeeds with Cedar's calls line as it was");
    expect.equal(await prices(h, expect, 'Cedar'), before, 'nothing changes');
    expect.equal(await cleared(h), logged, 'and nothing is logged');
  },
  'account.rebilling.clear.ac3': async ({ h, expect }) => {
    const brand = { brandId: brandId(h) };
    await setDefault(h, expect, brand, 'email', 20_000, "'Harbor Digital' rebills email at twice our price");
    await done(expect, owner(h), A.RebillingSet, { target: { subAccountId: subId(h, 'Cedar') }, item: 'email', rebill: true, markupBps: 20_000, currency: 'USD' }, "Cedar's own email at twice our price too");
    try {
      const email = async () => (await prices(h, expect, 'Cedar')).lines.find((l) => l.item === 'email');
      const before = await email();
      expect.equal([before?.from, before?.markupBps], ['sub-account', 20_000], "Cedar's email is its own setting");
      const logged = await cleared(h);
      const out = await clear(h, expect, 'Cedar', 'email');
      const after = await email();
      expect.equal(out.line, after, "the answer is Cedar's email line as its price list now shows it");
      expect.equal([after?.from, after?.markupBps, after?.price], ['brand', 20_000, before?.price], "Cedar's email now follows the Brand, at the same price");
      expect.equal(await cleared(h), logged + 1, 'and one Activity log entry records it');
    } finally {
      await setDefault(h, expect, brand, 'email', null, "'Harbor Digital' stops rebilling email");
    }
  },
  'account.rebilling.clear.ac4': async ({ h, expect }) => {
    await rebill(h, expect, 'Acme', 20_000);
    const before = await prices(h, expect, 'Acme');
    await withoutRight(h, 'rebilling', 'manage-settings', async () => {
      for (const d of h.as('Sam', { subAccount: null }).drivers) forbidden(expect, await call(d, A.RebillingClear, { subAccountId: subId(h, 'Acme'), item: 'texts' }), `over ${d.surface}`);
    });
    expect.equal(await prices(h, expect, 'Acme'), before, 'nothing changes');
  },
  'account.rebilling.clear.ac5': async ({ h, expect }) => {
    await rebill(h, expect, 'Acme', 20_000);
    const before = await prices(h, expect, 'Acme');
    const assistant = h.assistant(OWNER, { subAccount: null }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, A.RebillingClear, { subAccountId: subId(h, 'Acme'), item: 'texts' }), "the assistant clears Acme's own setting for texts");
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'it waits in the Approvals list');
    expect.equal(await prices(h, expect, 'Acme'), before, 'nothing changes until then');
  },
  'account.rebilling.clear.ac6': async ({ h, expect }) => {
    const logged = await cleared(h);
    const none = await call(owner(h), A.RebillingClear, { subAccountId: MISSING, item: 'texts' });
    const theirs = await call(owner(h), A.RebillingClear, { subAccountId: subId(h, 'Juniper'), item: 'texts' });
    refused(expect, none, 'not_found', 'a Sub-account that does not exist');
    refused(expect, theirs, 'not_found', "Juniper's Sub-account");
    expect.equal(said(theirs), said(none), "Juniper's is refused exactly as one that does not exist");
    expect.equal(await cleared(h), logged, 'nothing changes');
  },
  'account.rebilling.clear.ac7': async ({ h, expect }) => {
    await rebill(h, expect, 'Acme', 30_000);
    await clear(h, expect, 'Acme');
    expect.ok(texts(await prices(h, expect, 'Acme'))?.from !== 'sub-account', "Acme's own setting for texts is cleared");
    const entry = await lastAction(h, 'rebilling.clear');
    const undone = await done(expect, owner(h), R.ActivityUndo, { entryId: entry.id }, 'undoing');
    expect.equal(undone.undoOf, entry.id, 'the undo is logged');
    const line = texts(await prices(h, expect, 'Acme'));
    expect.equal([line?.rebilled, line?.markupBps, line?.from], [true, 30_000, 'sub-account'], "Acme's price list shows texts at three times our price from its own setting again");
  },
  'account.rebilling.clear.ac8': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      await rebill(h, expect, 'Acme', 20_000);
      const cw = code.cw(s.accountId, s.sub('Acme'));
      await s.set(cw, 5_000_000n, agencyLedger(s.accountId, 'USD'));
      try {
        const before = await prices(h, expect, 'Acme');
        expect.equal(before.currency, 'USD', 'Acme is rebilled in USD');
        expect.equal(before.lines.filter((l) => l.from === 'sub-account').map((l) => l.item), ['texts'], "by Acme's own setting for texts, its only one");
        await clear(h, expect, 'Acme');
        expect.equal((await prices(h, expect, 'Acme')).currency, 'USD', "Acme's rebilling currency is USD after the clear");
        const again = await done(expect, owner(h), A.RebillingSet, { target: { subAccountId: subId(h, 'Acme') }, item: 'texts', rebill: true, markupBps: 20_000 }, "setting Acme's texts again without naming a currency");
        expect.equal(again.currency, 'USD', 'the new setting keeps USD');
        expect.equal((await prices(h, expect, 'Acme')).currency, 'USD', 'and after the new setting');
      } finally {
        await s.set(cw, 0n, agencyLedger(s.accountId, 'USD'));
      }
    } finally {
      await s.close();
    }
  },
} satisfies Bindings;

