// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { PostMedia, PostVersion } from './types.ts';

export type Options = Record<string, string | number | boolean | null>;

export function mediaInput(m: PostMedia): { fileId: string; kind: 'image' | 'video'; seconds?: number } | { url: string; kind: 'image' | 'video'; seconds?: number; bytes?: number } {
  const seconds = m.seconds === null ? {} : { seconds: m.seconds };
  if (m.fileId) return { fileId: m.fileId, kind: m.kind, ...seconds };
  return { url: m.url, kind: m.kind, ...seconds, ...(m.bytes === null ? {} : { bytes: m.bytes }) };
}

export function tailoredWords(accountIds: readonly string[], tailor: boolean, words: Readonly<Record<string, string>>, text: string): Record<string, string> {
  if (!tailor) return {};
  return Object.fromEntries(accountIds.map((id) => [id, words[id] ?? text]));
}

export function optionsOf(versions: Readonly<Record<string, PostVersion>>): Record<string, Options> {
  return Object.fromEntries(Object.entries(versions).flatMap(([id, v]) => (v.options === undefined || Object.keys(v.options).length === 0 ? [] : [[id, { ...v.options }]])));
}

function sameOptions(a: Options | undefined, b: Options | undefined): boolean {
  const left = Object.entries(a ?? {});
  return left.length === Object.keys(b ?? {}).length && left.every(([key, value]) => (b ?? {})[key] === value);
}

type VersionInput = { text?: string; media?: ReturnType<typeof mediaInput>[]; firstComment?: string | null; options?: Options };

export function versionsInput(input: {
  accountIds: readonly string[];
  words: Readonly<Record<string, string>>;
  loadedWords: Readonly<Record<string, string>>;
  options: Readonly<Record<string, Options>>;
  loadedOptions: Readonly<Record<string, Options>>;
  stored: Readonly<Record<string, PostVersion>>;
}): Record<string, VersionInput> | undefined {
  const same = (a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>) => Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([id, w]) => b[id] === w);
  const wordsChanged = !same(input.words, input.loadedWords);
  const optionsChanged = input.accountIds.some((id) => !sameOptions(input.options[id], input.loadedOptions[id]));
  if (!wordsChanged && !optionsChanged) return undefined;
  const out: Record<string, VersionInput> = {};
  for (const id of input.accountIds) {
    const kept = input.stored[id] ?? {};
    const text = wordsChanged ? input.words[id] : kept.text;
    const options = input.options[id];
    const version: VersionInput = {
      ...(text === undefined ? {} : { text }),
      ...(kept.media === undefined ? {} : { media: kept.media.map(mediaInput) }),
      ...(kept.firstComment === undefined ? {} : { firstComment: kept.firstComment }),
      ...(options === undefined || Object.keys(options).length === 0 ? {} : { options }),
    };
    if (Object.keys(version).length > 0) out[id] = version;
  }
  return out;
}
