// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const PACKAGES: readonly (readonly [string, RegExp | null])[] = [
  ['@fontsource/noto-emoji', null],
  ['@fontsource/noto-sans', /-(latin|latin-ext|cyrillic|cyrillic-ext|greek|greek-ext|vietnamese)-400-normal\.woff$/],
  ['@fontsource/noto-sans-arabic', /-arabic-400-normal\.woff$/],
  ['@fontsource/noto-sans-hebrew', /-hebrew-400-normal\.woff$/],
  ['@fontsource/noto-sans-georgian', /-georgian-georgian-400-normal\.woff$/],
  ['@fontsource/noto-sans-armenian', /-armenian-armenian-400-normal\.woff$/],
];

export interface FallbackFont {
  name: string;
  file: string;
  ranges: readonly (readonly [number, number])[];
}

function subsetsOf(pkg: string, taken: RegExp | null, prefix: string, start: number): FallbackFont[] {
  const require = createRequire(import.meta.url);
  const css = require.resolve(`${pkg}/400.css`);
  const text = readFileSync(css, 'utf8');
  const out: FallbackFont[] = [];
  for (const face of text.split('@font-face').slice(1)) {
    const file = /url\(\.\/(files\/[^)]+\.woff)\)/.exec(face)?.[1];
    const range = /unicode-range:\s*([^;]+);/.exec(face)?.[1];
    if (file === undefined || range === undefined || (taken !== null && !taken.test(file))) continue;
    const ranges = range.split(',').map((part) => {
      const [a = '0', b = a] = part.trim().replace(/^U\+/i, '').split('-');
      return [parseInt(a, 16), parseInt(b, 16)] as const;
    });
    out.push({ name: `${prefix}${start + out.length}`, file: join(dirname(css), file), ranges });
  }
  return out;
}

let loaded: FallbackFont[] | null = null;

export function fallbackFonts(): FallbackFont[] {
  if (loaded) return loaded;
  const out: FallbackFont[] = [];
  for (const [pkg, taken] of PACKAGES) for (const font of subsetsOf(pkg, taken, 'F', out.length)) out.push(font);
  loaded = out;
  return out;
}

export function fallbackFor(code: number): string | null {
  for (const font of fallbackFonts()) if (font.ranges.some(([a, b]) => code >= a && code <= b)) return font.name;
  return null;
}

let hand: FallbackFont[] | null = null;

export function signatureFonts(): FallbackFont[] {
  hand ??= subsetsOf('@fontsource/dancing-script', /-(latin|latin-ext|vietnamese)-400-normal\.woff$/, 'Hand', 0);
  return hand;
}

function runsBy(text: string, pick: (code: number) => string | null): { text: string; font: string | null }[] {
  const out: { text: string; font: string | null }[] = [];
  for (const ch of text) {
    const font = pick(ch.codePointAt(0) ?? 0);
    const last = out.at(-1);
    if (last !== undefined && last.font === font) last.text += ch;
    else out.push({ text: ch, font });
  }
  return out;
}

export function signatureRuns(text: string): { text: string; font: string | null }[] {
  return runsBy(text, (code) => signatureFonts().find((f) => f.ranges.some(([a, b]) => code >= a && code <= b))?.name ?? fallbackFor(code));
}

const WIN_ANSI = new Set([...'€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ'].map((c) => c.codePointAt(0) ?? 0));

export function standardRuns(text: string): { text: string; font: string | null }[] {
  return runsBy(text, (code) => ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || WIN_ANSI.has(code) ? null : fallbackFor(code)));
}

export function standardText(text: string): string | { text: string; font?: string }[] {
  const runs = standardRuns(text);
  return runs.every((r) => r.font === null) ? text : runs.map((r) => (r.font === null ? { text: r.text } : { text: r.text, font: r.font }));
}
