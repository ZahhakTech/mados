// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomBytes, randomInt } from 'node:crypto';
import { DispatchPrepared, DispatchRef, DispatchSettlement, enqueueSend, type DispatchMessage } from '@mados/engine';
import { actingUser, dbOf, invalid, kept, notFound, one, placeOf, type Place } from '@mados/record-core';
import { UNPRICED, textCharge, textItem, walletNotSent } from '@mados/shared';
import { isE164, normalisePhone } from '@mados/shared/phone';
import { EventJobInput, recordUsage, ToolError, uuidv7, type AnyTool, type Runtime, type TenantContext, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { createItem, findItem, listItems, saveItem, secretOf, type Item } from '../items.ts';
import { assistantTenant, grantFor } from '../assistant/agent.ts';
import { DISPATCH_CODE_TRIES, DispatchLink, Id } from '../assistant/shapes.ts';
import { aiTool } from './shapes.ts';

const BASELINE = { module: 'contacts', action: 'view' } as const;
const EXAMPLE_ID = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';
const E164 = z.string().regex(/^\+[1-9]\d{6,14}$/, 'a phone number in E.164, such as +14155550100');
const CODE_TTL_MS = 10 * 60 * 1000;
const PURPOSE = 'informational:assistant';
const TEXT_ESTIMATE = { amountMicros: 20_000, currency: 'USD', description: 'One text to your own number' } as const;
const TEXT_KIND = 'dispatch-text' as const;
const ANSWER_LIMIT = 1_500;
const HANDLED_KEPT = 50;
const SEND_TOOL = 'assistant.messages.send';
const LINKED_GRACE_MS = 5_000;

interface LinkData {
  phone: string;
  status: 'code-sent' | 'linked' | 'failed';
  triesLeft: number;
  codeExpiresAt: string | null;
  grantId: string | null;
  chatId: string | null;
  linkedAt: string | null;
  handled: string[];
}

interface TextData {
  to: string;
  from: string;
  account: string;
  body: string;
  status: 'queued' | 'sent' | 'failed' | 'blocked' | 'unknown';
  reservationId: string | null;
  units?: number;
  ownAccount?: boolean;
}

interface Address {
  channel: 'sms' | 'whatsapp';
  address: string;
  ownAccount?: boolean;
}

const hashOf = (salt: string, code: string) => createHash('sha256').update(`${salt}:${code.trim()}`).digest('hex');

const SMS_ESTIMATE = 'phone.sms.estimate';

const NO_NUMBER = 'This Sub-account has no number that texts your phone in a way you can text back to, so no code can reach you; buy one that does first.';

async function textingFrom(context: ToolContext, phone: string): Promise<Address | { refused: string }> {
  const picked = await context.tools.call(SMS_ESTIMATE, { body: '', to: phone, replies: true });
  if (picked.ok) {
    const from = (picked.data as { from?: { channelAccountId?: unknown; number?: unknown; ownAccount?: unknown } | null }).from;
    if (typeof from?.number !== 'string' || typeof from.channelAccountId !== 'string') return { refused: NO_NUMBER };
    const checked = await context.tools.call(SMS_ESTIMATE, { body: '', to: phone, channelAccountId: from.channelAccountId, replies: true });
    if (!checked.ok) return { refused: checked.error.message };
    const verdict = checked.data as { stop?: { reason?: unknown } | null; refuse?: unknown };
    const why = typeof verdict.stop?.reason === 'string' ? verdict.stop.reason : typeof verdict.refuse === 'string' ? verdict.refuse : null;
    return why === null ? { channel: 'sms', address: from.number, ownAccount: from.ownAccount === true } : { refused: why };
  }
  if (picked.error.code !== 'unknown_tool') return { refused: NO_NUMBER };
  const listed = await context.tools.call('channel-accounts.list', { channel: 'sms' });
  if (!listed.ok) return { refused: NO_NUMBER };
  type A = { address: string | null; status: string; abilities?: string[] };
  const healthy = ((listed.data as { channelAccounts?: A[] }).channelAccounts ?? []).find((a) => a.status === 'healthy' && a.address !== null && isE164(a.address) && (a.abilities ?? ['sms']).includes('sms'));
  return healthy?.address ? { channel: 'sms', address: healthy.address } : { refused: NO_NUMBER };
}

async function addressesOf(context: ToolContext, sms: Address | { refused: string }): Promise<Address[]> {
  const out: Address[] = [];
  if ('address' in sms) out.push(sms);
  const listed = await context.tools.call('channel-accounts.list', { channel: 'whatsapp' });
  if (listed.ok) {
    type A = { address: string | null; status: string };
    const healthy = ((listed.data as { channelAccounts?: A[] }).channelAccounts ?? []).find((a) => a.status === 'healthy' && a.address !== null);
    if (healthy?.address) out.push({ channel: 'whatsapp', address: healthy.address });
  }
  return out;
}

async function linkOf(db: ClientBase, place: Place, userId: string, phone: string): Promise<Item<LinkData> | null> {
  const found = await one<{ id: string }>(
    db,
    "SELECT id::text FROM ai_items WHERE sub_account_id = $1 AND account_id = $2 AND kind = 'dispatch-link' AND user_id = $3 AND data->>'phone' = $4 ORDER BY created_at DESC LIMIT 1",
    [place.subAccountId, place.accountId, userId, phone],
  );
  return found ? findItem<LinkData>(db, place, 'dispatch-link', found.id, { lock: true, deleted: true }) : null;
}

async function textUser(context: ToolContext, to: string, from: Address, body: string): Promise<void> {
  const charge = textCharge(body, to, from.address);
  const own = from.ownAccount === true;
  const held = own ? null : await context.reserve(charge);
  if (held?.status === 'refused') throw new ToolError(held.reason === UNPRICED ? { code: 'invalid_input', message: walletNotSent(held.reason, null) } : { code: 'quota_exceeded', message: walletNotSent(held.reason, 'try again') });
  const data: TextData = { to, from: from.address, account: from.address, body, status: 'queued', reservationId: held?.status === 'reserved' ? held.id : null, units: charge.units, ...(own ? { ownAccount: true } : {}) };
  const made = await createItem<TextData>(context, { kind: TEXT_KIND, data }, { quiet: true });
  await enqueueSend(dbOf(context), { id: made.id, module: 'ai', channel: 'sms', purpose: PURPOSE, reservationId: data.reservationId });
}

export interface DispatchDeps {
  runtime: () => Runtime | null;
}

export function dispatchTools(deps: DispatchDeps): AnyTool[] {
  const link = aiTool({
    name: 'assistant.dispatch.link',
    title: 'Link your phone to text the assistant',
    description: `Without a code, texts a code to your own mobile number. With it, links that number to you, so you can text or WhatsApp this Sub-account's assistant numbers; answers go only to it, and changes wait as preview cards in your signed-in app. After ${DISPATCH_CODE_TRIES} wrong codes, ask for a new one.`,
    input: z.object({ phone: E164, code: z.string().trim().min(1).max(20).optional() }),
    output: DispatchLink,
    tables: ['ai_items'],
    actionClass: 'irreversible',
    undo: { none: 'A code texted cannot be taken back; unlink the number instead.' },
    principals: ['user'],
    permission: BASELINE,
    spends: { estimate: () => TEXT_ESTIMATE },
    includes: ['channel-accounts.list', SMS_ESTIMATE, 'grants.list', 'grants.create'],
    examples: [{ phone: '+14155550100' }, { phone: '+14155550100', code: '123456' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const userId = actingUser(context.tenant);
      if (userId === null) throw notFound();
      const phone = normalisePhone(input.phone) ?? input.phone;
      const sms = await textingFrom(context, phone);
      const addresses = await addressesOf(context, sms);
      const before = await linkOf(db, place, userId, phone);
      const out = (l: LinkData) => ({ phone: l.phone, status: l.status, triesLeft: l.triesLeft, assistantAddresses: addresses });

      if (input.code === undefined) {
        if ('refused' in sms) throw invalid('phone', sms.refused);
        const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
        const salt = randomBytes(16).toString('hex');
        const data: LinkData = {
          phone,
          status: 'code-sent',
          triesLeft: DISPATCH_CODE_TRIES,
          codeExpiresAt: new Date(context.now() + CODE_TTL_MS).toISOString(),
          grantId: before?.data.grantId ?? null,
          chatId: before?.data.chatId ?? null,
          linkedAt: null,
          handled: before?.data.handled ?? [],
        };
        const secretHash = `${salt}:${hashOf(salt, code)}`;
        const saved = before ? await saveItem(context, before, data, { deleted: false, secretHash }) : await createItem<LinkData>(context, { kind: 'dispatch-link', userId, data, secretHash });
        await textUser(context, phone, sms, `Your code to text the assistant is ${code}. It works for 10 minutes. If you did not ask for it, ignore this text.`);
        return out(saved.data);
      }

      const newCode = 'Ask for a new code: this one no longer works.';
      if (!before || before.deletedAt !== null || before.data.phone !== phone || before.data.status !== 'code-sent' || before.data.triesLeft <= 0) throw invalid('code', newCode);
      if (before.data.codeExpiresAt === null || Date.parse(before.data.codeExpiresAt) <= context.now()) throw invalid('code', newCode);
      const kept = (await secretOf(db, place, before.id)) ?? '';
      const [salt = '', hash = ''] = kept.split(':');
      if (hashOf(salt, input.code) !== hash) {
        const left = before.data.triesLeft - 1;
        context.keep(async (own) => {
          await own.query(
            `UPDATE ai_items SET data = jsonb_set(jsonb_set(data, '{triesLeft}', to_jsonb($4::int)), '{status}', to_jsonb($5::text)), version = version + 1
              WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND (data->>'triesLeft')::int > $4`,
            [place.subAccountId, place.accountId, before.id, left, left === 0 ? 'failed' : 'code-sent'],
          );
        });
        throw invalid('code', left > 0 ? `That code is wrong; ${left} ${left === 1 ? 'try' : 'tries'} left.` : `That code is wrong. ${newCode}`);
      }
      const taken = await one<{ user_id: string }>(
        db,
        `SELECT user_id::text FROM ai_items WHERE sub_account_id = $1 AND account_id = $2 AND kind = 'dispatch-link' AND deleted_at IS NULL AND data->>'status' = 'linked' AND data->>'phone' = $3 AND id <> $4`,
        [place.subAccountId, place.accountId, phone, before.id],
      );
      if (taken) throw invalid('phone', 'That number texts the assistant for another User here; they must unlink it first.');
      const grantId = await grantFor(context.tools, userId, place.subAccountId);
      const saved = await saveItem(context, before, { ...before.data, status: 'linked', codeExpiresAt: null, grantId, linkedAt: new Date(context.now()).toISOString() }, { secretHash: null });
      return out(saved.data);
    },
  });

  const unlink = aiTool({
    name: 'assistant.dispatch.unlink',
    title: 'Unlink your phone from the assistant',
    description: 'Stops the assistant answering texts from one of your numbers here: the one named, or the one you linked last. Link it again with a new code.',
    input: z.object({ phone: E164.optional() }),
    output: z.object({ phone: z.string().nullable() }),
    tables: ['ai_items'],
    actionClass: 'reversible',
    principals: ['user'],
    permission: BASELINE,
    examples: [{}],
    handler: async (input, context) => {
      const userId = actingUser(context.tenant);
      if (userId === null) throw notFound();
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const mine = (await listItems<LinkData>(db, place, 'dispatch-link', 'user_id = $4', [userId])).filter((l) => input.phone === undefined || l.data.phone === (normalisePhone(input.phone) ?? input.phone));
      const last = mine.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))[0];
      const before = last ? await findItem<LinkData>(db, place, 'dispatch-link', last.id, { lock: true }) : null;
      if (!before) return kept(context, { phone: null });
      await saveItem(context, before, before.data, { deleted: true });
      return { phone: before.data.phone };
    },
  });

  const receive = aiTool({
    name: 'assistant.dispatch.receive',
    title: 'Answer a text to the assistant',
    description:
      "The platform's own job: when a message comes in on SMS or WhatsApp from a number a User linked, the assistant answers it as that User's in-app assistant, every change waiting as a preview card in their app, and texts the answer to that number only. A message from any other number gets no answer.",
    input: EventJobInput,
    output: z.object({ answered: z.number().int() }),
    tables: ['ai_items'],
    actionClass: 'irreversible',
    undo: { none: 'An answer texted cannot be taken back.' },
    principals: ['system'],
    permission: BASELINE,
    onEvents: ['conversations.message.received'],
    platformCalls: ['conversations.list', 'conversations.messages.list', 'channel-accounts.list', SMS_ESTIMATE],
    examples: [{ eventId: EXAMPLE_ID, type: 'conversations.message.received', recordKind: 'contact', recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const nothing = () => kept(context, { answered: 0 });
      if (input.recordKind !== 'contact' || input.recordId === null) return nothing();
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const links = await listItems<LinkData>(db, place, 'dispatch-link', "data->>'status' = 'linked'");
      if (links.length === 0) return nothing();
      const byPhone = new Map(links.map((l) => [l.data.phone, l]));

      type Conversation = { id: string; channel: string };
      type Message = { id: string; direction: string; channel: string; from: string | null; body?: string | null; at: string };
      const listed = await context.tools.call('conversations.list', { filter: { contactId: input.recordId }, limit: 10 });
      if (!listed.ok) return nothing();
      const asks: { link: Item<LinkData>; message: Message }[] = [];
      for (const c of (listed.data as { conversations: Conversation[] }).conversations.filter((c) => c.channel === 'sms' || c.channel === 'whatsapp')) {
        const messages = await context.tools.call('conversations.messages.list', { conversationId: c.id, limit: 20 });
        if (!messages.ok) continue;
        for (const m of (messages.data as { messages: Message[] }).messages) {
          const from = m.from === null ? null : (normalisePhone(m.from) ?? m.from);
          const owner = from === null ? undefined : byPhone.get(from);
          if (m.direction !== 'inbound' || !owner || owner.data.handled.includes(m.id) || (m.body ?? '').trim() === '') continue;
          if (owner.data.linkedAt === null || Date.parse(m.at) < Date.parse(owner.data.linkedAt) - LINKED_GRACE_MS) continue;
          asks.push({ link: owner, message: m });
        }
      }
      if (asks.length === 0) return nothing();
      asks.sort((a, b) => (a.message.at < b.message.at ? -1 : 1));

      const turns: { link: Item<LinkData>; message: Message; tenant: TenantContext }[] = [];
      for (const ask of asks) {
        const locked = await findItem<LinkData>(db, place, 'dispatch-link', ask.link.id, { lock: true });
        if (!locked || locked.data.status !== 'linked' || locked.data.handled.includes(ask.message.id) || locked.data.grantId === null || locked.userId === null) continue;
        const version = await one<{ v: string }>(db, 'SELECT permission_version::text AS v FROM users WHERE account_id = $1 AND id = $2 AND deactivated_at IS NULL', [place.accountId, locked.userId]);
        if (!version) continue;
        await saveItem(context, locked, { ...locked.data, handled: [...locked.data.handled, ask.message.id].slice(-HANDLED_KEPT) }, { quiet: true });
        turns.push({ link: locked, message: ask.message, tenant: assistantTenant(context.tenant, locked.data.grantId, locked.userId, Number(version.v)) });
      }
      if (turns.length === 0) return nothing();

      const runtime = deps.runtime();
      if (!runtime) throw new Error('texting the assistant needs the runtime (createAi({ runtime }))');
      const answers = await context.outside(async () => {
        const out: { link: Item<LinkData>; text: string; chatId: string | null }[] = [];
        for (const turn of turns) {
          const chatId = turn.link.data.chatId;
          const via = turn.message.channel === 'whatsapp' ? 'whatsapp' : 'sms';
          const ask = (withChat: boolean) => runtime.run(SEND_TOOL, { text: turn.message.body ?? '', via, ...(withChat && chatId ? { chatId } : {}) }, { tenant: turn.tenant, surface: 'in-app-assistant', operationId: uuidv7() });
          let answered = await ask(true);
          if (!answered.ok && answered.error.code === 'not_found' && chatId) answered = await ask(false);
          if (!answered.ok) {
            out.push({ link: turn.link, text: answered.error.code === 'quota_exceeded' ? 'The assistant is paused until the Wallet is funded.' : 'The assistant could not answer that just now; try again in the app.', chatId });
            continue;
          }
          const data = answered.data as { chat: { id: string }; message: { text: string; previews: unknown[] } };
          const waiting = data.message.previews.length ? ' Check the change waiting in your app and click Create to make it.' : '';
          out.push({ link: turn.link, text: `${data.message.text}${waiting}`.trim().slice(0, ANSWER_LIMIT), chatId: data.chat.id });
        }
        return out;
      }, { again: 'checks-first' });

      for (const answer of answers) {
        const now = await findItem<LinkData>(dbOf(context), place, 'dispatch-link', answer.link.id, { lock: true });
        if (now && answer.chatId !== now.data.chatId) await saveItem(context, now, { ...now.data, chatId: answer.chatId }, { quiet: true });
        const sms = answer.text ? await textingFrom(context, answer.link.data.phone) : null;
        if (sms !== null && 'address' in sms && answer.text) await textUser(context, answer.link.data.phone, sms, answer.text);
      }
      context.activity.event({ type: 'ai.assistant.texted', schemaVersion: 1, data: { answered: answers.length } });
      return { answered: answers.length };
    },
  });

  const prepare = aiTool({
    name: 'ai.dispatch.prepare',
    title: "Prepare the assistant's text to go",
    description: "For the dispatcher only: a code or an answer the assistant texts a User, as it leaves for the carrier.",
    input: DispatchRef,
    output: DispatchPrepared,
    tables: [],
    actionClass: 'read',
    principals: ['system'],
    permission: BASELINE,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const text = await findItem<TextData>(dbOf(context), placeOf(context.tenant), TEXT_KIND, input.id);
      if (!text) return { dispatch: { gone: { reason: 'The text is gone.' } } };
      if (text.data.status !== 'queued') return { dispatch: { gone: { reason: `The text is ${text.data.status}.` } } };
      const send: DispatchMessage = { channel: 'sms', to: text.data.to, body: text.data.body, from: text.data.from, account: text.data.account };
      const charge = text.data.ownAccount === true ? { none: "sent over the Sub-account's own carrier account" } : { item: textItem(text.data.to), units: text.data.units ?? textCharge(text.data.body, text.data.to, text.data.from).units };
      return { dispatch: { send, consent: { none: "a text to the Sub-account's own User, a code or an answer they asked for" }, charge } };
    },
  });

  const settle = aiTool({
    name: 'ai.dispatch.settle',
    title: "Record what became of the assistant's text",
    description: "For the dispatcher only: what the carrier answered for a text the assistant sent a User, charged to the Wallet once sent. Its words are not kept once it went.",
    input: DispatchSettlement,
    output: z.object({ id: Id, status: z.string() }),
    tables: ['ai_items'],
    actionClass: 'irreversible',
    undo: { none: 'What a carrier answered stays what it answered.' },
    principals: ['system'],
    permission: BASELINE,
    examples: [{ id: EXAMPLE_ID, outcome: 'sent', providerId: 'SM0001' }],
    handler: async (input, context) => {
      const text = await findItem<TextData>(dbOf(context), placeOf(context.tenant), TEXT_KIND, input.id, { lock: true });
      if (!text) return kept(context, { id: input.id, status: 'gone' });
      const status: TextData['status'] = input.outcome === 'sent' ? 'sent' : input.outcome === 'unknown' ? 'unknown' : input.outcome === 'stopped' && input.status === 'blocked' ? 'blocked' : 'failed';
      const units = text.data.units ?? textCharge(text.data.body, text.data.to, text.data.from).units;
      await saveItem(context, text, { ...text.data, status, body: '' }, { quiet: true });
      const sent = input.outcome === 'sent';
      const reservationId = input.reservationId ?? text.data.reservationId ?? undefined;
      if (sent || (reservationId !== undefined && input.outcome !== 'unknown')) {
        recordUsage(context.activity, {
          key: `ai:text:${text.id}`,
          item: textItem(text.data.to),
          quantity: sent ? units : 0,
          ...(reservationId === undefined ? {} : { reservationId }),
          ...(input.providerId === undefined ? {} : { providerRef: input.providerId }),
          ...(text.data.ownAccount === true ? { ownAccount: true as const } : {}),
        });
      } else context.activity.event({ type: 'ai.assistant.text.status', schemaVersion: 1, data: { textId: text.id, status } });
      return { id: text.id, status };
    },
  });

  return [link, unlink, receive, prepare, settle];
}
