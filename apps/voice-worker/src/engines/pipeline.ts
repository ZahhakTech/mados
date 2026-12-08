// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { inference, llm, stt, tts, type voice } from '@livekit/agents';
import * as deepgram from '@livekit/agents-plugin-deepgram';
import * as elevenlabs from '@livekit/agents-plugin-elevenlabs';
import * as fishaudio from '@livekit/agents-plugin-fishaudio';
import * as google from '@livekit/agents-plugin-google';
import type { CallSetup, VoiceEngine } from '../call.ts';
import { ChirpSTT } from './chirp-stt.ts';
import { elevenDefaultVoice } from './elevenlabs-voices.ts';
import { GoogleSTT } from './google-stt.ts';
import { GoogleTTS } from './google-tts.ts';
import { brainFetch } from './llm-capture.ts';

const KEYTERMS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday', 'tomorrow', 'today', 'AM', 'PM', 'book', 'appointment'];

export const PIPELINE_ENGINES = ['pipeline', 'pipeline-fish', 'pipeline-gemini-tts', 'pipeline-elevenlabs-v4-turbo', 'pipeline-elevenlabs-v4'] as const;
export type PipelineEngine = (typeof PIPELINE_ENGINES)[number];
export const isPipeline = (id: VoiceEngine): id is PipelineEngine => (PIPELINE_ENGINES as readonly string[]).includes(id);

const ELEVEN_MODELS: Partial<Record<VoiceEngine, string>> = { 'pipeline-elevenlabs-v4-turbo': 'eleven_v4_turbo', 'pipeline-elevenlabs-v4': 'eleven_v4' };

const FALLBACK_BRAIN = 'gemini-3.8-flash';

export const brainOf = (setup: CallSetup, env: NodeJS.ProcessEnv): string => env['PIPELINE_LLM_FORCE'] ?? setup.brain ?? env['PIPELINE_LLM'] ?? FALLBACK_BRAIN;

export function thinkingOf(brain: string, env: NodeJS.ProcessEnv): string | null {
  if (brain.includes('lite')) return null;
  return env['PIPELINE_LLM_THINKING'] ?? (brain.startsWith('gemini-3.6') ? 'MINIMAL' : 'LOW');
}

export type Mouth = { by: 'google' | 'gemini' | 'fish' } | { by: 'elevenlabs'; model: string; voice: string };

export interface PipelineParts {
  hearing: 'deepgram-flux' | 'chirp-3' | 'gemini-transcribe';
  brain: string;
  thinking: string | null;
  mouth: Mouth;
  fellBack: string[];
}

export function partsOf(setup: CallSetup, env: NodeJS.ProcessEnv, engine: PipelineEngine, voiceState: 'held' | 'missing' | 'refused' | 'unknown' = 'unknown'): PipelineParts {
  const fellBack: string[] = [];
  let hearing: PipelineParts['hearing'] = setup.hearing ?? 'chirp-3';
  if (env['PIPELINE_STT'] === 'deepgram-flux') hearing = 'deepgram-flux';
  else if (hearing === 'deepgram-flux' && !env['DEEPGRAM_API_KEY']) {
    fellBack.push('Deepgram Flux cannot hear on this voice worker (it has no Deepgram key), so this call hears with Chirp 3.');
    hearing = 'chirp-3';
  } else if (hearing === 'deepgram-flux' && !/^en(-|$)/i.test(setup.language)) {
    fellBack.push(`Deepgram Flux hears English here, and this call is in ${setup.language}, so it hears with Chirp 3.`);
    hearing = 'chirp-3';
  }
  const brain = brainOf(setup, env);
  const eleven = ELEVEN_MODELS[engine];
  let mouth: Mouth;
  if (env['PIPELINE_TTS'] === 'elevenlabs') mouth = { by: 'elevenlabs', model: env['ELEVEN_MODEL'] ?? 'eleven_v4_turbo', voice: elevenDefaultVoice(env) };
  else if (eleven !== undefined) {
    if (!env['ELEVEN_API_KEY']) {
      fellBack.push(`ElevenLabs cannot speak on this voice worker (it has no ElevenLabs key), so this call speaks with Chirp 3 HD in ${setup.voice}.`);
      mouth = { by: 'google' };
    } else if (voiceState === 'refused') {
      fellBack.push(`ElevenLabs refused this voice worker's key, so this call speaks with Chirp 3 HD in ${setup.voice}.`);
      mouth = { by: 'google' };
    } else if (setup.elevenVoice !== undefined && voiceState === 'missing') {
      fellBack.push(`The ElevenLabs account no longer holds the voice ${setup.elevenVoice}, so this call speaks in ElevenLabs' default voice.`);
      mouth = { by: 'elevenlabs', model: eleven, voice: elevenDefaultVoice(env) };
    } else mouth = { by: 'elevenlabs', model: eleven, voice: setup.elevenVoice ?? elevenDefaultVoice(env) };
  } else mouth = { by: engine === 'pipeline-fish' ? 'fish' : engine === 'pipeline-gemini-tts' ? 'gemini' : 'google' };
  return { hearing, brain, thinking: thinkingOf(brain, env), mouth, fellBack };
}

export function partsLine(parts: PipelineParts, setup: CallSetup, env: NodeJS.ProcessEnv): string {
  const hearing = parts.hearing === 'deepgram-flux' ? `deepgram-flux (turn by ${turnByFlux(parts, env) ? 'flux' : 'detector'})` : parts.hearing;
  const brain = `${parts.brain}${parts.thinking ? ` ${parts.thinking}` : ''}${env['PIPELINE_LLM_VERTEX'] === '0' ? ' (Gemini API)' : ''}`;
  const m = parts.mouth;
  const voice = m.by === 'elevenlabs' ? `ElevenLabs ${m.model} ${m.voice}` : m.by === 'fish' ? 'fish' : m.by === 'gemini' ? `Gemini 3.8 Flash-Lite TTS ${setup.voice}` : `Chirp 3 HD ${setup.voice}`;
  return `parts: hearing ${hearing}, brain ${brain}, voice ${voice}`.slice(0, 200);
}

export function mouthKey(parts: PipelineParts, setup: CallSetup, env: NodeJS.ProcessEnv): string {
  const m = parts.mouth;
  return m.by === 'elevenlabs' ? `elevenlabs:${m.model}:${m.voice}` : m.by === 'fish' ? `fish:${env['FISH_VOICE_ID'] ?? ''}` : `${m.by}:${setup.voice}`;
}

const turnByFlux = (parts: PipelineParts, env: NodeJS.ProcessEnv): boolean => parts.hearing === 'deepgram-flux' && env['PIPELINE_TURN'] !== 'detector';
const fluxAlone = (parts: PipelineParts, env: NodeJS.ProcessEnv): boolean => turnByFlux(parts, env) && env['PIPELINE_VAD'] !== 'on';
const num = (value: string | undefined, otherwise: number): number => (value === undefined || value === '' || Number.isNaN(Number(value)) ? otherwise : Number(value));

function onceDown(adapter: object, event: string, primary: object, say: () => void): void {
  let said = false;
  (adapter as { on(event: string, listener: (e: Record<string, unknown>) => void): unknown }).on(event, (e) => {
    if (said || e['available'] !== false || !Object.values(e).includes(primary)) return;
    said = true;
    say();
  });
}

export function pipeline(
  setup: CallSetup,
  env: NodeJS.ProcessEnv,
  vertex: { project: string },
  engine: PipelineEngine,
  voiceState: 'held' | 'missing' | 'refused' | 'unknown' = 'unknown',
  noted: (warning: string) => void = () => undefined,
): { session: voice.AgentSessionOptions; sampleRate: number | null; parts: PipelineParts; linesVoice: tts.TTS } {
  const parts = partsOf(setup, env, engine, voiceState);
  const flux = parts.hearing === 'deepgram-flux';
  const duringCall = env['PIPELINE_FALLBACK_DURING_CALL'] === 'on';
  const m = parts.mouth;
  const chirp = () => new ChirpSTT({ language: setup.language, project: vertex.project });
  let ears: stt.STT = parts.hearing === 'gemini-transcribe' ? new GoogleSTT({ language: setup.language, project: vertex.project, vocabulary: KEYTERMS }) : chirp();
  if (flux) {
    const primary = new deepgram.STTv2({
      apiKey: env['DEEPGRAM_API_KEY'] ?? '',
      model: 'flux-general-en',
      keyterms: KEYTERMS,
      eotThreshold: num(env['FLUX_EOT'], 0.7),
      eagerEotThreshold: num(env['FLUX_EAGER_EOT'], 0.5),
      eotTimeoutMs: num(env['FLUX_EOT_TIMEOUT_MS'], 3_000),
    });
    if (duringCall) {
      ears = new stt.FallbackAdapter({ sttInstances: [primary, chirp()], maxRetryPerSTT: 0, attemptTimeoutMs: 5_000, retryIntervalMs: 500 });
      onceDown(ears, 'stt_availability_changed', primary, () => noted('Deepgram Flux stopped answering during the call, so the rest of it hears with Chirp 3.'));
    } else ears = primary;
  }
  const brain = brainFor(parts, env, vertex, noted);
  const voiceAlone = (): tts.TTS =>
    m.by === 'fish'
      ? new fishaudio.TTS({ apiKey: env['FISH_API_KEY'] ?? '', model: env['FISH_TTS_MODEL'] ?? 's2.1-pro', latencyMode: 'low', ...(env['FISH_VOICE_ID'] ? { voiceId: env['FISH_VOICE_ID'] } : {}) })
      : m.by === 'gemini'
        ? geminiTTS(setup, env, vertex)
        : m.by === 'elevenlabs'
          ? new elevenlabs.TTS({ apiKey: env['ELEVEN_API_KEY'] ?? '', model: m.model, voiceId: m.voice })
          : new GoogleTTS(setup.voice, setup.language);
  let mouth = voiceAlone();
  if (m.by === 'elevenlabs' && duringCall) {
    const primary = mouth;
    mouth = new tts.FallbackAdapter({ ttsInstances: [primary, new GoogleTTS(setup.voice, setup.language)], maxRetryPerTTS: 0, recoveryDelayMs: 600_000 });
    onceDown(mouth, 'tts_availability_changed', primary, () => noted(`ElevenLabs stopped answering during the call, so it speaks with Chirp 3 HD in ${setup.voice}.`));
  }
  const linesVoice = voiceAlone();
  linesVoice.on('error', () => undefined);
  return {
    session: {
      stt: ears,
      vad: fluxAlone(parts, env) ? null : new inference.VAD(),
      llm: brain,
      tts: mouth,
      turnDetection: turnByFlux(parts, env) ? 'stt' : new inference.TurnDetector({ version: 'v1-mini' }),
      turnHandling: {
        preemptiveGeneration: { enabled: true, preemptiveTts: true },
        interruption: { falseInterruptionTimeout: num(env['PIPELINE_HOLD_MS'], 800), ...(fluxAlone(parts, env) ? { mode: (env['PIPELINE_INTERRUPT'] ?? 'vad') as 'vad' | 'adaptive' } : {}) },
        endpointing: turnByFlux(parts, env) ? { minDelay: num(env['PIPELINE_MIN_DELAY_MS'], 50), maxDelay: 2_500 } : { minDelay: num(env['PIPELINE_MIN_DELAY_MS'], 400), maxDelay: 2_500 },
      },
    },
    sampleRate: null,
    parts,
    linesVoice,
  };
}

export function brainRoutes(env: NodeJS.ProcessEnv, model = ''): (string | null)[] {
  if (env['PIPELINE_LLM_VERTEX'] === '0') return [null];
  const first = env['PIPELINE_LLM_LOCATION'] ?? 'us';
  const second = first === 'us' ? 'global' : 'us';
  const failed = (location: string): number => routeFailed.get(`${model}@${location}`) ?? 0;
  return failed(first) > failed(second) ? [second, first] : [first, second];
}

const routeFailed = new Map<string, number>();
const ROUTE_REST_MS = 60_000;

const BRAIN_HEADERS_MS = 2_500;

export function brainFor(parts: PipelineParts, env: NodeJS.ProcessEnv, vertex: { project: string }, noted: (warning: string) => void): llm.LLM {
  const routes = brainRoutes(env, parts.brain);
  const first = routes[0] ?? null;
  const fallback = env['PIPELINE_BRAIN_FALLBACK'] !== 'off';
  const entries = (fallback ? routes : [first]).map((location) => ({ model: parts.brain, thinking: parts.thinking, location }));
  if (fallback && parts.brain !== FALLBACK_BRAIN) entries.push({ model: FALLBACK_BRAIN, thinking: 'LOW', location: first });
  const headersMs = num(env['PIPELINE_LLM_HEADERS_MS'], BRAIN_HEADERS_MS);
  const capture = env['PIPELINE_LLM_CAPTURE'] === 'on';
  let firstLate = false;
  let tookOver = false;
  const llms = entries.map(
    (entry, at) =>
      new google.LLM({
        model: entry.model,
        ...(entry.location === null ? { vertexai: false, apiKey: env['GEMINI_API_KEY'] ?? '' } : { vertexai: true, project: vertex.project, location: entry.location }),
        ...(entry.thinking === null ? {} : { thinkingConfig: { thinkingLevel: entry.thinking as never } }),
        httpOptions: {
          fetch: brainFetch({
            ...(at === entries.length - 1 || entry.location === null ? {} : { resting: () => Date.now() - (routeFailed.get(`${entry.model}@${String(entry.location)}`) ?? 0) < ROUTE_REST_MS }),
            headersMs: at === entries.length - 1 ? null : headersMs,
            capture,
            late: () => {
              if (at === 0) firstLate = true;
            },
            ...(entry.model === parts.brain
              ? {}
              : {
                  sent: () => {
                    if (tookOver) return;
                    tookOver = true;
                    noted(`${parts.brain} failed to answer during the call, so Gemini 3.8 Flash answers in its place.`);
                  },
                }),
          }),
        },
      }),
  );
  const head = llms[0];
  if (head === undefined) throw new Error('The brain has no route.');
  if (llms.length === 1) return head;
  const brain = new llm.FallbackAdapter({ llms, attemptTimeout: 10, maxRetryPerLLM: 0 });
  (brain as unknown as { on(event: string, listener: (e: Record<string, unknown>) => void): unknown }).on('llm_availability_changed', (e) => {
    if (e['available'] !== false) return;
    const entry = entries[llms.findIndex((l) => Object.values(e).includes(l))];
    if (entry && entry.location !== null) routeFailed.set(`${entry.model}@${entry.location}`, Date.now());
  });
  if (entries[1]?.model === parts.brain && entries[1].location !== null)
    onceDown(brain, 'llm_availability_changed', head, () => {
      noted(`Google's ${String(first)} endpoint ${firstLate ? `did not answer within ${headersMs / 1000} s` : 'failed to answer'}, so the reply was asked of its ${String(entries[1]?.location)} endpoint.`);
    });
  return brain;
}

function geminiTTS(setup: CallSetup, env: NodeJS.ProcessEnv, vertex: { project: string }): google.beta.TTS {
  const model = env['GEMINI_TTS_MODEL'] ?? 'gemini-3.8-flash-lite-tts';
  return env['GEMINI_TTS_VERTEX'] === '0'
    ? new google.beta.TTS({ model, voiceName: setup.voice, vertexai: false, apiKey: env['GEMINI_API_KEY'] ?? '' })
    : new google.beta.TTS({ model, voiceName: setup.voice, vertexai: true, project: vertex.project, location: env['GEMINI_TTS_LOCATION'] ?? 'global' });
}
