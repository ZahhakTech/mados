// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { OWNER, bootPayments, contact, ok, rest, tokenOf, topUp, usd, visitor } from './attack-payments.ts';

interface Estimate {
  id: string;
  status: string;
  recipients: { contactId: string; url: string | null }[];
  answeredBy: string | null;
  declineReason: string | null;
}

let h: Harness;
beforeAll(async () => {
  h = await bootPayments();
  ok(await topUp(h, usd(10), randomUUID()), 'topping up the Wallet, so estimates go out by email');
});
afterAll(async () => {
  await h?.close();
});

async function sentToTwo(): Promise<{ estimate: Estimate; a: string; b: string; urlOf: (contactId: string) => string }> {
  const a = (await contact(h)).id;
  const b = (await contact(h)).id;
  const draft = ok<Estimate>(
    await rest(h).call('payments.estimates.create', { contactIds: [a, b], lines: [{ description: 'New fence', unitAmount: usd(500), quantity: 1 }], expiresOn: '2099-01-01' }),
    'drafting an estimate for A and B',
  );
  const { estimate } = ok<{ estimate: Estimate }>(await rest(h).call('payments.estimates.send', { id: draft.id, channels: ['email'] }), 'sending it to both');
  const urlOf = (contactId: string): string => {
    const url = estimate.recipients.find((r) => r.contactId === contactId)?.url;
    if (typeof url !== 'string') throw new Error(`the Owner's send answered no page link for ${contactId}: ${JSON.stringify(estimate.recipients)}`);
    return url;
  };
  return { estimate, a, b, urlOf };
}

describe("an estimate's recipient page links", () => {
  it("regression: a recipient answering on their own page is answered only their own line, never another recipient's link, Contact or reason", async () => {
    const { a, b, urlOf } = await sentToTwo();
    const bToken = tokenOf(urlOf(b));
    const reason = `Too dear for us ${randomUUID().slice(0, 8)}`;
    ok(await visitor(h).call('payments.estimates.respond', { token: bToken, decision: 'decline', reason }), 'B declining on their own page with a reason');

    const answer = ok<Estimate>(await visitor(h).call('payments.estimates.respond', { token: tokenOf(urlOf(a)), decision: 'decline' }), 'A declining on their own page');
    const said = JSON.stringify(answer);
    const leaks = [
      ...(said.includes(bToken) ? ["B's page link, which answers the estimate as B"] : []),
      ...(said.includes(b) ? ["B's Contact id"] : []),
      ...(said.includes(reason) ? ["B's decline reason"] : []),
      ...answer.recipients.filter((r) => r.contactId !== a).map((r) => `a recipient line not A's (${r.contactId})`),
    ];
    expect(leaks, `A's answer: ${said}`).toEqual([]);
    expect(answer.recipients.map((r) => r.contactId), "A's own line is there").toEqual([a]);
    expect([answer.status, answer.answeredBy, answer.declineReason], 'declined, by someone other than A').toEqual(['declined', null, null]);
  }, 120_000);

  it('regression: staff who may view Payments but not send list no recipient page links, and staff who may send list them', async () => {
    const { estimate, a, b, urlOf } = await sentToTwo();
    const owner = await h.tenant(OWNER, null);
    const kim = h.world.user('Kim').id;
    const tag = randomUUID().slice(0, 6);
    const viewer = await h.roles.create(owner, { name: `Estimates viewer ${tag}`, rights: { payments: ['view'], contacts: ['view'] } });
    const sender = await h.roles.create(owner, { name: `Estimates sender ${tag}`, rights: { payments: ['view', 'send'], contacts: ['view'] } });
    const listed = async (): Promise<Estimate> => {
      const { estimates } = ok<{ estimates: Estimate[] }>(await rest(h, 'Kim').call('payments.estimates.list', { contactId: a }), 'Kim listing estimates for A');
      const found = estimates.find((e) => e.id === estimate.id);
      if (!found) throw new Error(`Kim's list holds no ${estimate.id}: ${JSON.stringify(estimates.map((e) => e.id))}`);
      return found;
    };
    try {
      await h.roles.assign(owner, kim, { roleId: viewer.id ?? '' });
      const seen = await listed();
      expect(seen.recipients.map((r) => r.contactId).sort(), 'both recipients are listed').toEqual([a, b].sort());
      expect(seen.recipients.map((r) => r.url), 'with no page link, for view alone').toEqual([null, null]);

      await h.roles.assign(owner, kim, { roleId: sender.id ?? '' });
      const sent = await listed();
      expect(
        sent.recipients.map((r) => [r.contactId, r.url]),
        'each with their page link, for send',
      ).toEqual(sent.recipients.map((r) => [r.contactId, urlOf(r.contactId)]));
    } finally {
      await h.roles.assign(await h.tenant(OWNER, null), kim, { builtIn: 'user' });
    }
  }, 120_000);

  it("regression: an estimate's Activity log lines, as staff read them and as stored, and its row as staff who may only view read it, hold no recipient page token", async () => {
    const { estimate, a, b, urlOf } = await sentToTwo();
    const tokens = [a, b].map((id) => tokenOf(urlOf(id)));
    const holding = (what: string, value: unknown): string[] => {
      const said = JSON.stringify(value);
      return tokens.flatMap((t, i) => (said.includes(t) ? [`${what} holds ${i === 0 ? "A's" : "B's"} page token`] : []));
    };

    const { entries } = ok<{ entries: unknown[] }>(await rest(h).call('activity-log.list', { recordId: estimate.id }), "the Owner reading the estimate's history");
    expect(entries.length, 'its history holds the draft and the send').toBeGreaterThanOrEqual(2);
    const { rows: lines } = await h.pools.admin.query<{ before: unknown; after: unknown }>('SELECT before, after FROM activity_log_lines WHERE record_id = $1', [estimate.id]);
    expect(lines.length, 'its lines as stored').toBeGreaterThanOrEqual(2);

    const owner = await h.tenant(OWNER, null);
    const kim = h.world.user('Kim').id;
    const viewer = await h.roles.create(owner, { name: `Estimates viewer ${randomUUID().slice(0, 6)}`, rights: { payments: ['view'], contacts: ['view'] } });
    let seen: unknown;
    try {
      await h.roles.assign(owner, kim, { roleId: viewer.id ?? '' });
      const { estimates } = ok<{ estimates: Estimate[] }>(await rest(h, 'Kim').call('payments.estimates.list', { contactId: a }), 'Kim listing estimates for A');
      seen = estimates.find((e) => e.id === estimate.id);
      expect(seen, "Kim's list holds the estimate").toBeDefined();
    } finally {
      await h.roles.assign(await h.tenant(OWNER, null), kim, { builtIn: 'user' });
    }

    expect([
      ...holding("activity-log.list's answer to the Owner", entries),
      ...lines.flatMap((l, i) => holding(`stored Activity log line ${i + 1}`, [l.before, l.after])),
      ...holding('the estimate as Kim, with view in Payments alone, lists it', seen),
    ]).toEqual([]);
  }, 120_000);
});
