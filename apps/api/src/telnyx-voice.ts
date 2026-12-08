// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { httpsTransport, type AwsTransport } from '@mados/email';
import type { Carrier } from '@mados/phone';
import { isUuid } from '@mados/shared';
import type { ProviderConnection } from '@mados/db';
import type { telnyxVoiceStore, VoiceLine } from './telnyx-voice-store.ts';

type Directory = ReturnType<typeof telnyxVoiceStore>;
type CallAnswer = Awaited<ReturnType<Carrier['call']>>;
type CommandAnswer = CallAnswer & { retryable?: boolean };
type RefusalReporter = 'phone-tool' | 'signed-callback';
type ControlAnswer = Awaited<ReturnType<Carrier['control']>>;
type Request = Parameters<Carrier['call']>[0];
export type CallState = {
  application: string; number: string; callId: string; target: string; callerId: string;
  stage: 'room' | 'person' | 'direct' | 'inbound' | 'notice' | 'menu-preface' | 'voicemail-notice' | 'voicemail-audio' | 'voicemail-prompt' | 'forwarded'; ringSeconds: number; record: boolean; menuRevision?: number; menuPrompt?: string; machine?: 'greeting' | 'answer' | 'off'; parent?: string; legTarget?: string;
};
const E164 = /^\+[1-9]\d{6,14}$/;
const OBJECT_ID = /^[a-zA-Z0-9_:.=+/-]{1,400}$/;
export const voiceRef = (id: string): string => `telnyx:${id}`;
export const nativeId = (ref: string): string | null => ref.startsWith('telnyx:') && OBJECT_ID.test(ref.slice(7)) ? ref.slice(7) : null;
const unavailable = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });
const uncertain = (): CallAnswer => ({ ok: false, unknown: true, reason: 'Telnyx may have accepted the call command. It will not be sent again.' });

function idOf(parts: string[]): string {
  const bytes = createHash('sha256').update(JSON.stringify(parts)).digest();
  bytes[6] = ((bytes[6] ?? 0) & 15) | 80;
  bytes[8] = ((bytes[8] ?? 0) & 63) | 128;
  const hex = bytes.subarray(0, 16).toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

export function telnyxVoiceHealth(options: {
  findConnection: (provider: string, ref: string) => Promise<ProviderConnection | null>;
  deliver: (path: string, body: string) => Promise<Response>;
}) {
  return async (line: VoiceLine, commandId: string): Promise<void> => {
    const owner = await options.findConnection('telnyx', line.organization);
    if (!owner || owner.accountId !== line.accountId || owner.subAccountId !== line.subAccountId || !owner.secrets[0]) return;
    const payload = JSON.stringify({ id: `telnyx:credentials-refused:${commandId}`, type: 'credentials-refused', data: { numberId: line.numberId } });
    const signature = createHmac('sha256', owner.secrets[0]).update(payload).digest('hex');
    const result = await options.deliver('/phone/events/receive', JSON.stringify({ provider: 'telnyx', connection: line.organization, payload, signature }));
    if (!result.ok) throw new Error(`The Telnyx credential-health notification was refused (HTTP ${result.status}).`);
  };
}

export function createTelnyxVoice(options: {
  store: Directory; eventKey: Buffer; hookBase: string; transport?: AwsTransport;
  credentialsRefused?: (line: VoiceLine, commandId: string) => Promise<void>;
  onError?: (error: unknown) => void;
  sipDomain?: string;
  sipLogin?: (address: string) => { username: string; password: string } | null;
}) {
  const transport = options.transport ?? httpsTransport();
  const webhook = `${options.hookBase.replace(/\/+$/, '')}/telnyx/voice`;

  function pack(state: CallState): string {
    const json = JSON.stringify(state);
    const sig = createHmac('sha256', options.eventKey).update(json).digest('base64url');
    return Buffer.from(JSON.stringify([json, sig])).toString('base64');
  }
  function unpack(encoded: string): CallState | null {
    if (!encoded || encoded.length > 6_000) return null;
    try {
      const [json, sig] = JSON.parse(Buffer.from(encoded, 'base64').toString()) as unknown[];
      if (typeof json !== 'string' || typeof sig !== 'string') return null;
      const actual = Buffer.from(sig, 'base64url');
      const expected = createHmac('sha256', options.eventKey).update(json).digest();
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
      return JSON.parse(json) as CallState;
    } catch { return null; }
  }
  function roomAddress(address: string): boolean {
    const parts = /^sips?:([\w.-]{1,180})@([a-zA-Z0-9.-]+)(?::506[01])?$/.exec(address);
    return Boolean(parts?.[2] && options.sipDomain && parts[2].toLowerCase() === options.sipDomain.toLowerCase());
  }

  async function command(line: VoiceLine, path: string, payload: Record<string, unknown>, operation: string,
      send: { expectsRef?: boolean; reporter?: RefusalReporter; guestRecording?: boolean; mayStartRecording?: () => Promise<boolean> } = {}): Promise<CommandAnswer> {
    const { expectsRef, reporter, guestRecording } = send;
    const id = receiptId(line, operation);
    const claim = await options.store.claim(line, id, guestRecording);
    if (!claim.claimed) {
      if (claim.outcome === 'sent' && (!expectsRef || claim.ref)) return { ok: true, ref: claim.ref ?? '' };
      return claim.outcome === 'refused' ? unavailable('Telnyx refused this call command.') : uncertain();
    }
    if (send.mayStartRecording && !await send.mayStartRecording()) {
      await options.store.notWritten(line, id);
      return { ok: true, ref: '' };
    }
    const answer = await transport({ host: 'api.telnyx.com', method: 'POST', path: `/v2${path}`,
      headers: { authorization: `Bearer ${line.apiKey}`, 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ ...payload, command_id: id })), timeoutMs: 10_000,
    }).catch(() => ({ kind: 'uncertain' as const }));
    if (answer.kind === 'not_written' || (answer.kind === 'answered' && answer.answer.status === 429)) {
      await options.store.notWritten(line, id);
      return { ...unavailable('Telnyx did not accept this call command. Try again shortly.'), retryable: true };
    }
    if (answer.kind !== 'answered' || answer.answer.status >= 500 || answer.answer.status === 408) return uncertain();
    if (answer.answer.status < 200 || answer.answer.status >= 300) {
      await options.store.settled(line, id, 'refused', null);
      const refusal = unavailable(`Telnyx refused this call command (HTTP ${answer.answer.status}). Check the application and account permissions.`);
      if (answer.answer.status === 401 || answer.answer.status === 403) {
        if (reporter === 'phone-tool') return { ...refusal, credentialsRefused: true };
        await options.credentialsRefused?.(line, id).catch((error: unknown) => options.onError?.(error));
      }
      return refusal;
    }
    let ref: string | null = null;
    if (expectsRef) {
      try {
        const value = (JSON.parse(answer.answer.body) as { data?: { call_control_id?: unknown } }).data?.call_control_id;
        if (typeof value !== 'string' || !OBJECT_ID.test(value)) return uncertain();
        ref = voiceRef(value);
      } catch { return uncertain(); }
    }
    await options.store.settled(line, id, 'sent', ref);
    return { ok: true, ref: ref ?? '' };
  }
  function act(line: VoiceLine, ref: string, action: string, data: Record<string, unknown>, operation: string): Promise<CommandAnswer> {
    const id = nativeId(ref);
    return id ? command(line, `/calls/${encodeURIComponent(id)}/actions/${action}`, data, operation) : Promise.resolve(unavailable('This call has no Telnyx reference.'));
  }
  async function dial(line: VoiceLine, call: Request, reporter: RefusalReporter = 'signed-callback'): Promise<CallAnswer> {
    if (!call.callId || !isUuid(call.callId) || line.organization !== call.account || line.number !== (call.via ?? call.from)) return unavailable('This call does not belong to the connected Telnyx number.');
    if (call.emergency || /^(?:911|112|999)$/.test(call.to)) return unavailable('Emergency calls require an emergency-enabled carrier softphone.');
    if (call.channel === 'whatsapp' || call.ringUser || !E164.test(call.to) || !E164.test(call.from)) return unavailable('This Telnyx application serves phone destinations and configured voice rooms. A browser call requires a supported carrier softphone.');
    if (!options.sipDomain) return unavailable('Configure the voice-room SIP domain before placing a server call with this Telnyx application.');
    if (call.room && !roomAddress(call.room.address)) return unavailable('The call’s voice room is outside this install’s configured SIP domain.');
    if (!call.room && call.notice) return unavailable('A Telnyx call with a notice needs a voice room to play it before connecting the person.');
    const state: CallState = { application: line.applicationId, number: line.number, callId: call.callId, callerId: call.from,
      target: call.to, stage: call.room ? 'room' : 'direct', ringSeconds: call.room?.ringSeconds ?? 30, record: call.record,
      machine: call.detectMachineLater ? 'greeting' : call.detectMachine ? 'answer' : 'off' };
    const data = { connection_id: line.applicationId, from: call.room ? line.number : call.from, to: call.room?.address ?? call.to,
      webhook_url: webhook, webhook_url_method: 'POST', client_state: pack(state), retry_on_timeout: false,
      ...(call.callerName ? { from_display_name: call.callerName } : {}),
      ...(call.room ? { timeout_secs: 15, ...roomAuth(call.room.address) }
        : { ...(call.record ? { record: 'record-from-answer', record_channels: 'dual' } : {}),
          ...(call.detectMachine || call.detectMachineLater ? { answering_machine_detection: call.detectMachineLater ? 'greeting_end' : 'detect' } : {}) }),
    };
    const operation = call.room ? `open-room:${call.room.address}:${call.to}` : `dial:${call.callId}`;
    return command(line, '/calls', data, operation, { expectsRef: true, reporter });
  }
  function receiptId(line: VoiceLine, operation: string) {
    return idOf([line.subAccountId, line.applicationId, operation]);
  }
  async function stopGuestRecording(line: VoiceLine, ref: string, personAnswered = false) {
    const operation = `${ref}:stop-recording`;
    const first = personAnswered ? await options.store.commandReceipt(line, receiptId(line, operation)) : null;
    return act(line, ref, 'record_stop', {}, first && first.outcome !== 'sent' ? `${operation}:answered` : operation);
  }
  async function stopRecording(line: VoiceLine, ref: string): Promise<ControlAnswer> {
    const room = await options.store.requestRoomRecordingStop(line, ref);
    if (!room) {
      const incoming = await options.store.requestInboundRecordingStop(line, ref);
      if (incoming && !incoming.voicemail) {
        const started = await options.store.commandReceipt(line, receiptId(line, `record:${incoming.call_id}`));
        if (!started || started.outcome === 'refused') return { ok: true };
        if (started.outcome === 'pending') return unavailable('The carrier is still confirming the recording start. Your stop was requested. Try again to confirm it.');
      }
      return stopGuestRecording(line, ref);
    }
    const dial = await options.store.commandReceipt(line, receiptId(line, `person-after-room:${room.call_id}`));
    if (dial?.guest_recording_armed === false) return { ok: true };
    const guest = room.person_ref ?? dial?.provider_ref;
    if (guest) return stopGuestRecording(line, guest, room.person_ref !== null);
    if (dial?.outcome === 'refused' || (!room.armed && !dial)) return { ok: true };
    return unavailable('The guest dial is still being confirmed. The recording stop was requested. Try again to confirm it.');
  }
  async function transcribeRecording(line: VoiceLine, callId: string): Promise<boolean> {
    const call = await options.store.callState(line, callId);
    return Boolean(call?.nativeTranscript && !call.aiAgentId && call.callType !== 'ai' && call.transcription?.state === 'pending' &&
      call.recording?.state !== 'not-consented' && call.recording?.state !== 'expired');
  }
  async function startRoutedRecording(line: VoiceLine, ref: string, legId: string, callId: string): Promise<CommandAnswer> {
    const id = nativeId(ref);
    if (!id) return unavailable('This call has no Telnyx reference.');
    const operation = `record:${callId}`;
    const allowed = () => options.store.legAllowsRecording(line, ref, legId, callId);
    const transcribe = await transcribeRecording(line, callId);
    const result = await command(line, `/calls/${encodeURIComponent(id)}/actions/record_start`,
      { format: 'mp3', channels: 'dual', ...(transcribe ? { transcription: true } : {}) }, operation, { mayStartRecording: allowed });
    if (result.ok && !await allowed()) {
      const started = await options.store.commandReceipt(line, receiptId(line, operation));
      if (started?.outcome === 'sent') return stopGuestRecording(line, ref);
    }
    return result;
  }
  async function afterRoom(line: VoiceLine, state: CallState, roomRef: string): Promise<CommandAnswer> {
    const room = nativeId(roomRef);
    if (!room || state.stage !== 'room' || !E164.test(state.target)) return Promise.resolve(unavailable('The voice room cannot bridge this call.'));
    const record = state.record && await options.store.armGuestRecording(line, roomRef);
    const result = await command(line, '/calls', {
      connection_id: line.applicationId, from: state.callerId, to: state.target,
      link_to: room, bridge_intent: true, bridge_on_answer: true, prevent_double_bridge: true,
      ...(state.machine === 'greeting' ? { answering_machine_detection: 'greeting_end' } : {}), timeout_secs: Math.max(5, Math.min(state.ringSeconds, 120)),
      webhook_url: webhook, webhook_url_method: 'POST', retry_on_timeout: false, client_state: pack({ ...state, record, stage: 'person', parent: roomRef }),
      ...(record ? { record: 'record-from-answer', record_channels: 'dual' } : {}),
    }, `person-after-room:${state.callId}`, { expectsRef: true, guestRecording: record });
    if (record && result.ok && await options.store.roomRecordingStopRequested(line, roomRef)) {
      await stopGuestRecording(line, result.ref);
    }
    return result;
  }

  function wrap(fallback: Carrier, redirect?: (line: VoiceLine, ref: string, instructions: string, eventId: string) => Promise<ControlAnswer>): Carrier {
    return new Proxy(fallback, {
      get(target, prop, receiver): unknown {
        if (prop === 'call') return async (request: Request) => {
          const byCall = request.callId ? await options.store.byCall(request.callId) : { own: false, line: null };
          if (byCall.line) return dial(byCall.line, request);
          const number = await options.store.byNumber(request.via ?? request.from);
          const held = request.ownNumber;
          if (!byCall.own && held && number.line && number.line.accountId === held.accountId &&
              number.line.subAccountId === held.subAccountId && number.line.numberId === held.numberId) {
            if (!request.room) return unavailable('An outbound Telnyx AI call needs a voice worker that can signal a room-first call. Enable room-first calling and use a compatible voice engine.');
            return dial(number.line, request, 'phone-tool');
          }
          if (held || byCall.own || number.own) return unavailable('The Telnyx number has no active voice application for this call.');
          return target.call(request);
        };
        if (prop === 'control') return async (ref: string, change: Parameters<Carrier['control']>[1]): Promise<ControlAnswer> => {
          if (!ref.startsWith('telnyx:')) return target.control(ref, change);
          const line = await options.store.byRef(ref);
          if (!line) return unavailable('The Telnyx voice application for this call is disconnected.');
          if (change.kind === 'stop-recording') return stopRecording(line, ref);
          const op = change.kind === 'hangup' ? `${ref}:hangup` : `${ref}:${crypto.randomUUID()}`;
          if (change.kind === 'hangup') return act(line, ref, 'hangup', {}, op);
          if (change.kind === 'redirect' && change.eventId && redirect) return redirect(line, ref, change.instructions, change.eventId);
          if (change.kind === 'digits' && /^[0-9*#A-DwW]{1,128}$/.test(change.digits)) return act(line, ref, 'send_dtmf', { digits: change.digits }, op);
          return unavailable('This live control is unavailable on the connected Telnyx application.');
        };
        if (prop === 'drop') return async (request: Parameters<Carrier['drop']>[0]) => {
          if ((await options.store.byNumber(request.from)).own) return unavailable('Voicemail drops are unavailable on this Telnyx application.');
          return target.drop(request);
        };
        return Reflect.get(target, prop, receiver);
      },
    });
  }
  function roomAuth(address: string) {
    const login = roomAddress(address) ? (options.sipLogin?.(address) ?? null) : null;
    return login ? { sip_auth_username: login.username, sip_auth_password: login.password } : {};
  }
  return { wrap, dial, act, afterRoom, startRoutedRecording, transcribeRecording, stopGuestRecording, pack, unpack, roomAddress, roomAuth };
}
