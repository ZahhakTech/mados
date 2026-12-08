// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { useCallback, useEffect, useRef, useState } from 'react';

export interface RecordedAudio {
  name: string;
  contentType: string;
  contentBase64: string;
}

export type DictationState = 'idle' | 'listening' | 'writing' | 'blocked' | 'unavailable' | 'nothing-heard';

const LONGEST_MS = 120_000;
const TALKING = 0.02;

function base64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

const SENTENCE_ENDS = /(?:[.!?…]["'”’)\]]*|\}\})$/u;

export const appendWords = (before: string, words: string): string => {
  if (!words) return before;
  const held = before.trimEnd();
  if (!held) return words;
  return `${held} ${SENTENCE_ENDS.test(held) ? words.replace(/^\p{Ll}/u, (first) => first.toLocaleUpperCase()) : words}`;
};

const sameWords = (a: string, b: string): boolean => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();

interface Recognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onerror: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
function recognition(): Recognition | null {
  const w = globalThis as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
  const Made = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  return Made ? new Made() : null;
}

export interface DictationOptions {
  read: () => string;
  write: (text: string) => void;
  transcribe?: (audio: RecordedAudio) => Promise<string>;
  onProblem?: (message: string) => void;
  field?: () => HTMLTextAreaElement | HTMLInputElement | null;
}

export function useDictation(options: DictationOptions) {
  const [state, setState] = useState<DictationState>('idle');
  const [level, setLevel] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const latest = useRef(options);
  latest.current = options;
  const session = useRef<{ stop: () => void; cancel: () => void } | null>(null);
  const opening = useRef(false);

  const start = useCallback(async () => {
    if (session.current || opening.current) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setState('unavailable');
      return;
    }
    let stream: MediaStream;
    opening.current = true;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (caught) {
      const name = caught instanceof DOMException ? caught.name : '';
      setState(name === 'NotFoundError' || name === 'NotReadableError' ? 'unavailable' : 'blocked');
      return;
    } finally {
      opening.current = false;
    }
    const before = latest.current.read();
    const box = latest.current.field?.() ?? null;
    const wasReadOnly = box?.readOnly ?? false;
    if (box) box.readOnly = true;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      finish('cancel');
    };
    window.addEventListener('keydown', onEsc, true);
    const recorder = new MediaRecorder(stream);
    const chunks: Blob[] = [];
    const audio = new AudioContext();
    const analyser = audio.createAnalyser();
    audio.createMediaStreamSource(stream).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    const began = performance.now();
    let heard = false;
    let ended: 'stop' | 'cancel' | null = null;
    let settled = '';
    let hearing = '';
    const live = () => [settled, hearing].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    const ears = recognition();
    if (ears) {
      ears.continuous = true;
      ears.interimResults = true;
      ears.lang = navigator.language || 'en-US';
      ears.onresult = (event) => {
        hearing = '';
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const result = event.results[i];
          const words = result?.[0]?.transcript ?? '';
          if (result?.isFinal) settled = `${settled} ${words}`.trim();
          else hearing = `${hearing} ${words}`.trim();
        }
        if (!ended) latest.current.write(appendWords(before, live()));
      };
      ears.onerror = () => undefined;
      try {
        ears.start();
      } catch {
      }
    }
    const timer = setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const s of samples) sum += s * s;
      const loudness = Math.sqrt(sum / samples.length);
      if (loudness > TALKING) heard = true;
      setLevel(Math.min(1, loudness * 8));
      const now = performance.now() - began;
      setElapsed(Math.floor(now / 1000));
      if (now > LONGEST_MS) finish('stop');
    }, 100);
    const release = () => {
      clearInterval(timer);
      window.removeEventListener('keydown', onEsc, true);
      if (box) box.readOnly = wasReadOnly;
      for (const track of stream.getTracks()) track.stop();
      void audio.close();
      try {
        ears?.abort();
      } catch {
      }
      session.current = null;
      setLevel(0);
    };
    function finish(how: 'stop' | 'cancel') {
      if (ended) return;
      ended = how;
      if (recorder.state !== 'inactive') recorder.stop();
      else release();
    }
    recorder.ondataavailable = (event) => chunks.push(event.data);
    recorder.onstop = () => {
      release();
      if (ended === 'cancel') {
        latest.current.write(before);
        setState('idle');
        return;
      }
      const words = live();
      if (!heard && !words) {
        latest.current.write(before);
        setState('nothing-heard');
        return;
      }
      const shown = appendWords(before, words);
      latest.current.write(shown);
      setState(words ? 'idle' : 'writing');
      requestAnimationFrame(() => {
        const el = latest.current.field?.();
        if (!el) return;
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      });
      const transcribe = latest.current.transcribe;
      if (!transcribe) return;
      const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
      void blob
        .arrayBuffer()
        .then((buffer) => transcribe({ name: 'spoken.webm', contentType: blob.type || 'audio/webm', contentBase64: base64(buffer) }))
        .then((accurate) => {
          if (accurate && words && sameWords(latest.current.read(), shown)) latest.current.write(appendWords(before, accurate));
          else if (accurate && !words) latest.current.write(appendWords(latest.current.read(), accurate));
          else if (!accurate && !words) setState('nothing-heard');
        })
        .catch((caught: unknown) => {
          if (!words) latest.current.onProblem?.(caught instanceof Error ? caught.message : String(caught));
        })
        .finally(() => setState((now) => (now === 'writing' ? 'idle' : now)));
    };
    session.current = { stop: () => finish('stop'), cancel: () => finish('cancel') };
    recorder.start();
    setElapsed(0);
    setState('listening');
  }, []);

  const stop = useCallback(() => session.current?.stop(), []);
  const cancel = useCallback(() => session.current?.cancel(), []);
  useEffect(() => () => session.current?.cancel(), []);
  return { state, level, elapsed, start, stop, cancel, clear: () => setState('idle') };
}
