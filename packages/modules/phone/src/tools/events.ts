// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { setTimeout as sleep } from 'node:timers/promises';
import { findProviderConnection } from '@mados/db';
import { UNPRICED, escapeHtml, reportedState, splitDetails, walletStopped } from '@mados/shared';
import { EventJobInput, ToolError, fixPage, hmacIngress, kept, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase, Pool } from 'pg';
import * as z from 'zod';
import { OWN_CARRIER, OWN_CARRIER_PROVIDERS, type OwnCarrierData } from './own-carrier.ts';
import { CALL, DETECTION, SIP_LEG, SOURCE, TOLL_FREE, awaitingEnd, byAiAgent, callInItem, legEnded, minutesOf, settleIn, settleOut, settleOwnEnd, settleSipLeg, sipCall, callOutItem, callInConversation, callOut, dropInConversation, awaited, payTranscript, summaryOf, transcriptAtEnd, voicemailGreeting, endedEvent, endPatch, newCall, placedAfterAll, settingsOf, type CallData, type CallObj, type Instruction, type Leg, type SourceData } from '../calls.ts';
import { PRICES, RECORDING_FILE, callTool, charge, contactWithPhone, dialable, event, here, invalid, notFound, nowIso, phoneTool, senderContact, type Deps } from '../common.ts';
import { forwardingUser } from './forwarding.ts';
import { addOwnedFile } from '@mados/record-core';
import { NUMBER, closeChannel, gone, isWhatsApp, onOwnCarrier, type NumberData, type NumberObj } from '../numbers.ts';
import { Call, Id, Instant, Review, type BusinessHours, type Menu, type Target } from '../schemas.ts';
import { CARRIER_AGAIN, byKey, insert, list, listWhere, load, same, numberService, save, type Obj, type Where } from '../store.ts';
import { menuRecording, poolSourceOf, type IvrData } from './menus.ts';
import { filingKey, unlinkNumbers } from './campaigns.ts';
import { campaignStatus, storedStatus, type CampaignStanding } from '../campaigns.ts';
import { decisionNotice } from '../decisions.ts';
import { completePort, takePorted, type PortedRefs } from './registrations.ts';
import { applyFacts, reachedRegistry, type BrandData } from '../brands.ts';
import { DECIDE as BRAND_REQUEST_DECIDE } from './brands.ts';
import { closeDuty } from '@mados/engine';
import { carrierAccountOf } from './numbers.ts';
import { connected } from './whatsapp.ts';
import type { VerifiedData } from './settings.ts';

const PROVIDER_ONLY = ['provider'] as const;
const PHONE_EDIT = { module: 'phone', action: 'edit' } as const;
const EARLY_REPORT_TRIES = 10;
const EARLY_REPORT_WAIT_MS = 200;

const Input = z.object({
  provider: z.string().min(1),
  connection: z.string().min(1),
  payload: z.string().min(2),
  signature: z.string().min(1),
});

interface CarrierEvent {
  id: string;
  type: string;
  data: Record<string, unknown>;
}

function parse(payload: string): CarrierEvent | null {
  try {
    const value = JSON.parse(payload) as unknown;
    if (typeof value !== 'object' || value === null) return null;
    const { id, type, data } = value as Record<string, unknown>;
    if (typeof id !== 'string' || typeof type !== 'string') return null;
    return { id, type, data: typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {} };
  } catch {
    return null;
  }
}

const Routing = z.object({
  action: z.enum(['ring', 'menu', 'voicemail', 'forward', 'reject', 'not-in-service', 'retry', 'hangup', 'connect', 'bridge', 'none']),
  legs: z.array(z.string()), greeting: z.string().nullable(), greetingRecording: z.string().nullable().optional(),
  holdMusic: z.boolean(), notice: z.boolean(), record: z.boolean().optional(),
});

const none: Instruction = { action: 'none', legs: [], greeting: null, holdMusic: false, notice: false };

interface AiAnswer {
  answer: 'ai' | 'none' | 'wallet-empty';
  sip: string | null;
  agentId?: string | null;
  recording: boolean;
  transcripts: boolean;
}

async function aiAnswer(context: ToolContext, call: { callId: string; direction: 'inbound' | 'outbound'; channel: 'call' | 'whatsapp'; channelAccountId: string | null; from: string; to: string; contactId: string | null; recordingStopped?: true; room?: string }): Promise<AiAnswer> {
  const result = await callTool(context, 'live-ai-agents.calls.answer', call);
  if (!result.ok) return { answer: 'none', sip: null, recording: false, transcripts: false };
  return result.data as AiAnswer;
}

function aiPatch(ai: AiAnswer, now: string, waits = false): Partial<CallData> {
  const notice = ai.recording || ai.transcripts;
  return {
    status: waits ? 'ringing' : 'in-progress',
    answeredAt: waits ? null : now,
    aiAgentId: ai.agentId ?? null,
    legs: ai.sip === null ? [] : [{ to: ai.sip, userId: null, state: waits ? 'ringing' : 'connected', kind: 'original' }],
    recording: { state: ai.recording ? 'recording' : 'off', noticePlayed: notice },
    transcription: { state: ai.transcripts ? 'pending' : 'off', reason: null },
  };
}

const escape = escapeHtml;

const liveAsk = (call: CallData, instruction: Instruction): boolean =>
  call.direction === 'inbound' && call.transcription.state === 'pending' && call.liveTranscript === undefined && !byAiAgent(call) &&
  !call.nativeTranscript && !(call.carrierRef ?? '').startsWith('telnyx:') && ['ring', 'forward', 'voicemail'].includes(instruction.action);

const BUSINESS_SIDE = 'business';

export function twiml(instruction: Instruction | null): string | null {
  if (instruction === null || instruction.action === 'none') return null;
  const notice = instruction.notice ? '<Say>This call is recorded.</Say>' : '';
  const live = instruction.transcribe === true ? '<Start><Transcription/></Start>' : '';
  const say = (text: string | null) => (text ? `<Say>${escape(text)}</Say>` : '');
  const dial = (legs: readonly string[]) => `<Dial timeout="20">${legs.map((leg) => (leg.startsWith('user:') ? `<Client>${escape(leg)}</Client>` : `<Number>${escape(leg)}</Number>`)).join('')}</Dial>`;
  const greeting = instruction.greetingRecording ? `<Play>${escape(instruction.greetingRecording)}</Play>` : say(instruction.greeting);
  const body: Record<Instruction['action'], string> = {
    ring: `${notice}${live}${instruction.holdMusic ? '<Play>hold-music</Play>' : ''}${dial(instruction.legs)}`,
    forward: `${notice}${live}${dial(instruction.legs)}`,
    menu: `${notice}<Gather numDigits="1">${greeting}</Gather>`,
    retry: `<Gather numDigits="1"><Say>Sorry, that is not an option.</Say>${greeting}</Gather>`,
    voicemail: `${notice}${greeting}${live}<Record/>`,
    reject: '<Reject/>',
    'not-in-service': '<Say>The number you have called is not in service.</Say><Hangup/>',
    hangup: '<Hangup/>',
    connect: notice,
    bridge: `<Dial${instruction.record === true ? ' record="dual"' : ''}>${instruction.legs.map((leg) => `<Sip>${escape(leg)}</Sip>`).join('')}</Dial>`,
    none: '',
  };
  return `<Response>${body[instruction.action]}</Response>`;
}

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

export function openAt(hours: BusinessHours, at: number): boolean {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: hours.timeZone, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(at));
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const date = `${part('year')}-${part('month')}-${part('day')}`;
  const time = `${part('hour')}:${part('minute')}`;
  const day = DAYS[new Date(`${date}T00:00:00Z`).getUTCDay()];
  const exception = hours.exceptions.find((e) => e.date === date);
  const windows = exception ? exception.windows : (hours.weekly.find((w) => w.day === day)?.windows ?? []);
  return windows.some((w) => time >= w.opens && time < w.closes);
}

const ReportInput = z.object({
  callId: Id.optional(),
  carrierCallId: z.string().min(1),
  leg: z.string().optional(),
  legRef: z.string().min(1).max(410).optional(),
  voicemailRecording: z.boolean().optional(),
  dial: z.boolean().optional(),
  event: z.enum(['ringing', 'answered', 'completed', 'no-answer', 'busy', 'failed', 'digits', 'speech', 'voicemail', 'recording', 'recording-failed', 'recording-transcript', 'drop-delivered', 'drop-failed', 'machine', 'leg-ended']),
  from: z.string().optional(),
  to: z.string().optional(),
  channel: z.enum(['call', 'whatsapp']).optional(),
  spam: z.boolean().optional(),
  digits: z.string().optional(),
  words: z.string().optional(),
  recordingId: z.string().max(200).optional(),
  recording: z.object({ contentType: z.string(), contentBase64: z.string(), seconds: z.number().int().nonnegative(), endedAt: Instant.optional() }).optional(),
  durationSeconds: z.number().int().nonnegative().optional(),
  reason: z.string().optional(),
  answeredBy: z.enum(['human', 'machine']).optional(),
  conferenceRegion: z.enum(['us1', 'us2', 'ie1', 'de1', 'sg1', 'br1', 'au1', 'jp1']).optional(),
  at: Instant.optional(),
  room: z.string().max(200).optional(),
});
type Report = z.output<typeof ReportInput>;

export const ReviewKind = z.enum(['regulatory-bundle', 'a2p-brand', 'a2p-campaign', 'toll-free', 'port', 'display-name', 'emergency-address', 'caller-id']);
type ReviewKindName = z.output<typeof ReviewKind>;

const BrandFactsInput = z.object({
  status: z.enum(['pending', 'in-review', 'approved', 'failed', 'suspended', 'deletion-pending', 'deleted', 'deletion-failed']),
  identity: z.enum(['self-declared', 'unverified', 'verified', 'vetted-verified']).nullable().optional(),
  score: z.number().int().min(0).max(100).nullable().optional(),
  registryId: z.string().max(100).nullable().optional(),
  russell3000: z.boolean().nullable().optional(),
  feedback: z.array(z.string().max(50)).max(20).optional(),
  reason: z.string().max(4000).nullable().optional(),
  errors: z.array(z.object({ errorCode: z.string().max(20).nullable(), description: z.string().max(2000) })).max(20).optional(),
  vetting: z.enum(['pending', 'vetted', 'failed']).nullable().optional(),
  authentication: z.enum(['pending', 'verified', 'expired', 'failed']).nullable().optional(),
  confirmation: z.enum(['sent', 'confirmed']).nullable().optional(),
  at: z.string().max(40).nullable().optional(),
});

const ReviewInput = z.object({
  kind: ReviewKind,
  carrierId: z.string().min(1),
  outcome: z.enum(['approved', 'rejected', 'pending', 'suspended', 'expired']),
  brand: BrandFactsInput.optional(),
  notFiled: z.boolean().optional(),
  reason: z.string().trim().min(1).optional(),
  field: z.string().optional(),
  problems: z.array(z.object({ errorCode: z.string().max(40).nullable(), description: z.string().max(2000), fields: z.array(z.string().max(200)).max(20) })).max(50).optional(),
  vetted: z.boolean().optional(),
  limits: z
    .array(
      z.object({
        carrier: z.string().min(1).max(60),
        perSecond: z.number().nonnegative().nullable(),
        perMinute: z.number().nonnegative().nullable(),
        perDay: z.number().nonnegative().nullable(),
        tier: z.string().max(60).nullable().default(null),
        shared: z.boolean().default(false),
      }),
    )
    .max(20)
    .optional(),
  direction: z.enum(['in', 'out']).optional(),
  number: z.string().optional(),
  numberRef: z.string().optional(),
  ported: z.array(z.object({ number: z.string(), ref: z.string().min(1) })).max(100).optional(),
  notPorted: z.array(z.object({ number: z.string(), reason: z.string().min(1) })).max(100).optional(),
  decidedAt: z.string().refine((at) => Number.isFinite(Date.parse(at)), 'a time').optional(),
});

export const CarrierControl = z.object({
  ref: z.string(),
  change: z.union([z.object({ kind: z.literal('hangup') }), z.object({ kind: z.literal('bridge'), ref: z.string(), notice: z.boolean() })]),
});
type CarrierControl = z.infer<typeof CarrierControl>;

const RANK: Record<string, number> = { blocked: 0, queued: 0, ringing: 1, 'in-progress': 2, forwarded: 2, voicemail: 3, missed: 4, completed: 4, rejected: 4, failed: 4, busy: 4 };
const finished = (call: CallData) => call.endedAt !== null && RANK[call.status] === 4;

export function eventTools(deps: Deps, pools: { app: Pool }): AnyTool[] {
  async function menuInstruction(context: ToolContext, menuId: string, menu: Menu, notice: boolean, action: 'menu' | 'retry' = 'menu'): Promise<Instruction> {
    const greetingRecording = await menuRecording(deps, context, menuId, menu.greeting.audio);
    return { action, legs: [], greeting: menu.greeting.text ?? null, ...(greetingRecording ? { greetingRecording } : {}), holdMusic: action === 'menu' && menu.holdMusic, notice };
  }

  async function forwardLeg(context: ToolContext, number: NumberObj, to: string, caller: string): Promise<Leg | { refused: string }> {
    const item = callOutItem(deps, to, caller);
    const leg: Leg = { to, userId: null, state: 'ringing', kind: 'forward', item, at: nowIso(deps) };
    if (onOwnCarrier(number.data)) return { ...leg, reservationId: null };
    const held = await context.reserve({ item, units: PRICES.callBlockMinutes });
    return held?.status === 'refused' ? { refused: held.reason } : { ...leg, reservationId: held?.id ?? null };
  }

  function forwardsBack(context: ToolContext, callId: string, legs: readonly Leg[]): void {
    for (const leg of legs) if (leg.item !== undefined && leg.reservationId) charge(context, `call:${callId}:forward-back:${leg.reservationId}`, { item: leg.item, quantity: 0, reservationId: leg.reservationId });
  }

  async function route(context: ToolContext, number: NumberObj, target: Target, caller: string, shut: readonly string[] = []): Promise<{ instruction: Instruction; legs: Leg[]; nextRang: string | null; ivrId?: string }> {
    const { db, where } = here(context);
    const notice = number.data.recording.record || number.data.recording.transcribe;
    const base = { greeting: null, holdMusic: false, notice };
    switch (target.kind) {
      case 'user':
        return { instruction: { ...base, action: 'ring', legs: [`user:${target.userId}`] }, legs: [{ to: `user:${target.userId}`, userId: target.userId, state: 'ringing', kind: 'original' }], nextRang: null };
      case 'users': {
        if (target.mode === 'round-robin') {
          const last = number.data.lastRang;
          const at = last === null ? -1 : target.userIds.indexOf(last);
          const next = target.userIds[(at + 1) % target.userIds.length] ?? target.userIds[0] ?? null;
          if (next === null) break;
          return { instruction: { ...base, action: 'ring', legs: [`user:${next}`] }, legs: [{ to: `user:${next}`, userId: next, state: 'ringing', kind: 'original' }], nextRang: next };
        }
        return {
          instruction: { ...base, action: 'ring', legs: target.userIds.map((id) => `user:${id}`) },
          legs: target.userIds.map((id) => ({ to: `user:${id}`, userId: id, state: 'ringing', kind: 'original' as const })),
          nextRang: null,
        };
      }
      case 'number': {
        const leg = await forwardLeg(context, number, target.number, caller);
        if ('refused' in leg) break;
        return { instruction: { ...base, action: 'forward', legs: [target.number] }, legs: [leg], nextRang: null };
      }
      case 'menu': {
        const ivr = await load<IvrData>(db, where, 'ivr', target.ivrId);
        const live = ivr?.data.live ?? null;
        if (!ivr || live === null) break;
        const hours = live.hours ?? null;
        if (hours !== null && !openAt(hours, deps.now())) {
          if (shut.includes(ivr.id)) break;
          return route(context, number, live.outsideHours ?? { kind: 'voicemail' }, caller, [...shut, ivr.id]);
        }
        return { instruction: await menuInstruction(context, ivr.id, live, notice), legs: [], nextRang: null, ivrId: ivr.id };
      }
      case 'reject':
        return { instruction: { ...base, action: 'reject', legs: [] }, legs: [], nextRang: null };
      default:
        break;
    }
    return { instruction: { ...base, ...(await voicemailGreeting(db, where, number.id, null, deps.links)), action: 'voicemail', legs: [] }, legs: [], nextRang: null };
  }

  async function liveMenu(db: ClientBase, where: Where, numberId: string): Promise<Obj<IvrData> | null> {
    return (await listWhere<IvrData>(db, where, 'ivr', 'numberId', numberId)).find((ivr) => ivr.data.live !== null) ?? null;
  }

  async function saveNumber(context: ToolContext, number: NumberObj, data: NumberData): Promise<void> {
    const { db } = here(context);
    const locked = await load<NumberData>(db, { accountId: number.accountId, subAccountId: number.subAccountId }, NUMBER, number.id, { lock: true });
    if (locked) await save(context, db, locked, data);
  }

  async function trackedContact(context: ToolContext, phone: string, source: string | null): Promise<string> {
    const made = await callTool(context, 'contacts.upsert', { phone, source: source ?? 'Call tracking' });
    if (!made.ok) throw new ToolError(made.error);
    return (made.data as { contact: { id: string } }).contact.id;
  }

  async function usersPhone(context: ToolContext, db: ClientBase, where: Where, phone: string): Promise<boolean> {
    if ((await forwardingUser(db, where, phone)) !== null) return true;
    const held = await callTool(context, 'users.addresses.held', { address: phone });
    return held.ok && (held.data as { held?: unknown }).held === true;
  }

  async function callerContact(context: ToolContext, report: Report, phone: string, source: string): Promise<string | null> {
    const made = await callTool(context, 'contacts.upsert', { phone, source, unproven: true }, `caller:${report.carrierCallId}`);
    return made.ok ? (made.data as { contact: { id: string } }).contact.id : null;
  }

  async function incoming(context: ToolContext, where: Where, report: Report): Promise<CallObj> {
    const { db } = here(context);
    if (report.from === undefined || report.from === '') throw invalid('from', 'A call ringing in needs the number calling.');
    const from = report.from;
    const to = report.to ?? '';
    const spam = report.spam === true;
    const number = await byKey<NumberData>(db, where, NUMBER, to);
    if (!number) throw invalid('to', `${to} is not one of this Sub-account's numbers.`);
    const holder = await contactWithPhone(context, from);
    if (holder.id === null && !holder.nobody) holder.id = await senderContact(context, from);
    const staff = holder.nobody && (await usersPhone(context, db, where, from));
    const tracked = (await listWhere<SourceData>(db, where, SOURCE, 'numberId', number.id))[0] ?? null;
    const pooled = await poolSourceOf(db, where, number.id);
    const fields = newCall(deps, {
      direction: 'inbound',
      channel: report.channel ?? 'call',
      from,
      to,
      callerId: from,
      status: 'ringing',
      channelAccountId: number.id,
      carrierRef: report.carrierCallId,
      spam,
      contactId: holder.id,
      ownCarrier: onOwnCarrier(number.data),
      ...(onOwnCarrier(number.data) && report.carrierCallId.startsWith('telnyx:') && number.data.recording.transcribe ? { nativeTranscript: {} } : {}),
      trackingSourceId: tracked?.id ?? null,
      source: pooled?.source ?? null,
    });
    const id = uuidv7();
    const make = async (patch: Partial<CallData>, instruction: Instruction) => {
      const data: CallData = { ...fields, ...patch, instruction };
      if (liveAsk(data, instruction)) Object.assign(data, { liveTranscript: nowIso(deps), instruction: { ...instruction, transcribe: true } });
      if (data.status !== 'rejected' && data.contactId === null && pooled !== null && !staff) data.contactId = await trackedContact(context, from, pooled.source.source);
      if (data.status !== 'rejected') data.conversationId = await callInConversation(context, { id, data });
      const made = await insert<CallData>(context, db, where, CALL, data, { id });
      event(context, 'phone.call.received', { callId: made.id, from, to, numberId: number.id, contactId: made.data.contactId, status: made.data.status, spam, direction: 'inbound', ivrId: made.data.ivrId ?? null }, made.id);
      return made;
    };
    const ended = nowIso(deps);
    if (number.data.status !== 'active' || gone(number.data, deps.now())) {
      return make({ status: 'rejected', statusDetail: 'The number is not in service.', endedAt: ended }, { ...none, action: 'not-in-service' });
    }
    if (isWhatsApp(number.data) && !(await connected(context, number.id))) {
      return make({ status: 'rejected', statusDetail: `${number.data.name} is disconnected; reconnect it in Channels to take WhatsApp calls.`, endedAt: ended }, { ...none, action: 'reject' });
    }
    const settings = await settingsOf(db, where);
    if (await byKey(db, where, 'block', from)) return make({ status: 'rejected', statusDetail: 'The number is blocked.', endedAt: ended }, { ...none, action: 'reject' });
    if (spam && settings.likelySpam === 'reject') return make({ status: 'rejected', statusDetail: 'The carrier marked it likely spam.', endedAt: ended }, { ...none, action: 'reject' });
    if (fields.ownCarrier !== true) {
      fields.item = callInItem(deps, to, number.data.country, number.data.type);
      const held = await context.reserve({ item: fields.item, units: PRICES.callBlockMinutes });
      if (held?.status === 'refused') {
        return make({ status: 'rejected', statusDetail: walletStopped('Rejected unanswered', held.reason, 'calls in are answered again'), endedAt: ended }, { ...none, action: 'reject' });
      }
      fields.reservationId = held?.id ?? null;
    }
    const notice = number.data.recording.record || number.data.recording.transcribe;
    const recording = {
      recording: { state: number.data.recording.record ? ('recording' as const) : ('off' as const), noticePlayed: notice },
      transcription: { state: number.data.recording.transcribe ? ('pending' as const) : ('off' as const), reason: null },
    };
    if (spam && settings.likelySpam === 'voicemail') return make({ ...recording, status: 'voicemail' }, { ...none, ...(await voicemailGreeting(db, where, number.id, null, deps.links)), action: 'voicemail', notice });
    if (holder.nobody && !staff && !spam && dialable(from)) fields.contactId = await callerContact(context, report, from, pooled === null ? 'Phone call' : (pooled.source.source ?? 'Call tracking'));
    const ai = await aiAnswer(context, { callId: id, direction: 'inbound', channel: fields.channel, channelAccountId: number.id, from, to, contactId: fields.contactId, ...(report.room === undefined ? {} : { room: report.room }) });
    if (ai.answer === 'ai' && ai.sip !== null) return make(aiPatch(ai, nowIso(deps), report.room !== undefined), { ...none, action: 'bridge', legs: [ai.sip], record: ai.recording });
    if (ai.answer === 'wallet-empty') {
      const detail = walletStopped('The AI agent did not answer', 'wallet_empty');
      const forward = number.data.forwarding?.to ?? null;
      const leg = forward === null ? null : await forwardLeg(context, number, forward, from);
      if (forward !== null && leg !== null && !('refused' in leg)) return make({ ...recording, status: 'forwarded', statusDetail: detail, legs: [leg] }, { ...none, action: 'forward', legs: [forward], notice });
      return make({ ...recording, status: 'voicemail', statusDetail: detail }, { ...none, ...(await voicemailGreeting(db, where, number.id, null, deps.links)), action: 'voicemail', notice });
    }
    if (number.data.forwarding?.when === 'always') {
      const forward = number.data.forwarding.to;
      const leg = await forwardLeg(context, number, forward, from);
      if ('refused' in leg) {
        const detail = leg.refused === UNPRICED ? `Not forwarded: calls to ${forward} have no price here yet.` : walletStopped('Not forwarded', leg.refused);
        return make({ ...recording, status: 'voicemail', statusDetail: detail }, { ...none, ...(await voicemailGreeting(db, where, number.id, null, deps.links)), action: 'voicemail', notice });
      }
      return make({ ...recording, status: 'forwarded', legs: [leg] }, { ...none, action: 'forward', legs: [forward], notice });
    }
    const routing = number.data.routing;
    const closed = routing.hours !== null && !openAt(routing.hours, deps.now());
    const menu = await liveMenu(db, where, number.id);
    const live = menu?.data.live ?? null;
    const menuHours = live?.hours ?? null;
    const menuShut = live !== null && menuHours !== null && !openAt(menuHours, deps.now());
    if (!closed && menu && live !== null && !menuShut) return make({ ...recording, ivrId: menu.id }, await menuInstruction(context, menu.id, live, notice));
    const target = closed ? (routing.outsideHours ?? { kind: 'voicemail' as const }) : menuShut ? (live.outsideHours ?? { kind: 'voicemail' as const }) : (pooled?.pool.data.ring ?? routing.ring);
    const routed = await route(context, number, target, from);
    if (routed.nextRang !== null) await saveNumber(context, number, { ...number.data, lastRang: routed.nextRang });
    const status = routed.instruction.action === 'voicemail' ? 'voicemail' : routed.instruction.action === 'reject' ? 'rejected' : routed.instruction.action === 'forward' ? 'forwarded' : 'ringing';
    return make({ ...recording, status, legs: routed.legs, ivrId: routed.ivrId ?? null }, routed.instruction);
  }

  type Step = { patch: Partial<CallData>; instruction: Instruction };

  async function unanswered(context: ToolContext, db: ClientBase, where: Where, call: CallObj, missedLeg?: string): Promise<Step> {
    const legs = call.data.legs.map((leg) => (leg.state === 'ringing' ? { ...leg, state: 'no-answer' } : leg));
    if (call.data.direction === 'outbound' && !call.data.legs.some((leg) => leg.kind === 'transfer' && leg.state === 'ringing')) {
      return { patch: { legs, status: 'missed', statusDetail: 'Nobody answered.', endedAt: nowIso(deps) }, instruction: { ...none, action: 'hangup' } };
    }
    if (call.data.legs.some((leg) => leg.kind === 'transfer' && leg.state === 'ringing')) {
      return { patch: { legs }, instruction: { ...none, action: 'ring', legs: call.data.legs.filter((l) => l.state === 'connected').map((l) => l.to) } };
    }
    const number = call.data.channelAccountId === null ? null : await load<NumberData>(db, where, NUMBER, call.data.channelAccountId);
    const missedForward = missedLeg && call.data.instruction?.action === 'forward' && call.data.instruction.legs.includes(missedLeg);
    if (missedForward && !legs.some(leg => leg.kind === 'forward' && leg.to === missedLeg)) {
      legs.push({ kind: 'forward', to: missedLeg, userId: null, state: 'no-answer' });
    }
    const tried = (number: string) => missedForward && legs.some(leg => leg.kind === 'forward' && leg.to === number && leg.state === 'no-answer');
    const forward = number?.data.forwarding;
    const leg = number && forward && forward.when === 'unanswered' && !tried(forward.to) ? await forwardLeg(context, number, forward.to, call.data.from) : null;
    if (leg !== null && !('refused' in leg)) return { patch: { status: 'forwarded', legs: [...legs, leg] }, instruction: { ...none, action: 'forward', legs: [leg.to] } };
    const target = number?.data.routing.unanswered ?? { kind: 'voicemail' as const };
    const other = number && target.kind === 'number' && !tried(target.number) ? await forwardLeg(context, number, target.number, call.data.from) : null;
    if (other !== null && !('refused' in other)) return { patch: { status: 'forwarded', legs: [...legs, other] }, instruction: { ...none, action: 'forward', legs: [other.to] } };
    if (missedForward && number && (target.kind === 'menu' || target.kind === 'reject')) {
      const routed = await route(context, number, target, call.data.from);
      const action = routed.instruction.action;
      const status = action === 'reject' ? 'rejected' : action === 'voicemail' ? 'voicemail' : action === 'forward' ? 'forwarded' : 'ringing';
      const visit = routed.ivrId ? { ivrId: routed.ivrId, menuTries: 0, menuRevision: (call.data.menuRevision ?? 0) + 1 } : {};
      return { patch: { status, legs: [...legs, ...routed.legs], ...visit }, instruction: routed.instruction };
    }
    const missed = legs.filter((l) => l.userId !== null).map((l) => l.userId);
    const notify = { userIds: missed, kind: 'message.new', title: 'Missed call', body: 'A call rang and went unanswered.', recordId: call.id, recordKind: CALL };
    event(context, 'phone.call.missed', { callId: call.id, userIds: missed, contactId: call.data.contactId, notify }, call.id);
    const rang = [...new Set(legs.flatMap((l) => (l.userId === null ? [] : [l.userId])))];
    const greeting = await voicemailGreeting(db, where, number?.id ?? null, rang.length === 1 ? (rang[0] ?? null) : null, deps.links);
    return { patch: { status: 'voicemail', legs }, instruction: { ...none, ...greeting, action: 'voicemail' } };
  }

  function ringFirstStep(context: ToolContext, call: CallObj, report: Report, contactSide: boolean, now: string, controls: CarrierControl[]): Step | null {
    const ringFirst = call.data.ringFirst;
    if (ringFirst === undefined) return null;
    if (!contactSide) {
      if (report.event === 'answered') return { patch: {}, instruction: none };
      if (report.event !== 'no-answer' || (call.data.contactRef ?? null) !== null) return null;
      const legs = call.data.legs.map((leg) => (leg.state === 'ringing' ? { ...leg, state: 'no-answer' } : leg));
      return { patch: { legs, status: 'missed', statusDetail: 'The User did not answer, so the Contact was not called.', endedAt: now }, instruction: { ...none, action: 'hangup' } };
    }
    const contactLeg = (state: string) => call.data.legs.map((leg) => (leg.userId === null && leg.to === call.data.to ? { ...leg, state } : leg));
    if (report.event === 'no-answer') return { patch: { legs: contactLeg('no-answer'), status: 'missed', statusDetail: 'The Contact did not answer.', endedAt: now }, instruction: { ...none, action: 'hangup' } };
    if (report.event !== 'answered') return null;
    if (report.answeredBy === 'machine' && ringFirst.detectVoicemail) {
      return { patch: { legs: contactLeg('ended'), status: 'voicemail', statusDetail: 'An answering machine picked up, so the call ended without connecting.', endedAt: now }, instruction: { ...none, action: 'hangup' } };
    }
    if (call.data.answeredAt !== null) return { patch: {}, instruction: none };
    const notice = call.data.recording.noticePlayed;
    if (call.data.carrierRef !== null) controls.push({ ref: call.data.carrierRef, change: { kind: 'bridge', ref: report.carrierCallId, notice } });
    event(context, 'phone.call.answered', { callId: call.id, answeredBy: ringFirst.userId, contactId: call.data.contactId }, call.id);
    return { patch: { legs: contactLeg('connected'), status: 'in-progress', answeredAt: now, answeredBy: ringFirst.userId }, instruction: notice ? { ...none, action: 'connect', notice: true } : none };
  }

  async function voicemailUsers(db: ClientBase, where: Where, call: CallData): Promise<string[]> {
    const rang = call.legs.flatMap((l) => (l.userId === null ? [] : [l.userId]));
    const number = call.channelAccountId === null ? null : await load<NumberData>(db, where, NUMBER, call.channelAccountId);
    const ring = number?.data.routing.ring;
    const routed = ring?.kind === 'user' ? [ring.userId] : ring?.kind === 'users' ? ring.userIds : [];
    return [...new Set([...(rang.length > 0 ? rang : routed), ...(number?.data.userIds ?? [])])];
  }

  async function digits(context: ToolContext, call: CallObj, pressed: string): Promise<Step> {
    const { db, where } = here(context);
    const ivr = call.data.ivrId === null ? null : await load<IvrData>(db, where, 'ivr', call.data.ivrId);
    const menu = ivr?.data.live;
    if (!menu) return { patch: {}, instruction: none };
    const number = call.data.channelAccountId === null ? null : await load<NumberData>(db, where, NUMBER, call.data.channelAccountId);
    const option = pressed === '' ? undefined : menu.options.find((o) => o.key === pressed);
    const enterMenu = (id: string | undefined) => id ? {
      ivrId: id, menuTries: 0, menuRevision: (call.data.menuRevision ?? 0) + (id === ivr.id ? 0 : 1),
    } : {};
    if (option && number) {
      const routed = await route(context, number, option.target, call.data.from);
      const status = routed.instruction.action === 'voicemail' ? 'voicemail' : routed.instruction.action === 'forward' ? 'forwarded' : 'ringing';
      return {
        patch: { menuOption: option.key, status, legs: [...call.data.legs, ...routed.legs], ...enterMenu(routed.ivrId) },
        instruction: { ...routed.instruction, holdMusic: menu.holdMusic },
      };
    }
    const tries = call.data.menuTries + 1;
    if (tries <= menu.retries) return { patch: { menuTries: tries }, instruction: await menuInstruction(context, ivr.id, menu, false, 'retry') };
    if (!number) return { patch: { menuTries: tries }, instruction: none };
    const routed = await route(context, number, menu.noInput, call.data.from);
    const status = routed.instruction.action === 'voicemail' ? 'voicemail' : routed.instruction.action === 'reject' ? 'rejected' : routed.instruction.action === 'forward' ? 'forwarded' : 'ringing';
    return { patch: { menuTries: tries, ...enterMenu(routed.ivrId), status, legs: [...call.data.legs, ...routed.legs] }, instruction: routed.instruction };
  }

  async function dropReport(context: ToolContext, db: ClientBase, where: Where, report: Report): Promise<Call> {
    const found = (await listWhere<Record<string, unknown>>(db, where, 'drop', 'carrierRef', report.carrierCallId)).at(-1);
    if (!found || !(await signerHolds(db, where, context, typeof found.data['channelAccountId'] === 'string' ? found.data['channelAccountId'] : null))) throw notFound();
    const drop = await load<Record<string, unknown>>(db, where, 'drop', found.id, { lock: true });
    if (!drop) throw notFound();
    const status = reportedState(['queued'], String(drop.data['status']), report.event === 'drop-delivered' ? 'delivered' : 'failed', ['delivered', 'failed', 'blocked']);
    const delivered = status === 'delivered';
    const saved = drop.data['status'] === status ? drop : await save(context, db, drop, { ...drop.data, status, statusDetail: delivered ? null : (report.reason ?? 'The carrier could not deliver it.') });
    if (delivered && drop.data['status'] !== status) event(context, 'phone.drop.delivered', { dropId: drop.id }, drop.id);
    if (saved !== drop) {
      const held = (key: string) => (typeof drop.data[key] === 'string' ? drop.data[key] : null);
      const reservationId = held('reservationId');
      const item = held('item');
      if (item === null) {
        if (delivered || reservationId !== null) charge(context, `drop:${drop.id}`, { item: 'voice.drop', quantity: delivered ? 1 : 0, providerRef: report.carrierCallId, ...(reservationId === null ? {} : { reservationId }) });
      } else {
        const minutes = minutesOf(report.durationSeconds ?? 0);
        const amdHold = held('amdReservationId');
        const own = drop.data['ownCarrier'] === true ? { ownAccount: true as const } : {};
        if (reservationId !== null || minutes > 0) charge(context, `drop:${drop.id}`, { item, quantity: minutes, providerRef: report.carrierCallId, ...(reservationId === null ? {} : { reservationId }), ...own });
        if (amdHold !== null || minutes > 0) charge(context, `drop:${drop.id}:amd`, { item: DETECTION, quantity: minutes > 0 ? 1 : 0, ...(amdHold === null ? {} : { reservationId: amdHold }), ...own });
      }
    }
    const d = saved.data;
    const text = (key: string) => (typeof d[key] === 'string' ? (d[key]) : null);
    const contactId = text('contactId');
    if (saved !== drop && contactId !== null && text('messageId') !== null) {
      await dropInConversation(context, { id: drop.id, contactId, channelAccountId: text('channelAccountId'), from: text('from') ?? '', to: text('to') ?? '', at: text('at') ?? saved.createdAt, status, statusDetail: text('statusDetail'), placedBy: text('placedBy') });
    }
    const at = text('at') ?? saved.createdAt;
    return {
      ...(await callOut(db, { ...saved, kind: CALL, data: newCall(deps, { direction: 'outbound', from: '', to: '', callerId: '', status: delivered ? 'voicemail' : 'failed' }) }, context)),
      contactId: text('contactId'),
      channelAccountId: text('channelAccountId'),
      statusDetail: text('statusDetail'),
      startedAt: at,
      endedAt: at,
    };
  }

  const legApartOf = (data: CallData): boolean =>
    deps.prices?.()?.legApart?.(data.item ?? (data.direction === 'inbound' ? (TOLL_FREE.test(data.to) ? 'voice.tollfree.in' : 'voice.in') : 'voice.out'), data.startedAt) ?? true;

  const report = phoneTool({
    name: 'calls.status.report',
    title: "Apply the carrier's report on a call",
    description:
      "The carrier's report on one call, from phone.events.receive: a call ringing in (which makes the Call, applying blocks, spam handling, routing and the phone menu), answered, ended, nobody answering, busy, failed, keys pressed, words spoken, a voicemail or recording, or a voicemail drop's outcome. States never go backwards.",
    input: ReportInput,
    output: Call.extend({ controls: z.array(CarrierControl).optional() }),
    tables: ['phone.objects', 'owned_files'],
    actionClass: 'compensatable',
    permission: PHONE_EDIT,
    principals: [...PROVIDER_ONLY],
    examples: [{ carrierCallId: 'CA_example', event: 'ringing', from: '+12025550143', to: '+12025550100' }],
    handler: async (input, context) => {
      const { db, where, place } = here(context);
      if (input.event === 'drop-delivered' || input.event === 'drop-failed') return dropReport(context, db, where, input);
      if (input.callId === undefined && input.event === 'ringing') {
        const byRef = (await listWhere<CallData>(db, where, CALL, 'carrierRef', input.carrierCallId)).at(-1);
        const rung = byRef ? byRef.data.channelAccountId : ((await byKey<NumberData>(db, where, NUMBER, input.to ?? ''))?.id ?? null);
        if (!(await signerHolds(db, where, context, rung))) throw notFound();
        return byRef ? kept(context, await callOut(db, byRef, context)) : callOut(db, await incoming(context, where, input), context);
      }
      const look = async (): Promise<CallObj | undefined> => {
        const held = (await listWhere<CallData>(db, where, CALL, 'carrierRef', input.carrierCallId)).at(-1) ?? (await listWhere<CallData>(db, where, CALL, 'contactRef', input.carrierCallId)).at(-1);
        if (held !== undefined || input.callId === undefined) return held;
        const named = await load<CallData>(db, where, CALL, input.callId);
        return named !== null && awaited(named.data, deps.now()) !== null ? named : undefined;
      };
      let found = await look();
      for (let tries = 0; tries < EARLY_REPORT_TRIES && found === undefined; tries++) {
        await sleep(EARLY_REPORT_WAIT_MS);
        found = await look();
      }
      if (found === undefined || !(await signerHolds(db, where, context, found.data.channelAccountId))) throw notFound();
      const stored = await load<CallData>(db, where, CALL, found.id, { lock: true });
      if (stored === null) throw notFound();
      const holds = stored.data.carrierRef === input.carrierCallId || (stored.data.contactRef ?? null) === input.carrierCallId;
      const waited = holds || input.callId !== stored.id ? null : awaited(stored.data, deps.now());
      if (!holds && waited === null) throw notFound();
      const call: CallObj = waited === null ? stored : { ...stored, data: placedAfterAll(stored.data, waited, input.carrierCallId) };
      if (input.event === 'leg-ended' && input.leg === SIP_LEG) {
        if (call.data.sipSeconds !== undefined) return kept(context, await callOut(db, stored, context));
        const seconds = input.durationSeconds ?? 0;
        settleSipLeg(context, call.id, call.data, seconds, legApartOf(call.data));
        return callOut(db, await save(context, db, stored, { ...call.data, sipSeconds: seconds }), context);
      }
      if (input.event === 'leg-ended') {
        const n = awaitingEnd(call.data, ['forward', 'transfer', 'participant'], input.leg ?? null);
        if (n < 0) return kept(context, await callOut(db, stored, context));
        const seconds = input.durationSeconds ?? 0;
        const legs = legEnded(context, call.id, call.data, n, { seconds, state: seconds > 0 ? 'ended' : 'no-answer', ref: input.legRef, ...(input.conferenceRegion === undefined ? {} : { conferenceRegion: input.conferenceRegion }) });
        return callOut(db, await save(context, db, stored, { ...call.data, legs }), context);
      }
      const contactSide = call.data.ringFirst !== undefined && call.data.contactRef === input.carrierCallId;
      const inbound = call.data.direction === 'inbound';
      const dialled = inbound && input.dial === true;
      const terminal = ['completed', 'busy', 'no-answer', 'failed'].includes(input.event);
      const own = input.dial !== true && input.legRef === undefined && input.carrierCallId === call.data.carrierRef && terminal;
      const ownEnd = inbound && own;
      const contactLeg = call.data.contactLeg ?? (call.data.ringFirst !== undefined ? 'participant' : call.data.roomFirst === true || call.data.callType !== 'ai' ? 'child' : 'self');
      const contactEnd =
        !inbound && input.dial !== true && terminal &&
        (contactLeg === 'participant' ? contactSide : contactLeg === 'child' ? (input.legRef !== undefined && input.leg !== 'room') || (call.data.roomFirst === true && own && input.leg === undefined) : own);
      const unreached = !inbound && own && (contactLeg === 'participant' ? (call.data.contactRef ?? null) === null : contactLeg === 'child' && call.data.answeredAt === null);
      const reported = ownEnd && input.event === 'no-answer' ? 'completed' : dialled && (input.event === 'busy' || input.event === 'failed') ? 'no-answer' : input.event;
      if (input.event === 'digits' && stored.data.menuRevision && stored.data.instruction?.action !== 'menu' && stored.data.instruction?.action !== 'retry') {
        return kept(context, await callOut(db, stored, context));
      }
      const made = waited === 'call' && stored.data.statusDetail === null;
      const now = input.at ?? nowIso(deps);
      const sipLength = input.durationSeconds === undefined && sipCall(call.data.carrierRef) && terminal ? (call.data.answeredAt === null ? 0 : Math.max(0, Math.round((Date.parse(now) - Date.parse(call.data.answeredAt)) / 1000))) : null;
      const talked = input.durationSeconds ?? sipLength ?? call.data.talkedSeconds;
      const controls: CarrierControl[] = [];
      const keepAudio = async (audio: z.output<typeof ReportInput>['recording']) =>
        audio !== undefined && audio.contentBase64 !== '' && deps.files !== undefined
          ? await addOwnedFile(db, place, deps.files, { ownerKind: RECORDING_FILE, ownerId: call.id, name: `call-${call.id}.${audio.contentType === 'audio/wav' ? 'wav' : 'mp3'}`, contentType: audio.contentType, content: Buffer.from(audio.contentBase64, 'base64'), createdBy: { kind: 'provider', id: 'carrier' } })
          : null;
      const recordedOrigin = call.data.nativeTranscript ? { nativeTranscript: {
        ...call.data.nativeTranscript, recordingId: input.recordingId, recordingEnd: input.recording?.endedAt,
      } } : {};
      const ringFirst = finished(call.data) ? null : ringFirstStep(context, call, input, contactSide, now, controls);
      let step: Step = ringFirst ?? { patch: {}, instruction: none };
      if (ringFirst === null) switch (reported) {
        case 'ringing':
          break;
        case 'answered': {
          if (finished(call.data)) break;
          const joinedByCarrier = call.data.roomFirst === true && input.legRef !== undefined;
          const legs = call.data.legs.map((leg) => ((input.leg === undefined ? leg.state === 'ringing' && leg.userId === null : leg.to === input.leg) ? { ...leg, state: 'connected' } : leg));
          if (call.data.direction === 'outbound' && call.data.answeredAt === null && call.data.callType === 'ai') {
            const stopped = call.data.recordingStoppedAt != null;
            const ai = await aiAnswer(context, { ...(stopped ? { recordingStopped: true } : {}), callId: call.id, direction: 'outbound', channel: call.data.channel, channelAccountId: call.data.channelAccountId, from: call.data.from, to: call.data.to, contactId: call.data.contactId });
            if (ai.answer === 'ai' && ai.sip !== null) {
              const patch = aiPatch(ai, now);
              step = { patch: { ...patch, ...(stopped ? { recording: call.data.recording, transcription: call.data.transcription } : {}), legs: [...legs, ...(patch.legs ?? [])] }, instruction: joinedByCarrier ? none : { ...none, action: 'bridge', legs: [ai.sip], ...(call.data.nativePhoneFirst ? { record: !stopped && ai.recording } : {}) } };
              break;
            }
            if ((joinedByCarrier || call.data.nativePhoneFirst) && call.data.carrierRef !== null) {
              if (joinedByCarrier) controls.push({ ref: call.data.carrierRef, change: { kind: 'hangup' } });
              const ended = legs.map((leg) => (leg.state === 'connected' || leg.state === 'ringing' ? { ...leg, state: 'ended' } : leg));
              step = { patch: { status: 'failed', statusDetail: 'The AI agent could not take the call, so it was ended as the person answered.', endedAt: now, legs: ended }, instruction: joinedByCarrier ? none : { ...none, action: 'hangup' } };
              break;
            }
          }
          const notice = call.data.direction === 'outbound' && call.data.answeredAt === null && call.data.recording.noticePlayed;
          step = { patch: { status: 'in-progress', answeredAt: call.data.answeredAt ?? now, legs }, instruction: notice ? { ...none, action: 'connect', notice: true } : none };
          break;
        }
        case 'no-answer':
          if (finished(call.data)) break;
          step = await unanswered(context, db, where, call, input.leg);
          break;
        case 'machine':
          if (!finished(call.data) && call.data.callType === 'ai') await callTool(context, 'live-ai-agents.calls.machine', { callId: call.id });
          step = { patch: {}, instruction: call.data.instruction ?? none };
          break;
        case 'busy':
        case 'failed':
          if (finished(call.data)) break;
          step = { patch: { status: reported, statusDetail: input.reason ?? (reported === 'busy' ? 'The line was busy.' : 'The carrier could not connect the call.'), endedAt: now }, instruction: { ...none, action: 'hangup' } };
          break;
        case 'digits': {
          step = await digits(context, call, input.digits ?? '');
          const option = step.patch.menuOption ?? (step.patch.status === undefined ? null : 'no-input');
          if (option !== null && call.data.ivrId !== null) {
            const data = { callId: call.id, contactId: call.data.contactId, channelAccountId: call.data.channelAccountId, ivrId: call.data.ivrId, menuRevision: call.data.menuRevision ?? 0, option };
            context.activity.event({ type: 'calls.menu-option', schemaVersion: 1, recordKind: CALL, recordId: call.id, data });
          }
          break;
        }
        case 'speech': {
          const words = (input.words ?? '').trim();
          if (words === '') return kept(context, await callOut(db, stored, context));
          const d = call.data;
          const user = input.leg?.startsWith('user:') ?? false;
          const business = user || input.leg === BUSINESS_SIDE;
          const on = d.legs.filter((l) => l.userId !== null && l.state === 'connected');
          const ours = input.leg !== BUSINESS_SIDE || on.length > 1 ? null : on.length === 1 ? (on[0]?.userId ?? null) : (d.answeredBy ?? d.userId);
          const said = d.answeredAt !== null || d.status === 'forwarded' || (d.status === 'voicemail' && !business);
          const keep = said && (d.recording.state === 'recording' || d.transcription.state === 'pending' || (d.endedAt !== null && d.transcription.state === 'ready' && d.recordingStoppedAt === null));
          const heard = input.at === undefined ? null : Date.parse(input.at);
          const atSecond = heard === null ? talked : Math.max(0, Math.round((heard - Date.parse(d.answeredAt ?? d.startedAt)) / 1000));
          const added = d.legs.some((l) => l.kind === 'participant' && l.seconds === undefined && l.state !== 'no-answer' && l.state !== 'ended');
          const shared = added && (d.direction === 'inbound' ? input.leg === BUSINESS_SIDE : input.leg === undefined);
          const segment = shared ? { speaker: 'other' as const, userId: null, text: words, atSecond }
            : { speaker: business ? (user || ours !== null ? ('user' as const) : ('other' as const)) : ('contact' as const), userId: user ? (input.leg?.slice(5) ?? null) : ours, text: words, atSecond };
          const segments = keep ? [...d.segments, segment] : d.segments;
          const late = keep && d.endedAt !== null ? transcriptAtEnd({ ...d, segments }) : {};
          step = { patch: { segments, talkedSeconds: talked, ...late }, instruction: d.instruction ?? none };
          break;
        }
        case 'recording-failed': {
          const state = call.data.recording.state;
          const lost = input.voicemailRecording === true && call.data.status === 'voicemail' && call.data.voicemail === null && state !== 'expired';
          if (!lost && (call.data.recordingFileId || call.data.recordingFailed || state === 'expired' || state === 'not-consented' ||
              (state === 'off' && !input.voicemailRecording))) return kept(context, await callOut(db, stored, context));
          step = { patch: { recordingFailed: true, ...(lost ? { voicemail: { seconds: 0, words: '' } } : {}) }, instruction: none };
          break;
        }
        case 'recording-transcript': {
          const d = call.data;
          const origin = d.nativeTranscript;
          if (!origin?.recordingId || origin.recordingId !== input.recordingId || !d.recordingFileId || byAiAgent(d) ||
              d.recording.state === 'expired' || d.recording.state === 'not-consented' ||
              (d.transcription.state !== 'pending' && d.transcription.state !== 'stopped')) return kept(context, await callOut(db, stored, context));
          if (origin.stoppedAt && (!origin.recordingEnd || origin.recordingEnd > origin.stoppedAt)) return kept(context, await callOut(db, stored, context));
          if (d.endedAt && deps.now() - Date.parse(d.endedAt) > (await settingsOf(db, where)).recordingRetentionDays * 86_400_000) {
            return kept(context, await callOut(db, stored, context));
          }
          const words = input.words ?? '';
          const summary = summaryOf(words);
          const voicemail = d.voicemail;
          step = { patch: words.trim() ? {
            segments: [{ speaker: voicemail ? 'contact' : 'other', userId: null, atSecond: 0, text: words }],
            transcription: { state: 'ready', reason: d.transcription.reason }, summary,
            ...(voicemail ? { voicemail: { ...voicemail, words } } : {}),
          } : { transcription: { state: 'skipped', reason: 'The carrier found no speech in the recording.' } }, instruction: d.instruction ?? none };
          break;
        }
        case 'recording': {
          if (call.data.recording.state === 'expired' || call.data.recording.state === 'not-consented') return kept(context, await callOut(db, stored, context));
          if (call.data.voicemail && call.data.recordingFileId) return kept(context, await callOut(db, stored, context));
          const audio = input.recording;
          const file = await keepAudio(audio);
          step = { patch: { talkedSeconds: Math.max(talked, audio?.seconds ?? 0), ...(file && audio ? { recordingFileId: file.id, recordingFileSeconds: audio.seconds, ...recordedOrigin, ...(call.data.recordingFailed ? { recordingFailed: false } : {}) } : {}) }, instruction: none };
          if (file && byAiAgent(call.data)) {
            const told = await callTool(context, 'live-ai-agents.calls.recorded', { callId: call.id, fileId: file.id, seconds: audio?.seconds ?? 0 });
            if (!told.ok && told.error.code === 'internal') throw new ToolError(told.error);
          }
          break;
        }
        case 'voicemail': {
          if (call.data.recording.state === 'expired') return kept(context, await callOut(db, stored, context));
          const seconds = input.recording?.seconds ?? input.durationSeconds ?? 0;
          const words = input.words ?? '';
          const segments = call.data.transcription.state === 'pending' && words !== '' ? [...call.data.segments, { speaker: 'contact' as const, userId: null, text: words, atSecond: 0 }] : call.data.segments;
          const file = await keepAudio(input.recording);
          step = { patch: { status: 'voicemail', voicemail: { seconds, words }, segments, endedAt: now, durationSeconds: seconds, ...(file ? { recordingFileId: file.id, recordingFileSeconds: seconds, ...recordedOrigin, ...(call.data.recordingFailed ? { recordingFailed: false } : {}) } : {}) }, instruction: none };
          const users = await voicemailUsers(db, where, call.data);
          const notify = users.length === 0 ? {} : { notify: { userIds: users, kind: 'message.new', title: 'New voicemail', body: `A ${seconds}-second voicemail was left.`, recordId: call.id, recordKind: CALL } };
          event(context, 'phone.voicemail.left', { callId: call.id, seconds, contactId: call.data.contactId, ...notify }, call.id);
          break;
        }
        case 'completed': {
          if (dialled) {
            step = { patch: {}, instruction: { ...none, action: 'hangup' } };
            break;
          }
          if (finished(call.data)) break;
          const length = call.data.roomFirst === true && input.leg === 'room' ? (call.data.answeredAt === null ? 0 : Math.max(0, Math.round((Date.parse(now) - Date.parse(call.data.answeredAt)) / 1000))) : talked;
          const patch = endPatch(call.data, now, length);
          step = { patch, instruction: { ...none, action: 'hangup' } };
          endedEvent(context, call.id, call.data, patch.status ?? call.data.status, length);
          break;
        }
      }
      if (call.data.roomFirst === true && input.legRef !== undefined && (call.data.personRef ?? null) === null && !finished(call.data)) step = { ...step, patch: { ...step.patch, personRef: input.legRef } };
      if (dialled && (RANK[step.patch.status ?? ''] ?? 0) >= 4) step = { ...step, patch: { ...step.patch, status: call.data.status } };
      if (liveAsk({ ...call.data, ...step.patch }, step.instruction)) step = { patch: { ...step.patch, liveTranscript: now }, instruction: { ...step.instruction, transcribe: true } };
      const next: CallData = await payTranscript(context, call.id, call.data, { ...call.data, ...step.patch, instruction: step.instruction });
      if (next.minutesSettled !== true && (ownEnd || contactEnd || unreached)) {
        if (inbound) settleIn(context, call.id, next, talked);
        else settleOut(context, call.id, next, contactEnd ? (input.durationSeconds ?? 0) : 0, input.conferenceRegion);
        next.minutesSettled = true;
      }
      if (own && next.ownEndSettled !== true) {
        settleOwnEnd(context, call.id, next, { seconds: inbound ? talked : (input.durationSeconds ?? 0), completed: input.event === 'completed' || (inbound && input.event === 'no-answer'), at: now, contactLeg, legApart: legApartOf(next), ...(input.conferenceRegion === undefined ? {} : { conferenceRegion: input.conferenceRegion }) });
      }
      if (call.data.roomFirst === true && call.data.endedAt === null && next.endedAt !== null && next.answeredAt === null) {
        const reason = next.statusDetail ?? (next.status === 'missed' ? 'Nobody answered.' : `The call ended ${next.status}.`);
        await callTool(context, 'live-ai-agents.calls.unanswered', { callId: call.id, reason: reason.slice(0, 500) });
      }
      if (call.data.ringFirst !== undefined && call.data.endedAt === null && next.endedAt !== null) {
        const other = contactSide ? call.data.carrierRef : (call.data.contactRef ?? null);
        if (other !== null) controls.push({ ref: other, change: { kind: 'hangup' } });
      }
      if ((RANK[next.status] ?? 0) < (RANK[call.data.status] ?? 0)) next.status = call.data.status;
      const asks = controls.length > 0 ? { controls } : {};
      if (same(next, stored.data)) return kept(context, { ...(await callOut(db, stored, context)), ...asks });
      if (next.endedAt !== null || next.status !== stored.data.status || next.answeredAt !== stored.data.answeredAt || next.recordingFailed !== stored.data.recordingFailed || next.transcription.state !== stored.data.transcription.state) next.conversationId = await callInConversation(context, { id: call.id, data: next });
      return { ...(await callOut(db, await save(context, db, stored, next, made ? { made } : {}), context)), ...asks };
    },
  });

  async function reviewed(db: ClientBase, where: Where, kind: ReviewKindName, carrierId: string): Promise<Obj<Record<string, unknown>> | null> {
    const objectKind = { 'regulatory-bundle': 'bundle', 'a2p-brand': 'brand', 'a2p-campaign': 'campaign', port: 'port', 'caller-id': 'verified-number' } as Partial<Record<ReviewKindName, string>>;
    const own = objectKind[kind];
    if (own) {
      const found = (await listWhere<Record<string, unknown>>(db, where, own, 'ref', carrierId)).at(-1);
      return found ? load<Record<string, unknown>>(db, where, own, found.id, { lock: true }) : null;
    }
    for (const number of await list<NumberData>(db, where, NUMBER)) {
      const d = number.data;
      const matches = (kind === 'toll-free' && d.tollFree?.ref === carrierId) || (kind === 'display-name' && d.displayName?.ref === carrierId) || (kind === 'emergency-address' && d.carrierRef === carrierId);
      if (matches) return load<Record<string, unknown>>(db, where, NUMBER, number.id, { lock: true });
    }
    return null;
  }

  async function portedOut(context: ToolContext, db: ClientBase, where: Where, input: z.output<typeof ReviewInput>) {
    const byRef = input.numberRef === undefined ? undefined : (await listWhere<NumberData>(db, where, NUMBER, 'carrierRef', input.numberRef)).at(-1);
    const found = byRef ?? (input.number === undefined ? null : await byKey<NumberData>(db, where, NUMBER, input.number));
    const number = found ? await load<NumberData>(db, where, NUMBER, found.id, { lock: true }) : null;
    if (!number) throw notFound();
    const answer = { kind: input.kind, id: number.id, status: input.outcome, rejectionReason: null, rejectedField: null };
    if (input.outcome !== 'approved' || number.data.status === 'closed') {
      event(context, 'phone.review.kept', { kind: input.kind, id: number.id });
      return answer;
    }
    const closed = await save(context, db, number, { ...number.data, status: 'closed', default: false });
    await numberService(db, number.id, false);
    await closeChannel(context, closed);
    event(context, 'phone.number.ported-out', { numberId: number.id, number: number.data.number, fix: 'The number now belongs to another carrier. Buy or port in a new number for its calls and texts.' }, number.id);
    return answer;
  }

  const reviewReport = phoneTool({
    name: 'registrations.review.report',
    title: "Apply the carrier's review result",
    description:
      "The carrier's decision on something we submitted, from phone.events.receive: approved, or rejected with its reason and the field at fault. An approved campaign lets its numbers text, with the carriers' limits on its texts; a failed one keeps each problem the carrier found; a suspended one stops its numbers' texts and asks for attention, and an expired one ends. An approved emergency address is what 911 calls from the number send, and a completed port brings its numbers in.",
    input: ReviewInput,
    output: z.object({ kind: ReviewKind, id: Id, ...Review, status: z.enum([...Review.status.options, 'suspended', 'expired']) }),
    tables: ['phone.objects', 'operator_duties'],
    actionClass: 'compensatable',
    permission: PHONE_EDIT,
    principals: [...PROVIDER_ONLY],
    examples: [{ kind: 'a2p-brand', carrierId: 'AB_example', outcome: 'approved' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      if (input.outcome === 'pending' && input.kind !== 'a2p-brand') throw invalid('outcome', 'Only an A2P brand is reported while it is still with the carriers.');
      if (input.outcome === 'rejected' && input.reason === undefined && input.brand === undefined) throw invalid('reason', "A rejection needs the carrier's reason.");
      if ((input.outcome === 'suspended' || input.outcome === 'expired') && input.kind !== 'a2p-campaign') throw invalid('outcome', 'Only an A2P campaign is suspended or expires.');
      if (input.kind === 'port' && input.direction === 'out') return portedOut(context, db, where, input);
      const obj = await reviewed(db, where, input.kind, input.carrierId);
      if (!obj) throw notFound();
      const approved = input.outcome === 'approved';
      const review = { rejectionReason: approved ? null : (input.reason ?? null), rejectedField: approved ? null : (input.field ?? null) };
      let next: Record<string, unknown> = { ...obj.data };
      if (obj.kind === NUMBER) {
        const d = obj.data as unknown as NumberData;
        if (input.kind === 'toll-free' && d.tollFree) next = { ...d, tollFree: { ...d.tollFree, status: approved ? 'verified' : 'rejected', ...review } };
        if (input.kind === 'display-name' && d.displayName) next = { ...d, displayName: { ...d.displayName, status: approved ? 'approved' : 'rejected' } };
        if (input.kind === 'emergency-address' && d.emergencyAddress) next = { ...d, emergencyAddress: { ...d.emergencyAddress, status: approved ? 'approved' : 'rejected', rejectionReason: review.rejectionReason } };
      } else if (input.kind === 'caller-id') {
        const d = obj.data as unknown as VerifiedData;
        next = d.status === 'pending' ? { ...d, status: approved ? 'verified' : 'failed', reason: approved ? null : (input.reason ?? null) } : { ...d };
      } else if (input.kind === 'a2p-brand') {
        const facts = input.brand ?? { status: input.outcome === 'approved' ? ('approved' as const) : input.outcome === 'rejected' ? ('failed' as const) : ('pending' as const) };
        const brand = applyFacts(obj.data as unknown as BrandData, facts, nowIso(deps), deps.carrier.soleProprietorConfirms ?? 'code', { reason: input.reason ?? null, field: input.field ?? null });
        const hold = brand.feeHold ?? null;
        if (hold !== null) {
          const reached = input.brand === undefined ? input.outcome !== 'pending' : reachedRegistry(input.brand);
          const ended = input.brand?.status === 'failed' || input.brand?.status === 'deleted' || input.brand?.status === 'deletion-pending';
          const never = input.notFiled === true || (!reached && ended);
          if (reached || never) {
            const owed = reached && !never;
            if (owed || hold.reservationId !== null) charge(context, hold.key, { item: hold.item, quantity: owed ? 1 : 0, ...(hold.reservationId === null ? {} : { reservationId: hold.reservationId }) });
            brand.feeHold = null;
            brand.feeCharged = owed;
          }
        }
        const open = brand.request ?? null;
        if (open !== null && open.status === 'with-support') {
          const done =
            (open.kind === 'vet' && (brand.vetting?.status === 'vetted' || brand.vetting?.status === 'failed')) ||
            (open.kind === 'appeal' && brand.appeal?.status === 'accepted') ||
            (open.kind === 'delete' && brand.status === 'deleted');
          const declined = open.kind === 'delete' && facts.status === 'deletion-failed';
          if (done || declined) {
            brand.request = { ...open, status: done ? 'done' : 'declined', reason: declined ? 'The carrier could not delete the brand.' : null, decidedAt: nowIso(deps) };
            await closeDuty(db, { tool: BRAND_REQUEST_DECIDE, objectId: obj.id });
          }
        }
        next = { ...brand };
      } else if (input.kind === 'a2p-campaign') {
        const limits = approved ? (input.limits ?? []) : input.outcome === 'rejected' ? [] : (next['limits'] ?? []);
        next = { ...next, ...review, ...storedStatus(input.outcome), problems: approved ? [] : (input.problems ?? []), limits };
        const was = campaignStatus(obj.data as unknown as CampaignStanding);
        if (approved && was !== 'approved' && was !== 'suspended') {
          const decided = input.decidedAt === undefined ? context.now() : Math.min(context.now(), Math.max(Date.parse(input.decidedAt), Date.parse(obj.createdAt)));
          next = { ...next, approvedAt: new Date(decided).toISOString() };
        }
        const hold = obj.data['vettingHold'] as { reservationId: string; filing: number } | null | undefined;
        if (hold) {
          const vetted = input.vetted ?? input.notFiled !== true;
          charge(context, filingKey(obj.id, hold.filing), { item: 'a2p.campaign', quantity: vetted ? 1 : 0, reservationId: hold.reservationId });
          next = { ...next, vettingHold: null };
        }
      } else {
        next = { ...next, ...review, status: approved ? (input.kind === 'port' ? 'completed' : 'approved') : 'rejected' };
        if (input.kind === 'port' && approved && obj.data['status'] !== 'completed') {
          const port = obj.data as { status: string; channelAccountIds: string[]; rejectionReason: string | null; rejectedField: string | null; numbers?: string[] };
          const numbers = port.numbers ?? [];
          const refs: PortedRefs = {
            ...Object.fromEntries((input.notPorted ?? []).map((p) => [p.number, { ok: false as const, reason: p.reason }])),
            ...Object.fromEntries((input.ported ?? []).map((p) => [p.number, { ok: true as const, ref: p.ref }])),
          };
          next = await completePort(context, where, numbers, { ...port, ...review }, deps, refs);
        }
      }
      const brandStatus = input.kind === 'a2p-brand' ? String(next['status']) : null;
      const outcome =
        obj.kind === 'port' && next['status'] === 'rejected' ? ('rejected' as const)
        : brandStatus === null ? input.outcome
        : brandStatus === 'approved' ? ('approved' as const)
        : brandStatus === 'rejected' || brandStatus === 'suspended' ? ('rejected' as const)
        : ('pending' as const);
      if (input.kind === 'a2p-campaign' && outcome === 'expired' && campaignStatus(obj.data as unknown as CampaignStanding) !== 'expired') await unlinkNumbers(context, db, where, obj.id);
      const suspended = `a2p-campaign-suspended:campaign:${obj.id}`;
      const attention =
        input.kind !== 'a2p-campaign'
          ? {}
          : outcome === 'expired'
            ? {
                attentionResolved: suspended,
                attention: {
                  key: `a2p-campaign-ended:campaign:${obj.id}`,
                  kind: 'a2p-campaign-ended',
                  title: 'The carriers ended an A2P campaign',
                  detail: `Its numbers left it, so their texts to US numbers stop until they join another approved campaign${input.reason === undefined ? '' : `: ${splitDetails(input.reason).plain}`}`,
                  about: { kind: 'campaign', id: obj.id },
                  fix: { label: 'Register a new campaign', tool: null, input: null, url: fixPage(where.subAccountId, 'settings/phone-registration') },
                  deadline: null,
                  right: { module: 'phone', action: 'manage-settings' },
                },
              }
          : outcome === 'suspended'
            ? {
                attention: {
                  key: suspended,
                  kind: 'a2p-campaign-suspended',
                  title: 'The carriers suspended an A2P campaign',
                  detail: `Texts from its numbers to US numbers stop until the carriers lift the suspension${input.reason === undefined ? '' : `: ${splitDetails(input.reason).plain}`}`,
                  about: { kind: 'campaign', id: obj.id },
                  fix: { label: 'Open texting registration', tool: null, input: null, url: fixPage(where.subAccountId, 'settings/phone-registration') },
                  deadline: null,
                  right: { module: 'phone', action: 'manage-settings' },
                },
              }
            : outcome === 'approved'
              ? { attentionResolved: suspended }
              : {};
      const result = outcome === input.outcome && brandStatus === null ? review : { rejectionReason: (next['rejectionReason'] as string | null | undefined) ?? null, rejectedField: (next['rejectedField'] as string | null | undefined) ?? null };
      const feedback = (next['feedback'] as { message: string }[] | undefined) ?? [];
      const fix =
        outcome === 'suspended' ? "Read the carriers' reason: its numbers text again once they lift the suspension."
        : outcome === 'expired' ? 'Register a new campaign for its numbers.'
        : outcome !== 'rejected' ? null
        : brandStatus === 'suspended' ? 'Contact support: only the carrier can lift a suspension.'
        : brandStatus !== null ? (feedback[0]?.message ?? 'Correct the brand and resubmit it.')
        : `Correct ${result.rejectedField ?? 'the submission'} and submit it again.`;
      const saved = same(next, obj.data) ? obj : await save(context, db, obj, next);
      if (saved === obj) event(context, 'phone.review.kept', { kind: input.kind, id: obj.id });
      else {
        const told = await decisionNotice(db, where, input.kind, obj.id, obj.data, next);
        event(
          context,
          outcome === 'pending' ? 'phone.review.changed' : `phone.review.${outcome}`,
          {
            kind: input.kind,
            id: obj.id,
            reason: result.rejectionReason,
            field: result.rejectedField,
            fix,
            ...(input.kind === 'toll-free' && outcome === 'approved' ? { attentionResolved: `toll-free-unverified:phone-number:${obj.id}` } : {}),
            ...attention,
            ...told,
          },
          obj.id,
        );
      }
      return { kind: input.kind, id: obj.id, status: outcome, ...result };
    },
  });

  async function ownSignerOf(db: ClientBase, where: Where, context: ToolContext): Promise<Obj<OwnCarrierData> | null> {
    return (await list<OwnCarrierData>(db, where, OWN_CARRIER)).find((o) => o.data.connectionId === context.tenant.principal.id) ?? null;
  }

  async function signerHolds(db: ClientBase, where: Where, context: ToolContext, numberId: string | null): Promise<boolean> {
    const own = await ownSignerOf(db, where, context);
    if (own === null) return true;
    const number = numberId === null ? null : await load<NumberData>(db, where, NUMBER, numberId);
    return number !== null && number.data.ownProviderId === own.data.ownProviderId;
  }

  async function portedNow(context: ToolContext, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (data['kind'] !== 'port' || data['outcome'] !== 'approved' || data['direction'] === 'out' || Array.isArray(data['ported']) || typeof data['carrierId'] !== 'string') return data;
    const { db, where } = here(context);
    const port = (await listWhere<{ status: string; numbers?: string[] }>(db, where, 'port', 'ref', data['carrierId'])).at(-1);
    const numbers = port?.data.numbers ?? [];
    const account = await carrierAccountOf(db, where, deps);
    if (!port || port.data.status === 'completed' || numbers.length === 0 || account === null) return data;
    const refs = await context.outside(() => takePorted(deps, account, numbers), CARRIER_AGAIN);
    const taken = Object.entries(refs);
    return {
      ...data,
      ported: taken.flatMap(([number, r]) => (r.ok ? [{ number, ref: r.ref }] : [])),
      notPorted: taken.flatMap(([number, r]) => (r.ok ? [] : [{ number, reason: r.reason }])),
    };
  }

  const receive = phoneTool({
    name: 'phone.events.receive',
    title: "Take the carrier's signed events",
    description:
      "The carrier's signed events: its voice webhooks (a call ringing in, call progress, key presses and speech, voicemails, recordings, a voicemail drop's outcome), applied through calls.status.report, its review results, applied through registrations.review.report, and its question whether the Sub-account holds a number its account was sold (`held`, changing nothing). The answer carries the carrier's next instructions for a call.",
    input: Input,
    output: z.object({
      eventId: z.string(),
      type: z.enum(['call', 'review', 'number', 'registration', 'credentials-refused']),
      held: z.boolean().optional(),
      applied: z.boolean(),
      callId: Id.nullable(),
      review: z.object({ kind: z.string(), id: Id }).nullable(),
      instructions: z.string().nullable(),
      routing: Routing.optional(),
      menuRevision: z.number().int().nonnegative().optional(),
      controls: z.array(CarrierControl).optional(),
    }),
    tables: ['phone.objects'],
    actionClass: 'compensatable',
    permission: PHONE_EDIT,
    principals: [...PROVIDER_ONLY],
    ingress: hmacIngress<z.output<typeof Input>, { eventId: string; type: 'call' | 'review' | 'number' | 'registration' | 'credentials-refused'; held?: boolean; applied: boolean; callId: string | null; review: { kind: string; id: string } | null; instructions: string | null; controls?: CarrierControl[] }>({
      find: (provider, ref) => findProviderConnection(pools.app, provider, ref),
      connection: (input) => ({ provider: input.provider, ref: input.connection }),
      accepts: (provider) => provider === deps.carrier.provider || OWN_CARRIER_PROVIDERS.includes(provider),
      signed: (input) => input.payload,
      signature: (input) => input.signature,
      eventId: (signed) => parse(signed)?.id ?? null,
      replayed: (saved) => ({ ...saved, applied: false }),
      afterRegionLoss: () => 'refetch',
    }),
    examples: [{ provider: 'simulated', connection: 'AC_example', payload: '{"id":"evt_1","type":"call","data":{"carrierCallId":"CA_1","event":"completed"}}', signature: '00' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const carrierEvent = parse(input.payload);
      if (carrierEvent?.type === 'credentials-refused') {
        if (input.provider !== 'telnyx' || !Id.safeParse(carrierEvent.data['numberId']).success) throw notFound();
        const n = await load<NumberData>(db, where, NUMBER, String(carrierEvent.data['numberId']));
        const id = n?.data.ownProviderId;
        const own = id ? await byKey<OwnCarrierData>(db, where, OWN_CARRIER, id) : null;
        if (!id || n?.data.status !== 'active' || own?.data.provider !== 'telnyx' || own.data.status !== 'connected' ||
            own.data.connectionId !== context.tenant.principal.id) throw notFound();
        context.activity.event({ type: 'provider.credentials-refused', schemaVersion: 1, recordKind: 'own-provider', recordId: id, data: {} });
        return { eventId: carrierEvent.id, type: 'credentials-refused' as const, applied: true, callId: null, review: null, instructions: null };
      }
      if (!carrierEvent || (carrierEvent.type !== 'call' && carrierEvent.type !== 'review' && carrierEvent.type !== 'number' && carrierEvent.type !== 'registration')) throw notFound();
      if (carrierEvent.type !== 'call' && (await ownSignerOf(db, where, context)) !== null) throw notFound();
      if (carrierEvent.type === 'registration') {
        const ref = typeof carrierEvent.data['numberRef'] === 'string' ? carrierEvent.data['numberRef'] : '';
        const said = carrierEvent.data['status'];
        const status = said === 'registered' || said === 'failed' || said === 'pending' ? said : null;
        const found = ref === '' || status === null ? undefined : (await listWhere<NumberData>(db, where, NUMBER, 'carrierRef', ref)).at(-1);
        const number = found ? await load<NumberData>(db, where, NUMBER, found.id, { lock: true }) : null;
        if (!number || status === null) throw notFound();
        const was = number.data.registration;
        const named = typeof carrierEvent.data['campaignRef'] === 'string' ? (await listWhere<{ status: string }>(db, where, 'campaign', 'ref', carrierEvent.data['campaignRef'])).at(-1) : undefined;
        const campaignId = named?.id ?? number.data.campaignId;
        const at = typeof carrierEvent.data['at'] === 'number' && Number.isFinite(carrierEvent.data['at']) ? carrierEvent.data['at'] : null;
        const older = was?.campaignId === campaignId && at !== null && was.at !== undefined && was.at !== null && at < was.at;
        if (campaignId === null || older || (was?.campaignId === campaignId && was.status === status)) {
          event(context, 'phone.number.registration-kept', { numberId: number.id });
          return { eventId: carrierEvent.id, type: 'registration' as const, applied: false, callId: null, review: null, instructions: null };
        }
        const reason = status === 'failed' && typeof carrierEvent.data['reason'] === 'string' ? carrierEvent.data['reason'].slice(0, 500) : null;
        await save(context, db, number, { ...number.data, registration: { campaignId, status, reason, ...(at === null ? {} : { at }) } });
        const about = `phone-number:${number.id}`;
        event(
          context,
          `phone.number.registration-${status}`,
          {
            numberId: number.id,
            campaignId,
            ...(status === 'registered' ? { attentionResolved: `number-registering:${about}` } : {}),
            ...(status === 'failed'
              ? {
                  attention: {
                    key: `number-registration-failed:${about}`,
                    kind: 'number-registration-failed',
                    title: `The carriers did not register ${number.data.name} in its A2P campaign`,
                    detail: `Texts from ${number.data.name} to US numbers stop until it is registered${reason === null ? '' : `. ${splitDetails(reason).plain}`}`,
                    about: { kind: 'phone-number', id: number.id },
                    fix: { label: `Add ${number.data.name} to the campaign again`, tool: 'phone-numbers.link-campaign', input: { id: number.id, campaignId }, url: null },
                    deadline: null,
                    right: { module: 'phone', action: 'manage-settings' },
                  },
                }
              : {}),
          },
          number.id,
        );
        return { eventId: carrierEvent.id, type: 'registration' as const, applied: true, callId: null, review: null, instructions: null };
      }
      if (carrierEvent.type === 'number') {
        const ref = typeof carrierEvent.data['carrierRef'] === 'string' ? carrierEvent.data['carrierRef'] : '';
        const held = ref !== '' && (await listWhere<NumberData>(db, where, NUMBER, 'carrierRef', ref)).length > 0;
        context.activity.keep();
        return { eventId: carrierEvent.id, type: 'number' as const, held, applied: true, callId: null, review: null, instructions: null };
      }
      if (carrierEvent.type === 'review') {
        const reported = await portedNow(context, carrierEvent.data);
        const result = await callTool(context, 'registrations.review.report', reported);
        if (!result.ok) throw new ToolError(result.error);
        const data = result.data as { kind: string; id: string };
        return { eventId: carrierEvent.id, type: 'review' as const, applied: true, callId: null, review: { kind: data.kind, id: data.id }, instructions: null };
      }
      const revision = carrierEvent.data['menuRevision'];
      const target = carrierEvent.data['leg'];
      const digit = carrierEvent.data['event'] === 'digits' && revision !== undefined;
      const unansweredNumber = carrierEvent.data['event'] === 'no-answer' && typeof target === 'string' && dialable(target);
      if (input.provider === 'telnyx' && (digit || unansweredNumber)) {
        const id = Id.safeParse(carrierEvent.data['callId']);
        if (!id.success) throw notFound();
        const current = await load<CallData>(db, where, CALL, id.data, { lock: true });
        if (!current || current.data.carrierRef !== carrierEvent.data['carrierCallId']) throw notFound();
        const call = current.data;
        if ((digit && (call.menuRevision ?? 0) !== revision) ||
            (unansweredNumber && (call.direction !== 'inbound' || call.endedAt || call.answeredAt || call.instruction?.action !== 'forward' || !call.instruction.legs.includes(target)))) {
          context.activity.keep();
          return { eventId: carrierEvent.id, type: 'call' as const, applied: false, callId: id.data, review: null, instructions: null };
        }
        if (digit) delete carrierEvent.data['menuRevision'];
      }
      const result = await callTool(context, 'calls.status.report', carrierEvent.data);
      if (!result.ok) throw new ToolError(result.error);
      const { id: callId, controls } = result.data as { id: string; controls?: CarrierControl[] };
      const call = await load<CallData>(db, where, CALL, callId);
      return { eventId: carrierEvent.id, type: 'call' as const, applied: true, callId: call ? callId : null, review: null, instructions: twiml(call?.data.instruction ?? null), ...((input.provider === 'telnyx' || input.provider === 'sip') && call?.data.instruction ? { routing: call.data.instruction, menuRevision: call.data.menuRevision ?? 0 } : {}), ...(controls && controls.length > 0 ? { controls } : {}) };
    },
  });

  const fallback = phoneTool({
    name: CALL_FALLBACK,
    title: "Send a call to its phone menu's fallback",
    description:
      "Sends a live call a phone menu took on to that menu's fallback (where it goes when the caller picks nothing) at once, as the carrier redirects it, or with `option` to that option's destination. A workflow the menu started calls it when one of its steps fails mid-call, and with an option for its phone-menu step. A call that has ended, or is there already, stays as it is.",
    input: z.object({ id: Id, fromMenu: z.object({ id: Id, revision: z.number().int().nonnegative().optional() }).optional(), option: z.string().optional() }),
    output: Call,
    tables: ['phone.objects', 'owned_files'],
    actionClass: 'irreversible',
    permission: PHONE_EDIT,
    nestedIn: ['workflows.steps.run'],
    examples: [{ id: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const call = await load<CallData>(db, where, CALL, input.id, { lock: true });
      if (!call) throw notFound();
      if (call.data.endedAt !== null || finished(call.data) || call.data.carrierRef === null) return kept(context, await callOut(db, call, context));
      const origin = input.fromMenu;
      const moved = origin !== undefined && (origin.id !== call.data.ivrId || (origin.revision !== undefined && origin.revision !== (call.data.menuRevision ?? 0)));
      if (input.option !== undefined && (moved || origin?.revision === undefined || !['menu', 'retry'].includes(call.data.instruction?.action ?? ''))) {
        throw invalid('option', 'The caller is no longer choosing at the phone menu that started this run.');
      }
      if (moved) return kept(context, await callOut(db, call, context));
      const ivr = call.data.ivrId === null ? null : await load<IvrData>(db, where, 'ivr', call.data.ivrId);
      const menu = ivr?.data.live;
      const number = call.data.channelAccountId === null ? null : await load<NumberData>(db, where, NUMBER, call.data.channelAccountId);
      if (!menu || !number) throw invalid('id', 'This call is not in a live phone menu, so it has no fallback to go to.');
      const target = input.option === undefined ? menu.noInput : menu.options.find((o) => o.key === input.option)?.target;
      if (!target) throw invalid('option', `That phone menu has no live option ${input.option ?? ''}.`);
      if (input.option !== undefined && /^(telnyx|sip):/.test(call.data.carrierRef ?? '')) throw invalid('option', 'Sending a call on to a menu option from a workflow is not supported on this carrier yet.');
      const routed = await route(context, number, target, call.data.from);
      const status = routed.instruction.action === 'voicemail' ? 'voicemail' : routed.instruction.action === 'reject' ? 'rejected' : routed.instruction.action === 'forward' ? 'forwarded' : call.data.status;
      if (call.data.status === status && (!routed.ivrId || routed.ivrId === call.data.ivrId) && same(call.data.instruction, routed.instruction)) {
        if (!routed.legs.some((leg) => leg.reservationId)) return kept(context, await callOut(db, call, context));
        forwardsBack(context, call.id, routed.legs);
        return callOut(db, call, context);
      }
      const legs = [...call.data.legs.map((leg) => (leg.state === 'ringing' ? { ...leg, state: 'cancelled' } : leg)), ...routed.legs];
      const next: CallData = { ...call.data, status, legs, ...(routed.ivrId ? { ivrId: routed.ivrId, menuTries: 0 } : {}), instruction: routed.instruction };
      const instructions = twiml(routed.instruction);
      if (instructions !== null) {
        next.redirect = instructions;
        next.menuRevision = (call.data.menuRevision ?? 0) + 1;
        next.redirectFromMenu = call.data.instruction?.action === 'menu' || call.data.instruction?.action === 'retry';
      }
      if (next.status !== call.data.status) next.conversationId = await callInConversation(context, { id: call.id, data: next });
      const saved = await save(context, db, call, next);
      event(context, CALL_FALLBACK_EVENT, { callId: call.id, ivrId: call.data.ivrId, contactId: call.data.contactId }, call.id);
      return callOut(db, saved, context);
    },
  });

  const redirect = phoneTool({
    name: 'calls.fallback.redirect',
    title: "Send a live call on to its menu's fallback at the carrier",
    description:
      "The platform's own job: once a workflow sent a live call to its phone menu's fallback (calls.fallback), the carrier sends the call on with the fallback's instructions at once. A call that ended meanwhile is left as it is.",
    input: EventJobInput,
    output: z.object({ redirected: z.boolean(), reason: z.string().nullable() }),
    tables: ['phone.objects'],
    actionClass: 'irreversible',
    permission: PHONE_EDIT,
    principals: ['system'],
    onEvents: [CALL_FALLBACK_EVENT],
    examples: [{ eventId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b', type: CALL_FALLBACK_EVENT, recordKind: 'call', recordId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const call = input.recordId === null ? null : await load<CallData>(db, where, CALL, input.recordId);
      const instructions = call?.data.redirect ?? null;
      const ref = call?.data.carrierRef ?? null;
      if (!call || instructions === null || ref === null || call.data.endedAt !== null) return kept(context, { redirected: false, reason: 'The call has no fallback left to send it to.' });
      const done = await context.outside(() => deps.carrier.control(ref, { kind: 'redirect', instructions, eventId: input.eventId }), CARRIER_AGAIN);
      if (!done.ok && done.retryable) throw new Error(done.reason);
      const after = here(context).db;
      const now = await load<CallData>(after, where, CALL, call.id, { lock: true });
      if (now && now.data.redirect === instructions && now.data.menuRevision === call.data.menuRevision) {
        await save(context, after, now, { ...now.data, redirect: null, redirectFromMenu: false });
      }
      if (!context.activity.recorded) context.activity.keep();
      return { redirected: done.ok, reason: done.ok ? null : done.reason };
    },
  });

  return [receive, report, reviewReport, fallback, redirect];
}

const CALL_FALLBACK_EVENT = 'phone.call.fallback';

export const CALL_FALLBACK = 'calls.fallback';
