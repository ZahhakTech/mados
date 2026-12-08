// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac } from 'node:crypto';
import { AccessToken, DataPacket_Kind, EgressClient, RoomServiceClient, ServerError, SipClient, type EncodedFileOutput } from 'livekit-server-sdk';
import type { RoomsPort, SipLogin } from './ports.ts';

export interface LiveKitOptions {
  url: string;
  apiUrl?: string;
  apiKey: string;
  apiSecret: string;
  project: string;
  eventSecret: string;
  sipDomain: string;
  outboundTrunkId: string | null;
  recordingPath?: (room: string) => EncodedFileOutput;
  emptyTimeoutSeconds?: number;
  worker: { url: string } | null;
  fetch?: typeof fetch;
  devAgent?: string | null;
  handover?: boolean;
}

const AGENT_KIND = 4;

export const SAY_TOPIC = 'agent.say';
export const SIGNAL_TOPIC = 'agent.signal';

export function liveKitRoomsPort(options: LiveKitOptions): RoomsPort {
  const rooms = new RoomServiceClient(options.apiUrl ?? options.url, options.apiKey, options.apiSecret);
  const egress = new EgressClient(options.apiUrl ?? options.url, options.apiKey, options.apiSecret);
  const sip = new SipClient(options.apiUrl ?? options.url, options.apiKey, options.apiSecret);
  async function join(room: string, metadata: Record<string, string>, again: boolean): Promise<void> {
    if (options.worker === null) return;
    const token = new AccessToken(options.apiKey, options.apiSecret, { identity: 'agent', ttl: '4h' });
    token.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true, canPublishData: true });
    const dev = metadata['worker'] === 'dev' && options.devAgent ? { agent: options.devAgent } : {};
    const body = JSON.stringify({ room, token: await token.toJwt(), ...dev, ...(again ? { again: true } : {}) });
    const signature = createHmac('sha256', options.eventSecret).update(body, 'utf8').digest('hex');
    const answer = await (options.fetch ?? fetch)(`${options.worker.url}/join`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': signature }, body });
    if (!answer.ok) throw new Error(`the voice worker would not join ${room}: ${answer.status}`);
  }
  async function openDoor(room: string, login: SipLogin): Promise<void> {
    const name = `madOS room ${room}`;
    const trunk = await sip.createSipInboundTrunk(name, [room], { authUsername: login.username, authPassword: login.password });
    await sip.createSipDispatchRule({ type: 'direct', roomName: room }, { name, trunkIds: [trunk.sipTrunkId] });
  }
  const recordings = new Map<string, string>();
  const encoder = new TextEncoder();

  return {
    provider: 'livekit',
    url: options.url,
    project: () => ({ project: options.project, secret: options.eventSecret }),
    async createRoom(name, metadata = {}, login) {
      const [room] = await Promise.all([
        rooms.createRoom({ name, metadata: JSON.stringify(metadata), emptyTimeout: options.emptyTimeoutSeconds ?? 120 }).then(async (made) => {
          await join(made.name, metadata, false);
          return made;
        }),
        login === undefined ? undefined : openDoor(name, login),
      ]);
      return { room: room.name };
    },
    async agentsIn(room) {
      const people = await rooms.listParticipants(room).catch((error: unknown) => {
        if (error instanceof ServerError && error.status === 404) return [];
        throw error;
      });
      return people.filter((p) => Number(p.kind) === AGENT_KIND).length;
    },
    ...(options.handover === true ? { rejoin: (room: string, metadata: Record<string, string> = {}) => join(room, metadata, true) } : {}),
    async enginesOff() {
      if (options.worker === null) return [];
      const answer = await (options.fetch ?? fetch)(`${options.worker.url}/engines`, { signal: AbortSignal.timeout(5_000) });
      return answer.ok ? (((await answer.json()) as { off?: { engine: string; reason: string }[] }).off ?? []) : [];
    },
    async elevenVoices() {
      if (options.worker === null) return { voices: [], default: null };
      const answer = await (options.fetch ?? fetch)(`${options.worker.url}/voices/elevenlabs`, { signal: AbortSignal.timeout(5_000) });
      if (!answer.ok) return { voices: [], default: null };
      const body = (await answer.json()) as { voices?: { id: string; name: string; labels?: Record<string, string> }[]; default?: string | null };
      return { voices: (body.voices ?? []).map((v) => ({ id: v.id, name: v.name, labels: v.labels ?? {} })), default: body.default ?? null };
    },
    async voiceSample(voice, language) {
      if (options.worker === null) throw new Error('no voice worker is set up');
      const q = new URLSearchParams({ voice, language });
      const answer = await (options.fetch ?? fetch)(`${options.worker.url}/sample?${q.toString()}`, { signal: AbortSignal.timeout(10_000) });
      if (!answer.ok) throw new Error(`the voice worker made no sample: ${answer.status}`);
      return Buffer.from(await answer.arrayBuffer());
    },
    sipAddress: (room) => `sip:${room}@${options.sipDomain}`,
    async token(room, identity) {
      const token = new AccessToken(options.apiKey, options.apiSecret, { identity, ttl: '10m' });
      token.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true });
      return token.toJwt();
    },
    async say(room, words) {
      await rooms.sendData(room, encoder.encode(JSON.stringify({ say: words })), DataPacket_Kind.RELIABLE, { topic: SAY_TOPIC, destinationIdentities: ['agent'] });
    },
    async signal(room, data) {
      await rooms.sendData(room, encoder.encode(JSON.stringify(data)), DataPacket_Kind.RELIABLE, { topic: SIGNAL_TOPIC });
    },
    async invite(room, who) {
      if ('userId' in who) return { identity: `user:${who.userId}` };
      if (options.outboundTrunkId === null) throw new Error('no outbound SIP trunk is set up to call a phone into a room');
      const identity = `phone:${who.phone}`;
      await sip.createSipParticipant(options.outboundTrunkId, who.phone, room, { participantIdentity: identity, ...(who.from === '' ? {} : { fromNumber: who.from }) });
      return { identity };
    },
    canDial: () => options.outboundTrunkId !== null,
    async remove(room, identity) {
      await rooms.removeParticipant(room, identity);
    },
    async recording(room, on) {
      const running = recordings.get(room);
      if (!on) {
        if (running !== undefined) await egress.stopEgress(running);
        recordings.delete(room);
        return;
      }
      if (running !== undefined || options.recordingPath === undefined) return;
      const started = await egress.startRoomCompositeEgress(room, { file: options.recordingPath(room) }, { audioOnly: true });
      recordings.set(room, started.egressId);
    },
    async close(room) {
      recordings.delete(room);
      const door = sip.listSipInboundTrunk({ numbers: [room] }).then(async (trunks) => {
        const ids = trunks.filter((t) => t.numbers.includes(room)).map((t) => t.sipTrunkId);
        if (ids.length === 0) return;
        for (const rule of await sip.listSipDispatchRule({ trunkIds: ids })) if (rule.trunkIds.length > 0) await sip.deleteSipDispatchRule(rule.sipDispatchRuleId);
        for (const id of ids) await sip.deleteSipTrunk(id);
      }).catch(() => undefined);
      await Promise.all([
        rooms.deleteRoom(room).catch((error: unknown) => {
          if (!(error instanceof ServerError && error.status === 404)) throw error;
        }),
        door,
      ]);
    },
  };
}

export function liveKitRoomsPortFromEnv(env: Readonly<Record<string, string | undefined>>): RoomsPort | null {
  const url = env['LIVEKIT_URL'];
  if (url === undefined || url === '') return null;
  const need = (name: string) => {
    const value = env[name];
    if (value === undefined || value === '') throw new Error(`LiveKit is set up (LIVEKIT_URL) but ${name} is missing`);
    return value;
  };
  const worker = env['VOICE_WORKER_URL'];
  return liveKitRoomsPort({
    url,
    ...(env['LIVEKIT_API_URL'] ? { apiUrl: env['LIVEKIT_API_URL'] } : {}),
    apiKey: need('LIVEKIT_API_KEY'),
    apiSecret: need('LIVEKIT_API_SECRET'),
    project: need('LIVEKIT_PROJECT'),
    eventSecret: need('VOICE_EVENT_SECRET'),
    sipDomain: need('LIVEKIT_SIP_DOMAIN'),
    outboundTrunkId: env['LIVEKIT_OUTBOUND_TRUNK']?.trim() || null,
    worker: worker === undefined || worker === '' ? null : { url: worker },
    devAgent: env['MADOS_ENVIRONMENT'] === 'staging' ? 'mados-voice-dev' : null,
    handover: env['VOICE_HANDOVER'] === '1',
  });
}
