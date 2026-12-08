// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ToolFactory } from '../../tests/src/boot.ts';
import { defineTool } from '../../packages/platform/tools/src/define-tool.ts';
import { ToolError } from '../../packages/platform/tools/src/errors.ts';
import { W } from '../_support/wallet-tools.ts';
import type { Out } from '../contracts/shared.ts';

type Tool = ReturnType<ToolFactory>[number];
type View = Out<typeof W.WalletGet>;
type Row = { kind: 'account' | 'slice' | 'sub_wallet'; sub_account_id: string | null; ledger: string; available: string; reserved: string; paused: boolean };

const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A proof fake.' } as const;

export function fakeWallet(flaw: 'none' | 'no-reserved' = 'none'): ToolFactory {
  return ({ pools }) => {
    const money = (amount: string | number, currency = 'USD') => ({ amountMicros: Number(amount), currency });
    const get = defineTool({
      name: W.WalletGet.name,
      title: 'Read the Wallet (proof fake)',
      description: 'Reads Wallet balance rows.',
      input: W.WalletGet.input,
      output: W.WalletGet.output,
      scope: 'either',
      tables: [],
      actionClass: 'read',
      undo: { none: 'Reads change nothing.' },
      caps: {},
      spends: false,
      permission: { module: 'billing', action: 'manage-settings' },
      principals: ['user', 'connected-assistant'],
      sensitive: false,
      consent: false,
      exposure: 'all',
      copy: NOT_COPIED,
      examples: [{}],
      handler: async (input, context) => {
        const { accountId, subAccountId } = context.tenant;
        const { rows } = await pools.migrator.query<Row>(
          `select kind, sub_account_id, ledger, available::text, reserved::text, paused from wallet.balance_row where account_id = $1`,
          [accountId],
        );
        const subWallet = (id: string) => {
          const row = rows.find((r) => r.kind === 'sub_wallet' && r.sub_account_id === id);
          if (!row) return null;
          const currency = row.ledger.slice(accountId.length + 1);
          return { subAccountId: id, available: money(row.available, currency), reserved: money(row.reserved, currency), paused: row.paused };
        };
        if (subAccountId !== null) return { account: null, subAccountWallet: subWallet(subAccountId) } satisfies View;
        let asked: View['subAccountWallet'] = null;
        if (input.subAccountId !== undefined) {
          const { rows: subs } = await pools.migrator.query<{ name: string }>('select name from sub_accounts where account_id = $1 and id = $2', [accountId, input.subAccountId]);
          const name = subs[0]?.name;
          if (!name) throw new ToolError({ code: 'not_found', message: 'Not found.' });
          asked = subWallet(input.subAccountId);
          if (!asked) {
            const message = `${name} has no Sub-account Wallet: this Account does not rebill it.`;
            throw new ToolError({ code: 'invalid_input', message, fields: [{ path: 'subAccountId', message }] });
          }
        }
        const account = rows.find((r) => r.kind === 'account');
        const slices = rows.filter((r) => r.kind === 'slice');
        const reserved = slices.reduce((n, r) => n + Number(r.reserved), 0);
        const rowAmount = Number(account?.available ?? 0);
        const balance = rowAmount + slices.reduce((n, r) => n + Number(r.available), 0) + (flaw === 'no-reserved' ? 0 : reserved);
        const tomorrow = new Date();
        tomorrow.setUTCHours(24, 0, 0, 0);
        return {
          account: {
            balance: money(balance),
            row: money(rowAmount),
            reserved: money(reserved),
            slices: slices.map((r) => ({ subAccountId: r.sub_account_id ?? '', available: money(r.available), reserved: money(r.reserved) })),
            paused: account?.paused ?? false,
            promotional: { unspent: money(0), writtenOff: false },
            topUpLimit: { daily: money(1_000_000_000), usedToday: money(0), resetsAt: tomorrow.toISOString() },
            autoRecharge: null,
          },
          subAccountWallet: asked,
        } satisfies View;
      },
    });
    const linesOf = async (opId: string, reservationId = '') => {
      const { rows } = await pools.migrator.query<{ kind: string; usd: boolean; t: string }>(
        `select kind, ledger = 'USD' as usd, sum(amount)::text as t from wallet.line
          where op_id = $1 or op_id like $1 || ':%' or op_id like 'expire:' || $2 || ':%' or op_id like $2 || ':ext:%' group by 1, 2`,
        [opId, reservationId],
      );
      const sum = (usd: boolean, kinds: string[]) => rows.filter((r) => r.usd === usd && kinds.includes(r.kind)).reduce((n, r) => n + Number(r.t), 0);
      return sum;
    };
    const READ = {
      scope: 'either',
      tables: [],
      actionClass: 'read',
      undo: { none: 'Reads change nothing.' },
      caps: {},
      spends: false,
      permission: { module: 'billing', action: 'manage-settings' },
      principals: ['user', 'connected-assistant'],
      sensitive: false,
      consent: false,
      exposure: 'all',
      copy: NOT_COPIED,
    } as const;
    const reservation = defineTool({
      ...READ,
      name: W.ReservationGet.name,
      title: 'Read a reservation (proof fake)',
      description: 'Reads a Wallet reservation.',
      input: W.ReservationGet.input,
      output: W.ReservationGet.output,
      examples: [{ id: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b' }],
      handler: async (input, context) => {
        const { rows } = await pools.migrator.query<{ id: string; sub_account_id: string; op_id: string; item: string; units: string; state: string; price_version: number; rebill: boolean; extensions: number; created_at: Date; closed_at: Date | null }>(
          `select id, sub_account_id, op_id, item, units::text, state, price_version, rebill, extensions, created_at, closed_at from wallet.reservation where id = $1 and account_id = $2`,
          [input.id, context.tenant.accountId],
        );
        const r = rows[0];
        if (!r) throw new ToolError({ code: 'not_found', message: 'Not found.' });
        const sum = await linesOf(r.op_id, r.id);
        const part = (usd: boolean, currency: string) => ({ reserved: money(sum(usd, ['reserve', 'extend']), currency), settled: money(sum(usd, ['settle']), currency), released: money(sum(usd, ['release', 'expire']), currency) });
        return {
          id: r.id,
          subAccountId: r.sub_account_id,
          opId: r.op_id,
          item: r.item,
          units: Number(r.units),
          state: r.state as Out<typeof W.ReservationGet>['state'],
          priceVersion: r.price_version,
          slice: part(true, 'USD'),
          subAccountWallet: r.rebill ? part(false, 'USD') : null,
          extensions: r.extensions,
          createdAt: r.created_at.toISOString(),
          closedAt: r.closed_at?.toISOString() ?? null,
        };
      },
    });
    const usage = defineTool({
      ...READ,
      name: W.UsageList.name,
      title: 'List usage (proof fake)',
      description: 'Lists usage events.',
      input: W.UsageList.input,
      output: W.UsageList.output,
      examples: [{}],
      handler: async (input, context) => {
        const sub = context.tenant.subAccountId ?? input.subAccountId ?? null;
        const { rows } = await pools.migrator.query<{ id: string; sub_account_id: string; op_id: string; item: string; direction: string; quantity: string; quantity_out: string; price_version: number; outcome: string; provider_ref: string | null; happened_at: Date }>(
          `select id, sub_account_id, op_id, item, direction, quantity::text, quantity_out::text, price_version, outcome, provider_ref, happened_at
             from wallet.usage_event where account_id = $1 and ($2::uuid is null or sub_account_id = $2::uuid) order by created_at, id`,
          [context.tenant.accountId, sub],
        );
        const list: Out<typeof W.UsageList>['usage'] = [];
        for (const u of rows) {
          const sum = await linesOf(u.op_id);
          list.push({
            id: u.id,
            subAccountId: u.sub_account_id,
            opId: u.op_id,
            item: u.item,
            direction: u.direction as 'outbound',
            units: Number(u.quantity),
            unitsOut: Number(u.quantity_out),
            priceVersion: u.price_version,
            outcome: u.outcome as 'settled',
            charge: context.tenant.subAccountId ? null : money(sum(true, ['settle', 'charge'])),
            clientCharge: null,
            ownProvider: u.outcome === 'own_key',
            providerRef: u.provider_ref,
            happenedAt: u.happened_at.toISOString(),
          });
        }
        const total = list.reduce((n, u) => n + (u.charge?.amountMicros ?? 0), 0);
        return { usage: list, cursor: null, totals: { count: list.length, charge: context.tenant.subAccountId ? null : money(total), clientCharge: null } };
      },
    });
    return [get, reservation, usage] as Tool[];
  };
}
