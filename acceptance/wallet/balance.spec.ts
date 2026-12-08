// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import * as A from '../contracts/account.ts';
import { granted, isRecord, said } from '../_support/mcp-wire.ts';
import { ACME_ADMIN, ACME_USER, BIRCH_ADMIN, CEDAR_ADMIN, OWNER, accountScope } from '../_support/money.ts';
import { call, done, forbidden, mentions, refused } from '../_support/steps.ts';
import { REBILL_TOOLS, W, accountWallet, rebill, sliceOf } from '../_support/wallet-tools.ts';
import { agencyLedger, code, standIn, text, type StandIn } from '../_support/wallet.ts';

export const uses: BindingFile['uses'] = {
  'wallet.balance.view.ac3': [...REBILL_TOOLS],
  'wallet.balance.view.ac6': [...REBILL_TOOLS, 'wallet.receipts.list'],
  'wallet.balance.view.ac7': [...REBILL_TOOLS, 'clients.delete', 'clients.restore'],
  'wallet.balance.view.ac8': [...REBILL_TOOLS, 'clients.list', 'clients.resume', 'clients.pause'],
  'wallet.balance.view.ac9': ['grants.create', 'tools.search'],
  'wallet.balance.view.ac10': ['clients.delete', 'clients.restore'],
};

type Summary = NonNullable<Awaited<ReturnType<typeof readWallet>>['summary']>;
type Line = Summary['subAccounts'][number];

const units = (micros: number): number => Math.round(micros / 10_000) / 100;
const month = (): string => new Date().toISOString().slice(0, 7);
const readWallet = (expect: Expect, d: Parameters<typeof done>[1], input: { subAccountId?: string }, what: string) => done(expect, d, W.WalletGet, input, what);
async function summaryOf(expect: Expect, d: Parameters<typeof done>[1], input: { subAccountId?: string }, what: string): Promise<Summary> {
  const view = await readWallet(expect, d, input, what);
  expect.ok(view.summary !== undefined, `${what}: the answer has a summary`);
  return view.summary ?? { month: '', subAccounts: [] };
}
const lineOf = (summary: Summary, id: string): Line | undefined => summary.subAccounts.find((l) => l.id === id);

async function harborPaysCedar(h: Harness, expect: Expect, s: StandIn): Promise<void> {
  const a = s.accountId;
  await s.set(code.wallet(a), 50_000_000n);
  await s.set(code.slice(a, s.sub('Cedar')), 1_230_000n);
  await rebill(h, expect, s, 'Birch', { currency: 'EUR' });
  await s.set(code.cw(a, s.sub('Birch')), 3_000_000n, agencyLedger(a, 'EUR'));
}

async function liveSubAccounts(h: Harness, expect: Expect): Promise<{ id: string; name: string }[]> {
  const listed = await done(expect, accountScope(h, OWNER), A.ClientsList, { limit: 200 }, "the Owner listing Harbor's Sub-accounts");
  return listed.clients.map((c) => ({ id: c.id, name: c.name })).sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : x.id < y.id ? -1 : 1));
}

export default {
  'wallet.balance.view.ac1': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      await s.set(code.wallet(a), 50_000_000n);
      await s.set(code.slice(a, s.sub('Acme')), 1_000_000n);
      await s.set(code.slice(a, s.sub('Birch')), 600_000n);
      await s.set(code.slice(a, s.sub('Cedar')), 400_000n);
      const sent = await text(s, 'Acme', { estimate: 1, settle: false });
      expect.equal(sent.reserved.status, 'reserved', 'Acme has a text reserved');
      for (const d of h.as(OWNER, { subAccount: null }).drivers) {
        const wallet = await accountWallet(h, expect, OWNER, d);
        expect.equal(
          { balance: wallet.balance.amountMicros, row: wallet.row.amountMicros, reserved: wallet.reserved.amountMicros, currency: wallet.balance.currency },
          { balance: 52_000_000, row: 50_000_000, reserved: 10_000, currency: 'USD' },
          `over ${d.surface}: the balance equals the row plus all three slices, and the reserved amount is shown apart`,
        );
        const slices = wallet.slices.reduce((sum, x) => sum + x.available.amountMicros + x.reserved.amountMicros, 0);
        expect.equal(wallet.row.amountMicros + slices, wallet.balance.amountMicros, 'row plus slices is the balance');
        expect.equal(sliceOf(wallet, s.sub('Acme')), { available: 990_000, reserved: 10_000 }, "Acme's slice with its text reserved");
      }
    } finally {
      await s.close();
    }
  },
  'wallet.balance.view.ac2': async ({ h, expect }) => {
    for (const d of h.as(ACME_USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, W.WalletGet, {}), `over ${d.surface}: no balance is shown`);
  },
  'wallet.balance.view.ac3': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      await rebill(h, expect, s, 'Acme', { currency: 'EUR' });
      await rebill(h, expect, s, 'Birch', { currency: 'EUR' });
      await s.set(code.cw(a, s.sub('Acme')), 2_000_000n, agencyLedger(a, 'EUR'));
      await s.set(code.cw(a, s.sub('Birch')), 3_000_000n, agencyLedger(a, 'EUR'));
      for (const d of h.as(ACME_ADMIN, { subAccount: 'Acme' }).drivers) {
        const view = await done(expect, d, W.WalletGet, {}, `over ${d.surface}: Acme's Admin opens the Sub-account Wallet`);
        expect.equal(view.account, null, "nothing about Harbor's own balance or our prices");
        expect.equal(
          { id: view.subAccountWallet?.subAccountId, available: view.subAccountWallet?.available },
          { id: s.sub('Acme'), available: { amountMicros: 2_000_000, currency: 'EUR' } },
          "Acme's balance in EUR",
        );
        expect.ok(!JSON.stringify(view).includes(s.sub('Birch')), 'nothing about Birch');
        refused(expect, await call(d, W.WalletGet, { subAccountId: s.sub('Birch') }), 'not_found', "Birch's Sub-account Wallet by id");
      }
    } finally {
      await s.close();
    }
  },
  'wallet.balance.view.ac4': async ({ h, expect }) => {
    const message = refused(expect, await call(accountScope(h, OWNER), W.WalletGet, { subAccountId: h.world.subAccount('Cedar').id }), 'invalid_input', "Cedar's Sub-account Wallet through REST", 'subAccountId');
    mentions(expect, message, ['Cedar', 'Sub-account Wallet'], 'the error says Cedar has no Sub-account Wallet');
  },
  'wallet.balance.view.ac5': async ({ h, expect }) => {
    const owner = await accountWallet(h, expect, OWNER);
    const assistant = h.assistant(OWNER, { subAccount: null }).driver('mcp');
    const seen = await done(expect, assistant, W.WalletGet, {}, 'the assistant reads the Wallet');
    expect.equal(
      { balance: seen.account?.balance, reserved: seen.account?.reserved },
      { balance: owner.balance, reserved: owner.reserved },
      'it gets the same balance and reserved amount the Owner sees',
    );
  },
  'wallet.balance.view.ac6': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      await harborPaysCedar(h, expect, s);
      const assistant = h.assistant(OWNER, { subAccount: null }).driver('mcp');
      const before = await summaryOf(expect, assistant, {}, 'the assistant reads the Wallet with nothing named');
      const sent = await text(s, 'Cedar', { estimate: 5, billed: 5 });
      expect.ok(sent.settled !== null, 'Cedar sends five texts, billed and settled');
      const summary = await summaryOf(expect, assistant, {}, 'the assistant reads the Wallet again');
      const owner = await accountWallet(h, expect, OWNER);
      const statements = await done(expect, accountScope(h, OWNER), W.ReceiptList, { kind: 'statement', month: month() }, "the Owner reads this month's statement");
      const statement = statements.receipts.find((r) => r.kind === 'statement' && r.month === month());
      expect.equal(summary.month, month(), 'the summary is for this month');
      expect.equal(summary.account?.left, { amount: units(owner.balance.amountMicros), currency: 'USD' }, "Harbor's balance in dollars, as the Owner sees it");
      expect.equal(summary.account?.spentThisMonth, { amount: units(statement?.amount.amountMicros ?? Number.NaN), currency: 'USD' }, "this month's spend is the month's statement");
      const live = await liveSubAccounts(h, expect);
      expect.equal(summary.subAccounts.map((l) => [l.id, l.name]), live.map((l) => [l.id, l.name]), 'a line for each live Sub-account of Harbor, by name');
      const cedar = lineOf(summary, s.sub('Cedar'));
      expect.equal(
        { paidBy: cedar?.paidBy, slice: cedar?.slice, wallet: cedar?.wallet },
        { paidBy: 'account', slice: { amount: units(sliceOf(owner, s.sub('Cedar')).available), currency: 'USD' }, wallet: undefined },
        "Cedar is paid by Harbor, from its slice, as the Owner's Wallet shows it",
      );
      const spent = (cedar?.spentThisMonth?.amount ?? Number.NaN) - (lineOf(before, s.sub('Cedar'))?.spentThisMonth?.amount ?? Number.NaN);
      expect.equal(Math.round(spent * 100) / 100, 0.05, "Cedar's spend this month grew by its five texts at 0.01 each");
      expect.equal(cedar?.spentThisMonth?.currency, 'USD', "Cedar's spend is in dollars");
      const birch = lineOf(summary, s.sub('Birch'));
      expect.equal({ paidBy: birch?.paidBy, wallet: birch?.wallet, slice: birch?.slice }, { paidBy: 'sub-account', wallet: { amount: 3, currency: 'EUR' }, slice: undefined }, 'Birch pays from its own Sub-account Wallet, 3.00 EUR');
    } finally {
      await s.close();
    }
  },
  'wallet.balance.view.ac7': async ({ h, expect }) => {
    const s = await standIn(h);
    const owner = accountScope(h, OWNER);
    const cedar = h.world.subAccount('Cedar');
    try {
      await harborPaysCedar(h, expect, s);
      const assistant = h.assistant(OWNER, { subAccount: null }).driver('mcp');
      await done(expect, owner, A.ClientsDelete, { id: cedar.id, confirmName: cedar.name }, 'the Owner moves Cedar to the trash');
      const all = await summaryOf(expect, assistant, {}, 'the assistant reads the Wallet with Cedar in the trash');
      expect.ok(lineOf(all, cedar.id) === undefined, `Cedar has no line while it is in the trash (${all.subAccounts.map((l) => l.name).join(', ')})`);
      expect.ok(lineOf(all, s.sub('Birch')) !== undefined && lineOf(all, s.sub('Acme')) !== undefined, 'the live Sub-accounts still have theirs');
      const named = await summaryOf(expect, assistant, { subAccountId: s.sub('Birch') }, 'the assistant reads the Wallet naming Birch');
      expect.equal(named.subAccounts.map((l) => l.name), [h.world.subAccount('Birch').name], "naming Birch answers Birch's line alone");
      expect.equal(named.subAccounts[0]?.wallet, { amount: 3, currency: 'EUR' }, 'with its own Wallet');
    } finally {
      await call(owner, A.ClientsRestore, { id: cedar.id });
      await s.close();
    }
  },
  'wallet.balance.view.ac8': async ({ h, expect }) => {
    const s = await standIn(h);
    const owner = accountScope(h, OWNER);
    const cedarId = s.sub('Cedar');
    const listed = await done(expect, owner, A.ClientsList, { limit: 200 }, "the Owner listing Harbor's Sub-accounts");
    const wasPaused = listed.clients.find((c) => c.id === cedarId)?.pausedAt != null;
    if (wasPaused) await done(expect, owner, A.ClientsResume, { id: cedarId }, 'the Owner resumes Cedar');
    try {
      await harborPaysCedar(h, expect, s);
      await text(s, 'Cedar', { estimate: 2, billed: 2 });
      const harbor = await accountWallet(h, expect, OWNER);
      const slice = sliceOf(harbor, s.sub('Cedar')).available;
      const cedarOnly = (summary: Summary, who: string) => {
        expect.ok(summary.account === undefined, `${who}: no part of Harbor's own Wallet`);
        expect.equal(summary.subAccounts, [{ id: s.sub('Cedar'), name: h.world.subAccount('Cedar').name, paidBy: 'account' }], `${who}: Cedar's own line only, paid by the Account, with no slice or spend at our prices`);
        const shown = JSON.stringify(summary);
        for (const figure of [String(units(harbor.balance.amountMicros)), String(units(slice)), String(harbor.balance.amountMicros), String(slice)]) {
          expect.ok(!shown.includes(figure), `${who}: Harbor's balance and Cedar's slice appear nowhere (${figure} in ${shown})`);
        }
      };
      for (const d of h.as(CEDAR_ADMIN, { subAccount: 'Cedar' }).drivers) {
        const view = await readWallet(expect, d, {}, `over ${d.surface}: Cedar's Admin opens the Wallet`);
        expect.equal(view.account, null, `over ${d.surface}: no Account Wallet`);
        if (d.surface === 'mcp') expect.ok(view.summary !== undefined, "over mcp: Cedar's Admin is answered a summary");
        if (view.summary) cedarOnly(view.summary, `Cedar's Admin over ${d.surface}`);
      }
      const assistant = h.assistant(OWNER, { subAccount: 'Cedar' }).driver('mcp');
      cedarOnly(await summaryOf(expect, assistant, {}, 'an assistant working in Cedar reads the Wallet'), 'the assistant in Cedar');
      for (const d of h.as(BIRCH_ADMIN, { subAccount: 'Birch' }).drivers) {
        const summary = (await readWallet(expect, d, {}, `over ${d.surface}: Birch's Admin opens the Wallet`)).summary;
        if (d.surface === 'mcp') expect.ok(summary !== undefined, "over mcp: Birch's Admin is answered a summary");
        if (!summary) continue;
        expect.ok(summary.account === undefined, `over ${d.surface}: Birch's Admin sees no part of Harbor's Wallet`);
        expect.equal(summary.subAccounts.map((l) => [l.id, l.paidBy, l.wallet, l.slice]), [[s.sub('Birch'), 'sub-account', { amount: 3, currency: 'EUR' }, undefined]], `over ${d.surface}: Birch's own line, its own Wallet in EUR`);
      }
    } finally {
      if (wasPaused) await call(owner, A.ClientsPause, { id: cedarId });
      await s.close();
    }
  },
  'wallet.balance.view.ac9': async ({ h, expect }) => {
    const { wire } = await granted(h, expect, OWNER, { access: 'full' }, null);
    const first = async (query: string): Promise<string[]> => {
      const out = await wire.tool('actions_search', { query, limit: 5 });
      expect.ok(out.ok, `searching actions for '${query}' (${said(out)})`);
      const actions = Array.isArray(out.structured['actions']) ? out.structured['actions'].filter(isRecord) : [];
      return actions.map((a) => String(a['name']));
    };
    for (const query of ['how much is left', 'who pays', 'wallet balance and what this month has cost']) {
      const names = await first(query);
      expect.equal(names[0], 'wallet_get', `'${query}' finds wallet_get first (${names.join(', ')})`);
    }
    for (const query of ['what tasks are due this week', 'who owns this contact', 'how many contacts did we add this month']) {
      const names = await first(query);
      expect.ok(names[0] !== 'wallet_get', `'${query}' does not put wallet_get first (${names.join(', ')})`);
    }
  },
  'wallet.balance.view.ac10': async ({ h, expect }) => {
    const s = await standIn(h);
    const owner = accountScope(h, OWNER);
    const cedar = h.world.subAccount('Cedar');
    const assistant = h.assistant(OWNER, { subAccount: null }).driver('mcp');
    const slices = async (d: Parameters<typeof done>[1], what: string) => (await readWallet(expect, d, {}, what)).account?.slices.map((x) => x.subAccountId) ?? [];
    try {
      await s.set(code.wallet(s.accountId), 50_000_000n);
      await s.set(code.slice(s.accountId, cedar.id), 0n);
      await done(expect, owner, A.ClientsDelete, { id: cedar.id, confirmName: cedar.name }, 'the Owner moves Cedar to the trash');
      expect.ok(!(await slices(assistant, 'the assistant reads the Wallet with Cedar in the trash, its slice empty')).includes(cedar.id), "over MCP, Cedar's empty slice is left out while Cedar is in the trash");
      expect.ok((await slices(owner, 'the Owner reads the Wallet on REST')).includes(cedar.id), 'on REST the Owner still sees every slice, Cedar among them');
      await s.set(code.slice(s.accountId, cedar.id), 250_000n);
      expect.ok((await slices(assistant, "the assistant reads the Wallet with 0.25 left in Cedar's slice")).includes(cedar.id), "over MCP, Cedar's slice with money left in it shows though Cedar is in the trash");
    } finally {
      await call(owner, A.ClientsRestore, { id: cedar.id });
      await s.close();
    }
  },
} satisfies Bindings;
