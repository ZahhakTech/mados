// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac } from 'node:crypto';
import { defineSeam, refusalPasses, type RelayConnector } from '@mados/relay';
import { RoomsUnavailable, subAccountOfRoom, type RoomsPort } from './ports.ts';

type RoomCalls = Pick<RoomsPort, 'createRoom' | 'token' | 'say' | 'invite' | 'remove' | 'recording' | 'close'>;

export const ROOMS_SEAM = defineSeam<RoomCalls>('ai.rooms', ['createRoom', 'token', 'say', 'invite', 'remove', 'recording', 'close']);

export const RELAY_ROOMS_PROVIDER = 'relay-rooms';
export const RELAY_ROOMS_PROJECT = 'relay';

export function relayRoomsPort(connector: RelayConnector, options: { secret: string; sipDomain: () => string | null }): RoomsPort {
  const asked = connector.seam(ROOMS_SEAM, {
    subAccount: (_method, args) => (typeof args[0] === 'string' ? (subAccountOfRoom(args[0]) ?? undefined) : undefined),
    key: (method, args) => (method === 'createRoom' && typeof args[0] === 'string' ? `${ROOMS_SEAM.name}:createRoom:${args[0]}` : undefined),
    refused: (refusal) => new RoomsUnavailable(`The relay refused the voice room: ${refusal.message}`, refusalPasses(refusal)),
    uncertain: () => new RoomsUnavailable('The relay did not answer for the voice room; try again in a moment.', true),
  });
  const served = <T>(call: () => Promise<T>): Promise<T> =>
    options.sipDomain() === null ? Promise.reject(new RoomsUnavailable('Voice AI rooms are not set up: this install has no LiveKit of its own and its relay serves no rooms.', false)) : call();
  return {
    provider: RELAY_ROOMS_PROVIDER,
    project: () => ({ project: RELAY_ROOMS_PROJECT, secret: options.secret }),
    createRoom: (name, metadata, sip) => served(() => (sip === undefined ? asked.createRoom(name, metadata) : asked.createRoom(name, metadata, sip))),
    sipAddress: (room) => `sip:${room}@${options.sipDomain() ?? 'rooms.relay.invalid'}`,
    token: (room, identity) => served(() => asked.token(room, identity)),
    say: (room, words) => served(() => asked.say(room, words)),
    invite: (room, who) => served(() => asked.invite(room, who)),
    remove: (room, identity) => served(() => asked.remove(room, identity)),
    recording: (room, on) => served(() => asked.recording(room, on)),
    close: (room) => served(() => asked.close(room)),
  };
}

export function relayRoomsEvent(secret: string, body: string): string {
  let payload: unknown;
  try {
    payload = (JSON.parse(body) as { payload?: unknown }).payload;
  } catch {
    payload = undefined;
  }
  if (typeof payload !== 'string') return body;
  const signature = createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
  return JSON.stringify({ provider: RELAY_ROOMS_PROVIDER, connection: RELAY_ROOMS_PROJECT, payload, signature });
}

export function relayRoomsEvents(options: { secret: string; deliver: (body: string) => Promise<Response> }): (body: string) => Promise<Response> {
  return (body) => options.deliver(relayRoomsEvent(options.secret, body));
}
