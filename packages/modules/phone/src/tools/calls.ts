// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DueEvent, SEND_LIMIT_CHECK, holdOutsideSendLimit, takeDue } from '@mados/engine';
import { EXAMPLE_ID, holdRecords, placeOf, requireRight, requireStaff, userInSubAccount } from '@mados/record-core';
import { HIDDEN_ADDRESS, UNPRICED, hiddenAddresses, walletCause, walletStopped, withoutAddresses } from '@mados/shared';
import { dialablePhone, displayPhone } from '@mados/shared/phone';
import { EventJobInput, fixPage, internalField, kept, queryBoolean, signClaims, ToolError, uuidv7, wholeNumber, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { BLOCK_TOOL, CALL, UNCONFIRMED_MS, UNPRICED_CALL, blockGuide, blockItem, callOutItem, byAiAgent, transcriptionOut, callInConversation, callOf, callOut, coveredSeconds, coveredUntil, endedEvent, endPatch, highRiskOff, metered, payTranscript, placedLegs, planBlock, recordingOut, settleMinutes, newCall, settingsOf, waitsUntil, type CallData, type CallObj, type Leg } from '../calls.ts';
import {
  askOf,
  ADDRESSES,
  HOLDERS,
  holderOfNumber,
  phoneToReach,
  CONFIGURATION,
  CONVERSATIONS_EDIT,
  CONVERSATIONS_VIEW,
  PRICES,
  SEND,
  SETTINGS,
  accountWhere,
  callSeenBy,
  callTool,
  charge,
  consentFor,
  holdOutsideLeg,
  contactNamed,
  contactOf,
  event,
  here,
  invalid,
  isAgent,
  money,
  mustCall,
  notFound,
  nowIso,
  dialable,
  numberAt,
  heldReservation,
  phoneTool,
  releaseHeld,
  retryKey,
  seesCall,
  unanswered,
  userOf,
  pricedWith,
  walletBlock,
  type Deps,
} from '../common.ts';
import { NUMBER, callingNumber, canCall, numbersOf, onOwnCarrier, type NumberData, type NumberObj } from '../numbers.ts';
import type { CallLegRequest, CarrierResult } from '../carrier.ts';
import { ownCarrierAccount } from './own-carrier.ts';
import { whatsAppLine } from './whatsapp.ts';
import { Call, CallType, Id, Instant, Outcome, Purpose, RecordingOut, TranscriptOut } from '../schemas.ts';
import { CARRIER_AGAIN, byKey, forgetAsk, insert, list, listWhere, load, markAsking, markedBy, newest, same, save, settleAsk, whereOf, type Where } from '../store.ts';

const NATIVE_DIAL = 'phone.call.native-dial-ready';
const PHONE_SEND = { module: 'phone', action: 'send' } as const;

const ROOM_PLACERS = ['live-ai-agents.outbound.start', 'live-ai-agents.test'] as const;

function spokenAt(at: string, timeZone: string, clock: '12h' | '24h'): string {
  const words = (zone: string) =>
    new Intl.DateTimeFormat(clock === '24h' ? 'en-GB' : 'en-US', { timeZone: zone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit', hourCycle: clock === '24h' ? 'h23' : 'h12', timeZoneName: 'short' }).format(new Date(at));
  try {
    return words(timeZone);
  } catch {
    return words('UTC');
  }
}

const PHONE_WRITTEN = /^[+\uFF0B\p{Nd}\p{Zs}\s().\p{Pd}/]*\p{Nd}[+\uFF0B\p{Nd}\p{Zs}\s().\p{Pd}/]*$/u;
const HOLDS_PHONE = /\p{Nd}(?:[\p{Zs}\s().\p{Pd}/]*\p{Nd}){5,}/u;

const dialsEmergency = (to: string | undefined) => to !== undefined && to.replace(/\D/g, '') === '911';

async function pickNumber(context: ToolContext, db: ClientBase, where: Where, deps: Deps, to: string, contactId: string | null, picked: string | undefined): Promise<NumberObj | null> {
  if (picked !== undefined) return callingNumber(db, where, picked, deps);
  const usable = (await numbersOf(db, where)).filter((n) => canCall(n.data, deps.now()));
  const byId = (id: string | null | undefined) => usable.find((n) => n.id === id);
  if (contactId !== null) {
    const past = (await listWhere<CallData>(db, where, CALL, 'contactId', contactId)).filter((c) => !c.data.logged && c.data.channelAccountId !== null).at(-1);
    const last = byId(past?.data.channelAccountId);
    if (last) return last;
  }
  const me = userOf(context);
  const mine = usable.find((n) => me !== null && n.data.userIds.includes(me));
  if (mine) return mine;
  const settings = await settingsOf(db, where);
  if (settings.localPresence && to.startsWith('+1')) {
    const area = to.slice(2, 5);
    const local = usable.find((n) => n.data.number.startsWith('+1') && n.data.number.slice(2, 5) === area);
    if (local) return local;
  }
  return usable.find((n) => n.data.default) ?? usable[0] ?? null;
}

function recordingLink(secret: string, origin: string, callId: string, expires: number): string {
  return `${origin}/phone/recordings/${callId}?token=${signClaims(secret, { c: callId, e: expires })}`;
}

export interface CallToolOptions {
  recordingOrigin: string;
  recordingSecret: string;
}

const notConfirmed = (reason: string) =>
  `The carrier did not confirm the call (${reason}), so it is not dialled again. It goes on if the carrier reports it within ${UNCONFIRMED_MS / 3_600_000} hours; after that it is marked failed.`;

async function answerRetried(context: ToolContext, db: ClientBase, earlier: CallObj): Promise<z.infer<typeof Call>> {
  const d = earlier.data;
  const waiting = d.status === 'queued' && d.carrierRef === null && d.statusDetail === null;
  const asked = d.endedAt === null && d.item !== undefined && (d.reservationId ?? null) !== null ? await context.reserve({ item: d.item, units: PRICES.callBlockMinutes }) : null;
  const anew = asked?.status === 'reserved' && asked.id !== d.reservationId ? asked : null;
  if (anew !== null) charge(context, `call-retry:${earlier.id}`, { item: anew.item, quantity: 0, reservationId: anew.id });
  if (!waiting) {
    const answer = await callOut(db, earlier, context);
    return anew === null ? kept(context, answer) : answer;
  }
  return callOut(db, await save(context, db, earlier, { ...d, statusDetail: notConfirmed('no answer') }, { made: true }), context);
}

export function callTools(deps: Deps, options: CallToolOptions): AnyTool[] {
  async function liveCall(db: ClientBase, where: Where, id: string): Promise<CallObj> {
    const call = await callOf(db, where, id, true);
    return call;
  }

  async function visibleCall(context: ToolContext, db: ClientBase, where: Where, id: string, lock = false): Promise<CallObj> {
    const call = await callOf(db, where, id, lock);
    if (!(await seesCall(context, call.data))) throw notFound();
    return call;
  }

  const ended = (call: CallData) => call.endedAt !== null || ['blocked', 'completed', 'missed', 'voicemail', 'forwarded', 'rejected', 'failed', 'busy'].includes(call.status);

  const onCall = async (context: ToolContext, call: CallData, what: string): Promise<void> => {
    if (ended(call)) throw invalid('id', 'The call has ended.');
    if (call.status !== 'in-progress') throw invalid('id', `The call has not been answered yet, so there is nobody on it to ${what}.`);
    const me = userOf(context);
    if (me !== null && call.legs.some((leg) => leg.userId === me && leg.state === 'connected')) return;
    await requireRight(context, placeOf(context.tenant), SETTINGS.module, SETTINGS.action, 'taking control of a call you are not on');
  };

  async function emergencyNotice(context: ToolContext, db: ClientBase, call: CallObj, number: NumberObj): Promise<void> {
    const contacts = await byKey<{ userIds: string[] }>(db, accountWhere(context), 'emergency-contacts', 'account');
    const userIds = contacts?.data.userIds ?? [];
    if (userIds.length === 0) return;
    const { rows } = await db.query<{ name: string }>('SELECT name FROM users WHERE account_id = $1 AND id = $2', [context.tenant.accountId, call.data.userId]);
    const caller = rows[0]?.name ?? 'Someone';
    const address = number.data.emergencyAddress?.address;
    const where = address ? [...address.lines, address.city, address.region, address.postalCode, address.country].filter(Boolean).join(', ') : 'no saved address';
    const sent = await callTool(context, 'notifications.send', {
      userIds,
      kind: 'emergency-call',
      title: `911 call from ${number.data.number}`,
      body: `${caller} called 911 from ${number.data.number} at ${call.data.startedAt}. Emergency address: ${where}.`,
      recordId: call.id,
    });
    if (!sent.ok) {
      event(
        context,
        'phone.emergency.notice-failed',
        {
          callId: call.id,
          number: number.data.number,
          reason: sent.error.message,
          fix: 'Check the 911 email contacts and the email provider.',
          attention: {
            key: `emergency-notice:${call.id}`,
            kind: 'emergency-notice-failed',
            title: `The 911 email for a call from ${number.data.number} could not be sent`,
            detail: `${caller} called 911 from ${number.data.number} at ${call.data.startedAt}, and the email to the 911 contacts failed: ${sent.error.message}`,
            about: { kind: 'call', id: call.id },
            fix: { label: 'Check the 911 email contacts', tool: null, input: null, url: null },
            deadline: null,
            right: { module: 'phone', action: 'manage-settings' },
          },
        },
        call.id,
      );
    }
  }

  const guideItem = (to: string | undefined): string => {
    const e164 = to === undefined ? null : dialablePhone(to);
    return e164 === null ? 'voice.out' : callOutItem(deps, e164, null);
  };

  const start = phoneTool({
    name: 'calls.start',
    title: 'Start a call',
    description:
      "Calls a Contact or any number from the softphone, a workflow or an agent, from the number picked or by the sending-number order. The Wallet reserves the first minutes and the consent check runs right before dialling: a call either one stops comes back blocked, with the reason, and nothing is dialled. 911 goes straight through the carrier from the number's emergency address, and never from an agent.",
    input: z.object({
      contactId: Id.optional(),
      to: z.string().optional(),
      channelAccountId: Id.optional(),
      channel: z.enum(['call', 'whatsapp']).default('call'),
      purpose: Purpose.optional(),
      callType: CallType.default('live'),
      requestPermission: z.boolean().optional(),
      verifiedNumberId: Id.optional(),
      ringFirst: Id.optional().describe("A User whose softphone rings first; the Contact is called only once they answer (a workflow's call step)."),
      detectVoicemail: z.boolean().optional().describe('With ringFirst: an answering machine that picks up ends the call without connecting (default true).'),
      record: z.boolean().optional().describe("A Live AI agent's call (callType ai): recorded, both sides apart, as the agent's settings say; its room says its own notices."),
      transcribe: z.boolean().optional().describe("Use the Live AI agent's transcript setting for its outbound call."),
      room: internalField(
        z
          .object({ address: z.string().max(300), ringSeconds: z.number().int().min(5).max(120) })
          .describe("A Live AI agent's call (callType ai) placed room first: its voice room's SIP address, which the carrier connects before it dials the person, so the agent hears them from their first word, and how long the person's phone then rings."),
        ROOM_PLACERS,
      ).optional(),
    }),
    output: Call,
    tables: ['phone.objects'],
    actionClass: 'irreversible',
    permission: PHONE_SEND,
    needs: [{ module: SEND.module, action: SEND.action, for: 'placing calls', when: (input) => !dialsEmergency(input.to) }],
    consent: true,
    includes: ['consent.check', SEND_LIMIT_CHECK, ADDRESSES, HOLDERS],
    spends: {
      estimate: (input, price) => ({ ...money(dialsEmergency(input.to) ? 0 : blockGuide(pricedWith(deps, price), input.channel === 'whatsapp' ? 'voice.out' : guideItem(input.to))), description: `The first ${PRICES.callBlockMinutes} minutes of the call` }),
    },
    examples: [{ to: '+12025550143' }, { contactId: EXAMPLE_ID }, { to: '+12025550143', purpose: 'informational:appointment' }],
    handler: async (input, context) => {
      const { db, place, where } = here(context);
      const key = retryKey(context);
      const earlier = key === null ? null : await byKey<CallData>(db, where, CALL, key, { lock: true });
      if (earlier) return answerRetried(context, db, earlier);
      const emergency = dialsEmergency(input.to);
      if (emergency && (isAgent(context) || context.tenant.principal.kind === 'app')) throw new ToolError({ code: 'forbidden', message: '911 is never placed by an agent, a workflow or an App.' });
      if (input.channel === 'whatsapp' && emergency) throw invalid('channel', '911 is called from a number, never over WhatsApp.');
      if (input.room !== undefined) {
        if (input.callType !== 'ai' || input.channel !== 'call' || emergency || input.ringFirst !== undefined) throw invalid('room', "Only a Live AI agent's phone call (callType ai) goes to its voice room first.");
        if (!/^sip:[^\s<>"]+$/.test(input.room.address)) throw invalid('room.address', "The voice room's address is not a SIP address.");
      }
      let contact = input.contactId === undefined ? null : await contactOf(context, input.contactId);
      const reached = emergency || input.to !== undefined || contact === null ? null : await phoneToReach(context, contact.id);
      let to: string;
      if (emergency) to = '911';
      else if (input.to !== undefined) to = await numberAt(db, placeOf(context.tenant), 'to', input.to);
      else if (reached !== null) {
        if (!dialable(reached)) throw invalid('contactId', "The Contact's phone number cannot be called as it is: it is not a complete number with its country code. Correct it on the Contact, then call again.");
        to = reached;
      }
      else throw invalid(input.contactId === undefined ? 'to' : 'contactId', input.contactId === undefined ? 'Say who to call: a Contact or a number.' : 'The Contact has no phone number to call.');
      if (contact === null && !emergency) {
        const holder = await holderOfNumber(context, to);
        if (holder !== null) contact = await contactOf(context, holder);
      }
      if (!emergency) await holdOutsideSendLimit(context, { to: [to] });
      const settings = await settingsOf(db, where);
      if (!emergency) {
        const risky = highRiskOff(to, settings);
        const named = input.to !== undefined || !hiddenAddresses(context.visibility.hiddenFields).phone;
        const message = `Calls to ${to} go to a high-risk destination (${risky}), which is off for this Sub-account. An Admin can turn it on in phone settings.`;
        if (risky !== null) throw invalid('to', named ? message : withoutAddresses(message, [to]));
      }
      const picked = input.channel === 'whatsapp' ? await whatsAppLine(context, db, where, input.channelAccountId) : await pickNumber(context, db, where, deps, to, contact?.id ?? null, input.channelAccountId);
      const me = userOf(context);
      if (picked === null) {
        const failed = await insert<CallData>(
          context,
          db,
          where,
          CALL,
          newCall(deps, { contactId: contact?.id ?? null, direction: 'outbound', from: '', to, callerId: '', status: 'failed', userId: me, emergency, endedAt: nowIso(deps), statusDetail: 'This Sub-account has no number that can place calls. Buy a voice number.' }),
        );
        event(context, 'phone.call.failed', { callId: failed.id, reason: 'no-number', fix: 'Buy a voice number.' }, failed.id);
        return callOut(db, failed, context);
      }
      const number = picked;
      const own = onOwnCarrier(number.data);
      if (!emergency && settings.outcomeRequired && me !== null) {
        const mine = (await listWhere<CallData>(db, where, CALL, 'userId', me)).filter((c) => c.data.direction === 'outbound' && !c.data.logged && !c.data.emergency && c.data.status !== 'blocked').at(-1);
        if (mine && mine.data.outcomeId === null && mine.data.outcome === null) {
          throw invalid('outcomeId', 'Pick an outcome for your last call (calls.update with outcomeId) before dialling again.');
        }
      }
      let callerId = number.data.number;
      if (input.verifiedNumberId !== undefined) {
        const verified = await load<{ number: string; status: string }>(db, where, 'verified-number', input.verifiedNumberId);
        if (!verified) throw notFound();
        if (verified.data.status !== 'verified') throw invalid('verifiedNumberId', `${verified.data.number} is not verified yet.`);
        callerId = verified.data.number;
      }
      const record = number.data.recording.record || number.data.recording.transcribe;
      const fields = newCall(deps, {
        contactId: contact?.id ?? null,
        channel: input.channel,
        channelAccountId: number.id,
        direction: 'outbound',
        from: number.data.number,
        to,
        callerId,
        status: 'queued',
        userId: me,
        emergency,
        purpose: input.purpose ?? null,
        callType: input.callType,
        recording: input.callType === 'ai' && input.record !== undefined ? { state: input.record ? 'recording' : 'off', noticePlayed: false } : { state: number.data.recording.record ? 'recording' : 'off', noticePlayed: record },
        transcription: { state: (input.callType === 'ai' ? input.transcribe ?? number.data.recording.transcribe : number.data.recording.transcribe) ? 'pending' : 'off', reason: null },
        ownCarrier: own,
        ...(input.room === undefined ? {} : { roomFirst: true }),
        ...(emergency ? {} : { item: input.channel === 'whatsapp' ? 'voice.out' : callOutItem(deps, to, callerId) }),
      });
      const item = emergency || own ? null : (fields.item ?? null);
      const held = item === null ? null : await context.reserve({ item, units: PRICES.callBlockMinutes });
      const holdId = held?.status === 'reserved' ? held.id : null;
      const giveBack = (key: string): void => {
        if (item !== null && holdId !== null) charge(context, key, { item, quantity: 0, reservationId: holdId });
      };
      if (item !== null && (item === UNPRICED_CALL || (held?.status === 'refused' && held.reason === UNPRICED))) {
        const shown = input.to !== undefined || !hiddenAddresses(context.visibility.hiddenFields).phone;
        const detail = `Not dialled: calls to ${to} have no price here yet, so they are not placed.`;
        const blocked = await insert<CallData>(context, db, where, CALL, { ...fields, status: 'blocked', blockedReason: 'unpriced', statusDetail: shown ? detail : withoutAddresses(detail, [to]) });
        event(context, 'phone.call.blocked', { callId: blocked.id, contactId: blocked.data.contactId, reason: 'unpriced' }, blocked.id);
        return callOut(db, blocked, context);
      }
      if (held?.status === 'refused') {
        const reason = walletBlock(held.reason);
        const blocked = await insert<CallData>(context, db, where, CALL, { ...fields, status: 'blocked', blockedReason: reason, statusDetail: walletStopped('Not dialled', held.reason, 'call again') });
        event(context, 'phone.call.blocked', { callId: blocked.id, contactId: blocked.data.contactId, reason }, blocked.id);
        return callOut(db, blocked, context);
      }
      if (!emergency) {
        const decision = await consentFor(context, { contactId: contact?.id ?? null, phone: to, purpose: input.purpose ?? 'informational:conversation' });
        if (!decision.allowed) {
          const blocked = await insert<CallData>(context, db, where, CALL, { ...fields, status: 'blocked', blockedReason: decision.refusal ?? 'consent-unavailable', statusDetail: decision.message || 'The consent check did not allow this call.' });
          event(context, 'phone.call.blocked', { callId: blocked.id, contactId: contact?.id ?? null, reason: blocked.data.blockedReason }, blocked.id);
          giveBack(`call:${blocked.id}`);
          return callOut(db, blocked, context);
        }
      }
      const callerName = number.data.displayName?.status === 'approved' ? number.data.displayName.name : null;
      const ringFirst = input.ringFirst !== undefined && !emergency && input.channel === 'call' ? input.ringFirst : null;
      let ringName = '';
      if (ringFirst !== null) {
        const user = await userInSubAccount(db, place, ringFirst);
        if (!user.ok) throw invalid('ringFirst', `${user.name} cannot take this Sub-account's calls.`);
        ringName = user.name;
      }
      const viaOwn = { ...(own ? await ownCarrierAccount(db, where, number) : {}), ...(callerId !== number.data.number ? { via: number.data.number } : {}) };
      const live = ringFirst === null && me !== null && input.callType !== 'ai' && !emergency && input.channel === 'call' && input.room === undefined && viaOwn.ownNumber === undefined && fields.transcription.state === 'pending';
      const request =
        ringFirst !== null
          ? { from: callerId, to: `user:${ringFirst}`, callerName, emergency: false, emergencyAddress: null, ringUser: null, record: false, notice: false, channel: 'call' as const, ...viaOwn }
          : {
              from: callerId,
              to,
              callerName,
              emergency,
              emergencyAddress: emergency ? (number.data.emergencyAddress?.address ?? null) : null,
              ringUser: input.callType === 'ai' ? null : me,
              record: fields.recording.state === 'recording',
              notice: fields.recording.noticePlayed,
              ...(live ? { transcribe: true } : {}),
              channel: input.channel,
              ...viaOwn,
              ...(viaOwn.ownNumber && input.callType === 'ai' && input.room ? { detectMachineLater: true } : {}),
              ...(input.room === undefined ? {} : { room: input.room }),
            };
      const id = uuidv7();
      const reach: Pick<CallData, 'contactLeg' | 'detectionAsked'> =
        ringFirst !== null
          ? { contactLeg: 'participant', detectionAsked: input.detectVoicemail ?? true }
          : { contactLeg: input.room !== undefined || (input.callType !== 'ai' && me !== null) ? 'child' : 'self', detectionAsked: input.room !== undefined };
      const asking: CallData = ringFirst !== null ? { ...fields, ...reach, userId: ringFirst, ringFirst: { userId: ringFirst, detectVoicemail: input.detectVoicemail ?? true }, contactRef: null } : { ...fields, ...reach, ...(live ? { liveTranscript: nowIso(deps) } : {}) };
      if (input.callType === 'ai' && input.room === undefined && viaOwn.ownNumber && number.data.ownProviderId &&
          (context.via ?? []).some((tool) => (ROOM_PLACERS as readonly string[]).includes(tool))) {
        const made = await insert<CallData>(context, db, where, CALL, {
          ...asking, nativePhoneFirst: true, detectionAsked: true, statusDetail: 'Waiting to place the call.', awaitsUntil: new Date(deps.now() + UNCONFIRMED_MS).toISOString(), pendingNativeDial: { ownProviderId: number.data.ownProviderId, callerName },
        }, { id, key: retryKey(context) });
        event(context, NATIVE_DIAL, { callId: id }, id);
        event(context, 'phone.call.started', { callId: id, contactId: made.data.contactId, from: made.data.from, to, direction: 'outbound', userId: me }, id);
        return callOut(db, made, context);
      }
      const wait = { awaitsUntil: new Date(deps.now() + UNCONFIRMED_MS).toISOString(), reservationId: holdId };
      await insert<CallData>(context, db, where, CALL, { ...asking, ...wait }, { id, key: retryKey(context), log: false });
      const whatsApp = input.channel === 'whatsapp';
      const asked = await context
        .outside(async () => {
          if (whatsApp && !(await deps.carrier.whatsAppCallPermission(to, number.data.number))) {
            if (input.requestPermission !== true) return { permission: 'missing' as const };
            return { permission: 'requested' as const, sent: await deps.carrier.requestWhatsAppCallPermission(to, number.data.number) };
          }
          return { permission: 'given' as const, placed: await deps.carrier.call({ ...request, callId: id, ...askOf(context) }) };
        }, CARRIER_AGAIN)
        .catch((error: unknown) => ({ permission: 'given' as const, placed: unanswered(error) }));
      const { db: after } = here(context);
      const queued = await load<CallData>(after, where, CALL, id, { lock: true });
      if (!queued) throw new Error('a queued call went missing while the carrier was asked');
      if (asked.permission !== 'given') {
        const who = [contact?.firstName, contact?.lastName].filter(Boolean).join(' ') || to;
        if (asked.permission === 'missing' || !asked.sent.ok) {
          forgetAsk(context, where, id, 'trash');
          if (asked.permission === 'requested' && !asked.sent.ok) throw invalid('channelAccountId', `WhatsApp did not send the call permission request: ${asked.sent.reason}`);
          throw invalid('channelAccountId', `${who} has not allowed WhatsApp calls from ${number.data.name} yet: they must allow calls first. Send WhatsApp's call permission request instead (requestPermission: true), then call once they allow it.`);
        }
        const waiting = await save(
          context,
          after,
          queued,
          { ...fields, status: 'blocked', blockedReason: 'call-permission', statusDetail: `Not called: ${who} has not allowed WhatsApp calls from ${number.data.name} yet. WhatsApp's call permission request was sent; call again once they allow it.` },
          { made: true },
        );
        giveBack(`call:${waiting.id}`);
        return callOut(after, waiting, context);
      }
      const placed = asked.placed;
      if (!placed.ok && 'credentialsRefused' in placed && placed.credentialsRefused && viaOwn.ownNumber && number.data.ownProviderId) {
        context.activity.event({ type: 'provider.credentials-refused', schemaVersion: 1, recordKind: 'own-provider', recordId: number.data.ownProviderId, data: {} });
      }
      const reported = queued.data.carrierRef !== null;
      const unknown = !placed.ok && 'unknown' in placed;
      const refused = !reported && !placed.ok && !unknown;
      const settle = (data: CallData, failure: string, legs: CallData['legs']): CallData =>
        placed.ok
          ? { ...data, status: 'ringing', carrierRef: placed.ref, legs: placedLegs(data), reservationId: wait.reservationId }
          : unknown
            ? { ...data, ...wait, statusDetail: notConfirmed(placed.reason) }
            : { ...data, status: 'failed', statusDetail: `${failure}: ${placed.reason}`, legs, endedAt: nowIso(deps) };
      if (ringFirst !== null) {
        const data = settle(asking, `The carrier could not ring ${ringName}`, []);
        if (!reported) data.conversationId = await callInConversation(context, { id, data });
        const made = reported ? queued : await save(context, after, queued, data, { made: true });
        if (refused) giveBack(`call-unplaced:${made.id}`);
        event(context, 'phone.call.started', { callId: made.id, contactId: made.data.contactId, from: made.data.from, to, direction: 'outbound', userId: ringFirst }, made.id);
        return callOut(after, made, context);
      }
      const made = reported
        ? queued
        : await save(
            context,
            after,
            queued,
            settle(
              asking,
              'The carrier could not place the call',
              placedLegs(asking).map((leg) => (leg.userId !== null ? leg : { ...leg, state: 'failed' })),
            ),
            { made: true },
          );
      if (refused) giveBack(`call-unplaced:${made.id}`);
      event(context, emergency ? 'phone.emergency.call' : 'phone.call.started', { callId: made.id, contactId: made.data.contactId, from: made.data.from, to, direction: 'outbound', userId: me }, made.id);
      if (emergency) await emergencyNotice(context, after, made, number);
      return callOut(after, made, context);
    },
  });

  const dialCommitted = phoneTool({
    name: 'calls.native-dial.place',
    title: 'Place a committed phone-first voice-agent call',
    description: "For the platform's event worker: once the agent and Phone call commit, check their own carrier number, current Contact destination and consent, then place the queued call once.",
    input: EventJobInput, output: z.object({ callId: Id.nullable(), status: z.string() }),
    tables: ['phone.objects'], actionClass: 'irreversible', permission: PHONE_SEND, principals: ['system'],
    platformCalls: ['consent.check', SEND_LIMIT_CHECK, ADDRESSES],
    onEvents: [NATIVE_DIAL],
    examples: [{ eventId: EXAMPLE_ID, type: NATIVE_DIAL, recordKind: CALL, recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const id = input.recordId;
      if (input.type !== NATIVE_DIAL || input.recordKind !== CALL || !id) return kept(context, { callId: null, status: 'skipped' });
      const before = await load<CallData>(db, where, CALL, id);
      if (!before?.data.pendingNativeDial || before.data.status !== 'queued' || before.data.endedAt) return kept(context, { callId: id, status: 'skipped' });
      if (before.data.contactId) await holdRecords(db, placeOf(context.tenant), [before.data.contactId]);
      const call = await liveCall(db, where, id);
      const draft = call.data.pendingNativeDial;
      if (!draft || call.data.status !== 'queued' || call.data.endedAt) return kept(context, { callId: id, status: 'skipped' });

      async function closeCall(client: ClientBase, row: CallObj, detail: string, reason: string | null) {
        const data: CallData = { ...row.data, ...endPatch(row.data, nowIso(deps), 0), pendingNativeDial: null, awaitsUntil: null,
          status: reason ? 'blocked' : 'failed', blockedReason: reason, statusDetail: detail };
        if (reason) event(context, 'phone.call.blocked', { callId: row.id, contactId: data.contactId, reason }, row.id);
        endedEvent(context, row.id, data, data.status, 0);
        await save(context, client, row, data);
        return { callId: row.id, status: data.status };
      }

      const data = call.data;
      if (data.awaitsUntil && Date.parse(data.awaitsUntil) <= deps.now()) return closeCall(db, call, 'The time to place this call has expired.', null);
      const line = data.channelAccountId ? await load<NumberData>(db, where, NUMBER, data.channelAccountId) : null;
      const own = line && line.data.status === 'active' && canCall(line.data, deps.now()) && line.data.ownProviderId === draft.ownProviderId
        ? await ownCarrierAccount(db, where, line) : null;
      if (!line || !own?.ownNumber || line.data.number !== data.from || data.emergency || data.channel !== 'call' ||
          data.callType !== 'ai' || highRiskOff(data.to, await settingsOf(db, where))) {
        return closeCall(db, call, 'The original own carrier number or permitted destination is no longer available.', null);
      }
      const read = data.contactId && data.contactId === before.data.contactId ? await callTool(context, ADDRESSES, { id: data.contactId }) : null;
      if (!read?.ok || (read.data as { phone: string | null }).phone !== data.to) return closeCall(db, call, 'The Contact’s original phone number is no longer available.', null);
      await holdOutsideSendLimit(context, { to: [data.to] });
      const consent = await consentFor(context, { contactId: data.contactId, phone: data.to, purpose: data.purpose ?? 'informational:conversation' });
      if (!consent.allowed) return closeCall(db, call, consent.message || 'The consent check did not allow this call.', consent.refusal ?? 'consent-unavailable');

      const room = await mustCall<{ ready: boolean }>(context, 'live-ai-agents.calls.dial-ready', { callId: id, contactId: data.contactId });
      if (!room.ready) return closeCall(db, call, 'The voice agent is no longer waiting for this call.', null);

      const result = await context.outside(() => deps.carrier.call({
        ...own, callId: id, from: data.callerId, ...(data.from !== data.callerId ? { via: data.from } : {}), to: data.to,
        callerName: draft.callerName, emergency: false, emergencyAddress: null, ringUser: null, record: false, notice: false, channel: 'call', detectMachineLater: true,
      }), CARRIER_AGAIN).catch((error: unknown) => unanswered(error));
      const { db: after } = here(context);
      const latest = await liveCall(after, where, id);
      if (latest.data.status !== 'queued' || latest.data.endedAt || (!latest.data.pendingNativeDial && !result.ok)) {
        return kept(context, { callId: id, status: latest.data.status });
      }
      if (!result.ok && !('unknown' in result)) return closeCall(after, latest, result.reason, null);
      const next: CallData = result.ok
        ? { ...latest.data, pendingNativeDial: null, awaitsUntil: null, status: 'ringing', carrierRef: result.ref, statusDetail: null, legs: placedLegs(latest.data) }
        : { ...latest.data, pendingNativeDial: null, statusDetail: notConfirmed(result.reason) };
      await save(context, after, latest, next);
      return { callId: id, status: next.status };
    },
  });

  type Gate = { allowed: false; refusal: string | null; message: string } | { allowed: true };
  type Placed = CarrierResult | null;

  async function answerAtCarrier(context: ToolContext, db: ClientBase, where: Where, call: CallObj, connect: { to: string; leaving: string[] }, dialling: boolean): Promise<{ refused: string | null; gate: Gate | null; placed: Placed }> {
    let gate: Gate | null = null;
    let request: Parameters<Deps['carrier']['call']>[0] | null = null;
    if (dialling) {
      await holdOutsideSendLimit(context, { to: [call.data.to] });
      const decision = await consentFor(context, { contactId: call.data.contactId, phone: call.data.to, purpose: call.data.purpose ?? 'informational:conversation' });
      gate = decision.allowed ? { allowed: true } : { allowed: false, refusal: decision.refusal ?? null, message: decision.message };
      if (decision.allowed) {
        const number = call.data.ownCarrier === true && call.data.channelAccountId !== null ? await load<NumberData>(db, where, NUMBER, call.data.channelAccountId) : null;
        request = {
          from: call.data.callerId,
          to: call.data.to,
          callerName: null,
          emergency: false,
          emergencyAddress: null,
          ringUser: null,
          record: call.data.recording.state === 'recording',
          notice: call.data.recording.noticePlayed,
          channel: call.data.channel,
          ...(call.data.ringFirst === undefined && call.data.callType === 'ai' ? { detectMachineLater: true } : { detectMachine: call.data.ringFirst?.detectVoicemail ?? true }),
          ...(number ? await ownCarrierAccount(db, where, number) : {}),
          ...(call.data.callerId !== call.data.from ? { via: call.data.from } : {}),
        };
      }
    }
    const key = retryKey(context);
    if (markedBy(call, key)) return { refused: null, gate, placed: null };
    await markAsking(db, call, key);
    const softphone = call.data.carrierRef;
    return context.outside(async () => {
      if (softphone !== null) {
        const connected = await deps.carrier.control(softphone, { kind: 'connect', to: connect.to });
        if (!connected.ok) return { refused: `The call could not be connected: ${connected.reason}`, gate, placed: null };
        for (const to of connect.leaving) {
          const left = await deps.carrier.control(softphone, { kind: 'leave', to });
          if (!left.ok) return { refused: `The call could not be handed over: ${left.reason}`, gate, placed: null };
        }
      }
      if (gate === null) return { refused: null, gate, placed: null };
      const placed = request === null ? null : await deps.carrier.call({ ...request, callId: call.id, ...askOf(context) }).catch(unanswered);
      if ((placed === null || (!placed.ok && !('unknown' in placed))) && softphone !== null) await deps.carrier.control(softphone, { kind: 'hangup' });
      return { refused: null, gate, placed: placed ?? { ok: false as const, reason: 'not dialled' } };
    }, CARRIER_AGAIN);
  }

  function keepConference(context: ToolContext, id: string): void {
    const where = whereOf(placeOf(context.tenant));
    const at = nowIso(deps);
    context.keep(async (db) => {
      await db.query(
        `UPDATE phone.objects SET data = jsonb_set(data, '{conferenceAt}', to_jsonb($3::text)) WHERE account_id = $1 AND id = $2 AND coalesce(data ->> 'conferenceAt', '') = ''`,
        [where.accountId, id, at],
      );
    });
  }

  async function holdLeg(context: ToolContext, call: CallObj, to: string): Promise<Pick<Leg, 'item' | 'reservationId' | 'at'>> {
    const item = callOutItem(deps, to, call.data.direction === 'inbound' ? call.data.to : call.data.callerId);
    const at = nowIso(deps);
    if (call.data.ownCarrier === true) return { item, reservationId: null, at };
    const held = await context.reserve({ item, units: PRICES.callBlockMinutes });
    if (held?.status === 'refused') throw new ToolError({ code: 'quota_exceeded', message: `${to} was not dialled. ${held.message}` });
    return { item, reservationId: held?.id ?? null, at };
  }

  async function legAtCarrier(context: ToolContext, db: ClientBase, call: CallObj, leg: CallLegRequest, outsideNumber: string | null): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (outsideNumber !== null) await holdOutsideLeg(context, outsideNumber);
    const ref = call.data.carrierRef;
    const key = retryKey(context);
    if (ref === null || markedBy(call, key)) return { ok: true };
    await markAsking(db, call, key);
    const done = await context.outside(() => deps.carrier.control(ref, { kind: 'leg', leg }), CARRIER_AGAIN).catch(unanswered);
    if (!done.ok && !('unknown' in done)) {
      forgetAsk(context, whereOf(placeOf(context.tenant)), call.id, { mark: key });
      if ('moved' in done && done.moved === true) keepConference(context, call.id);
    }
    return done.ok || 'unknown' in done ? { ok: true } : done;
  }

  async function contactCalled(context: ToolContext, db: ClientBase, call: CallObj, legs: CallData['legs'], gate: Gate, placed: Placed): Promise<CallObj> {
    if (!gate.allowed) {
      const blocked: CallData = { ...call.data, legs, status: 'blocked', blockedReason: gate.refusal ?? 'consent-unavailable', statusDetail: gate.message || 'The consent check did not allow this call.', endedAt: nowIso(deps) };
      blocked.conversationId = await callInConversation(context, { id: call.id, data: blocked });
      settleMinutes(context, call.id, blocked);
      event(context, 'phone.call.blocked', { callId: call.id, contactId: call.data.contactId, reason: blocked.blockedReason }, call.id);
      return save(context, db, call, blocked);
    }
    if (placed === null || (!placed.ok && 'unknown' in placed)) {
      return save(context, db, call, { ...call.data, legs, statusDetail: notConfirmed(placed?.reason ?? 'no answer'), awaitsUntil: new Date(deps.now() + UNCONFIRMED_MS).toISOString() });
    }
    if (!placed.ok) {
      const failed: CallData = { ...call.data, legs, status: 'failed', statusDetail: `The carrier could not call the Contact: ${placed.reason}`, endedAt: nowIso(deps) };
      failed.conversationId = await callInConversation(context, { id: call.id, data: failed });
      settleMinutes(context, call.id, failed);
      return save(context, db, call, failed);
    }
    return save(context, db, call, { ...call.data, legs: [...legs, { to: call.data.to, userId: null, state: 'ringing', kind: 'original' }], contactRef: placed.ref });
  }

  const listCalls = phoneTool({
    name: 'calls.list',
    title: 'List calls',
    description:
      "The Sub-account's calls, newest first, as the softphone's call log shows them: optionally only those ringing for you now (ringing), one Contact's, or one direction. Only calls whose Contact you see, as everywhere else. At most 100 a page.",
    input: z.object({
      ringing: queryBoolean().optional(),
      contactId: Id.optional(),
      direction: z.enum(['inbound', 'outbound']).optional(),
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
    }),
    output: z.object({ calls: z.array(Call), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: CONVERSATIONS_VIEW,
    examples: [{}, { ringing: true }, { contactId: EXAMPLE_ID, limit: 20 }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const limit = input.limit ?? 50;
      const offset = input.cursor === undefined ? 0 : Number.parseInt(input.cursor, 10);
      if (!Number.isInteger(offset) || offset < 0) throw invalid('cursor', 'This cursor is not valid; ask for the first page again.');
      const me = userOf(context);
      const sight = new Map<string, boolean>();
      const sees = async (call: CallData): Promise<boolean> => {
        if (call.contactId === null) return seesCall(context, call);
        const known = sight.get(call.contactId);
        if (known !== undefined) return known;
        const seen = await seesCall(context, call);
        sight.set(call.contactId, seen);
        return seen;
      };
      if (input.ringing === true) {
        const ringing = me === null ? [] : await newest<CallData>(db, where, CALL, { limit: 20, offset: 0, field: 'status', value: 'ringing' });
        const live = me === null ? [] : await newest<CallData>(db, where, CALL, { limit: 20, offset: 0, field: 'status', value: 'in-progress' });
        const mine = [
          ...ringing.filter((c) => c.data.direction === 'inbound' && c.data.legs.some((leg) => leg.userId === me && leg.state === 'ringing')),
          ...live.filter((c) => c.data.legs.some((leg) => leg.userId === me && leg.state === 'ringing' && (leg.kind === 'transfer' || leg.kind === 'participant'))),
        ];
        const calls = [];
        for (const c of mine) if (await sees(c.data)) calls.push(await callOut(db, c, context));
        return { calls, cursor: null };
      }
      const page = await newest<CallData>(db, where, CALL, {
        limit: limit + 1,
        offset,
        ...(input.contactId === undefined ? {} : { field: 'contactId', value: input.contactId }),
      });
      const calls = [];
      for (const c of page.slice(0, limit)) {
        if (input.direction !== undefined && c.data.direction !== input.direction) continue;
        if (await sees(c.data)) calls.push(await callOut(db, c, context));
      }
      return { calls, cursor: page.length > limit ? String(offset + limit) : null };
    },
  });

  const notificationDescribe = phoneTool({
    name: 'calls.notification.describe',
    title: "Describe a call for a Notification's email",
    description:
      "For the Notifications mailer only: a call a Notification is about, as the User it goes to may see it now (their Role's sight of calls here, as calls.list shows them): who called (the Contact's name, else their number, which a Role that hides phone numbers never shows), the number they called with its name, and when, in the time zone and clock given; and the page that opens it. A call they do not see is answered as not seen, with its title alone.",
    input: z.object({ userId: Id, id: Id, title: z.string().max(500), timeZone: z.string().min(1).max(100), clock: z.enum(['12h', '24h']) }),
    output: z.object({
      seen: z.boolean(),
      title: z.string(),
      rows: z.array(z.object({ label: z.string(), value: z.string() })),
      page: z.string().nullable(),
    }),
    tables: [],
    actionClass: 'read',
    permission: CONVERSATIONS_VIEW,
    principals: ['system'],
    examples: [{ userId: EXAMPLE_ID, id: EXAMPLE_ID, title: 'Missed call', timeZone: 'America/New_York', clock: '12h' }],
    handler: async (input, context) => {
      const { db, place, where } = here(context);
      const unseen = { seen: false, title: input.title, rows: [], page: null };
      const call = await load<CallData>(db, where, CALL, input.id);
      if (!call) return unseen;
      const sight = await callSeenBy(context, db, place, input.userId, call.data);
      if (sight === null) return unseen;
      const shown = await callOut(db, call, { visibility: sight });
      const theirs = shown.direction === 'inbound' ? shown.from : shown.to;
      const ours = shown.direction === 'inbound' ? shown.to : shown.callerId;
      const line = call.data.channelAccountId === null ? null : await load<NumberData>(db, where, NUMBER, call.data.channelAccountId, { trash: true });
      const written = (phone: string) => displayPhone(phone, line?.data.country ?? null);
      const named = shown.contactId === null ? null : await contactNamed(db, place, shown.contactId, sight);
      const number = theirs === HIDDEN_ADDRESS || theirs === '' ? null : written(theirs);
      const hidesPhone = theirs === HIDDEN_ADDRESS;
      const who = named !== null && !PHONE_WRITTEN.test(named.trim()) && !(hidesPhone && HOLDS_PHONE.test(named)) ? named : number;
      const lineNumber = written(line?.data.number ?? ours);
      const lineName = line?.data.name.trim() ?? '';
      return {
        seen: true,
        title: who === null ? input.title : `${input.title} from ${who}`,
        rows: [
          { label: 'From', value: who ?? 'Someone whose number is hidden from you' },
          { label: 'To', value: lineName === '' || lineName === line?.data.number ? lineNumber : `${lineName}, ${lineNumber}` },
          { label: 'When', value: spokenAt(shown.startedAt, input.timeZone, input.clock) },
        ],
        page: fixPage(place.subAccountId, shown.conversationId === null ? 'conversations/calls' : `conversations/${shown.conversationId}`),
      };
    },
  });

  const answer = phoneTool({
    name: 'calls.answer',
    title: 'Answer a call',
    description: "Connects your softphone to a call ringing for you; the other softphones stop ringing.",
    input: z.object({ id: Id }),
    output: Call,
    tables: ['phone.objects'],
    actionClass: 'irreversible',
    permission: SEND,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const call = await liveCall(db, where, input.id);
      const me = userOf(context);
      if (!ended(call.data) && call.data.legs.some((leg) => leg.userId !== null && leg.userId === me && leg.state === 'connected')) return kept(context, await callOut(db, call, context));
      const mine = call.data.legs.find((leg) => leg.userId !== null && leg.userId === me && leg.state === 'ringing');
      const transfer = mine?.kind === 'transfer' && !ended(call.data);
      const joining = transfer || (mine?.kind === 'participant' && !ended(call.data));
      const dialling = call.data.ringFirst?.userId === me && (call.data.contactRef ?? null) === null && call.data.status === 'ringing';
      if (!mine || (!joining && !dialling && (call.data.status !== 'ringing' || call.data.direction !== 'inbound'))) throw invalid('id', 'This call is no longer ringing for you.');
      const leaving = transfer ? call.data.legs.filter((leg) => leg !== mine && leg.userId !== null && leg.state === 'connected' && leg.kind !== 'participant') : [];
      const asked = await answerAtCarrier(context, db, where, call, { to: mine.to, leaving: leaving.map((leg) => leg.to) }, dialling);
      const after = here(context).db;
      const now = await liveCall(after, where, input.id);
      if (asked.refused !== null) {
        forgetAsk(context, where, now.id, { mark: retryKey(context) });
        throw invalid('id', asked.refused);
      }
      await settleAsk(after, where, now.id, retryKey(context));
      if (ended(now.data) && !ended(call.data) && asked.gate === null) return kept(context, await callOut(after, now, context));
      const legs = now.data.legs.map((leg) =>
        leg.to === mine.to && leg.state === 'ringing'
          ? { ...leg, state: 'connected' }
          : leaving.some((l) => l.to === leg.to && l.state === leg.state)
            ? { ...leg, state: 'ended' }
            : mine.kind !== 'participant' && leg.userId !== null && leg.state === 'ringing'
              ? { ...leg, state: 'cancelled' }
              : leg,
      );
      if (joining) {
        const left = transfer && now.data.direction === 'inbound' && leaving.some((l) => l.userId === now.data.answeredBy);
        const saved = await save(context, after, now, { ...now.data, legs, ...(left ? { answererLeftAt: now.data.answererLeftAt ?? nowIso(deps) } : {}) });
        return callOut(after, saved, context);
      }
      if (asked.gate !== null) return callOut(after, await contactCalled(context, after, now, legs, asked.gate, asked.placed), context);
      const next: CallData = { ...now.data, status: 'in-progress', answeredBy: me, answeredAt: nowIso(deps), legs };
      next.conversationId = await callInConversation(context, { id: call.id, data: next });
      const saved = await save(context, after, now, next);
      event(context, 'phone.call.answered', { callId: call.id, answeredBy: me, contactId: call.data.contactId }, call.id);
      return callOut(after, saved, context);
    },
  });

  const update = phoneTool({
    name: 'calls.update',
    title: 'Change a call',
    description: 'Mutes or holds a live call, sends keypad keys, or sets the outcome and notes after it. The outcome travels with the call event for workflows and counts in call reports. Mute, hold and keys are for someone on the call, or a Role that manages phone settings.',
    input: z.object({ id: Id, muted: z.boolean().optional(), onHold: z.boolean().optional(), digits: z.string().optional(), outcomeId: Id.nullable().optional(), notes: z.string().optional() }),
    output: Call,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SEND,
    examples: [{ id: EXAMPLE_ID, notes: 'Wants a quote' }, { id: EXAMPLE_ID, outcomeId: null }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const first = await visibleCall(context, db, where, input.id, true);
      const changes: Parameters<typeof deps.carrier.control>[1][] = [];
      if (input.digits !== undefined) {
        if (!/^[0-9*#]+$/.test(input.digits)) throw invalid('digits', 'Keypad keys are 0 to 9, * and #.');
        await onCall(context, first.data, 'press keys for');
        changes.push({ kind: 'digits', digits: input.digits });
      }
      if (input.muted !== undefined && input.muted !== first.data.muted) {
        await onCall(context, first.data, 'mute');
        changes.push({ kind: 'mute', on: input.muted });
      }
      if (input.onHold !== undefined && input.onHold !== first.data.onHold) {
        await onCall(context, first.data, 'hold');
        changes.push({ kind: 'hold', on: input.onHold });
      }
      const ref = first.data.carrierRef;
      if (ref !== null && changes.length > 0) {
        const refused = await context.outside(async () => {
          for (const change of changes) {
            const done = await deps.carrier.control(ref, change);
            if (!done.ok) return done;
          }
          return null;
        }, CARRIER_AGAIN);
        if (refused !== null) {
          if (refused.moved === true) keepConference(context, first.id);
          throw invalid('id', `The carrier could not change the call: ${refused.reason}`);
        }
      }
      const after = here(context).db;
      const call = changes.length > 0 ? await visibleCall(context, after, where, input.id, true) : first;
      const next: CallData = { ...call.data };
      for (const change of changes) {
        if (change.kind === 'mute') next.muted = change.on;
        if (change.kind === 'hold') next.onHold = change.on;
        if ((change.kind === 'mute' || change.kind === 'hold') && ref !== null) next.conferenceAt = call.data.conferenceAt ?? nowIso(deps);
      }
      if (input.outcomeId !== undefined) {
        if (input.outcomeId === null) {
          next.outcomeId = null;
          next.outcome = null;
        } else {
          const outcome = await load<{ name: string }>(after, where, 'outcome', input.outcomeId);
          if (!outcome) throw invalid('outcomeId', 'There is no such call outcome here.');
          next.outcomeId = outcome.id;
          next.outcome = outcome.data.name;
        }
      }
      if (input.notes !== undefined) next.notes = input.notes;
      if (same(next, call.data)) {
        context.activity.keep();
        return callOut(after, call, context);
      }
      if (next.outcomeId !== call.data.outcomeId && call.data.conversationId !== null) next.conversationId = await callInConversation(context, { id: call.id, data: next });
      const saved = await save(context, after, call, next);
      if (next.outcomeId !== call.data.outcomeId) event(context, 'phone.call.outcome', { callId: call.id, contactId: call.data.contactId, outcomeId: next.outcomeId, outcome: next.outcome }, call.id);
      return callOut(after, saved, context);
    },
  });

  const transfer = phoneTool({
    name: 'calls.transfer',
    title: 'Transfer a call',
    description: 'Sends a live call to another User, an outside number or a phone menu option, at once or after speaking to them first (warm). A transfer nobody answers comes back to you. Only someone on the call, or a Role that manages phone settings, transfers it; an outside number also needs the right to make calls.',
    input: z.object({
      id: Id,
      to: z.union([z.object({ userId: Id }), z.object({ number: z.string() }), z.object({ ivrId: Id, option: z.string() })]),
      warm: z.boolean().default(false),
    }),
    output: Call,
    tables: ['phone.objects'],
    actionClass: 'irreversible',
    permission: SEND,
    needs: [{ module: PHONE_SEND.module, action: PHONE_SEND.action, for: 'dialling an outside number', when: (input) => 'number' in input.to }],
    consent: true,
    includes: ['consent.check', SEND_LIMIT_CHECK, HOLDERS],
    spends: { estimate: (input, price) => ({ ...money('number' in input.to ? blockGuide(pricedWith(deps, price), guideItem(input.to.number)) : 0), description: 'The first minutes of a transfer to an outside number' }) },
    examples: [{ id: EXAMPLE_ID, to: { number: '+12025550188' } }],
    handler: async (input, context) => {
      const { db, place, where } = here(context);
      const call = await visibleCall(context, db, where, input.id, true);
      await onCall(context, call.data, 'transfer');
      let leg: Pick<Leg, 'to' | 'userId' | 'item' | 'reservationId' | 'at'>;
      if ('userId' in input.to) {
        const user = await userInSubAccount(db, place, input.to.userId);
        if (!user.ok) throw invalid('to', `${user.name} cannot take this Sub-account's calls.`);
        leg = { to: `user:${input.to.userId}`, userId: input.to.userId };
      } else if ('number' in input.to) {
        const number = await numberAt(db, placeOf(context.tenant), 'to', input.to.number);
        const risky = highRiskOff(number, await settingsOf(db, where));
        if (risky !== null) throw invalid('to', `${number} is a high-risk destination (${risky}) that is off for this Sub-account.`);
        leg = { to: number, userId: null, ...(await holdLeg(context, call, number)) };
      } else {
        const ivr = await load<{ live: { options: { key: string }[] } | null }>(db, where, 'ivr', input.to.ivrId);
        const option = input.to.option;
        if (!ivr?.data.live?.options.some((o) => o.key === option)) throw invalid('to', `That phone menu has no live option ${option}.`);
        leg = { to: `ivr:${ivr.id}:${option}`, userId: null };
      }
      const dialled = await legAtCarrier(context, db, call, { to: leg.to, kind: 'transfer' }, 'number' in input.to ? leg.to : null);
      if (!dialled.ok) throw invalid('to', `The carrier could not transfer the call: ${dialled.reason}`);
      const after = here(context).db;
      const now = await visibleCall(context, after, where, input.id, true);
      await settleAsk(after, where, now.id, retryKey(context));
      const conferenceAt = call.data.carrierRef === null ? (now.data.conferenceAt ?? null) : (now.data.conferenceAt ?? nowIso(deps));
      const saved = await save(context, after, now, { ...now.data, conferenceAt, legs: [...now.data.legs, { ...leg, state: 'ringing', kind: 'transfer' }] });
      event(context, 'phone.call.transferred', { callId: call.id, to: leg.to, warm: input.warm, by: userOf(context) }, call.id);
      return callOut(after, saved, context);
    },
  });

  const addParticipant = phoneTool({
    name: 'calls.add-participant',
    title: 'Add a third person to a call',
    description: 'Adds an outside number or another User to a live call; all hear each other. The recording notice plays again when they join, and the Wallet is charged for the added leg. Only someone on the call, or a Role that manages phone settings, adds to it; an outside number also needs the right to make calls.',
    input: z.object({ id: Id, number: z.string().optional(), userId: Id.optional() }),
    output: Call,
    tables: ['phone.objects'],
    actionClass: 'irreversible',
    permission: SEND,
    needs: [{ module: PHONE_SEND.module, action: PHONE_SEND.action, for: 'dialling an outside number', when: (input) => input.userId === undefined && input.number !== undefined }],
    consent: true,
    includes: ['consent.check', SEND_LIMIT_CHECK, HOLDERS],
    spends: { estimate: (input, price) => ({ ...money(input.number !== undefined && input.userId === undefined ? blockGuide(pricedWith(deps, price), guideItem(input.number)) : 0), description: 'The first minutes of the added leg' }) },
    examples: [{ id: EXAMPLE_ID, number: '+12025550199' }],
    handler: async (input, context) => {
      const { db, place, where } = here(context);
      const call = await visibleCall(context, db, where, input.id, true);
      await onCall(context, call.data, 'add a person to');
      let leg: Pick<Leg, 'to' | 'userId' | 'item' | 'reservationId' | 'at'>;
      if (input.userId !== undefined) {
        await requireStaff(db, place, input.userId, 'userId');
        leg = { to: `user:${input.userId}`, userId: input.userId };
      } else if (input.number !== undefined) {
        const number = await numberAt(db, placeOf(context.tenant), 'number', input.number);
        const risky = highRiskOff(number, await settingsOf(db, where));
        if (risky !== null) throw invalid('number', `${number} is a high-risk destination (${risky}) that is off for this Sub-account.`);
        leg = { to: number, userId: null, ...(await holdLeg(context, call, number)) };
      } else throw invalid('number', 'Say who to add: a number or a User.');
      const dialled = await legAtCarrier(context, db, call, { to: leg.to, kind: 'participant' }, input.userId === undefined ? leg.to : null);
      if (!dialled.ok) throw invalid('number', `The carrier could not add them: ${dialled.reason}`);
      const after = here(context).db;
      const now = await visibleCall(context, after, where, input.id, true);
      await settleAsk(after, where, now.id, retryKey(context));
      const recording = now.data.recording.state === 'recording' || now.data.transcription.state === 'pending' ? { ...now.data.recording, noticePlayed: true } : now.data.recording;
      const conferenceAt = call.data.carrierRef === null ? (now.data.conferenceAt ?? null) : (now.data.conferenceAt ?? nowIso(deps));
      const saved = await save(context, after, now, { ...now.data, recording, conferenceAt, legs: [...now.data.legs, { ...leg, state: 'ringing', kind: 'participant' }] });
      event(context, 'phone.call.participant-added', { callId: call.id, to: leg.to }, call.id);
      return callOut(after, saved, context);
    },
  });

  const hangup = phoneTool({
    name: 'calls.hangup',
    title: 'Hang up a call',
    description:
      "Ends a live call from the softphone, as the other side hanging up does: the carrier hangs up, and the call is kept ended with its length, charge, recording and transcript, and shows in the Contact's conversation. A call that has ended already stays as it is.",
    input: z.object({ id: Id }),
    output: Call,
    tables: ['phone.objects'],
    actionClass: 'irreversible',
    permission: SEND,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      let call = await visibleCall(context, db, where, input.id, true);
      if (ended(call.data)) return kept(context, await callOut(db, call, context));
      if (call.data.direction === 'inbound' && call.data.status === 'ringing') throw invalid('id', 'This call is still ringing; answer it first, or leave it to ring through to voicemail.');
      const ref = call.data.carrierRef;
      const done = ref === null ? null : await context.outside(() => deps.carrier.control(ref, { kind: 'hangup' }), CARRIER_AGAIN);
      if (done !== null && !done.ok) throw invalid('id', `The carrier could not hang up: ${done.reason}`);
      const after = here(context).db;
      const first = call;
      call = await visibleCall(context, after, where, input.id, true);
      if (ended(call.data) && !ended(first.data)) return kept(context, await callOut(after, call, context));
      const now = nowIso(deps);
      const sinceAnswer = call.data.answeredAt === null ? 0 : Math.max(0, Math.round((deps.now() - Date.parse(call.data.answeredAt)) / 1000));
      const next: CallData = await payTranscript(context, call.id, call.data, { ...call.data, ...endPatch(call.data, now, Math.max(call.data.talkedSeconds, sinceAnswer)), instruction: null });
      if (ref === null) settleMinutes(context, call.id, next);
      endedEvent(context, call.id, call.data, next.status, next.talkedSeconds);
      next.conversationId = await callInConversation(context, { id: call.id, data: next });
      return callOut(after, await save(context, after, call, next), context);
    },
  });

  const recordingEnded = (call: CallData) => call.direction === 'inbound' && call.status === 'forwarded' ? call.endedAt !== null : ended(call);

  const recordingStop = phoneTool({
    name: 'calls.recording.stop',
    title: 'Stop recording a call',
    description: 'Stops recording and transcription for the rest of the call, as anyone on it may ask. The saved recording and transcript end there.',
    input: z.object({ id: Id }),
    output: Call,
    tables: ['phone.objects'],
    actionClass: 'irreversible',
    permission: SEND,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      let call = await visibleCall(context, db, where, input.id, true);
      const recording = call.data.recording.state === 'recording';
      const transcribing = call.data.transcription.state === 'pending';
      if ((!recording && !transcribing) || recordingEnded(call.data)) return kept(context, await callOut(db, call, context));
      const ref = call.data.carrierRef;
      if (ref !== null && (recording || call.data.callType !== 'ai')) {
        const done = await context.outside(() => deps.carrier.control(ref, { kind: 'stop-recording', ...(call.data.liveTranscript !== undefined ? { transcript: true } : {}) }), CARRIER_AGAIN);
        if (!done.ok) throw invalid('id', `The carrier could not stop the recording: ${done.reason}`);
      }
      const after = here(context).db;
      const first = call;
      call = await visibleCall(context, after, where, input.id, true);
      if (recordingEnded(call.data) && !recordingEnded(first.data)) return kept(context, await callOut(after, call, context));
      const answered = call.data.answeredAt === null ? null : Date.parse(call.data.answeredAt);
      const atSecond = call.data.talkedSeconds > 0 || answered === null ? call.data.talkedSeconds : Math.max(0, Math.round((deps.now() - answered) / 1000));
      const saved = await save(context, after, call, {
        ...call.data,
        recording: recording ? { ...call.data.recording, state: 'stopped' } : call.data.recording,
        transcription: transcribing ? { state: 'stopped', reason: 'Recording was stopped during the call.' } : call.data.transcription,
        recordingStoppedAt: atSecond,
        ...(call.data.nativeTranscript && !byAiAgent(call.data) ? { nativeTranscript: { ...call.data.nativeTranscript, stoppedAt: new Date(deps.now()).toISOString() } } : {}),
      });
      event(context, 'phone.call.recording-stopped', { callId: call.id, atSecond }, call.id);
      return callOut(after, saved, context);
    },
  });

  const recordingGet = phoneTool({
    name: 'calls.recording.get',
    title: "Play a call's recording",
    description: "A short-lived link to a call's recording, which starts with the recording notice, or to a voicemail's; ready is false until the carrier has sent the audio. It follows the Contact's visibility and the Sub-account's retention period.",
    input: z.object({ callId: Id }),
    output: RecordingOut,
    tables: [],
    includes: ['records.files.link'],
    actionClass: 'read',
    permission: CONVERSATIONS_VIEW,
    examples: [{ callId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const call = await visibleCall(context, db, where, input.callId);
      const kept = call.data.recording.state === 'recording' || call.data.recording.state === 'stopped';
      const voicemail = call.data.status === 'voicemail' && (call.data.voicemail?.seconds ?? 0) > 0 && call.data.recording.state !== 'expired';
      const fileId = call.data.recordingFileId ?? null;
      const unavailable = recordingOut(call.data).unavailable;
      if (!unavailable && !voicemail && (!kept || (fileId === null && call.data.talkedSeconds === 0))) throw notFound();
      const settings = await settingsOf(db, where);
      const endedAt = call.data.endedAt === null ? deps.now() : Date.parse(call.data.endedAt);
      if (deps.now() - endedAt > settings.recordingRetentionDays * 86_400_000) throw notFound();
      if (unavailable) throw new ToolError({ code: 'not_found', message: 'The carrier could not save this recording. No audio file is available.' });
      const expires = deps.now() + 10 * 60_000;
      const seconds = voicemail ? (call.data.voicemail?.seconds ?? 0) : (call.data.recordingFileSeconds ?? call.data.recordingStoppedAt ?? call.data.talkedSeconds);
      const file = fileId === null ? null : await context.tools.call('records.files.link', { fileId });
      if (file !== null && !file.ok) throw new ToolError(file.error);
      const link = file === null ? null : (file.data as { url: string; expiresAt: string });
      return {
        callId: call.id,
        url: link?.url ?? recordingLink(options.recordingSecret, options.recordingOrigin, call.id, expires),
        expiresAt: link?.expiresAt ?? new Date(expires).toISOString(),
        ready: link !== null,
        durationSeconds: seconds,
        startsWithNotice: !voicemail && call.data.recording.noticePlayed,
        stoppedAtSecond: voicemail ? null : call.data.recordingStoppedAt,
      };
    },
  });

  const transcriptGet = phoneTool({
    name: 'calls.transcript.get',
    title: "Read a call's transcript",
    description: "A recorded call's or voicemail's transcript with speakers and a short summary. It stops where recording was stopped, and follows the Contact's visibility.",
    input: z.object({ callId: Id }),
    output: TranscriptOut,
    tables: [],
    actionClass: 'read',
    permission: CONVERSATIONS_VIEW,
    examples: [{ callId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const call = await visibleCall(context, db, where, input.callId);
      const t = transcriptionOut(call.data);
      if (t.state === 'off') throw notFound();
      const until = call.data.recordingStoppedAt;
      const segments = call.data.segments.filter((s) => until === null || s.atSecond <= until);
      if (t.state === 'skipped') return { callId: call.id, status: 'skipped' as const, reason: t.reason, segments: [], summary: null, coversUntilSecond: null };
      const ready = t.state === 'ready' || (t.state === 'stopped' && ended(call.data) && !(call.data.nativeTranscript && !byAiAgent(call.data)));
      return { callId: call.id, status: ready ? ('ready' as const) : ('pending' as const), reason: t.reason, segments: ready ? segments : [], summary: ready ? call.data.summary : null, coversUntilSecond: until };
    },
  });

  const transcriptAdd = phoneTool({
    name: 'calls.transcript.add',
    title: "Add to a call's transcript",
    description:
      "For an AI agent's call in its voice room only (live-ai-agents.voice.turn): what the caller and the agent said, kept in the call's transcript while the call is recorded or transcribed, as the carrier's own speech reports are. Once recording is stopped, or the call is over, nothing more is kept.",
    input: z.object({ id: Id, segments: z.array(z.object({ speaker: z.enum(['contact', 'other']), text: z.string().max(10_000) })).min(1).max(20) }),
    output: z.object({ id: Id, kept: z.number().int().nonnegative() }),
    tables: ['phone.objects'],
    actionClass: 'irreversible',
    undo: { none: 'What was said on a call cannot be taken back.' },
    principals: ['live-ai-agent'],
    permission: { module: 'phone', action: 'edit' },
    examples: [{ id: EXAMPLE_ID, segments: [{ speaker: 'contact', text: 'Do you clean carpets?' }] }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const call = await callOf(db, where, input.id, true);
      const keeping = call.data.recording.state === 'recording' || call.data.transcription.state === 'pending';
      if (!keeping || ended(call.data)) return kept(context, { id: call.id, kept: 0 });
      const answered = call.data.answeredAt === null ? deps.now() : Date.parse(call.data.answeredAt);
      const atSecond = Math.max(0, Math.round((deps.now() - answered) / 1000));
      const segments = [...call.data.segments, ...input.segments.filter((s) => s.text.trim() !== '').map((s) => ({ speaker: s.speaker, userId: null, text: s.text.trim(), atSecond }))];
      if (segments.length === call.data.segments.length) return kept(context, { id: call.id, kept: 0 });
      await save(context, db, call, { ...call.data, segments });
      return { id: call.id, kept: segments.length - call.data.segments.length };
    },
  });

  const log = phoneTool({
    name: 'calls.log',
    title: 'Log a call made elsewhere',
    description: 'Records a call made outside our phone system, such as on a personal phone, with its direction, number, time, duration, outcome and a note. It shows in the conversation marked as logged and charges nothing.',
    input: z.object({
      contactId: Id,
      direction: z.enum(['inbound', 'outbound']),
      number: z.string().optional(),
      at: Instant,
      durationSeconds: wholeNumber({ min: 0 }),
      outcome: z.string().optional(),
      note: z.string().optional(),
    }),
    output: Call,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: CONVERSATIONS_EDIT,
    examples: [{ contactId: EXAMPLE_ID, direction: 'outbound', at: '2026-11-01T10:00:00.000Z', durationSeconds: 300, outcome: 'Booked' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      if (input.durationSeconds < 0) throw invalid('durationSeconds', 'A call cannot last less than no time.');
      const contact = await contactOf(context, input.contactId);
      const other = input.number === undefined ? (contact.phone ?? '') : await numberAt(db, placeOf(context.tenant), 'number', input.number);
      const me = userOf(context);
      const ends = new Date(Date.parse(input.at) + input.durationSeconds * 1000).toISOString();
      const outcome = input.outcome === undefined ? null : ((await list<{ name: string }>(db, where, 'outcome')).find((o) => o.data.name.toLowerCase() === input.outcome?.toLowerCase()) ?? null);
      const made = await insert<CallData>(
        context,
        db,
        where,
        CALL,
        newCall(deps, {
          contactId: contact.id,
          direction: input.direction,
          from: input.direction === 'inbound' ? other : '',
          to: input.direction === 'outbound' ? other : '',
          callerId: '',
          status: 'completed',
          userId: me,
          answeredBy: input.direction === 'inbound' ? me : null,
          startedAt: input.at,
          answeredAt: input.at,
          endedAt: ends,
          durationSeconds: input.durationSeconds,
          logged: true,
          outcomeId: outcome?.id ?? null,
          outcome: outcome?.data.name ?? input.outcome ?? null,
          notes: input.note ?? null,
          talkedSeconds: input.durationSeconds,
        }),
      );
      const shown = await callTool(context, 'conversations.calls.add', {
        contactId: contact.id,
        from: input.direction === 'inbound' ? other || 'unknown' : 'logged by hand',
        to: input.direction === 'outbound' ? other || 'unknown' : 'logged by hand',
        at: input.at,
        call: { callId: made.id, direction: input.direction, result: made.data.outcome ?? 'answered', durationSeconds: input.durationSeconds, answeredBy: input.direction === 'inbound' ? me : null, placedBy: input.direction === 'outbound' ? me : null, logged: true },
      });
      if (!shown.ok) throw new ToolError(shown.error);
      event(context, 'phone.call.logged', { callId: made.id, contactId: contact.id, direction: input.direction, durationSeconds: input.durationSeconds, outcome: made.data.outcome }, made.id);
      const conversationId = await callInConversation(context, made);
      return callOut(db, conversationId === null ? made : await save(context, db, made, { ...made.data, conversationId }), context);
    },
  });

  const outcomeOut = (o: { id: string; data: { name: string }; deletedAt: string | null }) => ({ id: o.id, name: o.data.name, deletedAt: o.deletedAt });
  const taken = (name: string) => () => invalid('name', `The name "${name}" is taken by another call outcome.`);

  const outcomeList = phoneTool({
    name: 'call-outcomes.list',
    title: 'List call outcomes',
    description: 'The outcomes Users pick after a call, such as "Booked", by name; deleted ones only when asked, since past calls keep showing them.',
    input: z.object({ includeDeleted: queryBoolean().optional() }),
    output: z.object({ outcomes: z.array(Outcome) }),
    tables: [],
    actionClass: 'read',
    permission: CONVERSATIONS_VIEW,
    examples: [{}],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const all = await list<{ name: string }>(db, where, 'outcome', { trash: true });
      const shown = all.filter((o) => input.includeDeleted === true || o.deletedAt === null).map(outcomeOut);
      shown.sort((a, b) => a.name.localeCompare(b.name));
      return { outcomes: shown };
    },
  });

  const outcomeCreate = phoneTool({
    name: 'call-outcomes.create',
    title: 'Add a call outcome',
    description: 'Adds an outcome Users pick after a call, such as "Booked". Names are unique in the Sub-account.',
    input: z.object({ name: z.string().trim().min(1) }),
    output: Outcome,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: CONFIGURATION,
    examples: [{ name: 'Booked' }, { name: 'Left voicemail' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      return outcomeOut(await insert(context, db, where, 'outcome', { name: input.name }, { key: input.name.toLowerCase(), taken: taken(input.name) }));
    },
  });

  const outcomeUpdate = phoneTool({
    name: 'call-outcomes.update',
    title: 'Rename a call outcome',
    description: 'Renames an outcome; past calls stay linked to it and show the new name.',
    input: z.object({ id: Id, name: z.string().trim().min(1) }),
    output: Outcome,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, name: 'Booked a visit' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const found = await load<{ name: string }>(db, where, 'outcome', input.id, { lock: true });
      if (!found) throw notFound();
      if (found.data.name === input.name) {
        context.activity.keep();
        return outcomeOut(found);
      }
      return outcomeOut(await save(context, db, found, { name: input.name }, { key: input.name.toLowerCase(), taken: taken(input.name) }));
    },
  });

  const outcomeDelete = phoneTool({
    name: 'call-outcomes.delete',
    title: 'Delete a call outcome',
    description: 'Takes an outcome off the list Users pick from; past calls keep showing it.',
    input: z.object({ id: Id }),
    output: Outcome,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const found = await load<{ name: string }>(db, where, 'outcome', input.id, { lock: true });
      if (!found) throw notFound();
      return outcomeOut(await save(context, db, found, found.data, { deletedAt: nowIso(deps) }));
    },
  });

  const blocksNext = phoneTool({
    name: BLOCK_TOOL,
    title: "Hold a call's next minutes",
    description:
      "For the platform's timers only: as the minutes an outbound call, or a number dialled on a call (a forward, a transfer, a person added), holds in the Wallet run out, holds its next block. When the Wallet cannot cover it, a warning tone plays on the call, and the call ends as its held minutes run out. A call the carrier never confirmed is marked failed once its wait is over, and the minutes it held go back.",
    input: DueEvent,
    output: z.object({ callId: Id.nullable(), outcome: z.enum(['held', 'warned', 'ended', 'none']) }),
    tables: ['phone.objects'],
    actionClass: 'irreversible',
    undo: { none: 'Minutes held for a call, or a call ended for want of them, cannot be taken back.' },
    principals: ['system'],
    permission: SEND,
    spends: {
      estimate: (input, price) => ({ ...money(blockGuide(pricedWith(deps, price), blockItem(input.data['item']))), description: "A call's next minutes" }),
      reserve: (input) => (input.data['phase'] === 'end' || input.data['phase'] === 'give-up' ? null : { item: blockItem(input.data['item']), units: PRICES.callBlockMinutes }),
      whenRefused: 'handler',
    },
    examples: [{ eventId: EXAMPLE_ID, type: 'phone.call-block', recordKind: CALL, recordId: EXAMPLE_ID, data: { callId: EXAMPLE_ID, phase: 'reserve' }, activityId: null, occurredAt: '2026-11-09T09:00:00.000Z' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const none = (callId: string | null) => {
        releaseHeld(context, `call-block:${input.eventId}`);
        return kept(context, { callId, outcome: 'none' as const });
      };
      const callId = z.uuid().safeParse(input.data['callId']);
      const legAt = z.number().int().nonnegative().safeParse(input.data['leg']);
      const leg = legAt.success ? legAt.data : undefined;
      const live = (c: CallObj | null): c is CallObj =>
        c !== null && (leg === undefined ? metered(c.data) && !ended(c.data) && c.data.answeredAt !== null : metered(c.data, leg) && c.data.endedAt === null);
      const first = callId.success ? await load<CallData>(db, where, CALL, callId.data) : null;
      const warning = (c: CallObj): string | null => {
        const at = c.data.walletEndsAt ?? null;
        return at !== null && Date.parse(at) > context.now() ? at : null;
      };
      const giveUp = input.data['phase'] === 'give-up';
      const waiting = (c: CallObj | null): c is CallObj => c !== null && waitsUntil(c.data) !== null;
      const ask = giveUp
        ? (waiting(first) ? 'hangup' : null)
        : !live(first) || first.data.carrierRef === null ? null : input.data['phase'] === 'end' ? 'hangup' : heldReservation(context) === null && warning(first) === null ? 'tone' : null;
      let toned = false;
      if (ask !== null && first !== null && first.data.carrierRef !== null) {
        const ref = first.data.carrierRef;
        const done = await context.outside(() => deps.carrier.control(ref, ask === 'hangup' ? { kind: 'hangup' } : { kind: 'tone', tone: 'warning' }), CARRIER_AGAIN);
        toned = ask === 'tone' && (done.ok || done.moved === true);
      }
      const after = here(context).db;
      if (!(await takeDue(after, input.eventId))) return none(null);
      if (!callId.success) return none(null);
      const call = await load<CallData>(after, where, CALL, callId.data, { lock: true });
      if (giveUp) {
        if (!waiting(call)) return none(callId.data);
        const failed: CallData = { ...call.data, ...endPatch(call.data, nowIso(deps), 0), status: 'failed', statusDetail: 'The carrier never confirmed the call, so it was marked failed.', awaitsUntil: null, instruction: null };
        if (failed.ringFirst !== undefined) failed.conversationId = await callInConversation(context, { id: call.id, data: failed });
        settleMinutes(context, call.id, failed);
        await save(context, after, call, failed);
        return { callId: call.id, outcome: 'ended' as const };
      }
      const covered = live(call) ? coveredUntil(call.data, leg) : null;
      if (!live(call) || covered === null) return none(callId.data);
      if (input.data['phase'] === 'end') {
        const detail = 'The call ended: the Wallet could not cover more minutes.';
        if (leg !== undefined) {
          await save(context, after, call, { ...call.data, statusDetail: detail });
          return { callId: call.id, outcome: 'ended' as const };
        }
        const now = nowIso(deps);
        const talked = Math.max(call.data.talkedSeconds, coveredSeconds(call.data));
        const done: CallData = { ...call.data, ...endPatch(call.data, now, talked), statusDetail: detail, instruction: null };
        const next: CallData = await payTranscript(context, call.id, call.data, done);
        settleMinutes(context, call.id, next);
        endedEvent(context, call.id, call.data, next.status, next.talkedSeconds);
        next.conversationId = await callInConversation(context, { id: call.id, data: next });
        await save(context, after, call, next);
        return { callId: call.id, outcome: 'ended' as const };
      }
      const held = heldReservation(context);
      if (held !== null) {
        const next: CallData =
          leg === undefined
            ? { ...call.data, blockHolds: [...(call.data.blockHolds ?? []), held.id] }
            : { ...call.data, legs: call.data.legs.map((l, i) => (i === leg ? { ...l, blockHolds: [...(l.blockHolds ?? []), held.id] } : l)) };
        await save(context, after, call, next);
        await planBlock(context, after, call.id, next, 'reserve', leg);
        return { callId: call.id, outcome: 'held' as const };
      }
      const ends = new Date(covered).toISOString();
      const warned = warning(call);
      const endsAt = warned !== null && warned < ends ? warned : ends;
      const reason = context.reservation?.status === 'refused' ? context.reservation.reason : 'wallet_empty';
      const next: CallData = { ...call.data, walletEndsAt: endsAt, statusDetail: `The call ends at ${endsAt}: ${walletCause(reason)}.`, ...(toned ? { conferenceAt: call.data.conferenceAt ?? nowIso(deps) } : {}) };
      await save(context, after, call, next);
      if (warned === null) event(context, 'phone.call.wallet-low', { callId: call.id, contactId: call.data.contactId, endsAt, reason: walletBlock(reason) }, call.id);
      await planBlock(context, after, call.id, next, 'end', leg);
      return { callId: call.id, outcome: 'warned' as const };
    },
  });

  return [listCalls, notificationDescribe, log, start, dialCommitted, answer, hangup, update, transfer, addParticipant, recordingStop, recordingGet, transcriptGet, transcriptAdd, outcomeList, outcomeCreate, outcomeUpdate, outcomeDelete, blocksNext];
}

