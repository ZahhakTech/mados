// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { addProviderConnection, findProviderConnection, revokeProviderConnection, rotateProviderSecrets, secrets, secretsWith } from '@mados/db';
import { ToolError, kept, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { CALL_DATA, SETTINGS, callTool, here, invalid, missingTool, phoneTool, userOf, type Deps } from '../common.ts';
import { countryOf, numberTypeOf } from '../carrier.ts';
import { DEFAULT_RECORDING, DISCONNECT_NUMBER, CONNECT_NUMBER, NUMBER, addNumber, answer, connectChannel, defaultRouting, numberOf, numbersOf, onOwnCarrier, type NumberData, type NumberObj } from '../numbers.ts';
import { Ability, Id, PhoneNumber, PhoneNumberRecord } from '../schemas.ts';
import { byKey, insert, list, numberService, same, save, type Where } from '../store.ts';
import { CONNECTIONS } from './numbers.ts';

export const OWN_NUMBERS_ADD = 'phone.own-numbers.add';
export const OWN_NUMBERS_REMOVE = 'phone.own-numbers.remove';

export const OWN_CARRIER = 'own-carrier';
const ACCOUNT_PURPOSE = 'phone.own-carrier-account';

export const OWN_CARRIER_PROVIDERS: readonly string[] = ['twilio', 'telnyx', 'sip'];

export interface OwnCarrierData {
  ownProviderId: string;
  provider: 'twilio' | 'telnyx' | 'sip';
  accountSecretId: string | null;
  connectionId: string | null;
  status: 'connected' | 'disconnected';
}

export async function ownCarrierAccount(db: ClientBase, where: Where, number: NumberObj): Promise<{ account?: string; ownNumber?: { accountId: string; subAccountId: string; numberId: string } }> {
  if (number.data.ownProviderId === null) return {};
  const own = await byKey<OwnCarrierData>(db, where, OWN_CARRIER, number.data.ownProviderId);
  const account = own?.data.accountSecretId ? await secrets.get(db, own.data.accountSecretId, ACCOUNT_PURPOSE) : null;
  if (!account) return {};
  return own?.data.provider === 'telnyx' && where.subAccountId
    ? { account, ownNumber: { accountId: where.accountId, subAccountId: where.subAccountId, numberId: number.id } }
    : { account };
}

const Events = z.object({
  provider: z.string().min(1).max(64),
  account: z.string().min(1).max(200),
  secret: z.string().min(8).max(500),
});

async function keepAccount(context: ToolContext, db: ClientBase, where: Where, input: { ownProviderId: string; provider: 'twilio' | 'telnyx' | 'sip'; events?: z.output<typeof Events> | undefined; lines?: unknown }): Promise<boolean> {
  const held = await byKey<OwnCarrierData>(db, where, OWN_CARRIER, input.ownProviderId, { lock: true });
  const id = held?.id ?? uuidv7();
  let connectionId = held?.data.status === 'connected' ? held.data.connectionId : null;
  const events = input.events;
  if (events !== undefined) {
    const live = await findProviderConnection(db, events.provider, events.account);
    if (live && (live.subAccountId !== where.subAccountId || live.accountId !== where.accountId)) {
      throw invalid('keys', 'This carrier account is already connected in another Sub-account; disconnect it there first.');
    }
    if (live) {
      if (live.secrets[0] !== events.secret) await rotateProviderSecrets(db, live.id, secretsWith(events.secret, live.secrets), CONNECTIONS);
      connectionId = live.id;
    } else {
      connectionId = await addProviderConnection(db, { ...(held ? {} : { id }), provider: events.provider, ref: events.account, secrets: [events.secret] }, CONNECTIONS);
    }
  }
  if (input.provider === 'telnyx' && input.lines !== undefined && !events) connectionId = null;
  if (held?.data.connectionId && held.data.connectionId !== connectionId) {
    await revokeProviderConnection(db, held.data.connectionId, CONNECTIONS);
  }
  let accountSecretId = connectionId ? held?.data.accountSecretId ?? null : null;
  if (events !== undefined && (accountSecretId === null || (await secrets.get(db, accountSecretId, ACCOUNT_PURPOSE)) !== events.account)) {
    accountSecretId = await secrets.put(db, { purpose: ACCOUNT_PURPOSE, value: events.account });
  }
  const data: OwnCarrierData = { ownProviderId: input.ownProviderId, provider: input.provider, accountSecretId, connectionId, status: 'connected' };
  if (!held) {
    await insert<OwnCarrierData>(context, db, where, OWN_CARRIER, data, { id, key: input.ownProviderId });
    return true;
  }
  if (same(held.data, data)) return false;
  await save(context, db, held, data);
  return true;
}

async function closeOwnNumbers(context: ToolContext, ownProviderId: string, keep: ReadonlySet<string>): Promise<NumberObj[]> {
  const { db, where } = here(context);
  const closed: NumberObj[] = [];
  for (const n of await list<NumberData>(db, where, NUMBER)) {
    if (!onOwnCarrier(n.data) || n.data.ownProviderId !== ownProviderId || n.data.status === 'closed' || keep.has(n.data.number)) continue;
    const locked = await numberOf(db, where, n.id, true);
    if (locked.data.ownProviderId !== ownProviderId || locked.data.status === 'closed') continue;
    const saved = await save(context, db, locked, { ...locked.data, status: 'closed', default: false });
    await numberService(db, n.id, false);
    const disconnected = await callTool(context, DISCONNECT_NUMBER, { id: n.id });
    if (!disconnected.ok && !missingTool(disconnected) && disconnected.error.code !== 'not_found') throw new ToolError(disconnected.error);
    closed.push(saved);
  }
  return closed;
}

export function ownCarrierTools(deps: Deps): AnyTool[] {
  const add = phoneTool({
    name: OWN_NUMBERS_ADD,
    title: "Add an own carrier account's numbers",
    description:
      "Adds the numbers of the Sub-account's own carrier account (Twilio, Telnyx or a SIP carrier) to the phone system: each becomes a number like any other, with its Channel account, routing, forwarding, phone menu, Live AI agent and voicemail, marked as on that account, whose own bill carries its calls and texts. A number connected before comes back with its Channel account. Only own-providers.connect calls it, as part of connecting the account.",
    input: z.object({ ownProviderId: Id, provider: z.enum(['twilio', 'telnyx', 'sip']), numbers: z.array(PhoneNumber).max(1000),
      lines: z.array(z.object({
        number: PhoneNumber, abilities: z.array(Ability).min(1),
        messagingProfileId: z.string().min(1).optional(), voiceConnectionId: z.string().min(1).optional(),
      })).max(1000).optional(), events: Events.optional() }),
    output: z.object({ numbers: z.array(PhoneNumberRecord) }),
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SETTINGS,
    nestedIn: ['own-providers.connect'],
    includes: [CONNECT_NUMBER, DISCONNECT_NUMBER],
    copy: CALL_DATA,
    examples: [{ ownProviderId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b', provider: 'twilio', numbers: ['+12025550190'] }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      let changed = await keepAccount(context, db, where, input);
      if (input.lines !== undefined) {
        const retired = await closeOwnNumbers(context, input.ownProviderId, new Set(input.numbers));
        if (retired.length) changed = true;
      }
      let first = !(await numbersOf(db, where)).some((n) => n.data.status === 'active');
      const out: NumberObj[] = [];
      const inventory = new Map(input.lines?.map((line) => [line.number, line]));
      for (const number of [...new Set(input.numbers)]) {
        const line = inventory.get(number);
        const details = line ? {
          abilities: line.abilities,
          ...(line.messagingProfileId ? { messagingProfileId: line.messagingProfileId } : {}),
          ...(line.voiceConnectionId ? { voiceConnectionId: line.voiceConnectionId } : {}),
        } : {};
        const held = await byKey<NumberData>(db, where, NUMBER, number, { lock: true });
        if (held && onOwnCarrier(held.data)) {
          if (held.data.status === 'active' && held.data.ownProviderId === input.ownProviderId && (!line || (same(held.data.abilities, line.abilities) && held.data.messagingProfileId === line.messagingProfileId && held.data.voiceConnectionId === line.voiceConnectionId))) {
            out.push(held);
            continue;
          }
          if (held.data.status !== 'active') await numberService(db, held.id, true);
          const current = { ...held.data };
          if (line) {
            delete current.messagingProfileId;
            delete current.voiceConnectionId;
          }
          const ref = held.data.source === 'own-provider' ? { carrierRef: input.provider === 'sip' ? `sip:${number}` : number } : {};
          const back = await save(context, db, held, { ...current, ...details, ...ref, ownProviderId: input.ownProviderId, status: 'active', releasedAt: null });
          await connectChannel(context, back);
          out.push(back);
          changed = true;
          continue;
        }
        const made = await addNumber(
          context,
          db,
          where,
          {
            number,
            name: number,
            country: countryOf(number) ?? 'US',
            type: numberTypeOf(number),
            abilities: ['sms', 'mms', 'voice'],
            ...details,
            source: 'own-provider',
            ownProviderId: input.ownProviderId,
            status: 'active',
            releasedAt: null,
            monthlyPriceMicros: 0,
            emergencyAddress: null,
            routing: defaultRouting(userOf(context)),
            forwarding: null,
            recording: DEFAULT_RECORDING,
            campaignId: null,
            displayName: null,
            userIds: [],
            default: first,
            region: null,
            bundleId: null,
            carrierRef: input.provider === 'sip' ? `sip:${number}` : number,
            tollFree: null,
            lastRang: null,
          },
          deps,
        );
        first = false;
        out.push(made);
        changed = true;
      }
      const numbers = [];
      for (const n of out) numbers.push(await answer(db, n, deps));
      return changed ? { numbers } : kept(context, { numbers });
    },
  });

  const remove = phoneTool({
    name: OWN_NUMBERS_REMOVE,
    title: "Close an own carrier account's numbers",
    description:
      "Closes the numbers of an own carrier account being disconnected: their calls and texts stop here, their Channel accounts are disconnected with their conversations kept, and the account's events are refused from now on. The numbers stay in that account; connecting it again brings them back. Only own-providers.disconnect calls it, as part of disconnecting the account.",
    input: z.object({ ownProviderId: Id }),
    output: z.object({ numbers: z.array(PhoneNumberRecord) }),
    tables: ['phone.objects'],
    actionClass: 'irreversible',
    undo: { none: 'Connect the own carrier account again to bring its numbers back.' },
    permission: SETTINGS,
    nestedIn: ['own-providers.disconnect'],
    includes: [DISCONNECT_NUMBER],
    copy: CALL_DATA,
    examples: [{ ownProviderId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const closed = await closeOwnNumbers(context, input.ownProviderId, new Set());
      const own = await byKey<OwnCarrierData>(db, where, OWN_CARRIER, input.ownProviderId, { lock: true });
      let changed = closed.length > 0;
      if (own && own.data.status === 'connected') {
        if (own.data.connectionId !== null) await revokeProviderConnection(db, own.data.connectionId, CONNECTIONS);
        await save(context, db, own, { ...own.data, connectionId: null, status: 'disconnected' });
        changed = true;
      }
      const numbers = [];
      for (const n of closed) numbers.push(await answer(db, n, deps));
      return changed ? { numbers } : kept(context, { numbers });
    },
  });

  return [add, remove];
}
