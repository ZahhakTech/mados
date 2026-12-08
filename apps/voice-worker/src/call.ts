// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { type JobContext, defineAgent, llm, type tts, voice } from '@livekit/agents';
import * as google from '@livekit/agents-plugin-google';
import { TelephonyBackgroundVoiceCancellation } from '@livekit/noise-cancellation-node';
import { AudioStream, ParticipantKind, RoomEvent, TrackKind, type RemoteParticipant, type RemoteTrack } from '@livekit/rtc-node';
import { RoomServiceClient } from 'livekit-server-sdk';
import { runFishCall } from './engines/fish-live.ts';
import { gptLive } from './engines/gpt-live.ts';
import { phonic } from './engines/phonic.ts';
import { elevenVoiceState } from './engines/elevenlabs-voices.ts';
import { isPipeline, mouthKey, partsLine, pipeline, type PipelineEngine, type PipelineParts } from './engines/pipeline.ts';
import { EventRefused, post, type EventsConfig } from './events.ts';
import { endsWithGoodbye, isFarewell } from './goodbye.ts';
import { TALKER_RULES, plannerTool } from './engines/planner.ts';
import { languageName, openingFromPrompt } from './opening.ts';
import { lineFor, premade, waitingLines } from './waiting-lines.ts';
import { reportError } from './log.ts';

const onLiveKitCloud = /\.livekit\.cloud$/.test(new URL(process.env['LIVEKIT_URL'] || 'wss://x.livekit.cloud').hostname);

export interface CallSetup {
  direction: 'inbound' | 'outbound';
  instructions: string;
  opening: string;
  voice: string;
  language: string;
  languages?: string[];
  tools: { name: string; description: string; parameters: Record<string, unknown> }[];
  voicemail: string | null;
  toolSeconds: number;
  history?: { role: 'user' | 'assistant'; text: string }[];
  engine?: VoiceEngine;
  hearing?: 'gemini-transcribe' | 'chirp-3' | 'deepgram-flux';
  brain?: 'gemini-3.8-flash' | 'gemini-4-hydrogen' | 'gemini-3.5-flash-lite' | 'gemini-3.6-flash';
  elevenVoice?: string;
  silence?: { seconds: number; prompt: string; goodbye: string };
  ownLines?: { language: string; lines: string[] };
  interruptions?: 'allow' | 'finish-sentence';
  maxSeconds?: number;
  roomFirst?: boolean;
  openingFromPrompt?: { line: string; heard: string };
  ringSeconds?: number;
}

const ALIVE_MS = 5_000;
const WAIT_LINE_AFTER_MS = 1_000;
const OPENING_WAIT_MS = 1_500;
const ALIVE_TICK_MS = 1_000;
const HANDOVER = process.env['VOICE_HANDOVER'] === '1';
const HANDOVER_WAIT_MS = 7_000;
const HANDOVER_TAKE_MS = 8_000;

const ANSWER_CHECK_MS = 500;
const ANSWER_WAIT_MARGIN_S = 15;
const ANSWER_CLOCK_SLACK_MS = 5_000;

const ECHO_TAIL_MS = 300;
const BARGE_RMS = 2_600;
const SPEECH_RMS = 1_300;
const BARGE_MS = 400;

export type VoiceEngine =
  | 'gemini-3.8-live'
  | 'gemini-3.8-live-extended-thinking'
  | 'gemini-3.1-flash-live'
  | 'gemini-2.5-flash-native-audio'
  | 'gemini-planner'
  | 'phonic'
  | 'pipeline'
  | 'pipeline-fish'
  | 'pipeline-gemini-tts'
  | 'pipeline-elevenlabs-v4-turbo'
  | 'pipeline-elevenlabs-v4'
  | 'gpt-live'
  | 'fish-live';

const GEMINI: Record<Exclude<VoiceEngine, PipelineEngine | 'phonic' | 'gpt-live' | 'gemini-planner' | 'fish-live'>, { name: string; vertex: boolean }> = {
  'gemini-3.8-live': { name: 'gemini-3.8-live', vertex: true },
  'gemini-2.5-flash-native-audio': { name: 'gemini-live-2.5-flash-native-audio', vertex: true },
  'gemini-3.8-live-extended-thinking': { name: 'gemini-3.8-live-extended-thinking', vertex: false },
  'gemini-3.1-flash-live': { name: 'gemini-3.1-flash-live-preview', vertex: false },
};

export type Speaker = { model: llm.RealtimeModel; sampleRate: number | null } | { session: voice.AgentSessionOptions; sampleRate: number | null; parts?: PipelineParts; linesVoice?: tts.TTS };

export function modelOf(
  setup: CallSetup,
  engine: ReturnType<typeof engineOf>,
  id: VoiceEngine,
  pipelineChecks: { voiceState?: Awaited<ReturnType<typeof elevenVoiceState>>; noted?: (warning: string) => void } = {},
): Speaker {
  if (id === 'phonic') return phonic(setup, process.env);
  if (isPipeline(id)) return pipeline(setup, process.env, engine, id, pipelineChecks.voiceState, pipelineChecks.noted);
  if (id === 'fish-live') throw new Error('fish-live runs the whole call itself (runFishCall), not a model.');
  if (id === 'gpt-live') return gptLive(setup, process.env);
  if (id === 'gemini-planner') return modelOf(setup, engine, 'gemini-3.8-live');
  const gemini = GEMINI[id];
  const apiKey = process.env['GEMINI_API_KEY'];
  if (!gemini.vertex && !apiKey) throw new Error(`${id} is served on the Gemini API only, and the voice worker has no GEMINI_API_KEY.`);
  const thinking = id === 'gemini-3.8-live-extended-thinking';
  const model = new google.realtime.RealtimeModel({
    model: id === 'gemini-3.8-live' ? engine.model : gemini.name,
    ...(gemini.vertex ? { vertexai: true, project: engine.project, location: engine.location } : { vertexai: false, apiKey: apiKey ?? '' }),
    ...(thinking ? { toolBehavior: 'NON_BLOCKING' as never, thinkingConfig: { thinkingLevel: 'LOW' as never } } : {}),
    voice: setup.voice,
    ...((setup.languages?.length ?? 1) > 1 ? {} : { language: setup.language }),
    instructions: setup.instructions,
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    realtimeInputConfig: { automaticActivityDetection: { endOfSpeechSensitivity: 'END_SENSITIVITY_LOW' as never, silenceDurationMs: engine.silenceMs, prefixPaddingMs: 100 } },
    contextWindowCompression: { slidingWindow: {} },
  });
  return { model, sampleRate: null };
}

class PipelineAgent extends voice.Agent {
  machine: () => boolean = () => false;
  held = true;
  answeredAt: () => number = () => 0;
  kept = new Map<string, Record<string, unknown>>();
  byeSince: () => number = () => 0;

  override llmNode(given: llm.ChatContext, toolCtx: llm.ToolContext, modelSettings: voice.ModelSettings) {
    if (this.machine() || this.held) return Promise.resolve(null);
    const since = this.answeredAt();
    const chatCtx = since > 0 ? new llm.ChatContext(given.items.filter((item) => item.type !== 'message' || item.role !== 'user' || item.createdAt >= since)) : given;
    const theirs = [...chatCtx.items].reverse().find((item): item is llm.ChatMessage => item.type === 'message' && item.role === 'user');
    const byeFrom = this.byeSince();
    if (byeFrom > 0 && theirs && theirs.createdAt >= byeFrom && isFarewell(theirs.textContent ?? '')) return Promise.resolve(null);
    const answered = new Set(chatCtx.items.flatMap((item) => (item.type === 'function_call_output' ? [item.callId] : [])));
    const note = (name: string, output: string, createdAt: number) => llm.ChatMessage.create({ role: 'user', content: `[What your earlier ${name} lookup answered, for you only, never read out: ${output}]`, createdAt });
    const last = theirs ? chatCtx.items.indexOf(theirs) : -1;
    const items = chatCtx.items
      .filter((item) => item.type !== 'function_call' || answered.has(item.callId) || this.kept.has(item.callId))
      .filter((item) => item.type !== 'message' || item.role === 'system' || (item.textContent ?? '').trim() !== '')
      .flatMap((item): llm.ChatItem[] => {
        if (item.type === 'function_call' && !answered.has(item.callId)) return [note(item.name, JSON.stringify(this.kept.get(item.callId)), item.createdAt)];
        if (item.type === 'function_call' && chatCtx.items.indexOf(item) < last) return [];
        if (item.type === 'function_call_output' && chatCtx.items.indexOf(item) < last) return [note(item.name, item.output, item.createdAt)];
        return [item];
      });
    const ctx = new llm.ChatContext(items);
    const notes = ctx.items.flatMap((item, at) => (at > 0 && item.type === 'message' && (item.role === 'system' || item.role === 'developer') ? [item] : []));
    const first = ctx.items[0]?.type === 'message' && ctx.items[0].role === 'system' ? ctx.items[0] : null;
    if (notes.length > 0) {
      const brief = llm.ChatMessage.create({ role: 'system', content: [first?.textContent ?? '', ...notes.map((n) => n.textContent ?? '')].filter((t) => t.trim() !== '').join('\n\n'), ...(first ? { id: first.id, createdAt: first.createdAt } : {}) });
      ctx.items = [brief, ...ctx.items.filter((item) => item !== first && !notes.includes(item as llm.ChatMessage))];
    }
    return ctx.toProviderFormat('google', false).then(([turns]) => {
      if ((turns as { role?: string }[]).at(-1)?.role !== 'user') ctx.addMessage({ role: 'user', content: '(The caller is waiting for you to go on.)' });
      return super.llmNode(ctx, toolCtx, modelSettings);
    });
  }
}

process.on('uncaughtException', (error) => reportError('a call error that nothing caught', error));
process.on('unhandledRejection', (error) => reportError('a call promise that nothing caught', error));

const SIGNAL_TOPIC = 'agent.signal';


const STOPPED_APOLOGY = "Sorry, I'm having a problem on my side and need to end the call. We'll call you back shortly.";

const STALL_MS = 7_000;
const BYE_NOW = 'Thanks, bye for now.';
const TIME_UP = "I'm sorry, we've reached the time limit for this call. Thanks, goodbye.";
const BYE_WAIT_MS = 2_500;
const BYE_AFTER_THEIRS_MS = 600;
const BYE_LONGEST_MS = 12_000;

export function engineOf(env: NodeJS.ProcessEnv): { events: EventsConfig; project: string; location: string; model: string; silenceMs: number } {
  const need = (name: string) => {
    const value = env[name];
    if (value === undefined || value === '') throw new Error(`the voice worker needs ${name}`);
    return value;
  };
  return {
    events: { url: need('VOICE_EVENTS_URL'), project: need('LIVEKIT_PROJECT'), secret: need('VOICE_EVENT_SECRET') },
    project: need('GOOGLE_CLOUD_PROJECT'),
    location: env['VOICE_MODEL_LOCATION'] ?? 'us-central1',
    model: env['VOICE_MODEL'] ?? 'gemini-3.8-live',
    silenceMs: Number(env['VOICE_END_SILENCE_MS'] ?? 600),
  };
}

function historyOf(setup: CallSetup): llm.ChatContext {
  const ctx = llm.ChatContext.empty();
  for (const line of setup.history ?? []) ctx.addMessage({ role: line.role, content: line.text });
  return ctx;
}

const caller = (p: RemoteParticipant) => p.kind === ParticipantKind.SIP || p.kind === ParticipantKind.STANDARD;

export default defineAgent({
  entry: async (ctx: JobContext) => {
    const engine = engineOf(process.env);
    await ctx.connect();
    const signals: { answer: { at: unknown; heardAt: number } | null; machine: boolean; ended: boolean } = { answer: null, machine: false, ended: false };
    const onSignal: (() => void)[] = [];
    ctx.room.on(RoomEvent.DataReceived, (payload: Uint8Array, _p?: RemoteParticipant, _kind?: unknown, topic?: string) => {
      if (topic !== SIGNAL_TOPIC) return;
      let data: { answered?: unknown; at?: unknown; machine?: unknown; ended?: unknown };
      try {
        data = JSON.parse(new TextDecoder().decode(payload)) as { answered?: unknown; at?: unknown; machine?: unknown; ended?: unknown };
      } catch {
        return;
      }
      if (data.answered === true && signals.answer === null) signals.answer = { at: data.at, heardAt: Date.now() };
      if (data.machine === true) signals.machine = true;
      if (data.ended === true) signals.ended = true;
      for (const heard of onSignal) heard();
    });
    const room = ctx.room.name ?? '';
    let lastSentAt = 0;
    const send = (data: Record<string, unknown>) => {
      if (data['event'] !== 'answer-check' && data['event'] !== 'history' && data['event'] !== 'room-finished') lastSentAt = Date.now();
      return post(engine.events, { ...data, room });
    };
    const pending = new Set<Promise<unknown>>();
    const report = (data: Record<string, unknown>, tries = 3): void => {
      const sent = send(data).catch((error: unknown) => {
        if (tries > 1) setTimeout(() => report(data, tries - 1), 2_000);
        else reportError(`sending the call's ${String(data['event'])} event`, error, room);
      });
      pending.add(sent);
      void sent.finally(() => pending.delete(sent));
    };

    const timeline = (line: Record<string, unknown>) => report({ event: 'timeline', line: { at: new Date().toISOString(), ...line } });

    const metadata = ((): Record<string, unknown> => {
      try {
        return JSON.parse(ctx.room.metadata ?? '{}') as Record<string, unknown>;
      } catch {
        return {};
      }
    })();
    const resume = metadata['opened'] === true;
    let setup: CallSetup | null | undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        setup = (await send({ event: 'setup', resume }))['session'] as CallSetup | null | undefined;
        break;
      } catch (error) {
        if (attempt >= 20 || !String(error).includes(': 404')) throw error;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    if (!setup) {
      ctx.shutdown('the API has no call in this room');
      return;
    }
    if (!resume) {
      const rooms = new RoomServiceClient(process.env['LIVEKIT_URL'] ?? '', process.env['LIVEKIT_API_KEY'] ?? '', process.env['LIVEKIT_API_SECRET'] ?? '');
      void rooms.updateRoomMetadata(room, JSON.stringify({ ...metadata, opened: true })).catch((error: unknown) => reportError('marking the room opened', error, room));
    }
    const handingFrom = HANDOVER && resume ? [...ctx.room.remoteParticipants.values()].find((p) => p.kind === ParticipantKind.AGENT) : undefined;
    let taking = handingFrom !== undefined;

    let toolsRunning = 0;
    let toolStarted: (name: string, input: unknown, at: number) => void = () => undefined;
    let toolDone: (name: string, ms: number) => void = () => undefined;
    const heard: { role: 'user' | 'model'; text: string }[] = [...(setup.history ?? []).map((h) => ({ role: h.role === 'user' ? ('user' as const) : ('model' as const), text: h.text }))];
    const tellSaid = (role: 'user' | 'model', text: string, at: number) => {
      heard.push({ role, text });
      report({ event: 'said', from: role === 'user' ? 'contact' : 'agent', text, at: new Date(at).toISOString() });
    };
    const heldLines: { text: string; at: number }[] = [];
    const runTool = async (name: string, input: unknown): Promise<Record<string, unknown>> => {
      const started = Date.now();
      toolStarted(name, input, started);
      toolsRunning++;
      const asked = send({ event: 'tool', name, input }).catch((error: unknown) => ({ result: { outcome: 'refused', error: error instanceof EventRefused ? `${error.message} ${error.said}` : error instanceof Error ? error.message : String(error) } }));
      const late = new Promise<Record<string, unknown>>((resolve) =>
        setTimeout(() => resolve({ result: { outcome: 'not-confirmed', note: "This didn't come back in time, so it isn't confirmed. Tell them you couldn't confirm it just now and offer to try again." } }), setup.toolSeconds * 1000),
      );
      const answer = await Promise.race([asked, late]).finally(() => toolsRunning--);
      const result = (answer['result'] ?? { outcome: 'refused', error: 'No answer.' }) as Record<string, unknown>;
      timeline({ kind: 'tool', tool: name, ms: Date.now() - started, outcome: result['outcome'] ?? null, ...(typeof result['error'] === 'string' ? { error: result['error'] } : {}) });
      toolDone(name, Date.now() - started);
      return result;
    };
    const tools: llm.ToolContextEntry[] = setup.tools.map((spec) =>
      llm.tool({
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters as { type: 'object' },
        execute: async (input, { toolCallId }) => {
          const result = await runTool(spec.name, input);
          if (agent instanceof PipelineAgent) agent.kept.set(toolCallId, result);
          return result;
        },
      }),
    );
    let ending = false;
    let handedOver = false;
    const hangUp = async (startWithin: number) => {
      ending = true;
      const asked = Date.now();
      while (session.agentState !== 'speaking' && Date.now() - asked < startWithin) await new Promise((resolve) => setTimeout(resolve, 100));
      while (session.agentState === 'speaking' && Date.now() - asked < 20_000) await new Promise((resolve) => setTimeout(resolve, 200));
      await new Promise((resolve) => setTimeout(resolve, 300));
      await new RoomServiceClient(process.env['LIVEKIT_URL'] ?? '', process.env['LIVEKIT_API_KEY'] ?? '', process.env['LIVEKIT_API_SECRET'] ?? '').deleteRoom(room).catch((error: unknown) => reportError('closing the room', error, room));
    };
    const endCall = llm.tool({
      name: 'end_call',
      description: "Hang up. Use it once you've said goodbye.",
      parameters: { type: 'object', properties: {} } as { type: 'object' },
      execute: async () => {
        timeline({ kind: 'tool', tool: 'end_call', ms: 0, outcome: 'done' });
        if (spokeAt < wordsAt) void speak(BYE_NOW, false);
        await hangUp(1_500);
        return {};
      },
    });
    tools.push(endCall);

    const engineId = setup.engine ?? 'pipeline';
    if (engineId === 'fish-live') {
      ctx.room.on(RoomEvent.ParticipantDisconnected, (p: RemoteParticipant) => {
        if (caller(p)) report({ event: 'participant-left', identity: p.identity, kind: p.kind === ParticipantKind.SIP ? 'phone' : 'web' });
      });
      ctx.addShutdownCallback(async () => {
        await send({ event: 'room-finished' }).catch((error: unknown) => reportError("sending the call's room-finished event", error, room));
      });
      await runFishCall(ctx.room, setup, process.env, {
        runTool,
        said: (from, text) => report({ event: 'said', from, text }),
        timeline,
        live: () => send({ event: 'live' }).then(() => undefined),
        hangUp: () => new RoomServiceClient(process.env['LIVEKIT_URL'] ?? '', process.env['LIVEKIT_API_KEY'] ?? '', process.env['LIVEKIT_API_SECRET'] ?? '').deleteRoom(room).catch((error: unknown) => reportError('closing the room', error, room)),
        isCaller: caller,
      });
      return;
    }
    const nudged = engineId === 'gemini-3.8-live' || engineId === 'gemini-2.5-flash-native-audio' || engineId === 'gemini-3.1-flash-live' || engineId === 'gemini-planner';
    let speaker: Speaker;
    try {
      const voiceState = setup.elevenVoice !== undefined && (engineId === 'pipeline-elevenlabs-v4-turbo' || engineId === 'pipeline-elevenlabs-v4') ? await elevenVoiceState(setup.elevenVoice, process.env) : undefined;
      speaker = modelOf(setup, engine, engineId, { ...(voiceState ? { voiceState } : {}), noted: (warning) => timeline({ kind: 'warning', warning }) });
    } catch (error) {
      timeline({ kind: 'error', error: `${error instanceof Error ? error.message : String(error)} This call uses gemini-3.8-live.` });
      speaker = modelOf(setup, engine, 'gemini-3.8-live');
    }
    const pipelined = isPipeline(engineId);
    const parts = 'session' in speaker ? speaker.parts : undefined;
    if (parts) {
      for (const warning of parts.fellBack) timeline({ kind: 'warning', warning });
      timeline({ kind: 'tool', tool: partsLine(parts, setup, process.env), ms: 0, outcome: 'done' });
    }
    const stock = 'session' in speaker && pipelined;
    const watched = nudged;
    const finishSentence = setup.interruptions === 'finish-sentence';
    let agentStoppedAt = 0;
    const roomFirst = setup.roomFirst === true;
    let answered = !roomFirst;
    let signalAt = 0;
    let legAt = 0;
    let legJoined: () => void = () => undefined;
    const session = new voice.AgentSession(
      'session' in speaker
        ? stock && finishSentence
          ?
            { ...speaker.session, turnHandling: { ...speaker.session.turnHandling, interruption: { enabled: false, discardAudioIfUninterruptible: false } } }
          : speaker.session
        : { llm: speaker.model, turnDetection: 'realtime_llm' },
    );
    let closed = false;
    session.on(voice.AgentSessionEventTypes.Close, () => {
      closed = true;
    });
    let callerCame = false;
    const beating = setInterval(() => {
      const present = [...ctx.room.remoteParticipants.values()].some(caller);
      callerCame ||= present;
      if (closed || handedOver || (callerCame && !present) || Date.now() - lastSentAt < ALIVE_MS - ALIVE_TICK_MS) return;
      void send({ event: 'alive' }).catch(() => undefined);
    }, ALIVE_TICK_MS);
    void send({ event: 'alive' }).catch(() => undefined);
    ctx.addShutdownCallback(() => Promise.resolve(clearInterval(beating)));
    const stopSpeaking = async (): Promise<void> => {
      if (closed) return;
      try {
        await session.interrupt({ force: true }).await;
      } catch {
      }
    };
    const safely =
      <A extends unknown[]>(work: (...args: A) => void) =>
      (...args: A): void => {
        if (closed) return;
        try {
          work(...args);
        } catch (error) {
          timeline({ kind: 'error', error: (error instanceof Error ? error.message : String(error)).slice(0, 500) });
        }
      };
    let handoverAsked = false;
    let handingOver: Promise<boolean> | null = null;
    const freshAgent = (ms: number) =>
      new Promise<boolean>((resolve) => {
        const up = () => [...ctx.room.remoteParticipants.values()].some((p) => p.kind === ParticipantKind.AGENT && p.trackPublications.size > 0);
        if (up()) {
          resolve(true);
          return;
        }
        const check = () => {
          if (up()) done(true);
        };
        const timer = setTimeout(() => done(false), ms);
        const done = (to: boolean) => {
          clearTimeout(timer);
          ctx.room.off(RoomEvent.TrackPublished, check);
          resolve(to);
        };
        ctx.room.on(RoomEvent.TrackPublished, check);
      });
    const handOver = (): Promise<boolean> => {
      handingOver ??= (async () => {
        if (!HANDOVER || ending || closed) return false;
        const asked = await send({ event: 'handover' }).catch((): Record<string, unknown> => ({}));
        if ((asked['result'] as { handedOver?: unknown } | undefined)?.handedOver !== true) return false;
        handoverAsked = true;
        timeline({ kind: 'warning', warning: 'The voice worker is shutting down: the call is being handed to a fresh one.' });
        if (!(await freshAgent(HANDOVER_WAIT_MS))) {
          timeline({ kind: 'warning', warning: `No fresh voice agent was in the room within ${HANDOVER_WAIT_MS / 1000} s; it picks the call up when it joins.` });
          return false;
        }
        handedOver = true;
        ending = true;
        await stopSpeaking();
        if (!closed) session.input.setAudioEnabled(false);
        await Promise.race([Promise.allSettled([...pending]), new Promise((resolve) => setTimeout(resolve, 1_500))]);
        return true;
      })();
      return handingOver;
    };
    if (HANDOVER) {
      const onTerm = () =>
        void handOver().then((done) => {
          if (done) ctx.shutdown('the call was handed to a fresh worker');
        });
      process.on('SIGTERM', onTerm);
      ctx.addShutdownCallback(() => Promise.resolve(void process.off('SIGTERM', onTerm)));
    }
    let lastVoiceAt: number | null = null;
    let callerLoudAt = 0;
    let spoke = false;
    let spokeAt = 0;
    let wordsAt = 0;
    const byeWatched = pipelined && setup.language.toLowerCase().startsWith('en');
    let byeFrom = 0;
    let byeAt = 0;
    let byeBack = 0;
    let byeSpoke = 0;
    let loudSince: number | null = null;
    let echoTail: ReturnType<typeof setTimeout> | undefined;
    const hearCaller = (on: boolean) => {
      if (stock) return;
      if (on && (!answered || taking)) return;
      if (session.input.audioEnabled !== on) session.input.setAudioEnabled(on);
    };
    const hear = (track: RemoteTrack | undefined, p: RemoteParticipant) => {
      if (track?.kind !== TrackKind.KIND_AUDIO || !caller(p)) return;
      if (p.kind === ParticipantKind.SIP && legAt === 0) {
        legAt = Date.now();
        legJoined();
      }
      void (async () => {
        for await (const frame of new AudioStream(track, 16_000, 1)) {
          let sum = 0;
          for (const sample of frame.data) sum += sample * sample;
          const rms = Math.sqrt(sum / frame.data.length);
          if (rms > 650) callerLoudAt = Date.now();
          if (rms > 650 && session.agentState !== 'speaking') lastVoiceAt = Date.now();
          if (!answered) continue;
          if (session.agentState === 'speaking' && !session.input.audioEnabled) {
            loudSince = rms > BARGE_RMS ? (loudSince ?? Date.now()) : null;
            if (loudSince !== null && Date.now() - loudSince >= BARGE_MS && opened) {
              loudSince = null;
              hearCaller(true);
              timeline({ kind: 'tool', tool: 'barge-in', ms: 0, outcome: finishSentence ? 'heard; it finishes its sentence' : 'done' });
              if (!finishSentence && !closed) void session.interrupt().await.catch(() => undefined);
            }
          } else {
            loudSince = null;
            if (!session.input.audioEnabled && session.agentState !== 'speaking' && rms > SPEECH_RMS) {
              clearTimeout(echoTail);
              hearCaller(true);
            }
          }
        }
      })().catch(() => undefined);
    };
    for (const p of ctx.room.remoteParticipants.values()) for (const pub of p.trackPublications.values()) hear(pub.track, p);
    ctx.room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _publication, p: RemoteParticipant) => hear(track, p));
    const answer = new Promise<boolean>((resolve) => {
      if (answered) {
        resolve(true);
        return;
      }
      let settled = false;
      let bound: ReturnType<typeof setTimeout> | undefined;
      const answerTime = (said: unknown, heardAt: number): number => {
        const at = typeof said === 'number' && Number.isFinite(said) ? Math.min(said, Date.now()) : null;
        if (at !== null && heardAt - at <= ANSWER_CLOCK_SLACK_MS) return at;
        timeline({ kind: 'warning', warning: at === null ? 'Placed room first: the answer came with no time of its own, so the worker counted from when it heard of it.' : `Placed room first: the answer's time was ${Math.round((heardAt - at) / 1000)} s before the worker heard of it (the API's clock and the worker's differ?), so the worker counted from when it heard.` });
        return heardAt;
      };
      const settle = (to: boolean, how = '', said?: unknown, heardAt = Date.now()) => {
        if (settled) return;
        settled = true;
        clearInterval(asking);
        clearTimeout(bound);
        if (to) {
          const at = answerTime(said, heardAt);
          answered = true;
          signalAt = at;
          if (callerLoudAt < at) callerLoudAt = 0;
          if (lastVoiceAt !== null && lastVoiceAt < at) lastVoiceAt = null;
          if (wordsAt < at) wordsAt = 0;
          for (const line of heldLines.splice(0)) if (line.at >= at) tellSaid('user', line.text, line.at);
          hearCaller(true);
          timeline({ kind: 'tool', tool: 'answered (room first)', ms: legAt > 0 ? Math.max(0, at - legAt) : 0, outcome: `${how}, ${Math.max(0, Date.now() - at)} ms after`.slice(0, 40) });
        }
        resolve(to);
      };
      let inFlight = false;
      const asking = setInterval(() => {
        if (settled || inFlight) return;
        inFlight = true;
        void send({ event: 'answer-check' })
          .then((data) => {
            const result = data['result'] as { answered?: unknown; at?: unknown; ended?: unknown } | undefined;
            if (result?.answered === true) settle(true, 'by asking', result.at);
            else if (result?.ended === true) settle(false);
          })
          .catch(() => undefined)
          .finally(() => {
            inFlight = false;
          });
      }, ANSWER_CHECK_MS);
      const fromSignal = () => {
        if (signals.ended) settle(false);
        else if (signals.answer !== null) settle(true, 'by signal', signals.answer.at, signals.answer.heardAt);
      };
      onSignal.push(fromSignal);
      fromSignal();
      const ringSeconds = setup.ringSeconds;
      legJoined = () => {
        if (settled || ringSeconds === undefined || bound !== undefined) return;
        const limit = (ringSeconds + ANSWER_WAIT_MARGIN_S) * 1000;
        bound = setTimeout(() => {
          if (settled) return;
          void (async () => {
            await send({ event: 'timeline', line: { at: new Date().toISOString(), kind: 'error', error: `Placed room first: no answer and no end came ${Math.round(limit / 1000)} s after the call's leg joined the room, so the room was closed with nothing said.` } }).catch(() => undefined);
            await new RoomServiceClient(process.env['LIVEKIT_URL'] ?? '', process.env['LIVEKIT_API_KEY'] ?? '', process.env['LIVEKIT_API_SECRET'] ?? '').deleteRoom(room).catch((error: unknown) => reportError('closing the room', error, room));
          })();
          settle(false);
        }, Math.max(0, limit - (Date.now() - legAt)));
      };
      if (legAt > 0) legJoined();
      ctx.room.on(RoomEvent.ParticipantDisconnected, (p: RemoteParticipant) => {
        if (p.kind === ParticipantKind.SIP) settle(false);
      });
      ctx.room.on(RoomEvent.Disconnected, () => settle(false));
    });
    session.on(voice.AgentSessionEventTypes.AgentStateChanged, (event) => {
      clearTimeout(echoTail);
      if (event.oldState === 'speaking') agentStoppedAt = Date.now();
      if (event.newState !== 'speaking') {
        echoTail = setTimeout(
          safely(() => {
            if (session.agentState !== 'speaking') hearCaller(true);
          }),
          ECHO_TAIL_MS,
        );
        return;
      }
      hearCaller(false);
      spoke = true;
      spokeAt = Date.now();
      if (lastVoiceAt !== null) timeline({ kind: 'turn', latencyMs: Date.now() - lastVoiceAt });
      lastVoiceAt = null;
    });
    const canSay = 'session' in speaker;
    const ours = (text: string) => (setup.ownLines ? [...setup.ownLines.lines, BYE_NOW, TIME_UP].filter((line) => text.includes(line)) : []);
    const speak = (text: string, interruptible: boolean) => {
      const own = ours(text);
      const how = own.length > 0 && setup.ownLines ? `, word for word except ${own.map((l) => `"${l}"`).join(' and ')}, which you say in the caller's language (${setup.ownLines.language} until they have spoken)` : ', word for word';
      return canSay ? session.say(text, { allowInterruptions: interruptible }) : session.generateReply({ instructions: `Say only this${how}, then stop and wait for their answer: "${text}"`, allowInterruptions: interruptible });
    };
    let opened = false;
    let openedAt = 0;
    let opening = false;
    let openingAudio: Awaited<ReturnType<typeof premade>> | null = null;
    let writing: AbortController | null = null;
    let written: Promise<void> = Promise.resolve();
    const sayOpening = (): void => {
      if (opened || opening || machine || ending || closed) return;
      opening = true;
      openingAsked = true;
      session.clearUserTurn();
      void (async () => {
        await stopSpeaking();
        if (writing) await Promise.race([written, new Promise((resolve) => setTimeout(resolve, OPENING_WAIT_MS))]);
        if (writing) {
          writing.abort();
          writing = null;
          timeline({ kind: 'warning', warning: `The opening was not written from the instructions in time, so the call opened with "${setup.openingFromPrompt?.line ?? setup.opening}".` });
        }
        const said = openingAudio ? session.say(setup.opening, { audio: ReadableStream.from(openingAudio), allowInterruptions: false }) : speak(setup.opening, false);
        await said.waitForPlayout();
        opened = true;
        openedAt = Date.now();
        if (agent instanceof PipelineAgent) agent.held = false;
        timeline({ kind: 'tool', tool: 'opening', ms: openedAt - joinedAt, outcome: said.interrupted ? 'cut' : 'said' });
      })().catch((error: unknown) => timeline({ kind: 'error', error: `The opening could not be said: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500) }));
    };
    let openingAsked = false;
    let machine = false;
    session.on(voice.AgentSessionEventTypes.UserStateChanged, (event) => {
      if (!answered) return;
      if (event.newState === 'speaking' && session.agentState !== 'speaking') lastVoiceAt = Date.now();
      if (event.newState === 'listening' && !spoke && !openingAsked && !machine && !ending && setup.direction === 'outbound' && !(agent instanceof PipelineAgent)) {
        openingAsked = true;
        setTimeout(
          safely(() => {
            if (!spoke) sayOpening();
          }),
          1_000,
        );
      }
    });
    session.on(voice.AgentSessionEventTypes.Error, (event) => {
      const e: unknown = event.error;
      const inner: unknown = typeof e === 'object' && e !== null && 'error' in e ? e.error : null;
      const error = e instanceof Error ? e.message : inner instanceof Error ? inner.message : 'An error in the call session.';
      if (error.startsWith('1 CANCELLED')) return;
      timeline({ kind: 'error', error: error.slice(0, 500) });
    });
    session.on(voice.AgentSessionEventTypes.FunctionToolsExecuted, () => {
      if (!watched || ending) return;
      const answeredAt = Date.now();
      setTimeout(
        safely(() => {
          if (!ending && spokeAt < answeredAt && session.agentState === 'listening') session.generateReply({ instructions: 'Tell the caller what you just found or did, then carry on with the call.' });
        }),
        2_500,
      );
    });
    session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (event) => {
      const item = event.item;
      if (item.type !== 'message') return;
      const text = (item.textContent ?? '').replace(/<[^<>]*>|\{[^{}]*\}|\[[^[\]]*\]/g, ' ').replace(/([A-Za-z]{2}[.!?,])(?=[A-Za-z0-9])/g, '$1 ').replace(/\s+/g, ' ').trim();
      if (text === '' || (item.role !== 'user' && item.role !== 'assistant')) return;
      if (machine && item.role === 'assistant') return;
      if (!answered && item.role === 'user') {
        heldLines.push({ text, at: item.createdAt });
        return;
      }
      if (byeWatched && item.role === 'assistant') {
        if (!item.interrupted && !ending && toolsRunning === 0 && endsWithGoodbye(text)) {
          byeFrom = item.createdAt;
          byeAt = Date.now();
          byeBack = 0;
          byeSpoke = 0;
        } else byeAt = 0;
      } else if (byeAt > 0 && item.role === 'user') {
        if (isFarewell(text)) byeBack = Date.now();
        else byeAt = 0;
      }
      tellSaid(item.role === 'user' ? 'user' : 'model', text, item.createdAt);
    });
    ctx.room.on(RoomEvent.ParticipantDisconnected, (p: RemoteParticipant) => {
      if (caller(p) && answered) report({ event: 'participant-left', identity: p.identity, kind: p.kind === ParticipantKind.SIP ? 'phone' : 'web' });
    });
    ctx.addShutdownCallback(async () => {
      if (HANDOVER && !ending) await handOver();
      if (ending || handoverAsked || !answered || ![...ctx.room.remoteParticipants.values()].some(caller)) return;
      ending = true;
      timeline({ kind: 'error', error: 'The call was stopped on our side (the voice worker shut down); the caller heard an apology.' });
      const sorry = session.generateReply({ instructions: `Say only this, word for word: "${STOPPED_APOLOGY}"`, allowInterruptions: false });
      await Promise.race([sorry.waitForPlayout(), new Promise((resolve) => setTimeout(resolve, 6_000))]).catch(() => undefined);
    });
    ctx.addShutdownCallback(async () => {
      if (handoverAsked) return;
      await send({ event: 'room-finished' }).catch((error: unknown) => reportError("sending the call's room-finished event", error, room));
    });

    let joinedAt = Date.now();
    const here = (p: RemoteParticipant) => caller(p) && !(p.kind === ParticipantKind.SIP && ['dialing', 'ringing'].includes(p.attributes['sip.callStatus'] ?? ''));
    const joined = new Promise<void>((resolve) => {
      if ([...ctx.room.remoteParticipants.values()].some(here)) resolve();
      const arrived = (p: RemoteParticipant) => {
        if (roomFirst || !here(p)) return;
        joinedAt = Date.now();
        resolve();
      };
      ctx.room.on(RoomEvent.ParticipantConnected, arrived);
      ctx.room.on(RoomEvent.ParticipantAttributesChanged, (_changed, p) => arrived(p as RemoteParticipant));
    });

    const SLOW_FIRST_TOKEN_MS = 2_500;
    let slowSaid = '';
    type Stages = { end: number; final: number; commit: number; speechId: string | undefined; eot: string; draft: string; tokens: number[]; audible?: number; waiting?: number; still?: boolean; tools: string[]; sent: boolean };
    let stages: Stages | null = null;
    let eot = '';
    let drafts = 0;
    const speechMade = new Map<string, number>();
    const sendStages = () => {
      const s = stages;
      if (!s || s.sent) return;
      s.sent = true;
      const at = (t: number | undefined) => (t === undefined ? '-' : String(Math.round(t - s.end)));
      const tokens = s.tokens.length > 1 ? `token ${at(s.tokens[0])}, last round ${at(s.tokens.at(-1))}` : `token ${at(s.tokens[0])}`;
      const text = `stages: final ${at(s.final)}, eot ${s.eot || '-'}, commit ${at(s.commit)}, ${s.draft}, ${tokens}, audible ${at(s.audible)}${s.waiting === undefined ? '' : `, waiting ${at(s.waiting)}`}${s.tools.length ? `, ${s.tools.join(', ')}` : ''}`;
      timeline({ kind: 'tool', tool: text.slice(0, 200), ms: s.audible === undefined ? 0 : Math.max(0, Math.round(s.audible - s.end)), outcome: s.audible === undefined ? 'no reply heard' : 'done' });
    };
    if (stock) {
      session.on(voice.AgentSessionEventTypes.SpeechCreated, (event) => {
        speechMade.set(event.speechHandle.id, Date.now());
        if (event.source === 'generate_reply') drafts++;
      });
      session.on(voice.AgentSessionEventTypes.EotPrediction, (event) => {
        eot = `${event.probability.toFixed(2)}/${event.threshold.toFixed(2)} at ${Math.round(event.delayMs)}`;
      });
      session.on(
        voice.AgentSessionEventTypes.MetricsCollected,
        safely((event: voice.MetricsCollectedEvent) => {
          const m = event.metrics;
          if (m.type === 'eou_metrics') {
            sendStages();
            const end = m.lastSpeakingTimeMs > 0 ? m.lastSpeakingTimeMs : Date.now() - m.endOfUtteranceDelayMs;
            const commit = end + m.endOfUtteranceDelayMs;
            const made = m.speechId === undefined ? undefined : speechMade.get(m.speechId);
            const thrown = Math.max(0, drafts - 1);
            const draft = made !== undefined && made < commit - 20 ? `draft used ${Math.round(commit - made)} early` : 'new reply';
            stages = { end, final: end + m.transcriptionDelayMs, commit, speechId: m.speechId, eot, draft: thrown > 0 ? `${draft}, ${thrown} thrown away` : draft, tokens: [], tools: [], sent: false };
            eot = '';
            drafts = 0;
          }
          if (m.type === 'llm_metrics' && stages && m.speechId === stages.speechId && !m.cancelled && m.ttftMs > 0) stages.tokens.push(m.timestamp - m.durationMs + m.ttftMs);
          if (m.type === 'llm_metrics' && m.ttftMs > SLOW_FIRST_TOKEN_MS) {
            const slow = `${m.promptTokens}:${m.completionTokens}:${m.totalTokens}`;
            if (slow === slowSaid) return;
            slowSaid = slow;
            const thought = Math.max(0, m.totalTokens - m.promptTokens - m.completionTokens);
            timeline({ kind: 'warning', warning: `The model took ${Math.round(m.ttftMs)} ms to start (${Math.round(m.durationMs)} ms in all${m.cancelled ? ', cancelled' : ''}): prompt ${m.promptTokens} tokens (${m.promptCachedTokens} cached), reply ${m.completionTokens}, thinking ${thought}.` });
          }
        }),
      );
      toolDone = (name, ms) => {
        stages?.tools.push(`${name} ${ms}`);
      };
    }
    const heardGreeting = (): boolean => machine;
    session.on(
      voice.AgentSessionEventTypes.UserInputTranscribed,
      safely((event: voice.UserInputTranscribedEvent) => {
        if (event.transcript.trim() !== '') wordsAt = Date.now();
      }),
    );
    const agent =
      engineId === 'gemini-planner'
        ? new voice.Agent({
            instructions: `${setup.instructions}\n\n${TALKER_RULES}`,
            tools: [plannerTool({ instructions: setup.instructions, tools: setup.tools, run: runTool, heard: () => heard, timeline, project: engine.project, env: process.env }), endCall],
            chatCtx: historyOf(setup),
          })
        : Object.assign(new PipelineAgent({ instructions: setup.instructions, tools, chatCtx: historyOf(setup) }), {
            machine: heardGreeting,
            answeredAt: () => (!roomFirst ? 0 : answered ? signalAt : Number.POSITIVE_INFINITY),
            byeSince: () => (ending || byeAt === 0 ? 0 : byeFrom),
          });
    if ((!answered || taking) && !stock) session.input.setAudioEnabled(false);
    await session.start({
      agent,
      room: ctx.room,
      inputOptions: { ...(!onLiveKitCloud ? {} : { noiseCancellation: TelephonyBackgroundVoiceCancellation() }), ...(speaker.sampleRate === null ? {} : { audioSampleRate: speaker.sampleRate }) },
      ...(speaker.sampleRate === null ? {} : { outputOptions: { audioSampleRate: speaker.sampleRate } }),
    });

    let waitingNow = false;
    let replyHeardAt = 0;
    const output = session.output.audio;
    if (stock && output) {
      const pass = output.captureFrame.bind(output);
      output.captureFrame = (frame) => {
        if (!waitingNow) {
          let sum = 0;
          for (const sample of frame.data) sum += sample * sample;
          if (Math.sqrt(sum / Math.max(1, frame.data.length)) > 500) {
            const now = Date.now();
            replyHeardAt = now;
            const s = stages;
            if (s && s.audible === undefined && now > s.commit) {
              s.audible = now;
              setTimeout(safely(() => (stages === s ? sendStages() : undefined)), 4_000);
            }
          }
        }
        return pass(frame);
      };
    }
    const voiceOut = stock && 'session' in speaker ? speaker.linesVoice : undefined;
    let missedLine = false;
    const lineMissed = (error: unknown): void => {
      if (missedLine) return;
      missedLine = true;
      timeline({ kind: 'warning', warning: `A line made ahead (the opening or a waiting line) could not be made: the opening is made as it is said, and a wait whose line is missing gets "One moment." or nothing. ${error instanceof Error ? error.message : String(error)}`.slice(0, 500) });
    };
    const premakeOpening = (): void => {
      if (voiceOut && setup.opening.trim() !== '' && !opening && !opened)
        void premade(voiceOut, setup.opening)
          .then((audio) => {
            if (!opening && !opened) openingAudio = audio;
          })
          .catch(lineMissed);
    };
    const own = setup.openingFromPrompt;
    const brain = agent instanceof PipelineAgent && 'session' in speaker && speaker.session.llm instanceof llm.LLM ? speaker.session.llm : null;
    const brief = own && brain && setup.instructions.endsWith(own.heard) && setup.opening.endsWith(own.line) ? setup.instructions.slice(0, -own.heard.length) : null;
    if (own && brain && brief !== null) {
      const asked = Date.now();
      const mine = new AbortController();
      writing = mine;
      written = (async () => {
        const line = await openingFromPrompt(brain, brief, languageName(setup.language), own.line, mine.signal);
        if (mine.signal.aborted || opened || closed) return;
        if (line === null) throw new Error('the model gave no single short line');
        writing = null;
        if (line === own.line) return premakeOpening();
        const said = `${setup.opening.slice(0, -own.line.length)}${line}`;
        const instructions = `${brief}${own.heard.replace(`"${setup.opening}"`, () => `"${said}"`)}`;
        setup.opening = said;
        setup.instructions = instructions;
        void agent.updateInstructions(instructions).catch(() => undefined);
        timeline({ kind: 'tool', tool: 'opening written from the instructions', ms: Date.now() - asked, outcome: 'done' });
        premakeOpening();
      })().catch((error: unknown) => {
        if (mine.signal.aborted) return;
        writing = null;
        timeline({ kind: 'warning', warning: `The opening could not be written from the instructions (${error instanceof Error ? error.message : String(error)}), so the call opens with "${own.line}".`.slice(0, 500) });
        premakeOpening();
      });
    } else premakeOpening();
    const lines = voiceOut ? waitingLines(voiceOut, `${engineId}|${parts ? mouthKey(parts, setup, process.env) : setup.voice}|${setup.language}`, setup.language, lineMissed) : null;
    const sayWaiting = (id: string): Promise<void> | null => {
      const line = lines?.take(id);
      if (!line || closed) return null;
      waitingNow = true;
      return session
        .say(line.text, { audio: line.audio, allowInterruptions: true, addToChatCtx: false })
        .waitForPlayout()
        .catch(() => undefined)
        .finally(() => {
          waitingNow = false;
        });
    };
    if (lines) {
      toolStarted = (name, input, started) => {
        const turn = stages;
        if (turn?.waiting !== undefined) return;
        const silent = (since: number) => !ending && !machine && !closed && stages === turn && replyHeardAt < since && session.agentState !== 'speaking' && session.userState !== 'speaking';
        setTimeout(
          safely(() => {
            if (toolsRunning === 0 || !silent(turn?.commit ?? started) || turn?.waiting !== undefined) return;
            if (turn) turn.waiting = Date.now();
            void sayWaiting(lineFor(name, input))?.then(() => {
              const ended = Date.now();
              setTimeout(
                safely(() => {
                  if (!silent(ended) || turn?.still === true) return;
                  if (turn) turn.still = true;
                  void sayWaiting('still');
                }),
                3_000,
              );
            });
          }),
          WAIT_LINE_AFTER_MS,
        );
      };
    }
    if (roomFirst) {
      if (!(await answer)) {
        ending = true;
        ctx.shutdown('the call ended before the person answered');
        return;
      }
      joinedAt = signalAt;
    } else await joined;
    const watchdog = setInterval(
      safely(() => {
        if (!watched || ending || !opened || lastVoiceAt === null || Date.now() - lastVoiceAt < STALL_MS || toolsRunning > 0 || session.agentState === 'speaking') return;
        lastVoiceAt = null;
        timeline({ kind: 'error', error: `No reply ${STALL_MS / 1000} s after the caller spoke; the agent was asked to answer.` });
        void stopSpeaking().then(
          safely(() => {
            session.generateReply({ instructions: 'Answer what they just said, then carry on with the call.' });
          }),
        );
      }),
      1_000,
    );
    ctx.addShutdownCallback(() => Promise.resolve(clearInterval(watchdog)));
    const reachedMachine = () => {
      if (machine) return;
      machine = true;
      clearInterval(watchdog);
      timeline({ kind: 'tool', tool: 'answering-machine-detection', ms: Date.now() - joinedAt, outcome: 'machine' });
      void (async () => {
        await stopSpeaking();
        if (setup.voicemail !== null) {
          if (canSay) await session.say(setup.voicemail, { allowInterruptions: false, addToChatCtx: false }).waitForPlayout();
          else await session.generateReply({ instructions: `You reached voicemail and the beep has gone. Say this message word for word, then stop: "${setup.voicemail}"`, allowInterruptions: false }).waitForPlayout();
          await send({ event: 'said', from: 'agent', text: setup.voicemail }).catch((error: unknown) => reportError("sending the voicemail's words to the transcript", error, room));
        }
        await send({ event: 'voicemail', category: 'machine-vm', left: setup.voicemail !== null, seconds: (Date.now() - joinedAt) / 1000 });
      })().catch((error: unknown) => timeline({ kind: 'error', error: (error instanceof Error ? error.message : String(error)).slice(0, 500) }));
    };
    const machineSignalled = () => {
      if (signals.machine && setup.direction === 'outbound' && !machine) reachedMachine();
    };
    onSignal.push(machineSignalled);
    machineSignalled();
    if (roomFirst) report({ event: 'live' });
    else await send({ event: 'live' });
    let handedIn = false;
    if (handingFrom !== undefined) {
      await new Promise<void>((resolve) => {
        if (!ctx.room.remoteParticipants.has(handingFrom.identity)) {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, HANDOVER_TAKE_MS);
        ctx.room.on(RoomEvent.ParticipantDisconnected, (p: RemoteParticipant) => {
          if (p.identity !== handingFrom.identity) return;
          clearTimeout(timer);
          resolve();
        });
      });
      const told = await send({ event: 'history' }).catch((): Record<string, unknown> => ({}));
      const lines = (told['result'] as { history?: { role: 'user' | 'assistant'; text: string }[] } | undefined)?.history ?? [];
      if (lines.length > 0) {
        const so = llm.ChatContext.empty();
        for (const line of lines) so.addMessage({ role: line.role, content: line.text });
        await agent.updateChatCtx(so).catch(() => undefined);
      }
      taking = false;
      handedIn = true;
      opened = true;
      openedAt = Date.now();
      openingAsked = true;
      if (agent instanceof PipelineAgent) agent.held = false;
      hearCaller(true);
      timeline({ kind: 'tool', tool: 'took the call over', ms: Math.max(0, Date.now() - joinedAt), outcome: 'done' });
      if (lines.at(-1)?.role === 'user' && !closed) session.generateReply();
    }
    if (!handedIn) {
      if (setup.direction === 'outbound' && (agent instanceof PipelineAgent || roomFirst)) {
        const liveAt = roomFirst ? joinedAt : Date.now();
        const due = () => (lastVoiceAt === null ? Date.now() - liveAt >= 700 : Date.now() - Math.max(lastVoiceAt, callerLoudAt) >= 350);
        if (roomFirst && !spoke && due()) sayOpening();
        const waiting = setInterval(
          safely(() => {
            if (spoke || openingAsked || machine || ending || closed) return clearInterval(waiting);
            if (due()) {
              clearInterval(waiting);
              sayOpening();
            }
          }),
          50,
        );
      } else {
        if (setup.direction === 'outbound') await new Promise((resolve) => setTimeout(resolve, 1_000));
        if (!openingAsked && !machine && (setup.direction === 'inbound' || (!spoke && lastVoiceAt === null))) sayOpening();
      }
    }
    setTimeout(
      safely(() => {
      if (spoke || openingAsked || machine || ending) return;
      timeline({ kind: 'error', error: `Nothing said ${Math.round((Date.now() - joinedAt) / 1000)} s after they joined (session ${session.agentState}); the opening is said now.` });
      sayOpening();
      }),
      roomFirst ? Math.max(0, 2_500 - (Date.now() - joinedAt)) : 2_500,
    );
    let promptedAt = 0;
    const listening = setInterval(
      safely(() => {
      const quiet = setup.silence;
      if (!quiet || !opened || machine || ending || byeAt > 0 || toolsRunning > 0 || session.agentState !== 'listening') return;
      if (wordsAt > agentStoppedAt) return;
      const heardAt = Math.max(callerLoudAt, wordsAt);
      if (promptedAt > 0 && heardAt > promptedAt) promptedAt = 0;
      const since = Math.max(heardAt, agentStoppedAt, openedAt, promptedAt);
      if (Date.now() - since < quiet.seconds * 1000 * (promptedAt > 0 ? 2 : 1)) return;
      if (promptedAt === 0) {
        promptedAt = Date.now();
        timeline({ kind: 'tool', tool: 'silence', ms: Date.now() - since, outcome: 'prompted' });
        speak(quiet.prompt, true);
        return;
      }
      timeline({ kind: 'tool', tool: 'silence', ms: Date.now() - since, outcome: 'goodbye' });
      speak(quiet.goodbye, false);
      void hangUp(3_000);
      }),
      1_000,
    );
    ctx.addShutdownCallback(() => Promise.resolve(clearInterval(listening)));
    const byeWatch = setInterval(
      safely(() => {
        if (byeAt === 0) return;
        if (ending || machine || closed || toolsRunning > 0 || Date.now() - byeAt > BYE_LONGEST_MS) {
          byeAt = 0;
          return;
        }
        if (session.agentState === 'speaking') {
          byeSpoke = Date.now();
          return;
        }
        if (session.userState === 'speaking' || wordsAt > (byeBack > 0 ? byeBack + 500 : byeAt)) return;
        if (Date.now() - Math.max(byeAt, byeBack, wordsAt, byeSpoke) < (byeBack > 0 ? BYE_AFTER_THEIRS_MS : BYE_WAIT_MS)) return;
        byeAt = 0;
        timeline({ kind: 'tool', tool: 'end_call', ms: 0, outcome: byeBack > 0 ? 'by the code: both said goodbye' : 'by the code after its goodbye' });
        void hangUp(0);
      }),
      200,
    );
    ctx.addShutdownCallback(() => Promise.resolve(clearInterval(byeWatch)));
    if (setup.maxSeconds !== undefined) {
      const longest = setTimeout(
        safely(() => {
        if (ending || machine) return;
        timeline({ kind: 'warning', warning: `The call reached its longest length (${Math.round((setup.maxSeconds ?? 0) / 60)} min); the agent said goodbye.` });
        void stopSpeaking().then(safely(() => void speak(TIME_UP, false)));
        void hangUp(3_000);
      }), Math.max(5_000, (setup.maxSeconds - 6) * 1000 - (Date.now() - joinedAt)));
      ctx.addShutdownCallback(() => Promise.resolve(clearTimeout(longest)));
    }
  },
});
