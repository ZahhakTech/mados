// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac, randomBytes } from 'node:crypto';
import type { WebhookRequest, WebhookSender } from './fakes-channels.ts';

export const ROOMS_PROVIDER = 'livekit';

export type ParticipantKind = 'phone' | 'web' | 'user' | 'agent';

export interface RoomParticipant {
  identity: string;
  kind: ParticipantKind;
  state: 'ringing' | 'joined' | 'left';
  carrierCallId: string | null;
  phone: string | null;
  userId: string | null;
}

export interface RoomUtterance {
  ms: number;
  identity: string;
  words: string;
}

export interface FakeRoom {
  name: string;
  metadata: Record<string, string>;
  participants: RoomParticipant[];
  transcript: RoomUtterance[];
  recording: boolean;
  closed: boolean;
  sip: { username: string; password: string } | null;
  latenciesMs: number[];
}

export interface RoomEventResult {
  status: number;
  body?: string;
}

export type RoomAccess = 'full' | 'watch';

export interface RoomGrant {
  token: string;
  room: string;
  identity: string;
  access: RoomAccess;
}

export interface FakeRooms {
  readonly rooms: readonly FakeRoom[];
  readonly grants: readonly RoomGrant[];
  grant(token: string): RoomGrant | undefined;
  byCall(carrierCallId: string): FakeRoom | undefined;
  get(room: string): FakeRoom;
  said(room: string): string[];
  join(token: string): Promise<{ room: string; identity: string; result: RoomEventResult }>;
  speak(room: string, words: string, identity?: string): Promise<RoomEventResult>;
  silence(room: string, seconds: number, identity?: string): Promise<RoomEventResult>;
  accept(room: string, identity: string): Promise<RoomEventResult>;
  leave(room: string, identity: string): Promise<RoomEventResult>;
  readonly undelivered: { what: string; error: string }[];
  unreachable(on: boolean): void;
  reset(): void;
}

export interface RoomsPort {
  readonly provider: string;
  project(): { project: string; secret: string };
  createRoom(name: string, metadata?: Record<string, string>, sip?: { username: string; password: string }): Promise<{ room: string }>;
  sipAddress(room: string): string;
  token(room: string, identity: string, access?: RoomAccess): Promise<string>;
  say(room: string, words: string): Promise<void>;
  invite(room: string, who: { userId: string } | { phone: string; from: string }): Promise<{ identity: string }>;
  remove(room: string, identity: string): Promise<void>;
  recording(room: string, on: boolean): Promise<void>;
  close(room: string): Promise<void>;
  enginesOff(): Promise<{ engine: string; reason: string }[]>;
}

export interface RoomsCarrierHooks {
  dial(input: { from: string; to: string; room: string }): Promise<{ carrierCallId: string }>;
  end(carrierCallId: string): Promise<void>;
}

const hex = (secret: string, text: string) => createHmac('sha256', secret).update(text, 'utf8').digest('hex');

export function createFakeRooms(sender: () => WebhookSender | null, carrier: () => RoomsCarrierHooks): { rooms: FakeRooms; provider: RoomsPort; bridge(input: { carrierCallId: string; sip: string; from: string; to: string; channel: string; direction: 'inbound' | 'outbound' }): void; hungUp(carrierCallId: string): void } {
  const project = `p_${randomBytes(6).toString('hex')}`;
  const secret = randomBytes(24).toString('hex');
  const rooms: FakeRoom[] = [];
  const opened = new Map<string, number>();
  const tokens = new Map<string, RoomGrant>();
  const grants: RoomGrant[] = [];
  const waiting = new Map<string, number>();
  const undelivered: { what: string; error: string }[] = [];
  let down = false;
  const refused = (): Promise<never> => Promise.reject(new Error('connect ECONNREFUSED: the room service is unreachable'));

  const find = (name: string): FakeRoom => {
    const room = rooms.find((r) => r.name === name);
    if (!room) throw new Error(`the fake rooms have no room ${name}`);
    return room;
  };
  const open = (name: string, metadata: Record<string, string> = {}): FakeRoom => {
    const known = rooms.find((r) => r.name === name && !r.closed);
    if (known) return known;
    const room: FakeRoom = { name, metadata, participants: [], transcript: [], recording: false, closed: false, sip: null, latenciesMs: [] };
    rooms.push(room);
    opened.set(name, performance.now());
    return room;
  };
  const sinceOpen = (room: FakeRoom) => Math.round(performance.now() - (opened.get(room.name) ?? performance.now()));
  const caller = (room: FakeRoom): RoomParticipant | undefined => room.participants.find((p) => (p.kind === 'phone' || p.kind === 'web') && p.state === 'joined');

  async function post(data: Record<string, unknown>): Promise<RoomEventResult> {
    const send = sender();
    if (!send) throw new Error('the harness delivers no room events: boot binds the fakes to the API');
    const payload = JSON.stringify({ id: `EV${randomBytes(12).toString('hex')}`, type: 'room', data });
    const body = JSON.stringify({ provider: ROOMS_PROVIDER, connection: project, payload, signature: hex(secret, payload) });
    return send(ROOMS_PROVIDER, (): WebhookRequest => ({ body, headers: { 'content-type': 'application/json' } }));
  }
  const later = (what: string, data: Record<string, unknown>) => {
    void post(data).then(
      (result) => {
        if (result.status >= 300) undelivered.push({ what, error: `HTTP ${result.status}: ${result.body ?? ''}` });
      },
      (error: unknown) => undelivered.push({ what, error: String(error) }),
    );
  };

  const join = (room: FakeRoom, participant: RoomParticipant) => {
    const known = room.participants.find((p) => p.identity === participant.identity);
    if (known) Object.assign(known, participant);
    else room.participants.push(participant);
  };

  const rooms_: FakeRooms = {
    rooms,
    grants,
    grant: (token) => tokens.get(token),
    byCall: (id) => [...rooms].reverse().find((r) => r.participants.some((p) => p.carrierCallId === id)),
    get: find,
    said: (name) => find(name).transcript.filter((u) => u.identity === 'agent').map((u) => u.words),
    async join(token) {
      const held = tokens.get(token);
      if (!held) throw new Error('the fake rooms gave no such token');
      const room = find(held.room);
      join(room, { identity: held.identity, kind: 'web', state: 'joined', carrierCallId: null, phone: null, userId: null });
      const result = await post({ event: 'participant-joined', room: room.name, identity: held.identity, kind: 'web' });
      return { room: room.name, identity: held.identity, result };
    },
    async speak(name, words, identity) {
      const room = find(name);
      const who = identity ?? caller(room)?.identity;
      if (!who) throw new Error(`nobody is on the call in room ${name}`);
      room.transcript.push({ ms: sinceOpen(room), identity: who, words });
      waiting.set(name, performance.now());
      return post({ event: 'speech', room: name, identity: who, words });
    },
    async silence(name, seconds, identity) {
      const room = find(name);
      const who = identity ?? caller(room)?.identity ?? null;
      return post({ event: 'silence', room: name, identity: who, seconds });
    },
    async accept(name, identity) {
      const room = find(name);
      const p = room.participants.find((x) => x.identity === identity);
      if (!p || p.state !== 'ringing') throw new Error(`${identity} is not ringing in room ${name}`);
      p.state = 'joined';
      return post({ event: 'participant-joined', room: name, identity, kind: p.kind, ...(p.userId ? { userId: p.userId } : {}) });
    },
    async leave(name, identity) {
      const room = find(name);
      const p = room.participants.find((x) => x.identity === identity);
      if (p) p.state = 'left';
      if (p?.carrierCallId) await carrier().end(p.carrierCallId);
      return post({ event: 'participant-left', room: name, identity });
    },
    undelivered,
    unreachable(on) {
      down = on;
    },
    reset() {
      down = false;
      rooms.length = 0;
      tokens.clear();
      grants.length = 0;
      waiting.clear();
      opened.clear();
      undelivered.length = 0;
    },
  };

  const provider: RoomsPort = {
    provider: ROOMS_PROVIDER,
    project: () => ({ project, secret }),
    createRoom(name, metadata = {}, sip) {
      if (down) return refused();
      const room = open(name, metadata);
      if (sip !== undefined) room.sip = sip;
      return Promise.resolve({ room: room.name });
    },
    sipAddress: (room) => `sip:${room}@sip.rooms.fake`,
    token(room, identity, access = 'full') {
      if (down) return refused();
      find(room);
      const token = `tk_${randomBytes(16).toString('hex')}`;
      const grant: RoomGrant = { token, room, identity, access };
      tokens.set(token, grant);
      grants.push(grant);
      return Promise.resolve(token);
    },
    say(name, words) {
      const room = find(name);
      if (room.closed) return Promise.reject(new Error(`room ${name} has ended`));
      if (!room.participants.some((p) => p.kind === 'agent')) room.participants.push({ identity: 'agent', kind: 'agent', state: 'joined', carrierCallId: null, phone: null, userId: null });
      room.transcript.push({ ms: sinceOpen(room), identity: 'agent', words });
      const started = waiting.get(name);
      if (started !== undefined) {
        room.latenciesMs.push(Math.round(performance.now() - started));
        waiting.delete(name);
      }
      return Promise.resolve();
    },
    async invite(name, who) {
      const room = find(name);
      if ('userId' in who) {
        const identity = `user:${who.userId}`;
        join(room, { identity, kind: 'user', state: 'ringing', carrierCallId: null, phone: null, userId: who.userId });
        return { identity };
      }
      const identity = `phone:${who.phone}`;
      const { carrierCallId } = await carrier().dial({ from: who.from, to: who.phone, room: name });
      join(room, { identity, kind: 'phone', state: 'ringing', carrierCallId, phone: who.phone, userId: null });
      return { identity };
    },
    async remove(name, identity) {
      const room = find(name);
      const p = room.participants.find((x) => x.identity === identity);
      if (!p) return;
      p.state = 'left';
      if (p.carrierCallId) await carrier().end(p.carrierCallId);
    },
    recording(name, on) {
      find(name).recording = on;
      return Promise.resolve();
    },
    async close(name) {
      const room = find(name);
      if (room.closed) return;
      room.closed = true;
      room.recording = false;
      room.sip = null;
      for (const p of room.participants) {
        if (p.state === 'left') continue;
        p.state = 'left';
        if (p.carrierCallId) await carrier().end(p.carrierCallId);
      }
      later(`room-finished ${name}`, { event: 'room-finished', room: name });
    },
    enginesOff() {
      return Promise.resolve([{ engine: 'gpt-live', reason: 'Needs LiveKit Inference, which this voice server does not have.' }]);
    },
  };

  return {
    rooms: rooms_,
    provider,
    bridge(input) {
      const name = /^sip:([^@]+)@/.exec(input.sip)?.[1];
      if (!name) {
        undelivered.push({ what: `a bridge to ${input.sip}`, error: 'not a room address' });
        return;
      }
      const room = open(name);
      const phone = input.direction === 'inbound' ? input.from : input.to;
      const identity = `phone:${phone}`;
      join(room, { identity, kind: 'phone', state: 'joined', carrierCallId: input.carrierCallId, phone, userId: null });
      later(`participant-joined ${identity} in ${name}`, { event: 'participant-joined', room: name, identity, kind: 'phone', carrierCallId: input.carrierCallId, from: input.from, to: input.to, channel: input.channel, direction: input.direction });
    },
    hungUp(carrierCallId) {
      for (const room of rooms) {
        const p = room.participants.find((x) => x.carrierCallId === carrierCallId && x.state !== 'left');
        if (!p) continue;
        p.state = 'left';
        later(`participant-left ${p.identity} in ${room.name}`, { event: 'participant-left', room: room.name, identity: p.identity });
      }
    },
  };
}
