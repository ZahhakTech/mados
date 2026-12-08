// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { workspaceRoot } from '@mados/db';

export interface FixSite {
  at: string;
  tool: string | null;
  right: { module: string; action: string } | null;
  shape: 'attention' | 'raised' | 'list' | 'other';
}

export interface LinkSite {
  at: string;
  kind: 'fixPage' | 'appLink';
  agency: boolean;
  paths: string[];
}

const SOURCE_ROOTS = ['packages', 'apps/api/src'];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules' || name === 'dist' || name === 'test' || name === 'tests') return [];
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.ts$/.test(name) && !/\.(test|scratch\.test)\.ts$|\.generated\.ts$|\.d\.ts$/.test(name) ? [full] : [];
  });
}

export function serverSources(root = workspaceRoot()): { file: string; text: string }[] {
  return SOURCE_ROOTS.flatMap((dir) => sourceFiles(path.join(root, dir))).map((full) => ({ file: path.relative(root, full), text: readFileSync(full, 'utf8') }));
}

const OPEN = '{([';
const CLOSE = '})]';

function closing(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i] ?? '';
    if (OPEN.includes(c)) depth++;
    else if (CLOSE.includes(c)) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return text.length - 1;
}

function enclosing(text: string, at: number): number {
  let depth = 0;
  for (let i = at - 1; i >= 0; i--) {
    const c = text[i] ?? '';
    if (CLOSE.includes(c)) depth++;
    else if (OPEN.includes(c)) {
      if (depth === 0) return i;
      depth--;
    }
  }
  return 0;
}

function topLevel(body: string, key: string): string | null {
  let depth = 0;
  for (let i = 1; i < body.length - 1; i++) {
    const c = body[i] ?? '';
    if (OPEN.includes(c)) depth++;
    else if (CLOSE.includes(c)) depth--;
    else if (depth === 0 && body.startsWith(`${key}:`, i) && /[\s{,]/.test(body[i - 1] ?? '')) {
      let j = i + key.length + 1;
      while (body[j] === ' ') j++;
      if (OPEN.includes(body[j] ?? '')) return body.slice(j, closing(body, j) + 1);
      return /^[^,\n}]+/.exec(body.slice(j))?.[0].trim() ?? null;
    }
  }
  return null;
}

const lineOf = (text: string, at: number) => text.slice(0, at).split('\n').length;

function constant(name: string, file: string, sources: readonly { file: string; text: string }[]): string | null {
  const own = new RegExp(`(?:^|\\n)\\s*(?:export )?const ${name}(?:: [\\w.<>]+)? = (['{])`);
  const pkg = file.split('/').slice(0, 3).join('/');
  const here = sources.find((s) => s.file === file);
  for (const source of [here, ...sources.filter((s) => s.file !== file && s.file.startsWith(`${pkg}/`))]) {
    if (source === undefined) continue;
    const m = own.exec(source.text);
    if (!m) continue;
    const at = (m.index ?? 0) + m[0].length - 1;
    return m[1] === "'" ? (/^'([^']*)'/.exec(source.text.slice(at))?.[1] ?? null) : source.text.slice(at, closing(source.text, at) + 1);
  }
  return null;
}

function rightOf(written: string | null, file: string, sources: readonly { file: string; text: string }[]): { module: string; action: string } | null {
  if (written === null) return null;
  const object = written.startsWith('{') ? written : constant(written, file, sources);
  if (object === null) return null;
  const m = /module: ([^,}]+),\s*action: ([^,}]+?)\s*}/.exec(object);
  if (!m) return null;
  const value = (text: string) => {
    const t = text.trim();
    return t.startsWith("'") ? t.slice(1, -1) : constant(t, file, sources);
  };
  const module = value(m[1] ?? '');
  const action = value(m[2] ?? '');
  return module === null || action === null ? null : { module, action };
}

export const ATTENTION_DEFAULT_RIGHT = { module: 'settings', action: 'manage-settings' } as const;

export function fixSites(sources = serverSources()): FixSite[] {
  const out: FixSite[] = [];
  for (const { file, text } of sources) {
    for (const m of text.matchAll(/\bfix: \{/g)) {
      const start = (m.index ?? 0) + m[0].length - 1;
      const fix = text.slice(start, closing(text, start) + 1);
      if (!/\blabel:/.test(fix) || !/\btool:/.test(fix)) continue;
      const tool = /\btool: (?:[^,?]*\? null : )?'([^']+)'/.exec(fix)?.[1] ?? null;
      const open = enclosing(text, m.index ?? 0);
      const item = text.slice(open, closing(text, open) + 1);
      const before = text.slice(Math.max(0, open - 120), open);
      const shape = /items\.push\($/.test(before) ? 'list' : /needs-attention\.raised/.test(before) ? 'raised' : /attention\b[^]*$/.test(before.slice(-60)) ? 'attention' : 'other';
      const right = rightOf(topLevel(item, 'right'), file, sources) ?? (shape === 'attention' ? ATTENTION_DEFAULT_RIGHT : null);
      out.push({ at: `${file}:${lineOf(text, m.index ?? 0)}`, tool, right, shape });
    }
  }
  return out;
}

function pathsOf(arg: string): string[] | null {
  const a = arg.trim();
  let depth = 0;
  for (let i = 0; i < a.length; i++) {
    const c = a[i] ?? '';
    if (OPEN.includes(c)) depth++;
    else if (CLOSE.includes(c)) depth--;
    else if (c === "'" || c === '`') {
      const end = a.indexOf(c, i + 1);
      if (end < 0) return null;
      i = end;
    } else if (c === '?' && (a[i + 1] === '.' || a[i + 1] === '?')) {
      i++;
    } else if (depth === 0 && c === '?') {
      const rest = a.slice(i + 1);
      let d = 0;
      for (let j = 0; j < rest.length; j++) {
        const r = rest[j] ?? '';
        if (OPEN.includes(r)) d++;
        else if (CLOSE.includes(r)) d--;
        else if (r === "'" || r === '`') j = rest.indexOf(r, j + 1);
        else if (d === 0 && r === ':') {
          const left = pathsOf(rest.slice(0, j));
          const right = pathsOf(rest.slice(j + 1));
          return left === null || right === null ? null : [...left, ...right];
        }
      }
      return null;
    }
  }
  if (/^'[^']*'$/.test(a)) return [a.slice(1, -1)];
  if (/^`[^`]*`$/.test(a)) return expanded(a.slice(1, -1));
  return null;
}

const ONE_PART = '0198a5e0-0000-7000-8000-000000000001';

function expanded(template: string): string[] {
  const at = template.indexOf('${');
  if (at < 0) return [template];
  const end = closing(template, at + 1);
  const choices = pathsOf(template.slice(at + 2, end)) ?? [ONE_PART];
  const rest = expanded(template.slice(end + 1));
  return choices.flatMap((choice) => rest.map((tail) => `${template.slice(0, at)}${choice}${tail}`));
}

function twoArguments(text: string, open: number): [string, string] | null {
  const body = text.slice(open + 1, closing(text, open));
  let depth = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i] ?? '';
    if (OPEN.includes(c)) depth++;
    else if (CLOSE.includes(c)) depth--;
    else if (c === "'" || c === '`') i = body.indexOf(c, i + 1);
    else if (depth === 0 && c === ',') return [body.slice(0, i).trim(), body.slice(i + 1).trim()];
  }
  return null;
}

export function linkSites(sources = serverSources()): LinkSite[] {
  const out: LinkSite[] = [];
  for (const { file, text } of sources) {
    if (file.endsWith('tools/src/attention.ts')) continue;
    for (const m of text.matchAll(/\b(fixPage|appLink)\(/g)) {
      const open = (m.index ?? 0) + m[0].length - 1;
      const args = twoArguments(text, open);
      const paths = args === null ? null : pathsOf(args[1]);
      if (args === null || paths === null) continue;
      out.push({ at: `${file}:${lineOf(text, m.index ?? 0)}`, kind: m[1] === 'fixPage' ? 'fixPage' : 'appLink', agency: args[0] === 'null', paths });
    }
  }
  return out;
}

export function addressesOf(site: LinkSite, fixPage: (subAccountId: string | null, path: string) => string): string[] {
  return site.paths.map((p) => (site.kind === 'appLink' ? p : fixPage(site.agency ? null : '0198a5e0-0000-7000-8000-00000000000a', p)));
}
