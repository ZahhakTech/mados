// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { lastAction } from '../_support/account.ts';
import { ACME_ADMIN, OWNER, accountScope, attentionMentions, usd } from '../_support/money.ts';
import { R, ada, approvalOf, call, clock, done, forbidden, mentions, passTo, refused } from '../_support/steps.ts';
import { CAP_SEND_TOOLS, acmeCap, capWithRoom, fundHarbor, setAcmeDaily, settledText, textPrice, went } from '../_support/wallet-sends.ts';
import { W } from '../_support/wallet-tools.ts';
import { code, report, standIn, text } from '../_support/wallet.ts';

const acmeId = (h: Harness) => h.world.subAccount('Acme').id;

async function capOf(h: Harness, expect: Expect) {
  return done(expect, accountScope(h, OWNER), W.CapGet, { subAccountId: acmeId(h) }, "Acme's cap");
}

async function setDaily(h: Harness, expect: Expect, dollars: number): Promise<void> {
  if ((await capOf(h, expect)).daily?.amountMicros === dollars * 1_000_000) return;
  await done(expect, accountScope(h, OWNER), W.CapUpdate, { subAccountId: acmeId(h), daily: usd(dollars) }, `Acme's daily cap of ${dollars} USD`);
}

export const uses: BindingFile['uses'] = {
  'wallet.cap.set.ac5': ['approvals.get'],
  'wallet.cap.set.ac7': ['activity-log.undo'],
  'wallet.cap.set.ac1': [...CAP_SEND_TOOLS, 'needs-attention.list'],
  'wallet.cap.set.ac2': CAP_SEND_TOOLS,
  'wallet.cap.set.ac6': CAP_SEND_TOOLS,
  'wallet.cap.set.ac8': CAP_SEND_TOOLS,
};

function capped(expect: Expect, m: { status: string; statusDetail: string | null }, what: string): void {
  expect.equal(m.status, 'blocked', `${what}: the text is refused (${m.statusDetail ?? ''})`);
  mentions(expect, m.statusDetail ?? '', ['cap'], `${what}: with the cap as the reason`);
}

export default {
  'wallet.cap.set.ac1': async ({ h, expect }) => {
    await fundHarbor(h);
    await setAcmeDaily(h, expect, null);
    const a = await ada(h, expect);
    const price = await textPrice(h, expect, a.id);
    try {
      const cap = await capWithRoom(h, expect, price, 2);
      for (const body of ['First within the cap', 'Second within the cap']) {
        const m = await settledText(h, expect, a.id, body);
        expect.ok(went(m), `texts within the cap go: ${m.status} ${m.statusDetail ?? ''}`);
      }
      const at = await acmeCap(h, expect);
      capped(expect, await settledText(h, expect, a.id, 'Past the cap'), `the first text past the cap (spent ${at.spentToday.amountMicros} of ${at.daily?.amountMicros ?? 'no cap'}, a text ${price})`);
      expect.ok((await acmeCap(h, expect)).spentToday.amountMicros <= cap, 'the cap is not passed');
      await attentionMentions(expect, h, OWNER, ['cap'], "Needs attention tells Harbor's admins");
      await attentionMentions(expect, h, ACME_ADMIN, ['cap'], "and Acme's", 'Acme');
    } finally {
      await setAcmeDaily(h, expect, null);
    }
  },
  'wallet.cap.set.ac2': async ({ h, expect }) => {
    await fundHarbor(h);
    await setAcmeDaily(h, expect, null);
    const a = await ada(h, expect);
    const price = await textPrice(h, expect, a.id);
    try {
      const cap = await capWithRoom(h, expect, price, 1);
      const both = await Promise.all([settledText(h, expect, a.id, 'Worker one'), settledText(h, expect, a.id, 'Worker two')]);
      expect.equal(both.filter(went).length, 1, `one goes: ${JSON.stringify(both.map((m) => [m.status, m.statusDetail]))}`);
      const other = both.find((m) => !went(m));
      if (other) capped(expect, other, 'the other');
      expect.ok((await acmeCap(h, expect)).spentToday.amountMicros <= cap, 'the cap is never passed');
    } finally {
      await setAcmeDaily(h, expect, null);
    }
  },
  'wallet.cap.set.ac6': async ({ h, expect }) => {
    await fundHarbor(h);
    await setAcmeDaily(h, expect, null);
    const a = await ada(h, expect);
    const price = await textPrice(h, expect, a.id);
    try {
      await capWithRoom(h, expect, price, 0);
      capped(expect, await settledText(h, expect, a.id, 'After the cap'), 'a text once Acme hit its cap');
      const resetsAt = Date.parse((await acmeCap(h, expect)).resetsAt);
      expect.ok(resetsAt > clock(h), 'the cap resets at the next midnight in Harbor\'s zone');
      await passTo(h, resetsAt + 60_000);
      const next = await settledText(h, expect, a.id, 'After midnight');
      expect.ok(went(next), `Acme's texts go again after midnight: ${next.status} ${next.statusDetail ?? ''}`);
    } finally {
      await setAcmeDaily(h, expect, null);
    }
  },
  'wallet.cap.set.ac3': async ({ h, expect }) => {
    await setDaily(h, expect, 10);
    for (const d of h.as(ACME_ADMIN, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, W.CapUpdate, { subAccountId: acmeId(h), daily: usd(100) }), `over ${d.surface}: Acme's Admin raises it`);
    expect.equal((await capOf(h, expect)).daily, usd(10), 'the cap is unchanged');
  },
  'wallet.cap.set.ac4': async ({ h, expect }) => {
    await setDaily(h, expect, 10);
    const message = refused(expect, await call(accountScope(h, OWNER), W.CapUpdate, { subAccountId: acmeId(h), daily: { amountMicros: -5_000_000, currency: 'USD' } }), 'invalid_input', 'a negative cap', 'daily');
    mentions(expect, message, ['cap'], 'the error names the cap');
    expect.equal((await capOf(h, expect)).daily, usd(10), 'nothing changes');
  },
  'wallet.cap.set.ac5': async ({ h, expect }) => {
    await setDaily(h, expect, 10);
    const assistant = h.assistant(OWNER, { subAccount: null }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, W.CapUpdate, { subAccountId: acmeId(h), daily: usd(50) }), "the assistant raises Acme's cap");
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'the change waits in the Approvals list');
    expect.equal((await capOf(h, expect)).daily, usd(10), 'the old cap holds until someone approves');
  },
  'wallet.cap.set.ac7': async ({ h, expect }) => {
    await setDaily(h, expect, 20);
    await done(expect, accountScope(h, OWNER), W.CapUpdate, { subAccountId: acmeId(h), daily: usd(5) }, "the Owner lowers Acme's daily cap");
    const lowered = await lastAction(h, W.CapUpdate.name);
    const undone = await done(expect, accountScope(h, OWNER), R.ActivityUndo, { entryId: lowered.id }, 'they undo');
    expect.equal((await capOf(h, expect)).daily, usd(20), 'the old cap applies at once');
    const after = await lastAction(h, W.CapUpdate.name);
    const undoEntry = await h.pools.migrator.query<{ undo_of: string | null }>('SELECT undo_of FROM activity_log WHERE id = $1', [undone.entryId]);
    expect.equal(undoEntry.rows[0]?.undo_of, lowered.id, 'the undo is its own entry');
    expect.equal(after.id, lowered.id, 'and the change stays in the Activity log beside it');
  },
  'wallet.cap.set.ac8': async ({ h, expect }) => {
    await fundHarbor(h);
    await setAcmeDaily(h, expect, null);
    const a = await ada(h, expect);
    const price = await textPrice(h, expect, a.id);
    const s = await standIn(h, { book: null });
    try {
      await s.w.reloadPrices();
      const acme = s.sub('Acme');
      await s.set(code.slice(s.accountId, acme), 5_000_000n);
      await setDaily(h, expect, 1);
      const n = Math.floor(1_000_000 / price);
      const DAY = 86_400_000;
      const midnight = Math.floor(clock(h) / DAY) * DAY + DAY;
      const keep = () => s.advance(clock(h) - s.now().getTime());
      await passTo(h, midnight - 60_000);
      keep();
      const hold = await text(s, 'Acme', { estimate: n, settle: false });
      if (hold.reserved.status === 'refused') throw new Error(`the hold before midnight was refused: ${hold.reserved.reason}`);
      await passTo(h, midnight + 60_000);
      keep();
      await s.w.markAttempted(acme, hold.opId);
      expect.equal(await report(s, 'Acme', hold.opId, hold.providerRef, 'sms.out', 0, hold.reserved.reservationId), 'released', 'the hold is released unused just after midnight');
      if (n > 1) {
        const spent = await text(s, 'Acme', { estimate: n - 1, billed: n - 1 });
        if (spent.reserved.status === 'refused') throw new Error(`the day's spending was refused: ${spent.reserved.reason}`);
      }
      const last = await settledText(h, expect, a.id, 'The last text the cap pays for');
      expect.ok(went(last), `a text within the 1 USD goes: ${last.status} ${last.statusDetail ?? ''}`);
      capped(expect, await settledText(h, expect, a.id, 'One past the cap'), 'Acme can spend 1 USD that day and no more: the release gave back to the day before');
    } finally {
      await s.close();
      await setAcmeDaily(h, expect, null);
    }
  },
} satisfies Bindings;
