// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, createHmac } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ProviderConnection } from '@mados/db';
import { refusedForNow } from '@mados/shared';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { NotAccountFile, TwilioError, type TwilioClient } from './client.ts';
import { verifiedPost, type FrontRoute } from './front.ts';
import { NotWritten } from './http.ts';
import { RecordingParams, TranscriptionParams, VoiceParams } from './params.ts';
import { RECORDING_PATH, TRANSCRIPTION_PATH, VOICE_PATH, VOICE_STATUS_PATH } from './paths.ts';
import type { CallRow, Store } from './store.ts';

const PROVIDER = 'twilio';
const PHONE_RECEIVE = '/phone/events/receive';
const RECORDING_BYTES = 40 * 1024 * 1024;
const LIVE_TRANSCRIPT = 'transcript';

export interface VoiceOptions {
  client: TwilioClient;
  store: Store;
  hookBase: string;
  findConnection: (provider: string, ref: string) => Promise<ProviderConnection | null>;
  deliver: (path: string, body: string) => Promise<Response>;
  onError?: (error: unknown) => void;
  sipLogin?: (address: string) => { username: string; password: string } | null;
  holdMusic?: string;
}

export function identityOf(leg: string): string | null {
  const m = /^user:([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})$/i.exec(leg);
  return m ? `user_${m.slice(1).join('').toLowerCase()}` : null;
}

export function legOf(party: string): string | null {
  const m = /^(?:client:)?user_([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/.exec(party);
  return m ? `user:${m.slice(1).join('-')}` : null;
}

const attr = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const xml = (body: string) => new Response(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`, { status: 200, headers: { 'content-type': 'text/xml' } });
const inner = (twiml: string | null) => (twiml ?? '').replace(/^\s*(?:<\?xml[^>]*>)?\s*<Response>/, '').replace(/<\/Response>\s*$/, '');

const OUR_CALL = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const namedIn = (query: URLSearchParams): { callId?: string } => {
  const id = query.get('call');
  return id !== null && OUR_CALL.test(id) ? { callId: id } : {};
};
const carrying = (named: { callId?: string }): Record<string, string> => (named.callId === undefined ? {} : { call: named.callId });

type NotDone = { ok: false; reason: string; unknown?: true; moved?: true };

const CONFERENCE_REGIONS = /^(?:us1|us2|ie1|de1|sg1|br1|au1|jp1)$/;

const COUNTRY_OFF = new Set(['21215', '13227']);
const NOT_A_NUMBER = new Set(['13223', '13224', '21211', '21217']);

const dialable = (number: string): boolean => parsePhoneNumberFromString(number)?.isValid() === true;

function countryName(number: string): string | null {
  const iso = parsePhoneNumberFromString(number)?.country;
  if (iso === undefined) return null;
  return new Intl.DisplayNames(['en'], { type: 'region' }).of(iso) ?? iso;
}

const notDialable = (number: string) => `${number} is not a phone number the carrier can dial. Check it, with its country code (such as +44 for the UK).`;

export function dialRefusal(code: string | null | undefined, number: string): string | null {
  if (code === null || code === undefined) return null;
  if (COUNTRY_OFF.has(code)) {
    const country = countryName(number);
    return `Calls to ${country ?? 'that country'} are not switched on for this Sub-account, so ${number} was not called. An agency admin can switch them on in the phone settings.`;
  }
  if (NOT_A_NUMBER.has(code)) return notDialable(number);
  return null;
}

const LEG_WAIT_MS = 8_000;

const STATUS_EVENTS: Readonly<Record<string, string>> = { completed: 'completed', busy: 'busy', 'no-answer': 'no-answer', failed: 'failed', canceled: 'failed' };

const ROOM_ANSWER_SECONDS = 30;
const PERSON_EVENTS: Readonly<Record<string, string>> = { ...STATUS_EVENTS, canceled: 'no-answer' };
const ROOM_NOT_TAKEN = 'The voice room did not take the call, so nobody was called.';

export function voicePart(options: VoiceOptions) {
  const { client, store } = options;
  const base = options.hookBase.replace(/\/+$/, '');
  const hold = options.holdMusic ?? 'https://com.twilio.music.classical.s3.amazonaws.com/BusyStrings.mp3';
  const url = (path: string, query: Record<string, string>) => {
    const search = new URLSearchParams(query).toString();
    return search === '' ? `${base}${path}` : `${base}${path}?${search}`;
  };
  const conferenceOf = (callSid: string) => `call-${callSid}`;
  const fail = (error: unknown) => options.onError?.(error);
  const reasonOf = (error: unknown) => (error instanceof TwilioError ? `The carrier refused: ${error.message}` : 'The carrier could not be reached.');
  const notDone = (error: unknown, number?: string): NotDone =>
    (error instanceof TwilioError && error.status < 500) || error instanceof NotWritten
      ? { ok: false, reason: (error instanceof TwilioError && number !== undefined ? dialRefusal(error.code, number) : null) ?? reasonOf(error) }
      : { ok: false, reason: 'The carrier did not answer.', unknown: true };

  const liveStart = (callSid: string, inbound: 'contact' | 'business', named: Record<string, string>) =>
    `<Start><Transcription name="${LIVE_TRANSCRIPT}" track="both_tracks" transcriptionEngine="deepgram" speechModel="nova-3" languageCode="multi" statusCallbackUrl="${attr(url(TRANSCRIPTION_PATH, { ref: callSid, inbound, ...named }))}"/></Start>`;

  function realTwiml(twiml: string | null, callSid: string): string {
    let out = inner(twiml);
    out = out.replace('<Start><Transcription/></Start>', liveStart(callSid, 'contact', {}));
    const records = out.includes('<Say>This call is recorded.</Say>') || out.includes('<Dial record="dual">');
    out = out.replace('<Dial record="dual">', '<Dial>');
    const recording = records ? ` record="record-from-answer-dual" recordingStatusCallback="${attr(url(RECORDING_PATH, { ref: callSid }))}" recordingStatusCallbackEvent="in-progress completed"` : '';
    out = out.replace(/<Play>hold-music<\/Play>/g, '');
    out = out.replace(/<Client>(user:[^<]+)<\/Client>/g, (_whole, leg: string) => {
      const identity = identityOf(leg);
      return identity === null ? '' : `<Client>${identity}</Client>`;
    });
    out = out.replace(/<Dial( timeout="\d+")?>([\s\S]*?)<\/Dial>/g, (_w, timeout: string | undefined, legs: string) => {
      const dialled = [...legs.matchAll(/<(Number|Client)>([^<]+)<\/\1>/g)].map((m) => (m[1] === 'Client' ? (legOf(m[2] ?? '') ?? '') : (m[2] ?? '')));
      const leg = dialled.length === 1 && dialled[0] !== '' ? { leg: dialled[0] ?? '' } : {};
      return `<Dial${timeout ?? ''} action="${attr(url(VOICE_PATH, { step: 'dial', ref: callSid, ...leg }))}"${recording}>${legs}</Dial>`;
    });
    out = out.replace(/<Number>([^<]+)<\/Number>/g, (_w, to: string) => `<Number statusCallback="${attr(url(VOICE_STATUS_PATH, { leg: 'added', ref: callSid, to }))}" statusCallbackMethod="POST" statusCallbackEvent="completed">${to}</Number>`);
    const sipEnds = ` statusCallback="${attr(url(VOICE_STATUS_PATH, { leg: 'sip', ref: callSid }))}" statusCallbackMethod="POST" statusCallbackEvent="completed"`;
    out = out.replace(/<Sip>([^<]*)<\/Sip>/g, (_w, address: string) => {
      const sip = options.sipLogin?.(address) ?? null;
      return `<Sip${sip ? ` username="${attr(sip.username)}" password="${attr(sip.password)}"` : ''}${sipEnds}>${address}</Sip>`;
    });
    out = out.replace(/<Gather numDigits="1">([\s\S]*?)<\/Gather>/g, (_w, say: string) => `<Gather numDigits="1" input="dtmf" timeout="6" action="${attr(url(VOICE_PATH, { step: 'gather', ref: callSid }))}">${say}</Gather><Redirect method="POST">${attr(url(VOICE_PATH, { step: 'gather', ref: callSid, empty: '1' }))}</Redirect>`);
    out = out.replace(
      /<Record\/>/g,
      `<Record playBeep="true" maxLength="300" action="${attr(url(VOICE_PATH, { step: 'recorded', ref: callSid }))}" recordingStatusCallback="${attr(url(RECORDING_PATH, { ref: callSid, voicemail: '1' }))}" recordingStatusCallbackEvent="completed"/>`,
    );
    return out;
  }

  const joinTwiml = (callSid: string, label: string, endsIt: boolean, records = false) => {
    const recording = records ? ` record="record-from-start" recordingStatusCallback="${attr(url(RECORDING_PATH, { ref: callSid }))}" recordingStatusCallbackEvent="in-progress completed"` : '';
    return `<Dial><Conference participantLabel="${attr(label)}" startConferenceOnEnter="true" endConferenceOnExit="${endsIt ? 'true' : 'false'}" beep="false"${recording}>${conferenceOf(callSid)}</Conference></Dial>`;
  };

  const regions = new Map<string, string>();
  async function regionOf(accountSid: string, conference: string | null): Promise<{ conferenceRegion?: string }> {
    if (conference === null) return {};
    let region = regions.get(conference);
    if (region === undefined) {
      const page = (await client.call({ method: 'GET', path: `/2010-04-01/Accounts/${accountSid}/Conferences.json`, query: { FriendlyName: conference } }).catch(() => null)) as { conferences?: { region?: unknown }[] } | null;
      const found = page?.conferences?.[0]?.region;
      if (typeof found !== 'string' || !CONFERENCE_REGIONS.test(found)) return {};
      region = found;
      if (regions.size >= 5_000) regions.delete(regions.keys().next().value ?? '');
      regions.set(conference, region);
    }
    return { conferenceRegion: region };
  }

  async function report(account: ProviderConnection, accountSid: string, eventKey: string, data: Record<string, unknown>): Promise<{ ok: boolean; status: number; twiml: string | null }> {
    const secret = account.secrets[0];
    if (secret === undefined) return { ok: false, status: 403, twiml: null };
    const payload = JSON.stringify({ id: `twilio:${eventKey}`, type: 'call', data });
    const signature = createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
    const answer = await options.deliver(PHONE_RECEIVE, JSON.stringify({ provider: PROVIDER, connection: accountSid, payload, signature }));
    if (!answer.ok) {
      const refusal = (await answer.json().catch(() => null)) as { error?: { code?: unknown; message?: unknown } } | null;
      const text = (value: unknown) => (typeof value === 'string' ? value : '');
      fail(new Error(`twilio: phone.events.receive refused a call's ${text(data['event'])} report (${answer.status} ${text(refusal?.error?.code)}): ${text(refusal?.error?.message).slice(0, 300)}`));
      return { ok: false, status: refusedForNow(answer.status, refusal?.error?.code) ? 503 : 403, twiml: null };
    }
    const body = (await answer.json().catch(() => null)) as { data?: { instructions?: unknown; controls?: unknown } } | null;
    for (const ask of Array.isArray(body?.data?.controls) ? body.data.controls : []) {
      const parsed = askedControl(ask);
      if (parsed === null) continue;
      const done = await carrier.control(parsed.ref, parsed.change).catch((error: unknown) => ({ ok: false as const, reason: String(error) }));
      if (!done.ok) fail(new Error(`twilio: a change the phone module asked of call ${parsed.ref} was not made: ${done.reason}`));
    }
    return { ok: true, status: 200, twiml: typeof body?.data?.instructions === 'string' ? body.data.instructions : null };
  }

  function askedControl(ask: unknown): { ref: string; change: Control } | null {
    if (typeof ask !== 'object' || ask === null) return null;
    const { ref, change } = ask as { ref?: unknown; change?: { kind?: unknown; ref?: unknown; notice?: unknown } };
    if (typeof ref !== 'string' || typeof change !== 'object' || change === null) return null;
    if (change.kind === 'hangup') return { ref, change: { kind: 'hangup' } };
    if (change.kind === 'bridge' && typeof change.ref === 'string') return { ref, change: { kind: 'bridge', ref: change.ref, notice: change.notice === true } };
    return null;
  }

  const keyOf = (params: Readonly<Record<string, string>>, step: string) => `${params['CallSid'] ?? ''}:${step}:${createHash('sha256').update(JSON.stringify(Object.entries(params).sort())).digest('hex').slice(0, 24)}`;
  const party = (value: string | undefined) => {
    if (value === undefined) return '';
    const leg = legOf(value);
    if (leg !== null) return leg;
    const sip = /^sip:([^@;]+)@/.exec(value);
    return sip?.[1] ?? value;
  };
  const refusedResponse = (status: number) => new Response(null, { status: status >= 500 ? 503 : 403 });

  async function known(params: Readonly<Record<string, string>>, named: { callId?: string }): Promise<CallRow | null> {
    const callSid = params['CallSid'] ?? '';
    const row = await store.call(callSid);
    if (row !== null || named.callId === undefined || params['ParentCallSid'] !== undefined) return row;
    await store.keepCall({ callSid, accountSid: params['AccountSid'] ?? '', kind: legOf(params['To'] ?? '') === null ? 'call' : 'user', number: party(params['From']) });
    return store.call(callSid);
  }

  async function conference(row: CallRow): Promise<void> {
    if (row.conference) return;
    const recordings = (await client.call({ method: 'GET', path: `/2010-04-01/Accounts/${row.accountSid}/Calls/${row.callSid}/Recordings.json` })) as { recordings?: { status?: unknown }[] } | null;
    const records = (recordings?.recordings ?? []).some((r) => r.status === 'in-progress');
    await store.inConference(row.callSid, records);
    const page = (await client.call({ method: 'GET', path: `/2010-04-01/Accounts/${row.accountSid}/Calls.json`, query: { ParentCallSid: row.callSid, Status: 'in-progress' } })) as { calls?: { sid?: unknown; to?: unknown }[] } | null;
    for (const leg of page?.calls ?? []) {
      if (typeof leg.sid !== 'string') continue;
      const to = typeof leg.to === 'string' ? party(leg.to) : 'contact';
      await client.call({ method: 'POST', path: `/2010-04-01/Accounts/${row.accountSid}/Calls/${leg.sid}.json`, form: { Twiml: `<Response>${joinTwiml(row.callSid, to, !to.startsWith('user:'), records)}</Response>` } });
    }
  }

  async function whyNotDialled(accountSid: string, number: string, code: string | undefined): Promise<string | null> {
    const said = dialRefusal(code, number);
    if (said !== null) return said;
    const iso = parsePhoneNumberFromString(number)?.country;
    const token = iso === undefined ? undefined : (await options.findConnection(PROVIDER, accountSid))?.secrets[0];
    if (iso === undefined || token === undefined) return null;
    const country = (await client
      .call({ host: 'voice', method: 'GET', path: `/v1/DialingPermissions/Countries/${iso}`, auth: { username: accountSid, password: token } })
      .catch(() => null)) as { low_risk_numbers_enabled?: unknown } | null;
    return country?.low_risk_numbers_enabled === false ? dialRefusal('13227', number) : null;
  }

  async function joined(row: CallRow, wanted: (label: string) => boolean): Promise<{ conference: string; callSid: string | null } | null> {
    const until = performance.now() + LEG_WAIT_MS;
    let pause = 250;
    let seen: { conference: string; callSid: string | null } | null = null;
    for (;;) {
      const sid = await conferenceSid(row);
      if (sid !== null) {
        const page = (await client.call({ method: 'GET', path: `/2010-04-01/Accounts/${row.accountSid}/Conferences/${sid}/Participants.json` })) as { participants?: { call_sid?: unknown; label?: unknown }[] } | null;
        const who = (page?.participants ?? []).find((p) => typeof p.call_sid === 'string' && typeof p.label === 'string' && wanted(p.label));
        seen = { conference: sid, callSid: typeof who?.call_sid === 'string' ? who.call_sid : null };
        if (seen.callSid !== null) return seen;
      }
      if (performance.now() + pause > until) return seen;
      await sleep(pause);
      pause = Math.min(pause * 2, 1_000);
    }
  }

  async function conferenceSid(row: CallRow): Promise<string | null> {
    const page = (await client.call({ method: 'GET', path: `/2010-04-01/Accounts/${row.accountSid}/Conferences.json`, query: { FriendlyName: conferenceOf(row.callSid), Status: 'in-progress' } })) as { conferences?: { sid?: unknown }[] } | null;
    const sid = page?.conferences?.[0]?.sid;
    return typeof sid === 'string' ? sid : null;
  }

  function route(path: string, handle: (params: Record<string, string>, account: ProviderConnection, query: URLSearchParams) => Promise<Response>, schema = VoiceParams): FrontRoute {
    return {
      path,
      method: 'POST',
      async fetch(request) {
        try {
          const query = new URL(request.url).searchParams;
          const verified = await verifiedPost(options, request, path, schema);
          if (verified === null) return new Response(null, { status: 403 });
          return await handle(verified.params, verified.account, query);
        } catch (error) {
          fail(error);
          return new Response(null, { status: 503 });
        }
      },
    };
  }

  const routes: FrontRoute[] = [
    route(VOICE_PATH, async (params, account, query) => {
      const callSid = params['CallSid'] ?? '';
      const accountSid = params['AccountSid'] ?? '';
      const step = query.get('step') ?? 'ring';
      const ref = query.get('ref') ?? callSid;
      const named = namedIn(query);
      switch (step) {
        case 'ring': {
          await store.keepCall({ callSid, accountSid, kind: 'inbound', number: party(params['To']) });
          const whatsapp = (params['To'] ?? '').startsWith('sip:');
          const r = await report(account, accountSid, keyOf(params, step), { carrierCallId: callSid, event: 'ringing', from: party(params['From']), to: party(params['To']), channel: whatsapp ? 'whatsapp' : 'call' });
          return r.ok ? xml(realTwiml(r.twiml, callSid)) : refusedResponse(r.status);
        }
        case 'user': {
          const to = query.get('to') ?? '';
          const from = query.get('from') ?? '';
          const row = await known(params, named);
          const records = query.get('record') === '1' && row?.unrecorded !== true;
          const carried = carrying(named);
          const recording = records ? ` record="record-from-answer-dual" recordingStatusCallback="${attr(url(RECORDING_PATH, { ref: callSid, ...carried }))}" recordingStatusCallbackEvent="in-progress completed"` : '';
          const answered = attr(url(VOICE_PATH, { step: 'answer', ref: callSid, leg: to, ...carried }));
          const ends = attr(url(VOICE_STATUS_PATH, { leg: 'person', ref: callSid, ...carried }));
          const live = query.get('transcribe') === '1' && row?.unrecorded !== true ? liveStart(callSid, 'business', carried) : '';
          return xml(`${live}<Dial callerId="${attr(from)}" timeout="30" action="${attr(url(VOICE_PATH, { step: 'dial', ref: callSid, leg: to, ...carried }))}"${recording}><Number url="${answered}" statusCallback="${ends}" statusCallbackMethod="POST" statusCallbackEvent="completed">${attr(to)}</Number></Dial>`);
        }
        case 'room': {
          const to = query.get('to') ?? '';
          const from = query.get('from') ?? '';
          const ring = /^\d{1,3}$/.test(query.get('ring') ?? '') ? (query.get('ring') ?? '') : '30';
          const row = await known(params, named);
          const records = query.get('record') === '1' && row?.unrecorded !== true;
          const carried = carrying(named);
          const recording = records ? ` record="record-from-answer-dual" recordingStatusCallback="${attr(url(RECORDING_PATH, { ref: callSid, ...carried }))}" recordingStatusCallbackEvent="in-progress completed"` : '';
          const status = attr(url(VOICE_STATUS_PATH, { leg: 'person', ref: callSid, ...carried }));
          const action = attr(url(VOICE_PATH, { step: 'dial', ref: callSid, leg: to, room: '1', ...carried }));
          const amd = attr(url(VOICE_STATUS_PATH, { amd: '1', ref: callSid, ...carried }));
          return xml(`<Dial callerId="${attr(from)}" timeout="${ring}" action="${action}"${recording}><Number statusCallback="${status}" statusCallbackMethod="POST" statusCallbackEvent="initiated ringing answered completed" machineDetection="DetectMessageEnd" amdStatusCallback="${amd}" amdStatusCallbackMethod="POST">${attr(to)}</Number></Dial>`);
        }
        case 'answer': {
          const leg = query.get('leg');
          const by = params['AnsweredBy'];
          const answeredBy = by === undefined || by === 'unknown' ? undefined : by === 'human' ? 'human' : 'machine';
          if (leg === null) await known(params, named);
          const r = await report(account, accountSid, keyOf(params, step), { carrierCallId: ref, event: 'answered', leg: leg ?? party(params['To']), ...(answeredBy ? { answeredBy } : {}), ...named });
          if (!r.ok) return refusedResponse(r.status);
          const row = leg === null ? await known(params, named) : await store.call(callSid);
          let out = realTwiml(r.twiml, ref);
          if (row?.joins) out += `<Dial><Conference participantLabel="contact" endConferenceOnExit="true" beep="false">${attr(row.joins)}</Conference></Dial>`;
          else if (row?.kind === 'user' && out === '') {
            await store.inConference(callSid);
            out = joinTwiml(callSid, legOf(params['To'] ?? '') ?? 'user', false, row.records);
          }
          return xml(out);
        }
        case 'dial': {
          const row = await store.call(ref);
          if (row?.conference) return xml(joinTwiml(ref, row.kind === 'inbound' ? 'contact' : (legOf(params['To'] ?? '') ?? 'user'), row.kind === 'inbound', row.records));
          const status = params['DialCallStatus'] ?? 'completed';
          const person = { dial: true, ...(params['DialCallSid'] !== undefined ? { legRef: params['DialCallSid'] } : {}) };
          if (status === 'completed' || status === 'answered') {
            const r = await report(account, accountSid, keyOf(params, step), { carrierCallId: ref, event: 'completed', durationSeconds: Number(params['DialCallDuration'] ?? '0'), ...person, ...named });
            return r.ok ? xml('<Hangup/>') : refusedResponse(r.status);
          }
          const event = status === 'busy' ? 'busy' : status === 'failed' ? 'failed' : 'no-answer';
          const leg = query.get('leg');
          const reason = event === 'failed' && leg !== null && !leg.startsWith('user:') ? await whyNotDialled(accountSid, leg, params['ErrorCode']) : null;
          const r = await report(account, accountSid, keyOf(params, step), { carrierCallId: ref, event, ...(leg === null ? {} : { leg }), ...(reason === null ? {} : { reason }), ...person, ...named });
          return r.ok ? xml(realTwiml(r.twiml, ref) || '<Hangup/>') : refusedResponse(r.status);
        }
        case 'gather': {
          const r = await report(account, accountSid, keyOf(params, step), { carrierCallId: ref, event: 'digits', digits: query.get('empty') === '1' ? '' : (params['Digits'] ?? '') });
          return r.ok ? xml(realTwiml(r.twiml, ref) || '<Hangup/>') : refusedResponse(r.status);
        }
        case 'recorded':
          return xml('<Hangup/>');
        default:
          return new Response(null, { status: 403 });
      }
    }),
    route(VOICE_STATUS_PATH, async (params, account, query) => {
      const callSid = params['CallSid'] ?? '';
      const accountSid = params['AccountSid'] ?? '';
      const named = namedIn(query);
      if (query.get('leg') === 'sip') {
        const ended = params['CallStatus'] ?? '';
        if (STATUS_EVENTS[ended] === undefined) return new Response(null, { status: 204 });
        const r = await report(account, accountSid, keyOf(params, 'sip'), {
          carrierCallId: query.get('ref') ?? '',
          event: 'leg-ended',
          leg: 'sip',
          legRef: callSid,
          durationSeconds: ended === 'completed' ? Number(params['CallDuration'] ?? '0') : 0,
        });
        return r.ok ? new Response(null, { status: 204 }) : refusedResponse(r.status);
      }
      if (query.get('leg') === 'added') {
        const ended = params['CallStatus'] ?? '';
        if (STATUS_EVENTS[ended] === undefined) return new Response(null, { status: 204 });
        const joined = query.get('ref') ?? '';
        const r = await report(account, accountSid, keyOf(params, 'added'), {
          carrierCallId: joined,
          event: 'leg-ended',
          leg: query.get('to') ?? party(params['To']),
          legRef: callSid,
          durationSeconds: ended === 'completed' ? Number(params['CallDuration'] ?? '0') : 0,
          ...(ended === 'completed' && joined !== '' ? await regionOf(accountSid, conferenceOf(joined)) : {}),
        });
        return r.ok ? new Response(null, { status: 204 }) : refusedResponse(r.status);
      }
      const row = query.get('amd') === '1' && query.get('ref') !== null ? null : await known(params, named);
      const status = params['CallStatus'] ?? '';
      if (query.get('amd') === '1') {
        if (!(params['AnsweredBy'] ?? '').startsWith('machine_end')) return new Response(null, { status: 204 });
        const r = await report(account, accountSid, keyOf(params, 'amd'), { carrierCallId: query.get('ref') ?? callSid, event: 'machine', ...named });
        return r.ok ? new Response(null, { status: 204 }) : refusedResponse(r.status);
      }
      if (query.get('leg') === 'person') {
        const parent = query.get('ref') ?? params['ParentCallSid'] ?? '';
        const event = status === 'in-progress' ? 'answered' : PERSON_EVENTS[status];
        if (event === undefined) return new Response(null, { status: 204 });
        const r = await report(account, accountSid, keyOf(params, 'person'), {
          carrierCallId: parent,
          event,
          leg: party(params['To']),
          legRef: callSid,
          ...(event === 'completed' ? { durationSeconds: Number(params['CallDuration'] ?? '0') } : {}),
          ...(event === 'failed' && params['ErrorMessage'] ? { reason: params['ErrorMessage'] } : {}),
          ...named,
        });
        if (!r.ok && event === 'answered') {
          const done = await carrier.control(parent, { kind: 'hangup' }).catch((error: unknown) => ({ ok: false as const, reason: String(error) }));
          fail(new Error(`twilio: the person's answer on call ${parent} was refused, so the call was ${done.ok ? 'hung up' : `not hung up (${done.reason})`}`));
        }
        return r.ok ? new Response(null, { status: 204 }) : refusedResponse(r.status);
      }
      if (query.get('leg') === 'room') {
        const event = STATUS_EVENTS[status];
        if (event === undefined || params['ParentCallSid'] !== undefined) return new Response(null, { status: 204 });
        const length = { durationSeconds: Number(params['CallDuration'] ?? '0') };
        const ended = event === 'completed' ? { event: 'completed', leg: 'room', ...length } : { event: 'failed', leg: 'room', reason: ROOM_NOT_TAKEN, ...length };
        const r = await report(account, accountSid, keyOf(params, 'room'), { carrierCallId: callSid, ...ended, ...named, ...(row?.conference === true ? await regionOf(accountSid, conferenceOf(callSid)) : {}) });
        return r.ok ? new Response(null, { status: 204 }) : refusedResponse(r.status);
      }
      if (row?.kind === 'drop') {
        if (status !== 'completed' && STATUS_EVENTS[status] === undefined) return new Response(null, { status: 204 });
        const left = status === 'completed' && (params['AnsweredBy'] ?? '').startsWith('machine_end');
        const reason = left ? undefined : status === 'completed' ? 'A person answered, so no voicemail was left.' : `The call ended ${status.replace('-', ' ')}.`;
        const r = await report(account, accountSid, keyOf(params, 'drop'), { carrierCallId: callSid, event: left ? 'drop-delivered' : 'drop-failed', durationSeconds: Number(params['CallDuration'] ?? '0'), ...(reason ? { reason } : {}) });
        return r.ok ? new Response(null, { status: 204 }) : refusedResponse(r.status);
      }
      const event = STATUS_EVENTS[status];
      if (event === undefined || params['ParentCallSid'] !== undefined) return new Response(null, { status: 204 });
      const conference = row?.conference === true ? conferenceOf(callSid) : (row?.joins ?? null);
      const r = await report(account, accountSid, keyOf(params, 'status'), {
        carrierCallId: callSid,
        event,
        durationSeconds: Number(params['CallDuration'] ?? '0'),
        ...(event === 'failed' && params['ErrorMessage'] ? { reason: params['ErrorMessage'] } : {}),
        ...named,
        ...(event === 'completed' ? await regionOf(accountSid, conference) : {}),
      });
      return r.ok ? new Response(null, { status: 204 }) : refusedResponse(r.status);
    }),
    route(RECORDING_PATH, async (params, account, query) => {
      const accountSid = params['AccountSid'] ?? '';
      const link = params['RecordingUrl'];
      const ref = query.get('ref') ?? params['CallSid'] ?? '';
      if (params['RecordingStatus'] === 'in-progress') {
        const row = await store.call(ref);
        const sid = params['RecordingSid'];
        const on = params['CallSid'] !== undefined ? `Calls/${params['CallSid']}` : params['ConferenceSid'] !== undefined ? `Conferences/${params['ConferenceSid']}` : null;
        if (row?.unrecorded === true && sid !== undefined && on !== null) await client.call({ method: 'POST', path: `/2010-04-01/Accounts/${accountSid}/${on}/Recordings/${sid}.json`, form: { Status: 'stopped' } });
        return new Response(null, { status: 204 });
      }
      if (params['RecordingStatus'] !== 'completed' || link === undefined) return new Response(null, { status: 204 });
      const token = account.secrets[0];
      if (token === undefined) return new Response(null, { status: 403 });
      let file: { contentType: string; content: Buffer };
      try {
        file = await client.fetchFile(`${link}.mp3`, RECORDING_BYTES, { account: accountSid, token });
      } catch (error) {
        if (error instanceof NotAccountFile) return new Response(null, { status: 403 });
        throw error;
      }
      const seconds = Number(params['RecordingDuration'] ?? '0');
      const recording = { contentType: 'audio/mpeg', contentBase64: file.content.toString('base64'), seconds };
      const voicemail = query.get('voicemail') === '1';
      const r = await report(account, accountSid, keyOf(params, 'recording'), { carrierCallId: ref, event: voicemail ? 'voicemail' : 'recording', durationSeconds: seconds, recording, ...namedIn(query) });
      return r.ok ? new Response(null, { status: 204 }) : refusedResponse(r.status);
    }, RecordingParams),
    route(TRANSCRIPTION_PATH, async (params, account, query) => {
      if (params['TranscriptionEvent'] === 'transcription-error') fail(new Error(`twilio: the live transcription of call ${query.get('ref') ?? ''} failed (${params['TranscriptionErrorCode'] ?? ''}): ${(params['TranscriptionError'] ?? '').slice(0, 300)}`));
      if (params['TranscriptionEvent'] !== 'transcription-content' || params['Final'] === 'false') return new Response(null, { status: 204 });
      let words = '';
      try {
        const data = JSON.parse(params['TranscriptionData'] ?? '') as { transcript?: unknown } | null;
        words = typeof data?.transcript === 'string' ? data.transcript.trim() : '';
      } catch {
      }
      const track = params['Track'];
      if (words === '' || (track !== 'inbound_track' && track !== 'outbound_track')) return new Response(null, { status: 204 });
      const farEnd = query.get('inbound') === 'business' ? 'business' : 'contact';
      const side = track === 'inbound_track' ? farEnd : farEnd === 'business' ? 'contact' : 'business';
      const heard = Date.parse(params['Timestamp'] ?? '');
      const r = await report(account, params['AccountSid'] ?? '', keyOf(params, 'speech'), {
        carrierCallId: query.get('ref') ?? params['CallSid'] ?? '',
        event: 'speech',
        words,
        ...(side === 'business' ? { leg: 'business' } : {}),
        ...(Number.isFinite(heard) ? { at: new Date(heard).toISOString() } : {}),
        ...namedIn(query),
      });
      return r.ok ? new Response(null, { status: 204 }) : refusedResponse(r.status);
    }, TranscriptionParams),
    {
      path: `${VOICE_PATH}/tone`,
      method: 'POST',
      fetch: () => Promise.resolve(xml('<Play digits="w9"/>')),
    },
  ];

  type Control =
    | { kind: 'leg'; leg: { to: string; kind: string } }
    | { kind: 'connect'; to: string }
    | { kind: 'leave'; to: string }
    | { kind: 'mute' | 'hold'; on: boolean }
    | { kind: 'digits'; digits: string }
    | { kind: 'stop-recording'; transcript?: boolean }
    | { kind: 'hangup' }
    | { kind: 'redirect'; instructions: string }
    | { kind: 'tone'; tone: 'warning' }
    | { kind: 'bridge'; ref: string; notice: boolean };

  const carrier = {
    async call(call: {
      from: string;
      to: string;
      callerName: string | null;
      emergency: boolean;
      emergencyAddress: unknown;
      ringUser: string | null;
      record: boolean;
      notice: boolean;
      transcribe?: boolean;
      channel?: 'call' | 'whatsapp';
      detectMachine?: boolean;
      detectMachineLater?: boolean;
      account?: string;
      via?: string;
      callId?: string;
      room?: { address: string; ringSeconds: number };
    }): Promise<{ ok: true; ref: string } | NotDone> {
      if (call.channel === 'whatsapp') return { ok: false, reason: 'WhatsApp calls are not set up with the carrier yet.' };
      const through = call.via ?? call.from;
      const held = await store.number(through);
      if (held === null || held.numberSid === null) return { ok: false, reason: `${through} is not held in our carrier account, so it cannot call.` };
      if (call.account !== undefined && held.accountSid !== call.account) return { ok: false, reason: `${call.from} is not on that carrier account, so it cannot call through it.` };
      const carried = carrying(call.callId !== undefined && OUR_CALL.test(call.callId) ? { callId: call.callId } : {});
      const status = { StatusCallback: url(VOICE_STATUS_PATH, carried), StatusCallbackMethod: 'POST' };
      try {
        let made: { sid?: unknown } | null;
        let kind: CallRow['kind'];
        const user = call.ringUser === null ? null : identityOf(`user:${call.ringUser}`);
        const target = identityOf(call.to);
        if (target === null && !call.emergency && !dialable(call.to)) return { ok: false, reason: notDialable(call.to) };
        if (call.room !== undefined) {
          if (user !== null || target !== null || call.emergency) return { ok: false, reason: "Only a Live AI agent's call to a phone number goes to its voice room first." };
          const sip = options.sipLogin?.(call.room.address) ?? null;
          kind = 'call';
          made = (await client.call({
            method: 'POST',
            path: `/2010-04-01/Accounts/${held.accountSid}/Calls.json`,
            form: {
              To: call.room.address,
              From: through,
              ...(sip ? { SipAuthUsername: sip.username, SipAuthPassword: sip.password } : {}),
              Url: url(VOICE_PATH, { step: 'room', to: call.to, from: call.from, record: call.record ? '1' : '0', ring: String(call.room.ringSeconds), ...carried }),
              StatusCallback: url(VOICE_STATUS_PATH, { leg: 'room', ...carried }),
              StatusCallbackMethod: 'POST',
              Timeout: ROOM_ANSWER_SECONDS,
            },
          })) as { sid?: unknown } | null;
        } else if (user !== null) {
          kind = 'user';
          made = (await client.call({
            method: 'POST',
            path: `/2010-04-01/Accounts/${held.accountSid}/Calls.json`,
            form: { To: `client:${user}`, From: call.from, Url: url(VOICE_PATH, { step: 'user', to: call.to, from: call.from, record: call.record ? '1' : '0', ...(call.transcribe === true ? { transcribe: '1' } : {}), ...carried }), ...status },
          })) as { sid?: unknown } | null;
        } else {
          if (call.emergency) return { ok: false, reason: '911 is called from the softphone, never placed by the server.' };
          kind = target === null ? 'call' : 'user';
          made = (await client.call({
            method: 'POST',
            path: `/2010-04-01/Accounts/${held.accountSid}/Calls.json`,
            form: {
              To: target === null ? call.to : `client:${target}`,
              From: call.from,
              Url: url(VOICE_PATH, { step: 'answer', ...carried }),
              ...status,
              ...(call.detectMachine === true && target === null ? { MachineDetection: 'Enable' } : {}),
              ...(call.detectMachineLater === true && target === null
                ? { MachineDetection: 'DetectMessageEnd', AsyncAmd: 'true', AsyncAmdStatusCallback: url(VOICE_STATUS_PATH, { amd: '1', ...carried }), AsyncAmdStatusCallbackMethod: 'POST' }
                : {}),
              ...(call.record && target === null ? { Record: true, RecordingChannels: 'dual', RecordingStatusCallback: url(RECORDING_PATH, carried), RecordingStatusCallbackEvent: 'in-progress completed' } : {}),
            },
          })) as { sid?: unknown } | null;
        }
        if (typeof made?.sid !== 'string') return { ok: false, reason: 'The carrier did not say which call it placed.', unknown: true };
        await store.keepCall({ callSid: made.sid, accountSid: held.accountSid, kind, number: call.from });
        return { ok: true, ref: made.sid };
      } catch (error) {
        return notDone(error, call.to);
      }
    },

    async drop(drop: { from: string; to: string; script: string }): Promise<{ ok: true; ref: string } | NotDone> {
      const held = await store.number(drop.from);
      if (held === null || held.numberSid === null) return { ok: false, reason: `${drop.from} is not held in our carrier account.` };
      const say = drop.script.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      try {
        const made = (await client.call({
          method: 'POST',
          path: `/2010-04-01/Accounts/${held.accountSid}/Calls.json`,
          form: { To: drop.to, From: drop.from, Twiml: `<Response><Say>${say}</Say><Hangup/></Response>`, MachineDetection: 'DetectMessageEnd', StatusCallback: `${base}${VOICE_STATUS_PATH}`, StatusCallbackMethod: 'POST' },
        })) as { sid?: unknown } | null;
        if (typeof made?.sid !== 'string') return { ok: false, reason: 'The carrier did not say which call it placed.', unknown: true };
        await store.keepCall({ callSid: made.sid, accountSid: held.accountSid, kind: 'drop', number: drop.from });
        return { ok: true, ref: made.sid };
      } catch (error) {
        return notDone(error, drop.to);
      }
    },

    async control(ref: string, change: Control): Promise<{ ok: true } | NotDone> {
      const row = await store.call(ref);
      if (row === null) return { ok: false, reason: 'The carrier does not know this call.' };
      const callPath = (sid: string) => `/2010-04-01/Accounts/${row.accountSid}/Calls/${sid}.json`;
      let moved = false;
      const intoConference = async (): Promise<void> => {
        await conference(row);
        moved = true;
      };
      const refused = (reason: string): NotDone => (moved ? { ok: false, reason, moved: true } : { ok: false, reason });
      try {
        switch (change.kind) {
          case 'hangup':
            await client.call({ method: 'POST', path: callPath(ref), form: { Status: 'completed' } });
            if (row.conference) {
              const sid = await conferenceSid(row);
              if (sid !== null) await client.call({ method: 'POST', path: `/2010-04-01/Accounts/${row.accountSid}/Conferences/${sid}.json`, form: { Status: 'completed' } });
            }
            return { ok: true };
          case 'redirect':
            await client.call({ method: 'POST', path: callPath(ref), form: { Twiml: `<Response>${realTwiml(change.instructions, ref)}</Response>` } });
            return { ok: true };
          case 'stop-recording': {
            await store.stopsRecording(ref);
            if (row.records) {
              const sid = await conferenceSid(row);
              const held = sid === null ? null : ((await client.call({ method: 'GET', path: `/2010-04-01/Accounts/${row.accountSid}/Conferences/${sid}/Recordings.json` })) as { recordings?: { sid?: unknown; status?: unknown }[] } | null);
              for (const r of held?.recordings ?? []) {
                if (typeof r.sid === 'string' && r.status === 'in-progress') await client.call({ method: 'POST', path: `/2010-04-01/Accounts/${row.accountSid}/Conferences/${sid}/Recordings/${r.sid}.json`, form: { Status: 'stopped' } });
              }
            }
            const page = (await client.call({ method: 'GET', path: `/2010-04-01/Accounts/${row.accountSid}/Calls/${ref}/Recordings.json` })) as { recordings?: { sid?: unknown; status?: unknown }[] } | null;
            for (const r of page?.recordings ?? []) {
              if (typeof r.sid === 'string' && r.status === 'in-progress') await client.call({ method: 'POST', path: `/2010-04-01/Accounts/${row.accountSid}/Calls/${ref}/Recordings/${r.sid}.json`, form: { Status: 'stopped' } });
            }
            if (change.transcript === true) await client.call({ method: 'POST', path: `/2010-04-01/Accounts/${row.accountSid}/Calls/${ref}/Transcriptions/${LIVE_TRANSCRIPT}.json`, form: { Status: 'stopped' } }).catch(() => null);
            return { ok: true };
          }
          case 'connect':
            return { ok: true };
          case 'digits':
            return { ok: false, reason: 'Keys are pressed on the softphone itself.' };
          case 'bridge':
            await store.inConference(ref);
            await store.joins(change.ref, conferenceOf(ref));
            return { ok: true };
          case 'leg': {
            const notMoved = await intoConference().then(() => null, reasonOf);
            if (notMoved !== null) return { ok: false, reason: notMoved };
            const identity = identityOf(change.leg.to);
            if (identity === null && !dialable(change.leg.to)) return refused(notDialable(change.leg.to));
            const ends = { StatusCallback: url(VOICE_STATUS_PATH, { leg: 'added', ref, to: change.leg.to }), StatusCallbackMethod: 'POST', StatusCallbackEvent: 'completed' };
            await client.call({
              method: 'POST',
              path: `/2010-04-01/Accounts/${row.accountSid}/Conferences/${conferenceOf(ref)}/Participants.json`,
              form: { From: row.number, To: identity === null ? change.leg.to : `client:${identity}`, Label: change.leg.to, Timeout: 20, EarlyMedia: true, EndConferenceOnExit: false, Beep: 'false', ...ends },
            });
            return { ok: true };
          }
          case 'leave':
          case 'mute':
          case 'hold':
          case 'tone': {
            if (change.kind === 'leave' && !row.conference) return { ok: true };
            await intoConference();
            const label = (l: string) => (change.kind === 'mute' ? l.startsWith('user:') : change.kind === 'hold' ? !l.startsWith('user:') : change.kind === 'leave' ? l === change.to : true);
            const found = await joined(row, label);
            if (found === null) return refused('Nobody has joined the call yet, so there is nobody on it to change. Try again once it is answered.');
            if (found.callSid === null) return refused(change.kind === 'mute' ? 'Your line has not joined the call yet. Try again in a moment.' : 'The person on the call has not joined it yet. Try again in a moment.');
            const conf = `/2010-04-01/Accounts/${row.accountSid}/Conferences/${found.conference}`;
            if (change.kind === 'tone') {
              await client.call({ method: 'POST', path: `${conf}.json`, form: { AnnounceUrl: `${base}${VOICE_PATH}/tone`, AnnounceMethod: 'POST' } });
              return { ok: true };
            }
            if (change.kind === 'leave') {
              await client.call({ method: 'DELETE', path: `${conf}/Participants/${found.callSid}.json` });
              return { ok: true };
            }
            await client.call({ method: 'POST', path: `${conf}/Participants/${found.callSid}.json`, form: change.kind === 'mute' ? { Muted: change.on } : { Hold: change.on, ...(change.on ? { HoldUrl: hold, HoldMethod: 'GET' } : {}) } });
            return { ok: true };
          }
        }
      } catch (error) {
        const done = notDone(error, change.kind === 'leg' ? change.leg.to : undefined);
        return moved ? { ...done, moved: true } : done;
      }
    },
  };

  return { routes, carrier };
}
