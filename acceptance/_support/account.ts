// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as A from '../contracts/account.ts';
import * as B from '../contracts/brands.ts';
import * as P from '../contracts/payments.ts';
import type { In, z } from '../contracts/shared.ts';
import { HARBOR_DIGITAL, JUNIPER_OWNER, OWNER, accountScope, deliver, usd } from './money.ts';
import { castAccount, reconnect } from './channels.ts';
import { fake } from './fakes.ts';
import { done, poll } from './steps.ts';

export { A, B, P };

export const subId = (h: Harness, name: string): string => h.world.subAccount(name).id;
export const accountId = (h: Harness, name: string): string => h.world.account(name).id;
export const brandId = (h: Harness, name = HARBOR_DIGITAL): string => h.world.brand(name).id;

export const owner = (h: Harness): Driver => accountScope(h, OWNER);
export const juniperOwner = (h: Harness): Driver => accountScope(h, JUNIPER_OWNER);
export const kestrelOwner = (h: Harness): Driver => accountScope(h, 'Owner of Kestrel');

export const SALE_TOOLS = ['payments.accounts.connect', 'payments.events.receive', 'brands.payment-account.set', 'client-plans.create', 'client-plans.assign', 'client-plans.seats.get'] as const;

const payAccounts = new WeakMap<Harness, string[]>();

export async function connectAccountPayments(
  h: Harness,
  expect: Expect,
  options: { who?: string; ready?: boolean; lossesCarriedBy?: 'provider' | 'platform' } = {},
): Promise<z.output<typeof P.PaymentAccount>> {
  const d = accountScope(h, options.who ?? OWNER);
  const { account } = await done(expect, d, P.AccountsConnect, { provider: P.FAKE_PROVIDER }, 'connecting a fake Payment account for the Account');
  if (options.ready !== false) await reportAccount(h, expect, account.id, { ready: true, lossesCarriedBy: options.lossesCarriedBy ?? 'provider' });
  return account;
}

export async function reportAccount(h: Harness, expect: Expect, paymentAccountId: string, data: { ready: boolean; lossesCarriedBy: 'provider' | 'platform'; requirements?: string[] }): Promise<void> {
  const outcome = await deliver(h, paymentAccountId, { type: 'account.updated', data: { requirements: [], ...data } });
  expect.ok(outcome.ok, `the provider reports Payment account ${paymentAccountId}: ${JSON.stringify(outcome)}`);
}

export async function harborPay(h: Harness, expect: Expect): Promise<string> {
  const known = payAccounts.get(h);
  if (known?.[0]) return known[0];
  const account = await connectAccountPayments(h, expect);
  await done(expect, owner(h), B.PaymentAccountSet, { brandId: brandId(h), paymentAccountId: account.id }, "'Harbor Digital' sells through it");
  payAccounts.set(h, [account.id]);
  return account.id;
}

const plans = new WeakMap<Harness, Map<string, z.output<typeof A.ClientPlan>>>();

export async function plan(
  h: Harness,
  expect: Expect,
  name: string,
  spec: Partial<Omit<In<typeof A.PlanCreate>, 'name'>> = {},
): Promise<z.output<typeof A.ClientPlan>> {
  let byName = plans.get(h);
  if (!byName) plans.set(h, (byName = new Map()));
  const found = byName.get(name);
  if (found) return found;
  await harborPay(h, expect);
  const made = await done(expect, owner(h), A.PlanCreate, { brandId: brandId(h), name, price: usd(99), interval: 'month', ...spec }, `creating the Client plan ${name}`);
  byName.set(name, made);
  return made;
}

export const pro = (h: Harness, expect: Expect) => plan(h, expect, 'Pro', { seats: 3, modules: ['contacts', 'conversations', 'opportunities', 'calendars', 'projects'] });

export async function paySubscription(h: Harness, expect: Expect, subscription: z.output<typeof A.Subscription>): Promise<string> {
  const paymentId = `pay_${randomUUID()}`;
  const outcome = await deliver(h, subscription.paymentAccountId, {
    type: 'payment.succeeded',
    data: { paymentId, amountMicros: subscription.price.amountMicros, currency: subscription.price.currency, subscriptionId: subscription.id },
  });
  expect.ok(outcome.ok, `the provider reports the subscription paid: ${JSON.stringify(outcome)}`);
  return paymentId;
}

export async function subscribe(h: Harness, expect: Expect, subName: string, planId: string): Promise<{ subscription: z.output<typeof A.Subscription>; paymentId: string }> {
  const seats = await done(expect, owner(h), A.SeatsGet, { subAccountId: subId(h, subName) }, `${subName}'s plan`);
  if (seats.subscription && seats.clientPlanId === planId && seats.subscription.status !== 'ended') return { subscription: seats.subscription, paymentId: '' };
  if (seats.subscription && seats.subscription.status !== 'ended' && seats.clientPlanId !== planId) {
    const { subscription } = await done(expect, owner(h), A.PlanChange, { subAccountId: subId(h, subName), clientPlanId: planId }, `moving ${subName} to the plan`);
    return { subscription, paymentId: '' };
  }
  const { subscription } = await done(expect, owner(h), A.PlanAssign, { subAccountId: subId(h, subName), clientPlanId: planId }, `putting ${subName} on the plan`);
  const paymentId = await paySubscription(h, expect, subscription);
  const now = await subscriptionOf(h, expect, subName);
  expect.ok(now && now.clientPlanId === planId, `${subName} is on the plan once paid`);
  return { subscription: now as z.output<typeof A.Subscription>, paymentId };
}

export async function subscriptionOf(h: Harness, expect: Expect, subName: string, d: Driver = owner(h)): Promise<z.output<typeof A.Subscription> | null> {
  return (await done(expect, d, A.SeatsGet, { subAccountId: subId(h, subName) }, `reading ${subName}'s subscription`)).subscription;
}

export async function unsubscribe(h: Harness, expect: Expect, subName: string): Promise<void> {
  const s = await subscriptionOf(h, expect, subName);
  if (s && s.status !== 'ended' && s.status !== 'cancelling') await done(expect, owner(h), A.PlanCancel, { subAccountId: subId(h, subName) }, `cancelling ${subName}'s plan`);
}

export async function client(h: Harness, expect: Expect, id: string, d: Driver = owner(h)): Promise<z.output<typeof A.Client> | null> {
  for (const trash of [false, true]) {
    let cursor: string | undefined;
    for (;;) {
      const page = await done(expect, d, A.ClientsList, { limit: 200, ...(trash ? { trash } : {}), ...(cursor ? { cursor } : {}) }, 'listing clients');
      const found = page.clients.find((c) => c.id === id);
      if (found) return found;
      if (!page.cursor) break;
      cursor = page.cursor;
    }
  }
  return null;
}

export async function listed(expect: Expect, d: Driver, input: In<typeof A.ClientsList> = {}): Promise<{ names: string[]; count: number }> {
  const page = await done(expect, d, A.ClientsList, { limit: 200, ...input }, 'listing clients');
  return { names: page.clients.map((c) => c.name).sort(), count: page.count };
}

export async function revive(h: Harness, expect: Expect, id: string): Promise<void> {
  let c = await client(h, expect, id);
  if (c?.deletedAt) c = await done(expect, owner(h), A.ClientsRestore, { id }, 'restoring it');
  if (c?.pausedAt) await done(expect, owner(h), A.ClientsResume, { id }, 'resuming it');
}

export interface ActionEntry {
  id: string;
  accountId: string;
  action: string;
  principalKind: string;
  principalId: string;
  onBehalfOf: string | null;
  undoOf: string | null;
  lines: { recordId: string; before: unknown; after: unknown }[];
}

export async function actionEntries(h: Harness, action: string, account?: string): Promise<ActionEntry[]> {
  const { rows } = await h.pools.migrator.query<ActionEntry>(
    `SELECT e.id, e.account_id AS "accountId", e.action, e.principal_kind AS "principalKind", e.principal_id AS "principalId",
            e.on_behalf_of AS "onBehalfOf", e.undo_of AS "undoOf",
            (SELECT json_agg(json_build_object('recordId', l.record_id, 'before', l.before, 'after', l.after) ORDER BY l.line)
               FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id) AS lines
       FROM activity_log e
      WHERE e.action = $1 AND ($2::uuid IS NULL OR e.account_id = $2::uuid)
      ORDER BY e.at, e.id`,
    [action, account ? accountId(h, account) : null],
  );
  return rows.map((row) => ({ ...row, lines: row.lines ?? [] }));
}

export async function lastAction(h: Harness, action: string, account = 'Harbor'): Promise<ActionEntry> {
  const last = (await actionEntries(h, action, account)).at(-1);
  if (!last) throw new Error(`no Activity log entry for ${action} in ${account}`);
  return last;
}

export async function handOver(h: Harness, expect: Expect, subName: string, from: string, to: string): Promise<z.output<typeof A.Handover>> {
  const ownerOf = (name: string): string => (name === 'Harbor' ? OWNER : name === 'Kestrel' ? 'Owner of Kestrel' : JUNIPER_OWNER);
  const fromOwner = accountScope(h, ownerOf(from));
  const toOwner = accountScope(h, ownerOf(to));
  const offer = await done(expect, fromOwner, A.HandoverStart, { subAccountId: subId(h, subName), toAccountId: accountId(h, to) }, `${from} offers ${subName} to ${to}`);
  await withRoom(h, to, () => done(expect, toOwner, A.HandoverAccept, { id: offer.id }, `${to} accepts ${subName}`));
  return poll(async () => {
    const now = await done(expect, toOwner, A.HandoverGet, { id: offer.id }, 'reading the handover');
    return now.status === 'accepted' ? now : null;
  }, 'the handover to finish');
}

export async function withRoom<T>(h: Harness, name: string, fn: () => Promise<T>): Promise<T> {
  const id = accountId(h, name);
  const { rows } = await h.pools.migrator.query<{ kind: string }>('SELECT kind FROM accounts WHERE id = $1', [id]);
  const kind = rows[0]?.kind;
  if (kind === undefined || kind === 'agency') return fn();
  await h.pools.migrator.query("UPDATE accounts SET kind = 'agency' WHERE id = $1", [id]);
  try {
    return await fn();
  } finally {
    await h.pools.migrator.query('UPDATE accounts SET kind = $2 WHERE id = $1', [id, kind]);
  }
}

export async function twoAttentionItems<T>(h: Harness, expect: Expect, fn: () => Promise<T>): Promise<T> {
  const names = [['Acme WhatsApp', 'whatsapp'], ['Acme Telegram bot', 'telegram']] as const;
  for (const [name] of names) await castAccount(h, expect, name);
  try {
    for (const [name, key] of names) await fake(h, key).revoke(name, 'The business removed the app');
    return await fn();
  } finally {
    for (const [name] of names) await reconnect(h, expect, name);
  }
}
