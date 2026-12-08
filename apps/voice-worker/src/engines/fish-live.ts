// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { AudioSource, AudioStream, LocalAudioTrack, Room, RoomEvent, TrackKind, TrackPublishOptions, TrackSource, type RemoteParticipant, type RemoteTrack } from '@livekit/rtc-node';
import type { CallSetup } from '../call.ts';

export interface BridgeIO {
  callerAudio: () => AsyncIterable<{ data: Int16Array; sampleRate: number }>;
  play: (frame: { data: Int16Array; sampleRate: number }) => Promise<void>;
  runTool: (name: string, input: Record<string, unknown>) => Promise<Record<string, unknown>>;
  said: (from: 'contact' | 'agent', text: string) => void;
  timeline: (line: Record<string, unknown>) => void;
  hangUp: () => Promise<void>;
  callerGone: Promise<void>;
}

const API = 'https://api.fish.audio/v1/agent';
let ask: typeof fetch = (...args) => fetch(...args);
export const useFetch = (f: typeof fetch): void => {
  ask = f;
};
const RATE = 48_000;

async function fish(key: string, method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
  const response = await ask(`${API}${path}`, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000) });
  const text = await response.text();
  if (!response.ok) throw new Error(`Fish Audio ${method} ${path}: ${response.status} ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : {}) as Record<string, unknown>;
}
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? (v as Record<string, unknown>[]) : Array.isArray((v as { items?: unknown })?.items) ? ((v as { items: Record<string, unknown>[] }).items) : []);

export const fishName = (name: string): string => name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);

let ready: { hash: string; agentId: string } | null = null;

async function bridgeAgent(key: string, tools: CallSetup['tools'], env: NodeJS.ProcessEnv): Promise<string> {
  const hash = createHash('sha256').update(JSON.stringify(tools.map((t) => [t.name, t.description, t.parameters]))).digest('hex').slice(0, 16);
  if (ready?.hash === hash) return ready.agentId;
  const existing = list(await fish(key, 'GET', '/tools'));
  const toolIds: string[] = [];
  for (const t of tools) {
    const body = { name: fishName(t.name), description: t.description.slice(0, 1_000), tool_type: 'client', parameters: t.parameters, parameter_mode: 'legacy', expects_response: true };
    const had = existing.find((x) => x['name'] === body.name);
    const made = had ? await fish(key, 'PATCH', `/tools/${String(had['tool_id'] ?? had['id'])}`, body) : await fish(key, 'POST', '/tools', body);
    toolIds.push(String(made['tool_id'] ?? made['id'] ?? had?.['tool_id'] ?? had?.['id']));
  }
  const config = {
    voice: { engine: env['FISH_ENGINE'] ?? 'live3', live3_voice: env['FISH_LIVE_VOICE'] ?? 'Clara', live3_prompt: 'P2' },
    tools: { enabled: true, tool_ids: toolIds, system_tools: { hang_up_call: true } },
    conversation: { interruptible: true, echo_guard: { web_voice: true } },
  };
  const agents = list(await fish(key, 'GET', '/agents'));
  const mine = agents.find((a) => a['name'] === 'madOS bridge');
  const agentId = mine ? String(mine['agent_id'] ?? mine['id']) : String((await fish(key, 'POST', '/agents', { name: 'madOS bridge', description: 'Run by the madOS voice worker: its instructions, opening and tools come with each session.', config }))['agent_id']);
  if (mine) await fish(key, 'PATCH', `/agents/${agentId}/config`, config);
  await fish(key, 'POST', `/agents/${agentId}/publish`, {}).catch((error: unknown) => {
    if (!/409|422|no changes|unchanged/i.test(String(error))) throw error;
  });
  ready = { hash, agentId };
  return agentId;
}

export async function fishLive(setup: CallSetup, env: NodeJS.ProcessEnv, io: BridgeIO): Promise<void> {
  const key = env['FISH_API_KEY'];
  if (!key) throw new Error('the voice worker needs FISH_API_KEY for the fish-live engine');
  const byFishName = new Map(setup.tools.map((t) => [fishName(t.name), t.name]));
  const agentId = await bridgeAgent(key, setup.tools, env);
  const session = await fish(key, 'POST', '/sessions', {
    agent_id: agentId,
    overrides: { system_prompt: setup.instructions, first_message: setup.opening, language: setup.language.split('-')[0] ?? 'en' },
    tool_events: false,
    record_audio: false,
  });
  if (session['transport'] !== 'livekit') throw new Error(`Fish Audio answered an unsupported transport: ${String(session['transport'])}`);

  const room = new Room();
  await room.connect(String(session['livekit_url']), String(session['token']), { autoSubscribe: true, dynacast: false });
  const send = (message: Record<string, unknown>) => room.localParticipant?.publishData(new TextEncoder().encode(JSON.stringify(message)), { reliable: true, topic: 'client-event' });

  const mic = new AudioSource(RATE, 1);
  const options = new TrackPublishOptions();
  options.source = TrackSource.SOURCE_MICROPHONE;
  await room.localParticipant?.publishTrack(LocalAudioTrack.createAudioTrack('caller', mic), options);
  void (async () => {
    for await (const frame of io.callerAudio()) await mic.captureFrame(frame as never);
  })().catch(() => undefined);

  room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack) => {
    if (track.kind !== TrackKind.KIND_AUDIO) return;
    void (async () => {
      for await (const frame of new AudioStream(track, RATE, 1)) await io.play(frame);
    })().catch(() => undefined);
  });

  room.registerTextStreamHandler('lk.transcription', (reader, participant) => {
    void reader.readAll().then((text) => {
      const final = reader.info.attributes?.['lk.transcription_final'];
      if (final !== undefined && final !== 'true') return;
      const mine = participant.identity === room.localParticipant?.identity;
      if (text.trim() !== '') io.said(mine ? 'contact' : 'agent', text.trim());
    });
  });

  let ended: (why: string) => void = () => undefined;
  const over = new Promise<string>((resolve) => {
    ended = resolve;
  });
  room.on(RoomEvent.DataReceived, (payload: Uint8Array, _participant?: RemoteParticipant, _kind?: unknown, topic?: string) => {
    if (topic !== 'agent-event') return;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(new TextDecoder().decode(payload)) as Record<string, unknown>;
    } catch {
      return;
    }
    if (event['type'] === 'client_tool.call') {
      const ours = byFishName.get(String(event['toolName']));
      const started = Date.now();
      void (ours === undefined ? Promise.resolve({ outcome: 'refused', error: 'No such tool.' }) : io.runTool(ours, (event['params'] ?? {}) as Record<string, unknown>))
        .then((result) => send({ type: 'client_tool.result', callId: event['callId'], result }))
        .catch((error: unknown) => send({ type: 'client_tool.result', callId: event['callId'], isError: true, result: { error: error instanceof Error ? error.message : String(error) } }))
        .finally(() => io.timeline({ kind: 'tool', tool: `fish: ${String(event['toolName'])}`, ms: Date.now() - started }));
    } else if (event['type'] === 'session.ended') ended(typeof event['reason'] === 'string' ? event['reason'] : 'ended');
    else if (event['type'] === 'error') io.timeline({ kind: 'error', error: `Fish Audio: ${typeof event['code'] === 'string' ? event['code'] : 'error'}` });
  });
  room.on(RoomEvent.Disconnected, () => ended('fish-room-closed'));

  const why = await Promise.race([over, io.callerGone.then(() => 'caller-left')]);
  if (why === 'caller-left') await send({ type: 'user.hangup' })?.catch(() => undefined);
  else await io.hangUp();
  io.timeline({ kind: 'tool', tool: 'fish: end', outcome: why });
  await room.disconnect();
}

export async function runFishCall(
  room: Room,
  setup: CallSetup,
  env: NodeJS.ProcessEnv,
  hooks: { runTool: (name: string, input: unknown) => Promise<Record<string, unknown>>; said: (from: 'contact' | 'agent', text: string) => void; timeline: (line: Record<string, unknown>) => void; live: () => Promise<void>; hangUp: () => Promise<void>; isCaller: (p: RemoteParticipant) => boolean },
): Promise<void> {
  const callerTrack = new Promise<RemoteTrack>((resolve) => {
    for (const p of room.remoteParticipants.values()) for (const pub of p.trackPublications.values()) if (hooks.isCaller(p) && pub.track && pub.kind === TrackKind.KIND_AUDIO) resolve(pub.track);
    room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _pub, p: RemoteParticipant) => {
      if (track.kind === TrackKind.KIND_AUDIO && hooks.isCaller(p)) resolve(track);
    });
  });
  const callerGone = new Promise<void>((resolve) => {
    room.on(RoomEvent.ParticipantDisconnected, (p: RemoteParticipant) => {
      if (hooks.isCaller(p)) resolve();
    });
    room.on(RoomEvent.Disconnected, () => resolve());
  });
  const out = new AudioSource(RATE, 1);
  const options = new TrackPublishOptions();
  options.source = TrackSource.SOURCE_MICROPHONE;
  await room.localParticipant?.publishTrack(LocalAudioTrack.createAudioTrack('agent', out), options);
  const track = await callerTrack;
  await hooks.live();
  await fishLive(setup, env, {
    callerAudio: () => new AudioStream(track, RATE, 1),
    play: (frame) => out.captureFrame(frame as never),
    runTool: (name, input) => hooks.runTool(name, input),
    said: hooks.said,
    timeline: hooks.timeline,
    hangUp: hooks.hangUp,
    callerGone,
  });
}
