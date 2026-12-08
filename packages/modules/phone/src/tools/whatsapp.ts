// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, type Place } from '@mados/record-core';
import { EventJobInput, kept, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { CALL_DATA, SETTINGS, callTool, event, here, invalid, nowIso, phoneTool, type Deps } from '../common.ts';
import { countryOf, numberTypeOf } from '../carrier.ts';
import { DEFAULT_RECORDING, NUMBER, answer, isWhatsApp, type NumberData, type NumberObj } from '../numbers.ts';
import { Id, PhoneNumber, PhoneNumberRecord } from '../schemas.ts';
import { byKey, insert, list, load, save, type Where } from '../store.ts';
import { fromCarrierAccount } from './numbers.ts';

export const WHATSAPP_ADD = 'phone.whatsapp-numbers.add';

const WHATSAPP_ADDED = 'phone.whatsapp-number.added';

async function staffOf(db: ClientBase, place: Place): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT u.id FROM users u
      WHERE u.account_id = $2 AND u.deactivated_at IS NULL
        AND (u.reach = 'all' OR EXISTS (SELECT 1 FROM user_reach r WHERE r.sub_account_id = $1 AND r.account_id = u.account_id AND r.user_id = u.id))
      ORDER BY u.id LIMIT 100`,
    [place.subAccountId, place.accountId],
  );
  return rows.map((r) => r.id);
}

export async function whatsAppLine(context: ToolContext, db: ClientBase, where: Where, named: string | undefined): Promise<NumberObj> {
  let line: NumberObj | null;
  if (named !== undefined) {
    line = await load<NumberData>(db, where, NUMBER, named);
    if (line === null) {
      const other = await callTool(context, 'channel-accounts.get', { id: named });
      if (!other.ok) throw invalid('channelAccountId', 'There is no such Channel account here.');
      throw invalid('channelAccountId', 'That Channel account is not a WhatsApp account; WhatsApp calls go from a WhatsApp account.');
    }
    if (!isWhatsApp(line.data)) throw invalid('channelAccountId', `${line.data.name} is a number, not a WhatsApp account; call with channel "call" from it.`);
  } else {
    line = (await list<NumberData>(db, where, NUMBER)).find((n) => isWhatsApp(n.data) && n.data.status === 'active') ?? null;
    if (line === null) throw invalid('channelAccountId', 'This Sub-account has no WhatsApp account to call from: connect one in Channels.');
  }
  if (line.data.status !== 'active' || !(await connected(context, line.id))) throw invalid('channelAccountId', `${line.data.name} is not connected: reconnect it in Channels to call on WhatsApp.`);
  return line;
}

export async function connected(context: ToolContext, channelAccountId: string): Promise<boolean> {
  const got = await callTool(context, 'channel-accounts.get', { id: channelAccountId });
  if (!got.ok) return got.error.code === 'unknown_tool';
  const status = (got.data as { status?: unknown }).status;
  return status !== 'disconnected' && status !== 'revoked';
}

export function whatsAppTools(deps: Deps): AnyTool[] {
  const add = phoneTool({
    name: WHATSAPP_ADD,
    title: "Take a WhatsApp account's calls",
    description:
      "Adds a WhatsApp Channel account's number to the phone system, so WhatsApp calls to it ring the Sub-account's softphones and calls can go from it. Only channel-accounts.connect calls it, as part of connecting the account; its routing and recording change with phone-numbers.update.",
    input: z.object({ channelAccountId: Id, number: PhoneNumber, name: z.string().trim().min(1).max(200) }),
    output: PhoneNumberRecord,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SETTINGS,
    nestedIn: ['channel-accounts.connect'],
    copy: CALL_DATA,
    examples: [{ channelAccountId: EXAMPLE_ID, number: '+12025550102', name: 'Acme WhatsApp' }],
    handler: async (input, context) => {
      const { db, place, where } = here(context);
      const held = await byKey<NumberData>(db, where, NUMBER, input.number, { lock: true });
      if (held?.id === input.channelAccountId && held.data.status === 'active') return kept(context, await answer(db, held, deps));
      if (held && !isWhatsApp(held.data) && held.data.status === 'active') {
        event(context, WHATSAPP_ADDED, { numberId: held.id, number: input.number }, held.id);
        return answer(db, held, deps);
      }
      if (held) await save(context, db, held, { ...held.data, status: 'closed' }, { deletedAt: nowIso(deps) });
      const staff = await staffOf(db, place);
      const made = await insert<NumberData>(
        context,
        db,
        where,
        NUMBER,
        {
          number: input.number,
          name: input.name,
          country: countryOf(input.number) ?? 'US',
          type: numberTypeOf(input.number),
          abilities: ['voice'],
          source: 'own-provider',
          ownProviderId: null,
          status: 'active',
          releasedAt: null,
          monthlyPriceMicros: 0,
          emergencyAddress: null,
          routing: {
            ring: staff.length === 0 ? { kind: 'voicemail' } : { kind: 'users', userIds: staff, mode: 'all-at-once' },
            ringSeconds: 20,
            unanswered: { kind: 'voicemail' },
            hours: null,
            outsideHours: null,
          },
          forwarding: null,
          recording: DEFAULT_RECORDING,
          campaignId: null,
          displayName: null,
          userIds: [],
          default: false,
          region: null,
          bundleId: null,
          carrierRef: '',
          tollFree: null,
          lastRang: null,
          channel: 'whatsapp',
        },
        { id: input.channelAccountId, key: input.number, taken: () => invalid('number', `${input.number} is already held by another number.`) },
      );
      event(context, WHATSAPP_ADDED, { numberId: made.id, number: input.number }, made.id);
      return answer(db, made, deps);
    },
  });

  const take = phoneTool({
    name: 'phone.whatsapp-numbers.take',
    title: "Have the carrier take a WhatsApp number's calls",
    description:
      "The platform's own job: once a WhatsApp account's number is added (phone.whatsapp-numbers.add), the carrier takes its calls from the Sub-account's carrier account (opened then when it has none). A number gone or taken already is left as it is.",
    input: EventJobInput,
    output: z.object({ taken: z.boolean(), reason: z.string().nullable() }),
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SETTINGS,
    principals: ['system'],
    onEvents: [WHATSAPP_ADDED],
    examples: [{ eventId: EXAMPLE_ID, type: WHATSAPP_ADDED, recordKind: 'whatsapp-number', recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const number = input.recordId === null ? null : await load<NumberData>(db, where, NUMBER, input.recordId);
      if (!number || number.data.status !== 'active' || (isWhatsApp(number.data) && number.data.carrierRef !== '')) return kept(context, { taken: false, reason: 'The number is gone, or its calls are taken already.' });
      const taken = await fromCarrierAccount(context, deps, (account) => deps.carrier.whatsAppNumber(number.data.number, account), { keepFirst: true });
      const after = here(context).db;
      const now = await load<NumberData>(after, where, NUMBER, number.id, { lock: true });
      if (taken.ok && now && isWhatsApp(now.data) && now.data.carrierRef === '') await save(context, after, now, { ...now.data, carrierRef: taken.ref });
      if (!context.activity.recorded) context.activity.keep();
      return { taken: taken.ok, reason: taken.ok ? null : `The carrier cannot take WhatsApp calls for ${number.data.number}: ${taken.reason}` };
    },
  });

  return [add, take];
}
