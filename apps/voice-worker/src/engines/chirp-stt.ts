// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { v2 } from '@google-cloud/speech';
import { stt, type APIConnectOptions, type LanguageCode } from '@livekit/agents';
import { reportError } from '../log.ts';

const SAMPLE_RATE = 16_000;
const LOCATION = 'us';

let shared: v2.SpeechClient | null = null;
const client = () => (shared ??= new v2.SpeechClient({ apiEndpoint: `${LOCATION}-speech.googleapis.com` }));

export class ChirpSTT extends stt.STT {
  label = 'google.chirp-3';
  readonly #language: string;
  readonly #project: string;

  constructor(o: { language: string; project: string }) {
    super({ streaming: true, interimResults: true, alignedTranscript: false });
    this.#language = o.language.includes('-') ? o.language : o.language === 'en' ? 'en-US' : o.language;
    this.#project = o.project;
  }

  protected _recognize(): Promise<stt.SpeechEvent> {
    return Promise.reject(new Error('Chirp 3 here only streams'));
  }

  stream(options?: { connOptions?: APIConnectOptions }): stt.SpeechStream {
    return new Heard(this, this.#language, this.#project, options?.connOptions);
  }
}

class Heard extends stt.SpeechStream {
  label = 'google.chirp-3.stream';
  readonly #language: string;
  readonly #project: string;

  constructor(owner: ChirpSTT, language: string, project: string, connOptions?: APIConnectOptions) {
    super(owner, SAMPLE_RATE, connOptions);
    this.#language = language;
    this.#project = project;
  }

  #event(type: stt.SpeechEventType, text = ''): stt.SpeechEvent {
    return { type, alternatives: [{ language: this.#language as LanguageCode, text, startTime: 0, endTime: 0, confidence: 1 }] };
  }

  protected async run(): Promise<void> {
    let call: ReturnType<v2.SpeechClient['_streamingRecognize']> | null = null;
    const open = () => {
      const next = client()._streamingRecognize();
      next.on('data', (r: { speechEventType?: string; results?: { isFinal?: boolean; alternatives?: { transcript?: string }[] }[] }) => {
        if (r.speechEventType === 'SPEECH_ACTIVITY_BEGIN') this.queue.put(this.#event(stt.SpeechEventType.START_OF_SPEECH));
        for (const res of r.results ?? []) {
          const text = res.alternatives?.[0]?.transcript?.trim() ?? '';
          if (!text) continue;
          if (res.isFinal) {
            this.queue.put(this.#event(stt.SpeechEventType.FINAL_TRANSCRIPT, text));
            this.queue.put(this.#event(stt.SpeechEventType.END_OF_SPEECH, text));
          } else this.queue.put(this.#event(stt.SpeechEventType.INTERIM_TRANSCRIPT, text));
        }
      });
      const drop = () => {
        if (call === next) call = null;
      };
      next.on('error', (error: Error) => {
        reportError('Chirp 3 stream', error);
        drop();
      });
      next.on('end', drop);
      next.write({
        recognizer: `projects/${this.#project}/locations/${LOCATION}/recognizers/_`,
        streamingConfig: {
          config: { explicitDecodingConfig: { encoding: 'LINEAR16', sampleRateHertz: SAMPLE_RATE, audioChannelCount: 1 }, model: 'chirp_3', languageCodes: [this.#language] },
          streamingFeatures: { interimResults: true, enableVoiceActivityEvents: true, endpointingSensitivity: 'ENDPOINTING_SENSITIVITY_SHORT' },
        },
      });
      return next;
    };
    for await (const frame of this.input) {
      if (this.abortController.signal.aborted) break;
      if (typeof frame === 'symbol') continue;
      call ??= open();
      call.write({ audio: Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength) });
    }
    call?.end();
  }
}
