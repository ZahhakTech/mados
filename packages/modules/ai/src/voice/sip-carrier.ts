// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac } from 'node:crypto';
import { SIP_CARRIERS, type SipCarrier } from '@mados/shared/sip-carriers';
import { RoomServiceClient, SIPInboundTrunkInfo, SipClient, WebhookReceiver } from 'livekit-server-sdk';

export const SIP_CARRIER = 'sip';
const SIP_KIND = 3;
const LISTENERS = new Set([0, 4]);
const E164 = /^\+[1-9]\d{6,14}$/;
const ROOM = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.sip_\+?\d{1,20}_[A-Za-z0-9]{1,40}$/;
const HEADERS = { 'P-Asserted-Identity': 'sip.pai' };
const AGAIN = 'sip:again';
const REFUSED = 'sip:refused';

export function e164(raw: string): string {
  const n = raw.trim().replace(/[\s().-]/g, '');
  if (E164.test(n)) return n;
  if (/^00[1-9]\d{6,14}$/.test(n)) return `+${n.slice(2)}`;
  return /^[1-9]\d{7,14}$/.test(n) ? `+${n}` : raw.trim();
}

export function subAccountOfSipRoom(room: string): string | null {
  return ROOM.exec(room)?.[1] ?? null;
}

function callerOf(attributes: Readonly<Record<string, string>>): string {
  const asserted = /<?(?:sips?|tel):([^@;>]+)/.exec(attributes['sip.pai'] ?? '')?.[1];
  if (asserted !== undefined && E164.test(e164(asserted))) return e164(asserted);
  return e164(attributes['sip.phoneNumber'] ?? '') || 'anonymous';
}

export function sipKeys(keys: Readonly<Record<string, string>>): { ok: true; carrier: SipCarrier; numbers: string[]; username: string; password: string; addresses: string[] } | { ok: false; reason: string } {
  const carrier = SIP_CARRIERS.find((c) => c.id === keys['carrier']);
  if (carrier === undefined) return { ok: false, reason: `choose the carrier: ${SIP_CARRIERS.map((c) => `${c.name} (${c.id})`).join(', ')}. We add any other on request.` };
  const numbers = [...new Set((keys['numbers'] ?? '').split(/[\s,;]+/).filter((v) => v !== '').map(e164))];
  const wrong = numbers.find((n) => !E164.test(n));
  if (numbers.length === 0 || numbers.length > 200) return { ok: false, reason: 'list between 1 and 200 numbers, each in international format such as +995322000000.' };
  if (wrong !== undefined) return { ok: false, reason: `${wrong} is not a number in international format, such as +995322000000.` };
  const username = keys['username']?.trim() ?? '';
  const password = keys['password'] ?? '';
  if (carrier.auth === 'addresses' && (username !== '' || password !== '')) return { ok: false, reason: `${carrier.name} sends its calls with no SIP username or password: leave them out.` };
  if (carrier.auth === 'password' && (username === '' || password.length < 12)) return { ok: false, reason: `give the SIP username and password (at least 12 characters) you also set at ${carrier.name} for its calls to us.` };
  return { ok: true, carrier, numbers, username, password, addresses: [...carrier.signalling] };
}

export interface SipCarrierOptions {
  url: string;
  apiKey: string;
  apiSecret: string;
  host: string;
  eventKey: Buffer;
  deliver: (path: string, body: string) => Promise<Response>;
  onError: (error: unknown) => void;
}

export type SipVerdict = { ok: true; numbers: string[]; lines: { number: string; abilities: 'voice'[] }[]; events: { provider: string; account: string; secret: string }; host: string } | { ok: false; reason: string };

export function liveKitSipCarrier(options: SipCarrierOptions) {
  const sip = new SipClient(options.url, options.apiKey, options.apiSecret);
  const rooms = new RoomServiceClient(options.url, options.apiKey, options.apiSecret);
  const receiver = new WebhookReceiver(options.apiKey, options.apiSecret);
  const name = (subAccountId: string) => `madOS SIP carrier ${subAccountId}`;
  const secretOf = (subAccountId: string) => createHmac('sha256', options.eventKey).update(subAccountId).digest('hex');

  async function verify(keys: Readonly<Record<string, string>>, subAccountId: string): Promise<SipVerdict> {
    const checked = sipKeys(keys);
    if (!checked.ok) return checked;
    const { numbers, username, password, addresses } = checked;
    try {
      const trunkName = name(subAccountId);
      const trunks = (await sip.listSipInboundTrunk()).filter((t) => t.name === trunkName);
      const fields = { numbers, allowedAddresses: addresses, authUsername: username, authPassword: password, headersToAttributes: HEADERS };
      const trunk = trunks[0] === undefined
        ? await sip.createSipInboundTrunk(trunkName, numbers, fields)
        : await sip.updateSipInboundTrunk(trunks[0].sipTrunkId, new SIPInboundTrunkInfo({ ...fields, sipTrunkId: trunks[0].sipTrunkId, name: trunkName }));
      const rules = (await sip.listSipDispatchRule()).filter((r) => r.name === trunkName);
      if (!rules.some((r) => r.trunkIds.length === 1 && r.trunkIds[0] === trunk.sipTrunkId)) {
        for (const r of rules) await sip.deleteSipDispatchRule(r.sipDispatchRuleId);
        await sip.createSipDispatchRule({ type: 'callee', roomPrefix: `${subAccountId}.sip`, randomize: true }, { name: trunkName, trunkIds: [trunk.sipTrunkId] });
      }
    } catch (error) {
      return { ok: false, reason: `our SIP service refused the setup: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300) };
    }
    return { ok: true, numbers, lines: numbers.map((number) => ({ number, abilities: ['voice'] })), events: { provider: SIP_CARRIER, account: subAccountId, secret: secretOf(subAccountId) }, host: options.host };
  }

  async function forget(subAccountId: string): Promise<void> {
    const trunkName = name(subAccountId);
    for (const r of (await sip.listSipDispatchRule()).filter((rule) => rule.name === trunkName)) await sip.deleteSipDispatchRule(r.sipDispatchRuleId);
    for (const t of (await sip.listSipInboundTrunk()).filter((trunk) => trunk.name === trunkName)) await sip.deleteSipTrunk(t.sipTrunkId);
  }

  async function report(subAccountId: string, room: string, data: Record<string, unknown>): Promise<string | null> {
    const payload = JSON.stringify({ id: `sip:${room}:${String(data['event'])}`, type: 'call', data: { carrierCallId: `sip:${room}`, ...data } });
    const signature = createHmac('sha256', secretOf(subAccountId)).update(payload).digest('hex');
    const answer = await options.deliver('/phone/events/receive', JSON.stringify({ provider: SIP_CARRIER, connection: subAccountId, payload, signature })).catch((error: unknown) => {
      options.onError(error);
      return null;
    });
    if (answer === null || answer.status >= 500 || answer.status === 429 || answer.status === 409) return AGAIN;
    if (!answer.ok) return REFUSED;
    const body = (await answer.json().catch(() => null)) as { data?: { routing?: { action?: unknown } } } | null;
    const action = body?.data?.routing?.action;
    return typeof action === 'string' ? action : null;
  }
  const again = () => new Response(null, { status: 503 });

  async function route(request: Request): Promise<Response> {
    const body = await request.text();
    const event = await receiver.receive(body, request.headers.get('authorization') ?? undefined).catch(() => null);
    if (event === null) return new Response(null, { status: 401 });
    const room = event.room?.name ?? '';
    const subAccountId = subAccountOfSipRoom(room);
    const caller = event.participant !== undefined && Number(event.participant.kind) === SIP_KIND ? event.participant : null;
    if (subAccountId === null) return new Response(null, { status: 204 });
    if (event.event === 'participant_joined' && caller !== null) {
      const action = await report(subAccountId, room, { event: 'ringing', from: callerOf(caller.attributes), to: e164(caller.attributes['sip.trunkPhoneNumber'] ?? ''), room });
      if (action === AGAIN) return again();
      if (action !== null && action !== 'bridge') await rooms.deleteRoom(room).catch(options.onError);
      return new Response(null, { status: 204 });
    }
    const at = Number(event.createdAt) > 0 ? { at: new Date(Number(event.createdAt) * 1000).toISOString() } : {};
    if (event.event === 'participant_joined' && caller === null && LISTENERS.has(Number(event.participant?.kind ?? -1))) {
      const answered = await report(subAccountId, room, { event: 'answered', ...at });
      if (answered === AGAIN || answered === REFUSED) return again();
    }
    if ((event.event === 'participant_left' && caller !== null) || event.event === 'room_finished') {
      const ended = await report(subAccountId, room, { event: 'completed', ...at });
      if (ended === AGAIN || ended === REFUSED) return again();
    }
    return new Response(null, { status: 204 });
  }

  async function hangup(ref: string): Promise<boolean> {
    const room = ref.slice(4);
    if (!ref.startsWith('sip:') || subAccountOfSipRoom(room) === null) return false;
    await rooms.deleteRoom(room);
    return true;
  }

  return { verify, forget, route, hangup };
}
