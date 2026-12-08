// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { one } from '@mados/record-core';
import type { ClientBase } from 'pg';
import { currentSubscription, subscribersPlan, type PlanRow, type SubscriptionRow } from './plan-store.ts';

export interface OwnLimits {
  users: number | null;
  contacts: number | null;
}

export const NO_LIMITS: OwnLimits = { users: null, contacts: null };

export function limitsOf(stored: Partial<OwnLimits> | null | undefined): OwnLimits {
  return { users: stored?.users ?? null, contacts: stored?.contacts ?? null };
}

export interface LimitParts {
  own: number | null;
  plan: number | null;
  inForce: number | null;
}

export interface ClientLimits {
  users: LimitParts;
  contacts: LimitParts;
}

export async function appliedPlan(db: ClientBase, subAccountId: string): Promise<{ sub: SubscriptionRow; plan: PlanRow } | null> {
  const sub = await currentSubscription(db, subAccountId);
  if (!sub || sub.status === 'awaiting-payment' || sub.status === 'ended') return null;
  return { sub, plan: await subscribersPlan(db, sub.clientPlanId) };
}

export function planLimits(applied: { sub: SubscriptionRow; plan: PlanRow } | null): OwnLimits {
  if (applied === null) return NO_LIMITS;
  return { users: applied.plan.perSeat ? null : applied.sub.seats, contacts: applied.plan.contactsLimit };
}

export function limitsInForce(own: OwnLimits, plan: OwnLimits): ClientLimits {
  return {
    users: { own: own.users, plan: plan.users, inForce: own.users ?? plan.users },
    contacts: { own: own.contacts, plan: plan.contacts, inForce: own.contacts ?? plan.contacts },
  };
}

export async function clientLimits(db: ClientBase, client: { id: string; limits: OwnLimits }): Promise<ClientLimits> {
  return limitsInForce(client.limits, planLimits(await appliedPlan(db, client.id)));
}

export async function seatUse(db: ClientBase, subAccountId: string): Promise<{ users: number; waiting: number }> {
  const row = await one<{ users: number; waiting: number }>(db, 'SELECT users, waiting FROM account_plan_seats(tenancy.account_id(), $1)', [subAccountId]);
  return { users: row?.users ?? 0, waiting: row?.waiting ?? 0 };
}

export async function contactsOf(db: ClientBase, subAccountId: string): Promise<number> {
  const row = await one<{ n: number | null }>(db, "SELECT sum(live)::int AS n FROM record_counts WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND kind = 'contact'", [
    subAccountId,
  ]);
  return row?.n ?? 0;
}

const count = (n: number, word: string) => `${n.toLocaleString('en')} ${word}${n === 1 ? '' : 's'}`;

export function ownUsersMessage(account: string, client: string, limit: number): string {
  return `${account} set a limit of ${count(limit, 'User')} for ${client}, and ${limit === 1 ? 'it is' : `all ${limit} are`} taken by its Users and the invitations still waiting. Remove a User or cancel an invitation, or ask ${account} to raise the limit.`;
}

export function ownContactsMessage(account: string, client: string, limit: number): string {
  return `${account} set a limit of ${count(limit, 'Contact')} for ${client}, and the limit is reached. Delete Contacts, or ask ${account} to raise the limit.`;
}
