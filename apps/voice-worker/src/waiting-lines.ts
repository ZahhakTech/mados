// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ReadableStream } from 'node:stream/web';
import type { tts } from '@livekit/agents';
import type { AudioFrame } from '@livekit/rtc-node';

const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'today', 'tomorrow'] as const;

const LINES: Record<string, string> = {
  generic: 'One moment.',
  check: 'Let me check.',
  look: 'Let me look that up.',
  book: 'Booking that now.',
  still: 'Still checking, bear with me.',
  ...Object.fromEntries(DAYS.map((d) => [d, `Let me check ${d === 'today' || d === 'tomorrow' ? d : d.charAt(0).toUpperCase() + d.slice(1)}.`])),
};

const made = new Map<string, Promise<AudioFrame[]>>();

let making: Promise<unknown> = Promise.resolve();

const frames = (voice: tts.TTS, text: string): Promise<AudioFrame[]> => {
  const line = making.then(async () => {
    const stream = voice.synthesize(text);
    const out: AudioFrame[] = [];
    for await (const piece of stream) out.push(piece.frame);
    if (stream.error || out.length === 0) throw stream.error ?? new Error(`No audio came for "${text}".`);
    return out;
  });
  making = line.catch(() => undefined);
  return line;
};

export const premade = (voice: tts.TTS, text: string): Promise<AudioFrame[]> => frames(voice, text);

export function lineFor(tool: string, input: unknown): string {
  if (tool === 'book' || tool === 'calendars.bookings.create') return 'book';
  if (tool === 'knowledge-bases.search') return 'look';
  if (tool !== 'find_times' && tool !== 'check_time') return 'generic';
  const day = typeof input === 'object' && input !== null && 'day' in input && typeof input.day === 'string' ? input.day.toLowerCase().trim() : '';
  const named = DAYS.find((d) => day.includes(d));
  if (named) return named;
  const iso = /^(\d{4}-\d{2}-\d{2})$/.exec(day)?.[1];
  return iso ? (DAYS[new Date(`${iso}T12:00:00Z`).getUTCDay()] ?? 'check') : 'check';
}

export function waitingLines(voice: tts.TTS, voiceKey: string, language: string, missed: (error: unknown) => void) {
  const english = language.toLowerCase().startsWith('en');
  const ready = new Map<string, AudioFrame[]>();
  if (english) {
    for (const [id, text] of Object.entries(LINES)) {
      const key = `${voiceKey}|${text}`;
      let line = made.get(key);
      if (!line) {
        line = frames(voice, text);
        made.set(key, line);
        line.catch(() => made.delete(key));
      }
      void line.then((f) => ready.set(id, f)).catch(missed);
    }
  }
  return {
    take(id: string): { text: string; audio: ReadableStream<AudioFrame> } | null {
      const which = ready.has(id) ? id : 'generic';
      const f = ready.get(which);
      const text = LINES[which];
      return f && text ? { text, audio: ReadableStream.from(f) } : null;
    },
  };
}
