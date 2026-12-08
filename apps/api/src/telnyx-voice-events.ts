// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { isDeepStrictEqual } from 'node:util';
import { createHmac } from 'node:crypto';
import type { ProviderConnection } from '@mados/db';
import { isUuid } from '@mados/shared';
import { telnyxSigned } from './telnyx.ts';
import { nativeId, voiceRef, type CallState, type createTelnyxVoice } from './telnyx-voice.ts';
import type { telnyxVoiceStore, VoiceLine } from './telnyx-voice-store.ts';

type Obj = Record<string, unknown>;
const record = (v: unknown): Obj => typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Obj : {};
const str = (v: unknown): string => typeof v === 'string' ? v : '';
const E164 = /^\+[1-9]\d{6,14}$/;
const ok = () => new Response(null, { status: 204 });
const refused = () => new Response(null, { status: 403 });
const later = () => new Response(null, { status: 503 });
type Voice = ReturnType<typeof createTelnyxVoice>;
type Store = ReturnType<typeof telnyxVoiceStore>;
type Routing = NonNullable<NonNullable<Awaited<ReturnType<Store['callState']>>>['instruction']>;
type Outcome = Awaited<ReturnType<Voice['act']>>;
const answered = (result: Outcome) => result.retryable ? later() : ok();

type Reported = { callId: string; routing: Routing | undefined; menuRevision: number | undefined; controls: Obj[] } | { response: Response };
type RoutingContext = {
  voice: Voice; store: Store; ref: string; legId: string; eventId: string;
  report: (fields: Obj) => Promise<Reported>;
  refused?: (reason: string) => void;
  interruptAudio?: boolean;
};

async function applyRoute(context: RoutingContext, line: VoiceLine, route: Routing, next: CallState, afterPrompt = false, fallback = false): Promise<Response> {
  const { voice, store, ref, legId, eventId, report } = context;
  const act = async (action: string, data: Obj, operation?: string) => {
    const result = await voice.act(line, ref, action, data, operation ?? (action === 'transfer' ? `transfer:${legId}:${str(data['to'])}` :
      action === 'record_start' ? `voicemail:${legId}` :
      action === 'speak' && route.action === 'bridge' && next.stage === 'direct' ? `room-notice:${legId}` : `route:${eventId}:${action}`));
    if (!result.ok) context.refused?.(result.reason);
    if (!result.ok && !('unknown' in result) && !result.retryable) {
      const failed = await report({ event: 'failed', reason: result.reason });
      if ('response' in failed) return failed.response;
      if (action !== 'hangup') await voice.act(line, ref, 'hangup', {}, `failed-route:${eventId}`);
    }
    return answered(result);
  };
  const carry = (stage: CallState['stage']) => voice.pack({ ...next, stage });
  if (route.action === 'reject' || route.action === 'hangup' || route.action === 'not-in-service') return act('hangup', {});
  if (route.action === 'none' || route.action === 'connect') return ok();
  if (route.action === 'menu' || route.action === 'retry') {
    const preface = [route.notice ? 'This call is recorded.' : '', route.action === 'retry' ? 'Sorry, that is not an option.' : ''].filter(Boolean).join(' ');
    if (route.greetingRecording?.startsWith('https://')) {
      const promptId = afterPrompt && next.stage === 'menu-preface' ? next.menuPrompt ?? eventId : eventId;
      if (preface && !afterPrompt) {
        return act('speak', { voice: 'Telnyx.KokoroTTS.af', payload: preface, client_state: voice.pack({ ...next, stage: 'menu-preface', menuPrompt: promptId }) });
      }
      return act('gather_using_audio', { audio_url: route.greetingRecording, minimum_digits: 1, maximum_digits: 1,
        client_state: carry('inbound') }, `menu-audio:${legId}:${promptId}`);
    }
    const prompt = [preface, route.greeting ?? 'Please enter a digit.'].filter(Boolean).join(' ');
    return act('gather_using_speak', { voice: 'Telnyx.KokoroTTS.af', payload: prompt, minimum_digits: 1, maximum_digits: 1, client_state: carry('inbound') });
  }
  if (route.action === 'voicemail') {
    const interrupt = context.interruptAudio ? { stop: 'all' } : {};
    const greeting = route.greetingRecording;
    const operation = `voice-greeting:${legId}:${next.menuRevision ?? 0}`;
    if (greeting?.startsWith('https://') && (!afterPrompt || next.stage === 'voicemail-notice')) {
      if (route.notice && !afterPrompt) {
        return act('speak', { ...interrupt, voice: 'Telnyx.KokoroTTS.af', payload: 'This call is recorded.', client_state: carry('voicemail-notice') }, operation + ':notice');
      }
      return act('playback_start', { ...interrupt, audio_url: greeting, client_state: carry('voicemail-audio') }, operation + ':audio');
    }
    if (!afterPrompt) {
      const prompt = [route.notice ? 'This call is recorded.' : '', route.greeting?.trim() || 'Please leave a message after the tone.'].filter(Boolean).join(' ');
      return act('speak', { ...interrupt, voice: 'Telnyx.KokoroTTS.af', payload: prompt, client_state: carry('voicemail-prompt') }, operation + ':text');
    }
    await store.bindLeg(line, legId, ref, next.callId, null, true);
    const transcribe = await voice.transcribeRecording(line, next.callId);
    return act('record_start', { format: 'mp3', channels: 'single', play_beep: true, timeout_secs: 5,
      ...(transcribe ? { transcription: true } : {}), client_state: carry('inbound') });
  }
  if (route.notice && !afterPrompt) return act('speak', { payload: 'This call is recorded.', voice: 'Telnyx.KokoroTTS.af', client_state: carry('notice') });
  const destination = route.legs[0];
  if (route.legs.length !== 1 || !destination || !(E164.test(destination) || (route.action === 'bridge' && voice.roomAddress(destination)))) {
    if (fallback) return act('hangup', {});
    const unavailable = await report({ event: 'no-answer', reason: 'This Telnyx application cannot ring the selected softphone.', dial: true });
    if ('response' in unavailable) return unavailable.response;
    if (unavailable.routing && unavailable.routing.action !== route.action) return applyRoute(context, line, unavailable.routing, next, false, true);
    return act('hangup', {});
  }
  if (route.record || route.notice) {
    const start = await voice.startRoutedRecording(line, ref, legId, next.callId);
    if (!start.ok) {
      context.refused?.(start.reason);
      if (!start.retryable && !('unknown' in start)) {
        const failed = await report({ event: 'failed', reason: start.reason });
        if ('response' in failed) return failed.response;
        await voice.act(line, ref, 'hangup', {}, `unrecorded-route:${eventId}`);
      }
      return answered(start);
    }
  }
  const timeout = E164.test(destination) ? Math.max(5, Math.min(600, line.ringSeconds)) : 20;
  return act('transfer', { to: destination, from: line.number, timeout_secs: timeout, client_state: carry('inbound'),
    ...voice.roomAuth(destination), target_leg_client_state: voice.pack({ ...next, stage: 'forwarded', parent: ref, legTarget: destination }),
  });
}

async function reportCall(deliver: TelnyxVoiceEvents['deliver'], line: VoiceLine, secret: string, receiptId: string, data: Obj): Promise<Reported> {
  const payload = JSON.stringify({ id: `telnyx:${receiptId}:${String(data['event'])}`, type: 'call', data });
  const signature = createHmac('sha256', secret).update(payload).digest('hex');
  const result = await deliver('/phone/events/receive', JSON.stringify({ provider: 'telnyx', connection: line.organization, payload, signature }));
  if (!result.ok) return { response: result.status >= 500 || result.status === 429 ? later() : refused() } as const;
  const out = record(record(await result.json())['data']);
  return { callId: str(out['callId']), routing: out['routing'] as Routing | undefined, menuRevision: typeof out['menuRevision'] === 'number' ? out['menuRevision'] : undefined, controls: Array.isArray(out['controls']) ? out['controls'].map(record) : [] } as const;
}

export interface TelnyxVoiceEvents {
  store: Store; voice: Voice; now: () => number;
  findConnection: (provider: string, ref: string) => Promise<ProviderConnection | null>;
  deliver: (path: string, body: string) => Promise<Response>;
  getRecording: (url: URL) => Promise<{ bytes: Uint8Array } | null>;
}

export function telnyxVoiceRedirect(options: Omit<TelnyxVoiceEvents, 'getRecording'>) {
  return async (line: VoiceLine, ref: string, instructions: string, eventId: string): Promise<{ ok: true } | { ok: false; reason: string; retryable?: boolean }> => {
    const leg = await options.store.pendingRedirect(line, ref, instructions);
    if (!leg?.routing) return { ok: false, reason: 'The original live menu no longer has this fallback.' };
    const owner = await options.findConnection('telnyx', line.organization);
    const secret = owner?.secrets[0];
    if (!owner || !secret || owner.accountId !== line.accountId || owner.subAccountId !== line.subAccountId) return { ok: false, reason: 'The menu’s own voice application is disconnected.' };
    const forward = leg.routing.action === 'forward' && leg.routing.legs.length === 1 && E164.test(leg.routing.legs[0] ?? '');
    if (!forward && !['menu', 'voicemail', 'reject', 'hangup', 'not-in-service'].includes(leg.routing.action)) {
      return { ok: false, reason: 'This native phone menu supports a workflow fallback to a phone number, another menu, voicemail or hangup.' };
    }
    const at = new Date(options.now()).toISOString();
    const state: CallState = { application: line.applicationId, callId: leg.callId, number: line.number, target: leg.from, callerId: line.number,
      stage: 'inbound', ringSeconds: 20, record: false, menuRevision: leg.revision };
    let refused: string | undefined;
    const key = `menu-fallback:${eventId}`;
    if (forward || leg.routing.action === 'voicemail' || leg.routing.action === 'menu') {
      const stopped = await options.voice.act(line, ref, 'gather_stop', {}, `${key}:stop-gather`);
      if (!stopped.ok && stopped.retryable) return { ok: false, reason: stopped.reason, retryable: true };
    }
    const response = await applyRoute({
      ...options, ref, legId: leg.legId, eventId: key, interruptAudio: true, refused: reason => { refused = reason; },
      report: fields => reportCall(options.deliver, line, secret, key, { ...fields, carrierCallId: ref, callId: leg.callId, at }),
    }, line, leg.routing, state);
    if (response.ok && !refused) return { ok: true };
    return { ok: false, reason: refused ?? 'The original menu leg could not take its fallback.', ...(response.status === 503 ? { retryable: true } : {}) };
  };
}

export function telnyxVoiceEventRoute(options: TelnyxVoiceEvents) {
  const { voice, store } = options;

  return async (request: Request): Promise<Response> => {
    if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json') || !request.headers.has('telnyx-signature-ed25519')) return refused();
    const raw = Buffer.from(await request.arrayBuffer());
    if (raw.length > 256 * 1024) return new Response(null, { status: 413 });
    let body: Obj;
    try { body = record(record(JSON.parse(raw.toString('utf8')))['data']); } catch { return refused(); }
    const payload = record(body['payload']);
    const type = str(body['event_type']);
    const eventId = str(body['id']);
    const app = str(payload['connection_id']);
    const legId = str(payload['call_leg_id']);
    const occurred = Date.parse(str(body['occurred_at']));
    if (!eventId || eventId.length > 200 || !app || !legId || legId.length > 200 || !Number.isFinite(occurred)) return refused();
    const at = new Date(occurred).toISOString();
    const state = voice.unpack(str(payload['client_state']));
    const known = await store.byLeg(app, legId);
    const from = str(payload['from']);
    const to = str(payload['to']);
    const first = type === 'call.initiated' && payload['direction'] === 'incoming';
    let line = known?.line ?? (state && state.application === app ? (await store.byCall(state.callId)).line : first && E164.test(to) ? (await store.byNumber(to, app)).line : null);
    if (!line && state?.stage === 'room' && state.application === app) line = (await store.byNumber(state.number, app)).line;
    const transcriptEvent = type === 'call.recording.transcription.saved';
    const recordingEvent = type === 'call.recording.saved' || type === 'call.recording.error' || transcriptEvent;
    if (!line && !known && recordingEvent) return later();
    if (!line || line.applicationId !== app || (state && (state.application !== app || line.number !== state.number))) return refused();
    if (!telnyxSigned(raw, request.headers, line.publicKey, options.now())) return refused();
    const owner = await options.findConnection('telnyx', line.organization);
    const secret = owner?.secrets[0];
    if (!owner || !secret || owner.accountId !== line.accountId || owner.subAccountId !== line.subAccountId) return refused();
    const providedRef = str(payload['call_control_id']) ? voiceRef(str(payload['call_control_id'])) : null;
    const ref = providedRef ?? known?.ref;
    if (!ref && recordingEvent && state) return later();
    if (!ref || !nativeId(ref) || (known && known.ref !== ref)) return refused();
    if (first && (to !== line.number || !E164.test(from))) return refused();
    const localId = state?.callId ?? known?.callId;
    const local = localId ? await store.callState(line, localId) : null;
    if (state?.stage === 'room' && !local) return later();
    if (state && (!local || (local.direction === 'outbound' && (local.to !== state.target || local.callerId !== state.callerId)) ||
        (local.direction === 'inbound' && local.from !== state.target))) return refused();
    if (local?.endedAt && state?.stage === 'direct' && (type === 'call.initiated' || type === 'call.answered')) {
      return answered(await voice.act(line, ref, 'hangup', {}, `cancelled-before-dial:${localId}`));
    }
    if (local?.endedAt && !recordingEvent && type !== 'call.hangup') return ok();
    const menuCallback = type === 'call.gather.ended' || type === 'call.speak.ended' || type === 'call.playback.ended' || type === 'call.answered';
    if (local?.direction === 'inbound' && menuCallback && (state?.menuRevision ?? 0) !== (local.menuRevision ?? 0)) return ok();
    if (state?.stage === 'room' && to && !voice.roomAddress(to)) return refused();
    if ((state?.stage === 'person' || state?.stage === 'direct') && to && to !== state.target) return refused();
    if (state?.stage === 'forwarded' && to && to !== state.legTarget) return refused();
    const personAnswered = type === 'call.bridged' || (type === 'call.answered' && (state?.stage === 'person' || state?.stage === 'direct' || state?.stage === 'forwarded'));
    if (!await store.bindLeg(line, legId, ref, state?.callId ?? known?.callId ?? null, personAnswered ? at : null)) return refused();

    if (personAnswered && state?.stage === 'person' && state.record && state.parent &&
        await store.roomRecordingStopRequested(line, state.parent)) {
      const stop = await voice.stopGuestRecording(line, ref, true);
      if (!stop.ok && stop.retryable) return later();
    }

    async function report(fields: Obj, receiptId = eventId) {
      const data = { carrierCallId: (state?.stage === 'person' || state?.stage === 'forwarded') && state.parent ? state.parent : recordingEvent && local?.carrierRef ? local.carrierRef : ref, at,
        ...(localId ? { callId: localId } : {}),
        ...(state?.stage === 'person' ? { legRef: ref } : {}), ...fields };
      return reportCall(options.deliver, line!, secret!, receiptId, data);
    }

    const follow = (route: Routing, next: CallState, afterPrompt = false) =>
      applyRoute({ voice, store, ref, legId, eventId, report }, line, route, next, afterPrompt);

    if (first) {
      const result = await report({ event: 'ringing', from, to, channel: 'call' });
      if ('response' in result) return result.response;
      if (!isUuid(result.callId)) return refused();
      if (!await store.bindLeg(line, legId, ref, result.callId, null)) return refused();
      if (result.routing?.action === 'reject' || result.routing?.action === 'not-in-service') return answered(await voice.act(line, ref, 'reject', { cause: 'CALL_REJECTED' }, `reject:${legId}`));
      const accepted = await voice.act(line, ref, 'answer', { client_state: voice.pack({ application: app, number: line.number, callId: result.callId, target: from, callerId: to, stage: 'inbound', ringSeconds: 20, record: false }) }, `answer:${legId}`);
      if (!accepted.ok && !accepted.retryable && !('unknown' in accepted)) {
        const failed = await report({ event: 'failed', reason: accepted.reason });
        if ('response' in failed) return failed.response;
      }
      return answered(accepted);
    }

    if (type === 'call.answered' && state?.stage === 'room') {
      if (!local?.roomFirst || local.endedAt) return answered(await voice.act(line, ref, 'hangup', {}, `closed-room:${legId}`));
      const result = await voice.afterRoom(line, state, ref);
      if (!result.ok && !('unknown' in result) && !result.retryable) {
        const failed = await report({ event: 'failed', leg: 'room', reason: result.reason });
        if ('response' in failed) return failed.response;
        await voice.act(line, ref, 'hangup', {}, `failed-room:${legId}`);
      }
      return answered(result);
    }
    if (local?.answeredAt && state?.stage === 'direct' && type === 'call.answered') {
      return local.instruction?.action === 'bridge' ? follow(local.instruction, state) : ok();
    }
    if (local?.instruction && state && state.stage !== 'forwarded') {
      const greetingEnded = type === 'call.speak.ended' || type === 'call.playback.ended';
      if (local.direction === 'inbound' && type === 'call.answered') return follow(local.instruction, state);
      if (greetingEnded) {
        const status = str(payload['status']);
        if (state.stage === 'voicemail-audio' && type !== 'call.playback.ended') return ok();
        if ((state.stage === 'voicemail-notice' || state.stage === 'menu-preface') && type !== 'call.speak.ended') return ok();
        if (type === 'call.playback.ended' && ['file_not_found', 'failed'].includes(status) &&
            local.instruction.action === 'voicemail' && (state.stage === 'voicemail-audio' || state.stage === 'voicemail-prompt')) {
          return follow({ ...local.instruction, greetingRecording: null, greeting: null, notice: false }, state);
        }
        if (status && status !== 'completed') return ok();
        if (state.stage === 'menu-preface' && local.instruction.action !== 'menu' && local.instruction.action !== 'retry') return ok();
        if (state.stage === 'notice' || state.stage === 'menu-preface' || state.stage === 'voicemail-notice' || state.stage === 'voicemail-audio' || state.stage === 'voicemail-prompt') {
          return follow(local.instruction, state, true);
        }
      }
    }
    let fields: Obj;
    let receiptId = eventId;
    if (type === 'call.initiated') {
      if (!state || state.stage === 'person' || state.stage === 'forwarded') return ok();
      fields = { event: 'ringing', ...(state.stage === 'room' ? { leg: 'room' } : {}) };
    } else if (type === 'call.answered' || type === 'call.bridged') {
      if (state?.stage === 'room') return ok();
      fields = { event: 'answered' };
    } else if (type === 'call.hangup') {
      const cause = str(payload['hangup_cause']);
      const terminal = cause === 'user_busy' ? 'busy' : ['no_answer', 'originator_cancel', 'timeout'].includes(cause) ? 'no-answer' :
        ['normal_clearing', 'time_limit'].includes(cause) ? 'completed' : 'failed';
      fields = { event: terminal, ...(state?.stage === 'room' ? { leg: 'room' } : known?.answeredAt ? { durationSeconds: Math.max(0, Math.round((occurred - known.answeredAt.getTime()) / 1000)) } : {}) };
    } else if (type === 'call.gather.ended') {
      if (!state || state.stage !== 'inbound' || !local || local.direction !== 'inbound' ||
          (local.instruction?.action !== 'menu' && local.instruction?.action !== 'retry') ||
          ['call_hangup', 'cancelled', 'cancelled_amd'].includes(str(payload['status']))) return ok();
      fields = { event: 'digits', digits: str(payload['digits']), menuRevision: state.menuRevision ?? 0 };
    } else if (type === 'call.machine.greeting.ended' || type === 'call.machine.detection.ended') {
      if (!state || !local || local.direction !== 'outbound' || state.stage === 'room' || state.stage === 'forwarded' ||
          state.machine === 'off' || (to && to !== state.target)) return ok();
      const result = str(payload['result']);
      if (type === 'call.machine.detection.ended') {
        if (state.machine === 'greeting' || (result !== 'machine' && result !== 'human')) return ok();
        fields = { event: 'answered', answeredBy: result };
      } else {
        if (state.machine === 'answer' || (result !== 'ended' && result !== 'beep_detected')) return ok();
        if (!local.answeredAt) return later();
        receiptId = `greeting-${state.callId}`;
        fields = { event: 'machine' };
      }
    } else if (transcriptEvent) {
      if (!local || !known?.callId) return later();
      const origin = local.nativeTranscript;
      if (!origin || local.callType === 'ai' || local.aiAgentId || local.recording?.state === 'expired' || local.recording?.state === 'not-consented' ||
          !['pending', 'stopped'].includes(local.transcription?.state ?? '') || payload['status'] !== 'completed') return ok();
      const recordingId = str(payload['recording_id']);
      if (!recordingId || recordingId.length > 200 || typeof payload['transcription_text'] !== 'string') return refused();
      if (!local.endedAt || !local.recordingFileId || (known.voicemail && !local.voicemail)) return later();
      if (origin.recordingId !== recordingId || (origin.stoppedAt && (!origin.recordingEnd || origin.recordingEnd > origin.stoppedAt))) return ok();
      receiptId = `transcription-${localId}-${recordingId}`;
      fields = { event: 'recording-transcript', recordingId, words: payload['transcription_text'] };
    } else if (type === 'call.recording.error') {
      if (!known?.callId) return later();
      if (known.voicemail && payload['channels'] !== 'single') return ok();
      fields = { event: 'recording-failed', ...(known.voicemail ? { voicemailRecording: true } : {}) };
    } else if (type === 'call.recording.saved') {
      if (known?.voicemail && payload['channels'] === 'dual') return ok();
      if (!local) return later();
      if (local.recording?.state === 'expired' || (!known?.voicemail && local.recording?.state === 'not-consented')) return ok();
      const sources = [record(payload['recording_urls']), record(payload['public_recording_urls'])];
      const source = sources.find(urls => str(urls['mp3']) !== '' || str(urls['wav']) !== '');
      if (!source) return refused();
      const mp3 = str(source['mp3']);
      const link = mp3 || str(source['wav']);
      let url: URL;
      try { url = new URL(link); } catch { return refused(); }
      if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return refused();
      const file = await options.getRecording(url);
      if (!file?.bytes.length || file.bytes.length > 40 * 1024 * 1024) return later();
      const start = Date.parse(str(payload['recording_started_at'])), end = Date.parse(str(payload['recording_ended_at']));
      fields = { event: known?.voicemail ? 'voicemail' : 'recording', recordingId: str(payload['recording_id']) || undefined, recording: { ...(Number.isFinite(end) ? { endedAt: new Date(end).toISOString() } : {}), contentType: mp3 ? 'audio/mpeg' : 'audio/wav', contentBase64: Buffer.from(file.bytes).toString('base64'), seconds: Number.isFinite(end - start) ? Math.max(0, Math.round((end - start) / 1000)) : 0 } };
    } else return ok();
    if (state?.stage === 'forwarded' && type === 'call.hangup') {
      const destination = state.legTarget;
      const parent = state.parent;
      const missed = ['no_answer', 'user_busy', 'call_rejected', 'timeout'].includes(str(payload['hangup_cause']));
      if (!missed || known?.answeredAt || local?.direction !== 'inbound' || local.answeredAt || local.endedAt ||
          !parent || local.carrierRef !== parent || !destination || !E164.test(destination)) return ok();
      const originalLeg = await store.originalLeg(line, state.callId, parent);
      if (!originalLeg) return ok();
      const key = `unanswered-forward:${legId}`;
      const result = await report({ event: 'no-answer', leg: destination, dial: true }, key);
      if ('response' in result) return result.response;
      if (!result.routing) return ok();
      const current = await store.callState(line, state.callId);
      if (!current || current.endedAt || current.answeredAt || (current.menuRevision ?? 0) !== (result.menuRevision ?? 0) || !isDeepStrictEqual(current.instruction, result.routing)) return ok();
      return applyRoute({ voice, store, ref: parent, legId: originalLeg, eventId: key, report },
        line, result.routing, { ...state, stage: 'inbound', menuRevision: current.menuRevision ?? 0 });
    }
    const accepted = await report(fields, receiptId);
    if ('response' in accepted) return accepted.response;
    for (const control of accepted.controls) {
      const other = str(control['ref']);
      if (record(control['change'])['kind'] !== 'hangup' || !nativeId(other)) continue;
      const on = await store.byRef(other);
      if (on?.accountId === line.accountId && on.subAccountId === line.subAccountId && on.applicationId === app) {
        const result = await voice.act(on, other, 'hangup', {}, `companion:${eventId}:${other}`);
        if (!result.ok) return answered(result);
      }
    }
    if (type === 'call.answered' && state?.stage === 'direct') {
      if (accepted.routing && accepted.routing.action !== 'none') return follow(accepted.routing, state);
      return answered(await voice.act(line, ref, 'hangup', {}, `unanswered-application:${legId}`));
    }
    if (type === 'call.gather.ended' && state && accepted.routing) {
      const current = await store.callState(line, state.callId);
      const revision = accepted.menuRevision ?? state.menuRevision ?? 0;
      if (current && !current.endedAt && (current.menuRevision ?? 0) === revision) return follow(accepted.routing, { ...state, menuRevision: revision });
    }
    return ok();
  };
}
