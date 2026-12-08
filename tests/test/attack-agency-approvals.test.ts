// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const check = <T>(name: string) => attackCheck<T>('agency-approvals.ts', name, { h, expect: acceptanceExpect });

type Seen = { listed: boolean; inputShown: boolean | null; get: string; attention: boolean; reject: string | null };
type Reach = { list: string; acme: Seen; topUp: Seen; price: Seen };

describe('the agency Approvals page', () => {
  it("an agent's Wallet top-up past its Grant's cap shows in the agency view's Needs attention, the top bar's popover; Review the request opens /agency/approvals, where Reject refuses it: the agent's call with it is refused and nothing is charged", async () => {
    const out = await check<{
      asked: { status: string; place: string | null };
      item: { label: string; url: string | null } | null;
      topBarShowsIt: boolean;
      opened: string;
      pageListsIt: boolean;
      after: { status: string; decidedByOwner: boolean };
      stillInNeedsAttention: boolean;
      retried: string;
      charges: number;
    }>("an Account-level top-up request rejected from the top bar's Needs attention");
    expect(out.asked).toEqual({ status: 'waiting', place: null });
    expect(out.item).toEqual({ label: 'Review the request', url: '/agency/approvals' });
    expect({ topBarShowsIt: out.topBarShowsIt, opened: out.opened, pageListsIt: out.pageListsIt }).toEqual({ topBarShowsIt: true, opened: '/agency/approvals', pageListsIt: true });
    expect(out.after).toEqual({ status: 'rejected', decidedByOwner: true });
    expect(out.stillInNeedsAttention).toBe(false);
    expect(out.retried).not.toBe('ok');
    expect(out.charges).toBe(0);
  }, 300_000);

  it("a request an agent asked in a Sub-account is listed on the agency's page and approved there, and the agent's call with it then goes through", async () => {
    const out = await check<{ pageListsIt: boolean; after: { status: string; inAcme: boolean }; published: string }>('a Sub-account request approved on the agency page');
    expect(out).toEqual({ pageListsIt: true, after: { status: 'approved', inAcme: true }, published: 'ok' });
  }, 300_000);
});

describe('who sees and decides which request', () => {
  let out: { birchAdmin: Reach; leeNoEdit: Reach; lee: Reach; status: Record<string, string> };
  const measured = async () => (out ??= await check<typeof out>('who sees and decides which request'));

  it("a Sub-account's Admin neither sees nor decides another Sub-account's request or the Account's own", async () => {
    const { birchAdmin } = await measured();
    for (const name of ['acme', 'topUp', 'price'] as const) {
      expect({ listed: birchAdmin[name].listed, attention: birchAdmin[name].attention }, name).toEqual({ listed: false, attention: false });
      expect(birchAdmin[name].get, name).toBe('not_found');
      expect(birchAdmin[name].reject, name).toBe('not_found');
    }
  });

  it('a staff User reaching chosen Sub-accounts neither sees nor decides a request of a Sub-account outside their reach', async () => {
    const { lee, leeNoEdit } = await measured();
    for (const seen of [lee.acme, leeNoEdit.acme]) {
      expect({ listed: seen.listed, attention: seen.attention, get: seen.get, reject: seen.reject }).toEqual({ listed: false, attention: false, get: 'not_found', reject: 'not_found' });
    }
  });

  it("a staff User whose Role lacks the right an Account-level request needs cannot decide it, and Needs attention does not offer it", async () => {
    const { lee, leeNoEdit } = await measured();
    expect({ attention: lee.topUp.attention, reject: lee.topUp.reject }).toEqual({ attention: false, reject: 'forbidden' });
    expect({ attention: leeNoEdit.price.attention, reject: leeNoEdit.price.reject }).toEqual({ attention: false, reject: 'forbidden' });
  });

  it("a staff User does not see in the Approvals list an Account-level request whose right their Role lacks, or one about a Sub-account outside their reach", async () => {
    const { lee, leeNoEdit } = await measured();
    expect({ topUp: lee.topUp.listed, priceWithoutEdit: leeNoEdit.price.listed, priceOutsideReach: lee.price.listed }, JSON.stringify({ lee, leeNoEdit })).toEqual({ topUp: false, priceWithoutEdit: false, priceOutsideReach: false });
  });

  it("a staff User cannot reject an Account-level request about a Sub-account outside their reach (a special price for Acme, which Lee does not reach), and Needs attention does not offer it to them", async () => {
    const { lee, status } = await measured();
    expect(lee.price.attention, JSON.stringify(lee.price)).toBe(false);
    expect(['forbidden', 'not_found'], `Lee's reject answered ${lee.price.reject}; the request is ${status['price']}`).toContain(lee.price.reject);
    expect(status['price']).toBe('waiting');
  });

  let approving: { direct: string; approved: string; sent: string; override: number | null } | undefined;
  const approvedByLee = async () => (approving ??= await check<NonNullable<typeof approving>>('a staff User approves an Account-level request about a Sub-account outside their reach'));

  it("the control: a staff User who does not reach a Sub-account cannot give it a special price themselves", async () => {
    const out = await approvedByLee();
    expect(['forbidden', 'not_found'], JSON.stringify(out)).toContain(out.direct);
  });

  it("a staff User cannot approve an Account-level request about a Sub-account outside their reach, so the agent's call with it changes nothing there", async () => {
    const out = await approvedByLee();
    expect(['forbidden', 'not_found'], JSON.stringify(out)).toContain(out.approved);
    expect(out.sent, JSON.stringify(out)).not.toBe('ok');
    expect(out.override, JSON.stringify(out)).toBeNull();
  });
});
