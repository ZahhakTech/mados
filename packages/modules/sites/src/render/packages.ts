// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from 'tailwindcss';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const STYLESHEETS: Readonly<Record<string, string>> = {
  tailwindcss: path.join(ROOT, 'node_modules', 'tailwindcss'),
  'tw-animate-css': path.join(ROOT, 'node_modules', 'tw-animate-css', 'dist'),
};
const ENTRY: Readonly<Record<string, string>> = { tailwindcss: 'index.css', 'tw-animate-css': 'tw-animate.css' };

export const usesTailwind = (css: string | undefined): boolean => css !== undefined && /@import\s+(?:url\()?["']tailwindcss["']/.test(css);

function candidatesOf(files: Readonly<Record<string, string>>): string[] {
  const words = new Set<string>();
  for (const [file, text] of Object.entries(files)) {
    if (file.startsWith('assets/')) continue;
    for (const word of text.split(/[\s"'`<>{};,=\\]+/)) if (word.length > 0 && word.length < 200) words.add(word);
  }
  return [...words];
}

export class StylesFailure extends Error {}

export async function tailwindCss(css: string, files: Readonly<Record<string, string>>): Promise<string> {
  const compiler = await compile(css, {
    base: ROOT,
    loadStylesheet: async (id, base) => {
      const named = Object.hasOwn(STYLESHEETS, id) ? id : null;
      const dir = named !== null ? STYLESHEETS[named] : Object.values(STYLESHEETS).find((d) => base === d);
      const file = named !== null ? path.join(dir ?? '', ENTRY[named] ?? '') : dir !== undefined && id.startsWith('./') ? path.resolve(dir, id) : null;
      if (dir === undefined || file === null || !file.startsWith(dir + path.sep)) {
        throw new StylesFailure(`@import "${id}" is not available: a site's CSS imports only "tailwindcss" and "tw-animate-css".`);
      }
      return { path: file, base: path.dirname(file), content: await readFile(file, 'utf8') };
    },
    loadModule: (id) => Promise.reject(new StylesFailure(`"${id}" cannot be loaded: a site's Tailwind takes no @plugin or @config.`)),
  });
  return compiler.build(candidatesOf(files));
}
