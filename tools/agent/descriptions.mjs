#!/usr/bin/env node
// @ts-check
// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: MIT

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const FIRST_SENTENCE_CHARS = 200;
const OPENING = /^Use this (to|when)\b/;
const ABBREVIATIONS = /\b(e\.g|i\.e|etc|vs|approx|incl)\.$/i;

/**
 * @param {string} text
 * @returns {string}
 */
export function firstSentence(text) {
  const plain = text.replace(/\s+/g, ' ').trim();
  let depth = 0;
  for (let i = 0; i < plain.length; i++) {
    const c = plain[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if ((c === ')' || c === ']' || c === '}') && depth > 0) depth--;
    else if ((c === '.' || c === '!' || c === '?') && depth === 0 && plain[i + 1] === ' ' && !ABBREVIATIONS.test(plain.slice(0, i + 1))) return plain.slice(0, i + 1);
  }
  return plain;
}

/**
 * @param {string} source
 * @param {number} at
 * @returns {string | null}
 */
function literalAt(source, at) {
  const quote = source[at];
  if (quote !== "'" && quote !== '"' && quote !== '`') return null;
  let out = '';
  for (let i = at + 1; i < source.length; i++) {
    const c = source[i];
    if (c === '\\') {
      out += source[i + 1] ?? '';
      i++;
    } else if (c === quote) return out;
    else out += c;
  }
  return null;
}

/**
 * @param {string} [root]
 * @returns {{ name: string, file: string, core: boolean, description: string }[]}
 */
export function toolDescriptions(root = ROOT) {
  const files = execFileSync('git', ['ls-files', '-z', '--', 'packages/**/src/**/*.ts'], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter((f) => f !== '' && !/\.(test|scratch\.test)\.ts$/.test(f) && !f.includes('/sample/'));
  /** @type {{ name: string, file: string, core: boolean, description: string }[]} */
  const out = [];
  for (const file of files) {
    const source = readFileSync(path.join(root, file), 'utf8');
    const starts = [...source.matchAll(/name: '([a-z0-9-]+(?:\.[a-z0-9-]+)+)',\s*\n\s*title: /g)];
    starts.forEach((match, n) => {
      const from = match.index ?? 0;
      const to = starts[n + 1]?.index ?? source.length;
      const body = source.slice(from, to);
      const said = /\n\s*description:\s*/.exec(body);
      if (said === null) return;
      const description = literalAt(body, said.index + said[0].length);
      if (description === null || match[1] === undefined) return;
      out.push({ name: match[1], file, core: /mcp: \{ core: true/.test(body), description });
    });
  }
  return out;
}

/**
 * @param {string} [root]
 * @returns {{ tool: string, file: string, why: string }[]}
 */
export function descriptionWarnings(root = ROOT) {
  return toolDescriptions(root)
    .filter((tool) => !tool.core)
    .flatMap((tool) => {
      const first = firstSentence(tool.description);
      const why = [
        ...(first.length > FIRST_SENTENCE_CHARS ? [`its first sentence is ${first.length} characters (over ${FIRST_SENTENCE_CHARS})`] : []),
        ...(OPENING.test(tool.description) ? [] : ['it does not open "Use this to…" or "Use this when…"']),
      ];
      return why.length === 0 ? [] : [{ tool: tool.name, file: tool.file, why: why.join('; ') }];
    });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const warnings = descriptionWarnings();
  for (const w of warnings) console.log(`WARN ${w.tool} ${w.file}: ${w.why}`);
  console.log(`${warnings.length} long-tail tool descriptions to rewrite`);
}
