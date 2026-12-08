// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId, type TenantContext } from '@mados/shared';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { bootRecords, ok, rest, OWNER } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

type Kind = 'user' | 'visitor' | 'provider';
const KINDS: readonly Kind[] = ['user', 'visitor', 'provider'];

const RESERVED: readonly { type: string; names: readonly Kind[] }[] = [
  { type: 'client-plans.signup.paid', names: ['provider'] },
  { type: 'payments.account-sale.paid', names: ['provider'] },
  { type: 'calendars.booking.created', names: ['user', 'visitor'] },
  { type: 'calendars.booking.payment-paid', names: ['visitor', 'provider'] },
  { type: 'payments.receipt.due', names: ['visitor', 'provider'] },
  { type: 'payments.document.due', names: ['visitor'] },
  { type: 'contacts.erased', names: ['user'] },
  { type: 'payments.subscription.created', names: ['user', 'visitor', 'provider'] },
];

const UNRESERVED = 'calendars.reminder.due';
const SUB_TOOL = 'tickets.sla.warn';
const ACCOUNT_TOOL = 'brands.email-domain.daily-check';

class Rollback extends Error {
  readonly value: string;
  constructor(value: string) {
    super('rolled back on purpose');
    this.value = value;
  }
}

async function schedules(tenant: TenantContext, type: string, tool: string | null): Promise<string> {
  const key = `attack-reserved-${newId()}`;
  try {
    await h.db.withTenantClient(tenant, async (c: pg.PoolClient) => {
      await c.query(`SELECT engine.schedule_event($1, $2, NULL, NULL, '{}'::jsonb, '2100-01-01T00:00:00Z', $3)`, [key, type, tool]);
      const { rowCount } = await c.query('SELECT 1 FROM engine.scheduled_event WHERE key = $1 AND type = $2', [key, type]);
      throw new Rollback(rowCount === 1 ? 'scheduled' : 'refused');
    });
    return 'committed';
  } catch (error) {
    if (error instanceof Rollback) return error.value;
    const message = (error as Error).message;
    return message.includes(type) ? 'refused' : `refused for another reason: ${message}`;
  }
}

let cellsOf: (kind: Kind) => [label: string, tenant: TenantContext, tool: string | null][];
beforeAll(async () => {
  const harbor = h.world.account('Harbor').id;
  const acme = h.world.subAccount('Acme').id;
  const owner = await h.tenant(OWNER, 'Acme');
  const ownerAtAccount = await h.tenant(OWNER, null);
  const visitor: TenantContext = { accountId: harbor, subAccountId: acme, principal: { kind: 'visitor', id: `page-${newId().slice(-6)}` }, permissionVersion: 1 };
  const { account } = ok<{ account: { id: string } }>(await rest(h, OWNER, 'Acme').call('payments.accounts.connect', { provider: 'fake' }), "connecting Acme's Payment account");
  const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id::text FROM tenancy.provider_connections WHERE ref = $1 AND revoked_at IS NULL', [account.id]);
  const connection = rows[0]?.id ?? '';
  expect(connection, "the Payment account's provider connection").not.toBe('');
  const provider: TenantContext = { accountId: harbor, subAccountId: acme, principal: { kind: 'provider', id: connection }, permissionVersion: 1 };
  const cells: Record<Kind, [string, TenantContext, string | null][]> = {
    user: [
      ['the Owner in Acme, no tool', owner, null],
      [`the Owner in Acme, ${SUB_TOOL}`, owner, SUB_TOOL],
      [`the Owner at Account scope, ${ACCOUNT_TOOL}`, ownerAtAccount, ACCOUNT_TOOL],
    ],
    visitor: [
      ['a visitor in Acme, no tool', visitor, null],
      [`a visitor in Acme, ${SUB_TOOL}`, visitor, SUB_TOOL],
    ],
    provider: [
      ["Acme's payment provider, no tool", provider, null],
      [`Acme's payment provider, ${SUB_TOOL}`, provider, SUB_TOOL],
    ],
  };
  cellsOf = (kind) => cells[kind];
}, 5 * 60_000);

async function tried(type: string, kinds: readonly Kind[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const kind of kinds) for (const [label, tenant, tool] of cellsOf(kind)) out[label] = await schedules(tenant, type, tool);
  return out;
}

function every(kinds: readonly Kind[], outcome: string): Record<string, string> {
  return Object.fromEntries(kinds.flatMap((kind) => cellsOf(kind).map(([label]) => [label, outcome])));
}

const leftOut = (names: readonly Kind[]) => KINDS.filter((k) => !names.includes(k));
const said = (kinds: readonly Kind[]) => kinds.map((k) => (k === 'user' ? 'a User' : `a ${k}`)).join(' or ');

describe('engine.schedule_event and the reserved event types', () => {
  it('outbox_reserved_events holds the eight rows this file reads, and each names the same of a User, a visitor and a provider as RESERVED says', async () => {
    const { rows } = await h.pools.admin.query<{ event_type: string; principals: string[] }>('SELECT event_type, principals FROM outbox_reserved_events ORDER BY event_type');
    expect(Object.fromEntries(rows.map((r) => [r.event_type, KINDS.filter((k) => r.principals.includes(k))]))).toEqual(
      Object.fromEntries([...RESERVED].sort((a, b) => a.type.localeCompare(b.type)).map((r) => [r.type, [...r.names]])),
    );
  });

  it(`a type no row reserves (${UNRESERVED}) is still scheduled by a User, a visitor and the provider, with no tool and with a due tool each may plan`, async () => {
    expect(await tried(UNRESERVED, KINDS)).toEqual(every(KINDS, 'scheduled'));
  });

  for (const { type, names } of RESERVED) {
    const out = leftOut(names);
    if (out.length > 0) {
      it(`regression: engine.schedule_event keeps ${type}, reserved to ${said(names)} here, from ${said(out)}, with no tool and with a due tool they may plan`, async () => {
        expect(await tried(type, out)).toEqual(every(out, 'refused'));
      });
    }

    it(`${type} is still scheduled by ${said(names)}, whom its row names, with no tool and with a due tool they may plan`, async () => {
      expect(await tried(type, names)).toEqual(every(names, 'scheduled'));
    });
  }
});
