// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { cancelEvents, scheduleEvent } from '@mados/engine';
import { json, type Place } from '@mados/record-core';
import { HIDDEN_ADDRESS, hiddenAddresses, walletStopped, withoutAddresses } from '@mados/shared';
import { phoneCountry } from '@mados/shared/phone';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { PRICES, charge, event, notFound, type CallPrices, type Deps } from './common.ts';
import type { Call, CallStatus, PhoneSettings } from './schemas.ts';
import { byKey, load, type Obj, type Where } from './store.ts';

export const CALL = 'call';

export const SOURCE = 'source';

export interface SourceData {
  name: string;
  numberId: string | null;
}

export interface Leg {
  to: string;
  userId: string | null;
  state: string;
  kind: 'original' | 'transfer' | 'participant' | 'forward';
  item?: string;
  reservationId?: string | null;
  at?: string;
  blockHolds?: string[];
  ref?: string;
  seconds?: number;
}

export interface Segment {
  speaker: 'contact' | 'user' | 'other';
  userId: string | null;
  text: string;
  atSecond: number;
}

export interface CallData {
  nativePhoneFirst?: true;
  pendingNativeDial?: { ownProviderId: string; callerName: string | null } | null;
  nativeTranscript?: { recordingId?: string | undefined; recordingEnd?: string | undefined; stoppedAt?: string | undefined };
  liveTranscript?: string;
  conversationId: string | null;
  contactId: string | null;
  channel: 'call' | 'whatsapp';
  channelAccountId: string | null;
  direction: 'inbound' | 'outbound';
  from: string;
  to: string;
  callerId: string;
  status: CallStatus;
  statusDetail: string | null;
  blockedReason: string | null;
  userId: string | null;
  answeredBy: string | null;
  startedAt: string;
  answeredAt: string | null;
  endedAt: string | null;
  durationSeconds: number | null;
  muted: boolean;
  onHold: boolean;
  emergency: boolean;
  spam: boolean;
  logged: boolean;
  outcomeId: string | null;
  outcome: string | null;
  notes: string | null;
  menuOption: string | null;
  legs: Leg[];
  recording: { state: 'off' | 'recording' | 'stopped' | 'expired' | 'not-consented'; noticePlayed: boolean };
  transcription: { state: 'off' | 'pending' | 'ready' | 'stopped' | 'skipped'; reason: string | null };
  source: { poolId: string; source: string | null; page: string | null; uncertain: boolean } | null;
  trackingSourceId?: string | null;
  carrierRef: string | null;
  purpose: string | null;
  callType: string;
  aiAgentId?: string | null;
  talkedSeconds: number;
  recordingStoppedAt: number | null;
  recordingFileId?: string | null;
  recordingFailed?: boolean;
  recordingFileSeconds?: number;
  segments: Segment[];
  summary: string | null;
  ivrId: string | null;
  menuTries: number;
  voicemail: { seconds: number; words: string } | null;
  instruction: Instruction | null;
  reservationId?: string | null;
  item?: string;
  ownCarrier?: boolean;
  minutesSettled?: boolean;
  ownEndSettled?: boolean;
  conferenceAt?: string | null;
  answererLeftAt?: string | null;
  sipSeconds?: number;
  contactLeg?: 'self' | 'child' | 'participant';
  detectionAsked?: boolean;
  blockHolds?: string[];
  walletEndsAt?: string | null;
  ringFirst?: { userId: string; detectVoicemail: boolean };
  contactRef?: string | null;
  redirect?: string | null;
  menuRevision?: number;
  redirectFromMenu?: boolean;
  roomFirst?: boolean;
  personRef?: string | null;
  awaitsUntil?: string | null;
}

export interface Instruction {
  action: 'ring' | 'menu' | 'voicemail' | 'forward' | 'reject' | 'not-in-service' | 'retry' | 'hangup' | 'connect' | 'bridge' | 'none';
  legs: string[];
  greeting: string | null;
  greetingRecording?: string | null;
  holdMusic: boolean;
  notice: boolean;
  record?: boolean;
  transcribe?: boolean;
}

interface GreetingData {
  kind: 'text' | 'recording';
  text: string | null;
  fileId?: string | null;
}

export async function voicemailGreeting(
  db: ClientBase,
  where: Where,
  numberId: string | null,
  userId: string | null,
  links?: Deps['links'],
): Promise<Pick<Instruction, 'greeting' | 'greetingRecording'>> {
  for (const key of [...(userId === null ? [] : [`user:${userId}`]), ...(numberId === null ? [] : [`number:${numberId}`])]) {
    const found = await byKey<GreetingData>(db, where, 'greeting', key);
    if (!found) continue;
    if (found.data.kind === 'text') return { greeting: found.data.text, greetingRecording: null };
    const fileId = found.data.fileId ?? null;
    if (fileId === null || links === undefined || where.subAccountId === null) return { greeting: null, greetingRecording: `greetings/${key}` };
    return { greeting: null, greetingRecording: links.publicUrl({ accountId: where.accountId, subAccountId: where.subAccountId }, fileId) };
  }
  return { greeting: null, greetingRecording: null };
}

export type CallObj = Obj<CallData>;

export async function callOf(db: ClientBase, where: Where, id: string, lock = false): Promise<CallObj> {
  const found = await load<CallData>(db, where, CALL, id, { lock });
  if (!found) throw notFound();
  return found;
}

async function outcomeName(db: ClientBase, where: Where, call: CallData): Promise<string | null> {
  if (call.outcomeId === null) return call.outcome;
  const found = await load<{ name: string }>(db, where, 'outcome', call.outcomeId, { trash: true });
  return found?.data.name ?? call.outcome;
}

export function callLoggedAs(_context: ToolContext, _place: Place, snapshot: unknown, hidden: ReadonlySet<string>): Promise<unknown> {
  if (!hidden.has('phone') || snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) return Promise.resolve(snapshot);
  const state = snapshot as Record<string, unknown>;
  const data = state['data'];
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return Promise.resolve(snapshot);
  const call = data as Record<string, unknown>;
  if (call['emergency'] === true) return Promise.resolve(snapshot);
  const theirs = call['direction'] === 'inbound' ? call['from'] : call['to'];
  if (typeof theirs !== 'string' || theirs === '') return Promise.resolve(snapshot);
  const mask = (value: unknown) => (value === theirs ? HIDDEN_ADDRESS : value);
  const legs = Array.isArray(call['legs'])
    ? call['legs'].map((leg: unknown) => (leg !== null && typeof leg === 'object' && !Array.isArray(leg) ? { ...(leg as Record<string, unknown>), to: mask((leg as Record<string, unknown>)['to']) } : leg))
    : call['legs'];
  const statusDetail = typeof call['statusDetail'] === 'string' ? withoutAddresses(call['statusDetail'], [theirs]) : call['statusDetail'];
  return Promise.resolve({ ...state, data: { ...call, from: mask(call['from']), to: mask(call['to']), legs, statusDetail } });
}

export async function callOut(db: ClientBase, obj: CallObj, context: Pick<ToolContext, 'visibility'>): Promise<Call> {
  const out = await callRead(db, obj);
  if (!hiddenAddresses(context.visibility.hiddenFields).phone || out.emergency) return out;
  const theirs = out.direction === 'inbound' ? out.from : out.to;
  const mask = (value: string) => (value === theirs ? HIDDEN_ADDRESS : value);
  return {
    ...out,
    from: mask(out.from),
    to: mask(out.to),
    legs: out.legs.map((leg) => ({ ...leg, to: mask(leg.to) })),
    statusDetail: out.statusDetail === null ? null : withoutAddresses(out.statusDetail, [theirs]),
  };
}

export const noVoicemail = (call: CallData): boolean =>
  call.direction === 'inbound' && call.status === 'voicemail' && call.voicemail === null && call.endedAt !== null && !(call.recordingFailed === true && call.recording.state === 'off');

async function callRead(db: ClientBase, obj: CallObj): Promise<Call> {
  const d = obj.data;
  const where = { accountId: obj.accountId, subAccountId: obj.subAccountId };
  const none = noVoicemail(d);
  return {
    id: obj.id,
    conversationId: d.conversationId,
    contactId: d.contactId,
    channel: d.channel,
    channelAccountId: d.channelAccountId,
    direction: d.direction,
    from: d.from,
    to: d.to,
    callerId: d.callerId,
    status: none ? 'missed' : d.status,
    statusDetail: d.statusDetail,
    blockedReason: d.blockedReason,
    userId: d.userId,
    answeredBy: d.answeredBy,
    startedAt: d.startedAt,
    answeredAt: d.answeredAt,
    endedAt: d.endedAt,
    durationSeconds: d.durationSeconds,
    muted: d.muted,
    onHold: d.onHold,
    emergency: d.emergency,
    spam: d.spam,
    logged: d.logged,
    outcomeId: d.outcomeId,
    outcome: await outcomeName(db, where, d),
    notes: d.notes,
    menuOption: d.menuOption,
    legs: d.legs,
    recording: recordingOut(d),
    transcription: transcriptionOut(d),
    source: d.source,
    byAiAgent: byAiAgent(d),
    ...(none ? { noVoicemail: true as const } : {}),
  };
}

export const DEFAULT_SETTINGS: PhoneSettings = {
  localPresence: false,
  likelySpam: 'ring',
  outcomeRequired: false,
  automaticLookups: true,
  optOutFooter: true,
  highRiskCountries: [],
  callCountries: [],
  recordingRetentionDays: 365,
};

export async function settingsOf(db: ClientBase, where: Where): Promise<PhoneSettings> {
  const found = await byKey<PhoneSettings>(db, where, 'settings', 'settings');
  return { ...DEFAULT_SETTINGS, ...(found?.data ?? {}) };
}

const HIGH_RISK: readonly [string, string][] = [
  ['252', 'SO'],
  ['53', 'CU'],
  ['850', 'KP'],
  ['232', 'SL'],
  ['245', 'GW'],
  ['231', 'LR'],
  ['675', 'PG'],
  ['960', 'MV'],
  ['882', 'XN'],
  ['883', 'XN'],
  ['881', 'XS'],
];

export function highRiskOff(number: string, settings: PhoneSettings): string | null {
  const digits = number.replace(/^\+/, '');
  const found = HIGH_RISK.find(([code]) => digits.startsWith(code));
  if (!found) return null;
  return settings.highRiskCountries.includes(found[1]) || settings.callCountries.includes(found[1]) ? null : found[1];
}

export const byAiAgent = (call: CallData): boolean => call.callType === 'ai' || (call.aiAgentId ?? null) !== null;

function legacyWithoutWords(call: CallData): boolean {
  return !call.nativeTranscript && call.ownCarrier === true && call.carrierRef?.startsWith('telnyx:') === true &&
    !byAiAgent(call) && !call.segments.some(segment => segment.text.trim());
}
const noDeliveredTranscript = { state: 'skipped', reason: 'The carrier did not provide a transcript for this recording.' } as const;

export const heardWords = (call: Pick<CallData, 'segments' | 'voicemail'>): boolean =>
  call.segments.some((s) => s.text.trim() !== '') || (call.voicemail?.words ?? '').trim() !== '';

export function summaryOf(words: string): string {
  const characters = [...words.trim()];
  return characters.length <= 240 ? words.trim() : characters.slice(0, 239).join('').replace(/\s+\S*$/u, '').trimEnd() + '…';
}

export function transcriptionOut(call: CallData): CallData['transcription'] {
  if (!call.endedAt || !['pending', 'ready', 'stopped'].includes(call.transcription.state)) return call.transcription;
  if (legacyWithoutWords(call)) return noDeliveredTranscript;
  if (call.transcription.state === 'ready' ? heardWords(call) : call.nativeTranscript !== undefined && !byAiAgent(call)) return call.transcription;
  return { state: 'off', reason: null };
}

export function newCall(deps: Deps, fields: Partial<CallData> & Pick<CallData, 'direction' | 'from' | 'to' | 'callerId' | 'status'>): CallData {
  return {
    conversationId: null,
    contactId: null,
    channel: 'call',
    channelAccountId: null,
    statusDetail: null,
    blockedReason: null,
    userId: null,
    answeredBy: null,
    startedAt: new Date(deps.now()).toISOString(),
    answeredAt: null,
    endedAt: null,
    durationSeconds: null,
    muted: false,
    onHold: false,
    emergency: false,
    spam: false,
    logged: false,
    outcomeId: null,
    outcome: null,
    notes: null,
    menuOption: null,
    legs: [],
    recording: { state: 'off', noticePlayed: false },
    transcription: { state: 'off', reason: null },
    source: null,
    carrierRef: null,
    purpose: null,
    callType: 'live',
    talkedSeconds: 0,
    recordingStoppedAt: null,
    segments: [],
    summary: null,
    ivrId: null,
    menuTries: 0,
    voicemail: null,
    instruction: null,
    reservationId: null,
    ...fields,
  };
}

export function placedLegs(call: CallData): Leg[] {
  if (call.ringFirst !== undefined) return [{ to: `user:${call.ringFirst.userId}`, userId: call.ringFirst.userId, state: 'ringing', kind: 'original' }];
  const softphone: Leg[] = call.userId === null || call.callType === 'ai' ? [] : [{ to: `user:${call.userId}`, userId: call.userId, state: 'connected', kind: 'original' }];
  return [...softphone, { to: call.to, userId: null, state: 'ringing', kind: 'original' }];
}

export const UNCONFIRMED_MS = 4 * 3_600_000;

export const waitsUntil = (call: CallData): string | null => (call.endedAt === null ? (call.awaitsUntil ?? null) : null);

export function awaited(call: CallData, now: number): 'call' | 'contact' | null {
  const until = waitsUntil(call);
  if (until === null || now >= Date.parse(until)) return null;
  if (call.carrierRef === null) return call.status === 'queued' ? 'call' : null;
  return call.ringFirst !== undefined && (call.contactRef ?? null) === null ? 'contact' : null;
}

export function placedAfterAll(call: CallData, waited: 'call' | 'contact', carrierRef: string): CallData {
  if (waited === 'contact') return { ...call, statusDetail: null, awaitsUntil: null, contactRef: carrierRef, legs: [...call.legs, { to: call.to, userId: null, state: 'ringing', kind: 'original' }] };
  return { ...call, ...(call.pendingNativeDial ? { pendingNativeDial: null } : {}), status: 'ringing', statusDetail: null, awaitsUntil: null, carrierRef, legs: placedLegs(call) };
}

export const BLOCK_TOOL = 'calls.blocks.next';
export const BLOCK_EVENT = 'phone.call-block';
const blockKey = (callId: string, leg?: number): string => (leg === undefined ? `phone.call-block:${callId}` : `phone.call-block:${callId}:leg:${leg}`);
const waitKey = (callId: string): string => `phone.call-unconfirmed:${callId}`;

export async function callWaits(context: ToolContext, db: ClientBase, before: Obj<object> | null, after: Obj<object>): Promise<void> {
  const next = after as Obj<CallData>;
  const until = waitsUntil(next.data);
  if (next.data.emergency || until === (before === null ? null : waitsUntil((before as Obj<CallData>).data))) return;
  if (until === null) await cancelEvents(db, waitKey(next.id));
  else await scheduleEvent(db, { key: waitKey(next.id), type: BLOCK_EVENT, recordKind: CALL, recordId: next.id, data: { callId: next.id, phase: 'give-up' }, at: new Date(until), now: context.now(), tool: BLOCK_TOOL });
}
export const BLOCK_LEAD_MS = 30_000;

export function metered(call: CallData, leg?: number): boolean {
  if (call.emergency || call.logged || call.ownCarrier === true) return false;
  if (leg === undefined) return call.direction === 'outbound' && call.callType !== 'ai' && (call.reservationId ?? null) !== null;
  const l = call.legs[leg];
  return l !== undefined && l.item !== undefined && (l.reservationId ?? null) !== null && l.at !== undefined && l.seconds === undefined && (l.state === 'ringing' || l.state === 'connected');
}

export function coveredSeconds(call: CallData, leg?: number): number {
  const later = leg === undefined ? call.blockHolds : call.legs[leg]?.blockHolds;
  return PRICES.callBlockMinutes * 60 * (1 + (later?.length ?? 0));
}

export function coveredUntil(call: CallData, leg?: number): number | null {
  const from = leg === undefined ? call.answeredAt : (call.legs[leg]?.at ?? null);
  return from === null ? null : Date.parse(from) + coveredSeconds(call, leg) * 1000;
}

export async function planBlock(context: ToolContext, db: ClientBase, id: string, call: CallData, phase: 'reserve' | 'end', leg?: number): Promise<void> {
  const covered = coveredUntil(call, leg);
  if (covered === null) return;
  await scheduleEvent(db, {
    key: blockKey(id, leg),
    type: BLOCK_EVENT,
    recordKind: CALL,
    recordId: id,
    data: { callId: id, phase, item: (leg === undefined ? call.item : call.legs[leg]?.item) ?? 'voice.out', ...(leg === undefined ? {} : { leg }) },
    at: new Date(phase === 'end' ? covered : covered - BLOCK_LEAD_MS),
    now: context.now(),
    tool: BLOCK_TOOL,
  });
}

export async function callBlocks(context: ToolContext, db: ClientBase, before: Obj<object> | null, after: Obj<object>): Promise<void> {
  const next = after as Obj<CallData>;
  const was = before as Obj<CallData> | null;
  if (metered(next.data)) {
    if (over(next.data)) {
      if (was !== null && !over(was.data)) await cancelEvents(db, blockKey(next.id));
    } else if (next.data.answeredAt !== null && (was?.data.answeredAt ?? null) === null) await planBlock(context, db, next.id, next.data, 'reserve');
  }
  for (const n of next.data.legs.keys()) {
    const paying = metered(next.data, n) && !over(next.data);
    const paid = was !== null && metered(was.data, n) && !over(was.data);
    if (paying && !paid) await planBlock(context, db, next.id, next.data, 'reserve', n);
    else if (!paying && paid) await cancelEvents(db, blockKey(next.id, n));
  }
}

export const minutesOf = (seconds: number) => Math.ceil(Math.max(seconds, 0) / 60);

export function quote(deps: Pick<Deps, 'guidePrice'>, item: string, units: number, fallback: number): number {
  if (deps.guidePrice === undefined) return fallback;
  try {
    return deps.guidePrice(item, units);
  } catch {
    return 0;
  }
}

export const blockItem = (value: unknown): string => (typeof value === 'string' && /^voice\.out(?:\.[a-z0-9-]+)*$/.test(value) ? value : 'voice.out');

export const blockGuide = (deps: Pick<Deps, 'guidePrice'>, item: string): number => quote(deps, item, PRICES.callBlockMinutes, PRICES.callMinute * PRICES.callBlockMinutes);

export const UNPRICED_CALL = 'voice.out.unpriced';

const plusOneHome = (to: string): boolean => /^\+1\d/.test(to) && ['US', 'CA'].includes(phoneCountry(to) ?? 'US');

const ABOVE_THE_BOOK = ['+1907', '+1867'];

function importedThere(prices: CallPrices, country: string | null, prefix: string): boolean {
  if (prices.imported === undefined) return prices.imports(prefix);
  return prices.imported(country === null ? 'voice:*' : `voice:${country}`);
}

export function callOutItem(deps: Pick<Deps, 'prices'>, to: string, from: string | null): string {
  const prices = deps.prices?.() ?? null;
  if (prices === null) return 'voice.out';
  const route = prices.route('voice.out', to, from);
  if (route !== null) return route;
  return plusOneHome(to) && !ABOVE_THE_BOOK.some((area) => to.startsWith(area)) && !importedThere(prices, phoneCountry(to) ?? 'US', 'voice.out') ? 'voice.out' : UNPRICED_CALL;
}

export const DETECTION = 'voice.amd';

export const APP_LEG = 'voice.app';
export const SIP_MINUTE = 'voice.sip';
export const sipCall = (ref: string | null): boolean => ref?.startsWith('sip:') === true;

export const CONFERENCE = 'voice.conference';
const conferenceItem = (region: string | undefined): string => (region === undefined ? CONFERENCE : `${CONFERENCE}.${region}`);

export const SIP_LEG = 'sip';

export function callInItem(deps: Pick<Deps, 'prices'>, to: string, country: string | null, type: string | null): string {
  const tollFree = type === 'toll-free' || (type === null && TOLL_FREE.test(to));
  const legacy = tollFree ? 'voice.tollfree.in' : 'voice.in';
  const prices = deps.prices?.() ?? null;
  if (prices === null || country === null || country.toUpperCase() === 'US') return legacy;
  if (country.toUpperCase() === 'CA' && !importedThere(prices, 'CA', 'voice.in')) return legacy;
  return `voice.in.${country.toLowerCase()}.${tollFree ? 'tollfree' : (type ?? 'local')}`;
}

export function recordingOut(call: CallData): Call['recording'] {
  const { recording } = call;
  if (!call.recordingFailed || call.recordingFileId || recording.state === 'expired' || recording.state === 'not-consented') return recording;
  return { ...recording, state: recording.state === 'stopped' ? 'stopped' : 'failed', unavailable: true };
}

export const CALLS_ADD = 'conversations.calls.add';

export async function callInConversation(context: ToolContext, call: { id: string; data: CallData }): Promise<string | null> {
  const d = call.data;
  if (d.contactId === null || d.status === 'blocked' || d.status === 'queued') return d.conversationId;
  const none = noVoicemail(d);
  const result = none || (d.status === 'completed' && d.answeredAt === null) ? 'missed' : d.status === 'completed' || d.status === 'in-progress' ? 'answered' : d.status;
  const recording = recordingOut(d);
  const kept = (recording.state === 'recording' || recording.state === 'stopped') && (result !== 'missed' || (d.recordingFileId ?? null) !== null);
  const transcript = d.transcription.state === 'ready' || d.transcription.state === 'stopped' ? d.segments.map((s) => s.text).join(' ') || null : null;
  const added = await context.tools.call(CALLS_ADD, {
    contactId: d.contactId,
    ...(d.channelAccountId === null ? {} : { channelAccountId: d.channelAccountId }),
    kind: d.status === 'voicemail' && !none ? 'voicemail' : 'call',
    from: d.from || d.callerId || 'unknown',
    to: d.to || 'unknown',
    at: d.startedAt,
    call: {
      callId: call.id,
      direction: d.direction,
      result,
      durationSeconds: d.durationSeconds,
      answeredBy: d.answeredBy,
      placedBy: d.direction === 'outbound' ? d.userId : null,
      recording: !recording.unavailable && ((kept && d.talkedSeconds > 0) || (d.status === 'voicemail' && (d.voicemail?.seconds ?? 0) > 0 && d.recording.state !== 'expired')),
      transcript,
      outcome: d.outcome,
      spam: d.spam,
      logged: d.logged,
      ...(recording.unavailable ? { recordingUnavailable: true } : {}),
      ...(none ? { noVoicemail: true } : {}),
      recordingState: recording.state === 'recording' ? 'kept' : recording.state === 'off' ? 'none' : recording.state,
      transcriptNote: d.transcription.reason,
      byAiAgent: byAiAgent(d),
    },
  });
  if (!added.ok) return d.conversationId;
  const message = added.data as { conversationId?: unknown };
  return typeof message.conversationId === 'string' ? message.conversationId : d.conversationId;
}

export async function dropInConversation(
  context: ToolContext,
  drop: { id: string; contactId: string; channelAccountId: string | null; from: string; to: string; at: string; status: string; statusDetail: string | null; placedBy: string | null },
): Promise<string | null> {
  const added = await context.tools.call(CALLS_ADD, {
    contactId: drop.contactId,
    ...(drop.channelAccountId === null ? {} : { channelAccountId: drop.channelAccountId }),
    kind: 'voicemail',
    from: drop.from || 'unknown',
    to: drop.to || 'unknown',
    at: drop.at,
    statusDetail: drop.statusDetail,
    call: { callId: drop.id, direction: 'outbound', result: drop.status, placedBy: drop.placedBy },
  });
  if (!added.ok) return null;
  const message = added.data as { id?: unknown };
  return typeof message.id === 'string' ? message.id : null;
}

export const TOLL_FREE = /^\+18(00|33|44|55|66|77|88)/;

export function transcriptAtEnd(call: CallData): Pick<CallData, 'transcription' | 'summary'> {
  const unconsented = call.recording.state === 'not-consented';
  const transcribed = !unconsented && (call.transcription.state === 'pending' || call.transcription.state === 'stopped');
  const legacyMissing = transcribed && legacyWithoutWords(call);
  const ready = transcribed && !legacyMissing && !(call.nativeTranscript && !byAiAgent(call)) && heardWords(call);
  const transcription =
    unconsented && call.transcription.state === 'pending' ? { state: 'skipped' as const, reason: 'Nobody on the call agreed to the recording, so nothing was kept.' }
    : legacyMissing ? noDeliveredTranscript
    : ready ? { state: 'ready' as const, reason: call.transcription.reason }
    : call.transcription;
  const words = call.segments.length > 0 ? call.segments.map((s) => s.text.trim()).filter(Boolean).join(' ') : (call.voicemail?.words ?? '');
  return { transcription, summary: ready ? summaryOf(words) : call.summary };
}

export function endPatch(call: CallData, now: string, talked: number): Partial<CallData> {
  const status = call.status === 'in-progress' ? 'completed' : call.status === 'ringing' ? 'missed' : call.status === 'queued' ? 'failed' : call.status;
  const { transcription, summary } = transcriptAtEnd(call);
  const legs = call.legs.map((leg) => (leg.state === 'connected' || leg.state === 'ringing' ? { ...leg, state: 'ended' } : leg));
  const durationSeconds = call.answeredAt !== null ? talked : (call.voicemail?.seconds ?? 0);
  return { status, endedAt: now, talkedSeconds: talked, durationSeconds, transcription, summary, legs };
}

function metricStatus(call: CallData): string {
  switch (call.status) {
    case 'voicemail':
      return call.voicemail === null ? 'missed' : 'voicemail';
    case 'busy':
    case 'failed':
    case 'blocked':
      return call.status;
    case 'rejected':
      return 'blocked';
    default:
      return call.answeredAt === null ? 'missed' : 'answered';
  }
}

const over = (call: CallData): boolean => call.endedAt !== null || call.status === 'blocked' || call.status === 'rejected' || call.status === 'failed';

async function callFact(db: ClientBase, obj: Obj<CallData>): Promise<Record<string, unknown>> {
  const call = obj.data;
  const tracked = call.trackingSourceId ? await load<SourceData>(db, { accountId: obj.accountId, subAccountId: obj.subAccountId }, SOURCE, call.trackingSourceId, { trash: true }) : null;
  const earlier =
    call.contactId === null || obj.subAccountId === null
      ? null
      : (
          await db.query<{ one: number }>(
            `SELECT 1 AS one FROM phone.objects WHERE account_id = $1 AND sub_account_id = $2 AND kind = '${CALL}' AND id <> $3 AND data ->> 'contactId' = $4
               AND (data ->> 'startedAt' < $5 OR (data ->> 'startedAt' = $5 AND id < $3)) LIMIT 1`,
            [obj.accountId, obj.subAccountId, obj.id, call.contactId, call.startedAt],
          )
        ).rows[0];
  return {
    callId: obj.id,
    startedAt: call.startedAt,
    contactId: call.contactId,
    direction: call.direction,
    status: metricStatus(call),
    source: call.source?.source ?? tracked?.data.name ?? null,
    numberId: call.channelAccountId,
    userId: call.answeredBy ?? call.userId,
    talkSeconds: call.answeredAt === null ? 0 : call.talkedSeconds,
    firstCall: call.direction === 'inbound' && call.contactId !== null && earlier === undefined,
    callStatus: call.status,
    callType: byAiAgent(call) ? 'ai' : 'human',
    agentId: call.aiAgentId ?? null,
    ringFirst: call.ringFirst === undefined ? null : { userId: call.ringFirst.userId, contactCalled: (call.contactRef ?? null) !== null },
  };
}

export async function callFacts(context: ToolContext, db: ClientBase, before: Obj<object> | null, after: Obj<object>): Promise<void> {
  const next = after as Obj<CallData>;
  if (next.data.logged || !over(next.data)) return;
  const was = before as Obj<CallData> | null;
  const fact = await callFact(db, next);
  if (was !== null && over(was.data)) {
    if (JSON.stringify(await callFact(db, was)) === JSON.stringify(fact)) return;
    context.activity.event({ type: 'calls.updated', schemaVersion: 1, recordKind: CALL, recordId: next.id, data: json(fact) });
    return;
  }
  context.activity.event({ type: 'calls.ended', schemaVersion: 1, recordKind: CALL, recordId: next.id, data: json(fact) });
}

export async function sourceFacts(context: ToolContext, db: ClientBase, before: Obj<object> | null, after: Obj<object>): Promise<void> {
  if (before === null || (before as Obj<SourceData>).data.name === (after as Obj<SourceData>).data.name) return;
  await sourceCallFacts(context, db, after);
}

export async function sourceCallFacts(context: ToolContext, db: ClientBase, after: Obj<object>): Promise<void> {
  if (after.subAccountId === null) return;
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM phone.objects WHERE account_id = $1 AND sub_account_id = $2 AND kind = '${CALL}' AND data ->> 'trackingSourceId' = $3 ORDER BY created_at, id`,
    [after.accountId, after.subAccountId, after.id],
  );
  const where = { accountId: after.accountId, subAccountId: after.subAccountId };
  for (const { id } of rows) {
    const call = await load<CallData>(db, where, CALL, id, { trash: true });
    if (!call || call.data.logged || !over(call.data)) continue;
    context.activity.event({ type: 'calls.updated', schemaVersion: 1, recordKind: CALL, recordId: call.id, data: json(await callFact(db, call)) });
  }
}

export function transcriptReady(context: ToolContext, before: Obj<object> | null, after: Obj<object>): void {
  const next = (after as Obj<CallData>).data;
  const was = (before as Obj<CallData> | null)?.data ?? null;
  if (next.transcription.state !== 'ready' || was?.transcription.state === 'ready') return;
  const transcript = next.segments.map((s) => s.text).join(' ');
  context.activity.event({ type: 'calls.transcript-ready', schemaVersion: 1, recordKind: CALL, recordId: after.id, data: json({ callId: after.id, contactId: next.contactId, transcript }) });
}

export function nativeDialEnded(context: ToolContext, before: Obj<object> | null, after: Obj<object>): void {
  const call = (after as Obj<CallData>).data;
  if (call.nativePhoneFirst && call.endedAt && !call.answeredAt && !(before as Obj<CallData> | null)?.data.endedAt) {
    event(context, 'phone.call.native-dial-ended', {}, after.id);
  }
}

export function endedEvent(context: ToolContext, id: string, call: CallData, status: CallStatus, talked: number): void {
  event(context, 'phone.call.ended', { callId: id, status, direction: call.direction, talkSeconds: talked, answered: call.answeredAt !== null, contactId: call.contactId, outcome: call.outcome }, id);
}

export const TRANSCRIPT_ITEM = 'voice.transcript';
export const LIVE_TRANSCRIPT_ITEM = 'voice.transcript.live';

export async function payTranscript(context: ToolContext, id: string, before: CallData, next: CallData): Promise<CallData> {
  if (next.transcription.state !== 'ready' || before.transcription.state === 'ready' || next.logged) return next;
  const live = next.liveTranscript !== undefined && !byAiAgent(next);
  const item = live ? LIVE_TRANSCRIPT_ITEM : TRANSCRIPT_ITEM;
  const transcribing = live && next.endedAt !== null ? Math.max(0, Math.round((Date.parse(next.endedAt) - Date.parse(next.liveTranscript ?? next.endedAt)) / 1000)) : next.talkedSeconds;
  const seconds = next.nativeTranscript && !byAiAgent(next) ? next.recordingFileSeconds ?? 0 : Math.min(next.talkedSeconds, transcribing, next.recordingStoppedAt ?? next.talkedSeconds);
  const minutes = Math.max(1, minutesOf(seconds));
  if (next.ownCarrier === true) {
    charge(context, `transcript:${id}`, { item, quantity: minutes, ownAccount: true });
    return next;
  }
  const held = await context.reserve({ item, units: minutes });
  if (held?.status === 'refused') {
    return { ...next, segments: [], summary: null, transcription: { state: 'skipped', reason: walletStopped('The recording is kept, but no transcript was made', held.reason) } };
  }
  charge(context, `transcript:${id}`, { item, quantity: minutes, ...(held === null ? {} : { reservationId: held.id }) });
  return next;
}

export function awaitingEnd(call: CallData, kinds: readonly Leg['kind'][], to: string | null): number {
  return call.legs.findLastIndex((leg) => kinds.includes(leg.kind) && (leg.item !== undefined || leg.userId !== null) && leg.seconds === undefined && (to === null || leg.to === to));
}

export function legEnded(context: ToolContext, id: string, call: CallData, n: number, end: { seconds: number; state: string; ref: string | undefined; conferenceRegion?: string }): Leg[] {
  const leg = call.legs[n];
  if (leg === undefined || leg.seconds !== undefined || (leg.item === undefined && leg.userId === null)) return call.legs;
  const minutes = minutesOf(end.seconds);
  const ref = end.ref ?? leg.ref;
  const others = { ...(call.direction === 'inbound' ? { direction: 'inbound' as const } : {}), ...(call.ownCarrier === true ? { ownAccount: true as const } : {}) };
  if (leg.item !== undefined) {
    for (const [k, later] of (leg.blockHolds ?? []).entries()) charge(context, `call:${id}:leg:${n}:block:${k + 1}`, { item: leg.item, quantity: 0, reservationId: later });
    const hold = leg.reservationId ?? null;
    if (hold !== null || minutes > 0) {
      charge(context, `call:${id}:leg:${n}`, { item: leg.item, quantity: minutes, ...(hold === null ? {} : { reservationId: hold }), ...(ref === undefined ? {} : { providerRef: ref }), ...(call.ownCarrier === true ? { ownAccount: true as const } : {}) });
    }
  } else if (minutes > 0 && !call.emergency && !call.logged) {
    charge(context, `call:${id}:leg:${n}:app`, { item: APP_LEG, quantity: minutes, ...others });
  }
  if ((leg.kind === 'transfer' || leg.kind === 'participant') && minutes > 0) {
    charge(context, `call:${id}:leg:${n}:conference`, { item: conferenceItem(end.conferenceRegion), quantity: minutes, ...others });
  }
  return call.legs.map((l, i) => (i === n ? { ...l, state: end.state, seconds: end.seconds, ...(ref === undefined ? {} : { ref }) } : l));
}

export function settleOut(context: ToolContext, id: string, call: CallData, seconds: number, conferenceRegion?: string): void {
  if (call.emergency || call.logged || call.minutesSettled === true) return;
  const minutes = minutesOf(seconds);
  const billedAs = call.personRef ?? call.carrierRef;
  const own = call.ownCarrier === true ? { ownAccount: true as const } : {};
  const item = call.item ?? 'voice.out';
  for (const [n, hold] of (call.blockHolds ?? []).entries()) charge(context, `call:${id}:block:${n + 1}`, { item, quantity: 0, reservationId: hold });
  const reservationId = call.reservationId ?? null;
  if (reservationId !== null || minutes > 0) charge(context, `call:${id}`, { item, quantity: minutes, ...(reservationId === null ? {} : { reservationId }), ...(billedAs === null ? {} : { providerRef: billedAs }), ...own });
  if (call.detectionAsked === true && minutes > 0) charge(context, `call:${id}:amd`, { item: DETECTION, quantity: 1, ...own });
  if (call.ringFirst !== undefined && call.answeredAt !== null && minutes > 0) {
    charge(context, `call:${id}:conference`, { item: conferenceItem(conferenceRegion), quantity: minutes, ...own });
    charge(context, `call:${id}:conference:contact`, { item: conferenceItem(conferenceRegion), quantity: minutes, ...own });
  }
}

export function settleSipLeg(context: ToolContext, id: string, call: CallData, seconds: number, legApart: boolean): void {
  const minutes = minutesOf(seconds);
  if (call.emergency || call.logged || !legApart || minutes === 0) return;
  charge(context, `call:${id}:app`, { item: APP_LEG, quantity: minutes, ...(call.direction === 'inbound' ? { direction: 'inbound' as const } : {}), ...(call.ownCarrier === true ? { ownAccount: true as const } : {}) });
}

const secondsBetween = (from: string, to: string, most: number): number => Math.min(Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000)), Math.max(0, most));

export function settleOwnEnd(context: ToolContext, id: string, call: CallData, end: { seconds: number; completed: boolean; at: string; contactLeg: 'self' | 'child' | 'participant'; legApart: boolean; conferenceRegion?: string }): void {
  if (call.emergency || call.logged || call.ownEndSettled === true) return;
  const inbound = call.direction === 'inbound';
  const own = call.ownCarrier === true ? { ownAccount: true as const } : {};
  const direction = inbound ? { direction: 'inbound' as const } : {};
  const userEnd = inbound ? (call.answererLeftAt ?? end.at) : end.at;
  const app = !end.completed || !end.legApart
    ? 0
    : inbound
      ? call.answeredBy !== null && call.answeredAt !== null
        ? secondsBetween(call.answeredAt, userEnd, end.seconds)
        : 0
      : end.contactLeg === 'child' || end.contactLeg === 'participant'
        ? end.seconds
        : 0;
  if (minutesOf(app) > 0) charge(context, `call:${id}:app`, { item: APP_LEG, quantity: minutesOf(app), ...direction, ...own });
  const movedAt = call.conferenceAt ?? null;
  const conference = !end.completed || call.ringFirst !== undefined || movedAt === null ? 0 : minutesOf(secondsBetween(movedAt, end.at, end.seconds)) + minutesOf(secondsBetween(movedAt, userEnd, end.seconds));
  if (conference > 0) charge(context, `call:${id}:conference`, { item: conferenceItem(end.conferenceRegion), quantity: conference, ...direction, ...own });
  call.ownEndSettled = true;
}

export function settleMinutes(context: ToolContext, id: string, next: CallData): void {
  if (next.direction !== 'outbound') return;
  settleOut(context, id, next, next.answeredAt === null ? 0 : next.talkedSeconds);
  next.minutesSettled = true;
}

export function settleIn(context: ToolContext, id: string, call: CallData, seconds: number): void {
  if (call.logged || call.minutesSettled === true) return;
  const minutes = minutesOf(seconds);
  if (call.carrierRef !== null && sipCall(call.carrierRef) && call.answeredAt !== null) charge(context, `call:${id}:sip`, { item: SIP_MINUTE, quantity: Math.max(1, minutes), direction: 'inbound', providerRef: call.carrierRef });
  const reservationId = call.reservationId ?? null;
  if (reservationId === null && minutes === 0) return;
  const item = call.item ?? (TOLL_FREE.test(call.to) ? 'voice.tollfree.in' : 'voice.in');
  charge(context, `call:${id}`, { item, quantity: minutes, direction: 'inbound', ...(reservationId === null ? {} : { reservationId }), ...(call.carrierRef === null ? {} : { providerRef: call.carrierRef }), ...(call.ownCarrier === true ? { ownAccount: true as const } : {}) });
}
