// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { GoogleGenAI, Modality, type LiveServerMessage, type Session } from '@google/genai';
import { stt, type APIConnectOptions, type LanguageCode } from '@livekit/agents';

const MODEL = 'gemini-3.5-transcribe-live';
const SAMPLE_RATE = 16_000;
const SPEECH_RMS = 500;
const START_LOUD_MS = 60;
const END_QUIET_MS = 200;
const LONGEST_MS = 15_000;
const WORDS_WAIT_MS = 2_000;

export class GoogleSTT extends stt.STT {
  label = 'google.gemini-transcribe';
  readonly #language: string;
  readonly #project: string;
  readonly #vocabulary: string[];

  constructor(o: { language: string; project: string; vocabulary?: string[] }) {
    super({ streaming: true, interimResults: true, alignedTranscript: false });
    this.#language = o.language.includes('-') ? o.language : o.language === 'en' ? 'en-US' : o.language;
    this.#project = o.project;
    this.#vocabulary = o.vocabulary ?? [];
  }

  protected _recognize(): Promise<stt.SpeechEvent> {
    return Promise.reject(new Error('Gemini Transcribe Live only streams'));
  }

  stream(options?: { connOptions?: APIConnectOptions }): stt.SpeechStream {
    return new Heard(this, { language: this.#language, project: this.#project, vocabulary: this.#vocabulary }, options?.connOptions);
  }
}

class Heard extends stt.SpeechStream {
  label = 'google.gemini-transcribe.stream';
  readonly #o: { language: string; project: string; vocabulary: string[] };

  constructor(owner: GoogleSTT, o: { language: string; project: string; vocabulary: string[] }, connOptions?: APIConnectOptions) {
    super(owner, SAMPLE_RATE, connOptions);
    this.#o = o;
  }

  #event(type: stt.SpeechEventType, text = ''): stt.SpeechEvent {
    return { type, alternatives: [{ language: this.#o.language as LanguageCode, text, startTime: 0, endTime: 0, confidence: 1 }] };
  }

  protected async run(): Promise<void> {
    const ai = new GoogleGenAI({ vertexai: true, project: this.#o.project, location: 'global' });
    let session: Session | null = null;
    let interim = '';
    let awaitingEnd = false;
    let endedAt = 0;
    const finish = (text: string) => {
      if (text) this.queue.put(this.#event(stt.SpeechEventType.FINAL_TRANSCRIPT, text));
      if (awaitingEnd) this.queue.put(this.#event(stt.SpeechEventType.END_OF_SPEECH, text));
      awaitingEnd = false;
      interim = '';
    };
    const onmessage = (m: LiveServerMessage) => {
      const sc = m.serverContent;
      if (!sc) return;
      const partial = sc.interimInputTranscription?.text?.trim();
      if (partial) {
        interim = partial;
        this.queue.put(this.#event(stt.SpeechEventType.INTERIM_TRANSCRIPT, partial));
      }
      const final = sc.inputTranscription?.text?.trim();
      if (final) finish(final);
      else if ((sc.turnComplete || sc.generationComplete) && awaitingEnd) finish(interim);
    };
    const open = async () =>
      ai.live.connect({
        model: MODEL,
        config: {
          responseModalities: [Modality.TEXT],
          inputAudioTranscription: { languageCodes: [this.#o.language], ...(this.#o.vocabulary.length ? { customVocabulary: this.#o.vocabulary } : {}) },
          realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
        },
        callbacks: { onmessage, onerror: () => undefined, onclose: () => (session = null) },
      });

    let speaking = false;
    let loudMs = 0;
    let quietMs = 0;
    let spokenMs = 0;
    for await (const frame of this.input) {
      if (this.abortController.signal.aborted) break;
      if (typeof frame === 'symbol') continue;
      if (awaitingEnd && Date.now() - endedAt > WORDS_WAIT_MS) finish(interim);
      session ??= await open();
      const ms = (frame.samplesPerChannel / frame.sampleRate) * 1_000;
      let sum = 0;
      for (let i = 0; i < frame.data.length; i++) sum += (frame.data[i] ?? 0) ** 2;
      const loud = Math.sqrt(sum / Math.max(1, frame.data.length)) > SPEECH_RMS;
      if (!speaking) {
        loudMs = loud ? loudMs + ms : 0;
        if (loudMs >= START_LOUD_MS) {
          speaking = true;
          quietMs = 0;
          spokenMs = 0;
          awaitingEnd = false;
          session.sendRealtimeInput({ activityStart: {} });
          this.queue.put(this.#event(stt.SpeechEventType.START_OF_SPEECH));
        }
      }
      session.sendRealtimeInput({ audio: { data: Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength).toString('base64'), mimeType: `audio/pcm;rate=${SAMPLE_RATE}` } });
      if (speaking) {
        spokenMs += ms;
        quietMs = loud ? 0 : quietMs + ms;
        if (quietMs >= END_QUIET_MS || spokenMs >= LONGEST_MS) {
          speaking = false;
          loudMs = 0;
          awaitingEnd = true;
          endedAt = Date.now();
          session.sendRealtimeInput({ activityEnd: {} });
        }
      }
    }
    session?.close();
  }
}
