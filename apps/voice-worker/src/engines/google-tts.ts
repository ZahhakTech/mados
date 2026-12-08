// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { TextToSpeechClient } from '@google-cloud/text-to-speech';
import { AudioByteStream, shortuuid, tts, type APIConnectOptions } from '@livekit/agents';

const SAMPLE_RATE = 24_000;

export function chirpVoice(voice: string, language: string): string {
  const locale = language.includes('-') ? language : language === 'en' ? 'en-US' : `${language}-${language.toUpperCase()}`;
  return `${locale}-Chirp3-HD-${voice}`;
}

let shared: TextToSpeechClient | null = null;
const client = () => (shared ??= new TextToSpeechClient());

const samples = new Map<string, Buffer>();

export async function voiceSample(voice: string, language: string): Promise<Buffer> {
  const name = chirpVoice(voice, language);
  const kept = samples.get(name);
  if (kept) return kept;
  const [answer] = await client().synthesizeSpeech({
    input: { text: "Hi, it's the assistant from the practice. I've got Tuesday at four or Thursday at ten, which suits you better?" },
    voice: { languageCode: name.split('-').slice(0, 2).join('-'), name },
    audioConfig: { audioEncoding: 'LINEAR16', sampleRateHertz: SAMPLE_RATE },
  });
  const audio = answer.audioContent;
  const wav = typeof audio === 'string' ? Buffer.from(audio, 'base64') : Buffer.from(audio ?? new Uint8Array());
  samples.set(name, wav);
  return wav;
}

export class GoogleTTS extends tts.TTS {
  label = 'google.chirp3';
  readonly voiceName: string;
  readonly languageCode: string;

  constructor(voice: string, language: string) {
    super(SAMPLE_RATE, 1, { streaming: true });
    this.voiceName = chirpVoice(voice, language);
    this.languageCode = this.voiceName.split('-').slice(0, 2).join('-');
  }

  synthesize(text: string, connOptions?: APIConnectOptions, abortSignal?: AbortSignal): tts.ChunkedStream {
    return new OneShot(text, this, connOptions, abortSignal);
  }

  stream(): tts.SynthesizeStream {
    return new Streamed(this);
  }
}

export function pcmOf(wav: Buffer): Buffer {
  if (wav.subarray(0, 4).toString('latin1') !== 'RIFF') return wav;
  const data = wav.indexOf('data', 12, 'latin1');
  return data < 0 ? wav.subarray(44) : wav.subarray(data + 8);
}

class OneShot extends tts.ChunkedStream {
  label = 'google.chirp3.chunked';
  readonly #tts: GoogleTTS;
  constructor(text: string, voice: GoogleTTS, connOptions?: APIConnectOptions, abortSignal?: AbortSignal) {
    super(text, voice, connOptions, abortSignal);
    this.#tts = voice;
  }
  protected async run(): Promise<void> {
    const [answer] = await client().synthesizeSpeech({
      input: { text: this.inputText },
      voice: { languageCode: this.#tts.languageCode, name: this.#tts.voiceName },
      audioConfig: { audioEncoding: 'LINEAR16', sampleRateHertz: SAMPLE_RATE },
    });
    const requestId = shortuuid();
    const bytes = new AudioByteStream(SAMPLE_RATE, 1);
    const wav = answer.audioContent ? Buffer.from(typeof answer.audioContent === 'string' ? Buffer.from(answer.audioContent, 'base64') : answer.audioContent) : null;
    const audio = wav === null ? null : pcmOf(wav);
    const frames = audio ? [...bytes.write(audio), ...bytes.flush()] : [];
    frames.forEach((frame, i) => this.queue.put({ requestId, segmentId: requestId, frame, final: i === frames.length - 1 }));
  }
}

class Streamed extends tts.SynthesizeStream {
  label = 'google.chirp3.stream';
  readonly #tts: GoogleTTS;
  constructor(voice: GoogleTTS) {
    super(voice);
    this.#tts = voice;
  }
  protected async run(): Promise<void> {
    const requestId = shortuuid();
    const call = client().streamingSynthesize();
    call.write({ streamingConfig: { voice: { languageCode: this.#tts.languageCode, name: this.#tts.voiceName }, streamingAudioConfig: { audioEncoding: 'PCM', sampleRateHertz: SAMPLE_RATE } } });
    const sending = (async () => {
      for await (const data of this.input) {
        if (typeof data !== 'string' || data.trim() === '') continue;
        this.markStarted();
        call.write({ input: { text: data } });
      }
      call.end();
    })();
    const bytes = new AudioByteStream(SAMPLE_RATE, 1);
    let last: ReturnType<AudioByteStream['flush']>[number] | undefined;
    const put = (final: boolean) => {
      if (last && !this.queue.closed) this.queue.put({ requestId, segmentId: requestId, frame: last, final });
      last = undefined;
    };
    this.abortController.signal.addEventListener('abort', () => call.cancel(), { once: true });
    for await (const answer of call as AsyncIterable<{ audioContent?: Uint8Array | string | null }>) {
      const audio = answer.audioContent;
      if (!audio) continue;
      for (const frame of bytes.write(typeof audio === 'string' ? Buffer.from(audio, 'base64') : audio)) {
        put(false);
        last = frame;
      }
    }
    for (const frame of bytes.flush()) {
      put(false);
      last = frame;
    }
    put(true);
    await sending;
  }
}
