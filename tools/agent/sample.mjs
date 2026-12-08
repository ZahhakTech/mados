// @ts-check
// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: MIT

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const TEST_FILE = /^(src|test)\/.*\.test\.ts$/;
const SOURCE_FILE = /\.(ts|mts|cts|tsx|js|mjs|cjs|jsx)$/;
const SKIP_DIRS = new Set(['node_modules', '.check', '.turbo', 'dist', 'build', 'coverage']);

/**
 * @param {string} root
 * @param {NodeJS.ProcessEnv} [env]
 */
export function defaultSeed(root, env = process.env) {
  return env['CHECK_SEED'] || createHash('sha256').update(path.basename(root)).digest('hex').slice(0, 4);
}

/**
 * @param {string} seed
 * @param {string} relPath
 */
export function inSample(seed, relPath) {
  return createHash('sha256').update(`${seed}:${relPath}`).digest().readUInt32BE(0) % 10 === 0;
}

/** @param {string} text */
export function importsOf(text) {
  /** @type {string[]} */
  const specifiers = [];
  const re = /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const m of text.matchAll(re)) {
    const spec = m[1] ?? m[2] ?? m[3] ?? m[4];
    if (spec) specifiers.push(spec);
  }
  return specifiers;
}

/**
 * @param {string} absDir
 * @param {string} [prefix]
 * @returns {string[]}
 */
function sourceFiles(absDir, prefix = '') {
  if (!existsSync(absDir)) return [];
  /** @type {string[]} */
  const files = [];
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) for (const item of sourceFiles(path.join(absDir, entry.name), `${prefix}${entry.name}/`)) files.push(item);
    } else if (SOURCE_FILE.test(entry.name)) {
      files.push(`${prefix}${entry.name}`);
    }
  }
  return files;
}

/**
 * @param {Set<string>} files
 * @param {string} fromFile
 * @param {string} specifier
 */
function resolveRelative(files, fromFile, specifier) {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
  const stem = base.replace(/\.(m|c)?js$/, '');
  for (const candidate of [base, `${stem}.ts`, `${stem}.mts`, `${stem}.tsx`, `${base}/index.ts`]) {
    if (files.has(candidate)) return candidate;
  }
  return null;
}

/**
 * @typedef {object} PlanInput
 * @property {string} root
 * @property {{ dir: string, name: string, manifest: Record<string, any> }[]} packages
 * @property {string[]} changed
 * @property {string[]} lastFailures
 * @property {string} seed
 */

/**
 * @param {PlanInput} input
 * @returns {{ packages: Record<string, string[]>, selected: number, total: number }}
 */
export function planTests({ root, packages, changed, lastFailures, seed }) {
  const changedSet = new Set(changed);
  const failed = new Set(lastFailures);

  const touched = new Set(packages.filter((p) => changed.some((f) => f.startsWith(`${p.dir}/`))).map((p) => p.name));
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of packages) {
      if (touched.has(p.name)) continue;
      const deps = Object.keys({ ...p.manifest['dependencies'], ...p.manifest['devDependencies'] });
      if (deps.some((d) => touched.has(d))) {
        touched.add(p.name);
        grew = true;
      }
    }
  }

  /** @type {Record<string, string[]>} */
  const plan = {};
  let selected = 0;
  let total = 0;
  for (const p of packages) {
    const files = new Set(sourceFiles(path.join(root, p.dir)));
    /** @type {Map<string, string[]>} */
    const importCache = new Map();
    const importsIn = (/** @type {string} */ f) => {
      let list = importCache.get(f);
      if (!list) {
        list = importsOf(readFileSync(path.join(root, p.dir, f), 'utf8'));
        importCache.set(f, list);
      }
      return list;
    };

    /** @type {string[]} */
    const picked = [];
    plan[p.dir] = picked;
    for (const test of [...files].filter((f) => TEST_FILE.test(f)).sort()) {
      total++;
      const rel = `${p.dir}/${test}`;
      let pick = failed.has(rel) || inSample(seed, rel);
      const seen = new Set([test]);
      const queue = [test];
      while (!pick && queue.length) {
        const f = /** @type {string} */ (queue.shift());
        if (changedSet.has(`${p.dir}/${f}`)) pick = true;
        for (const spec of importsIn(f)) {
          if (spec.startsWith('.')) {
            const target = resolveRelative(files, f, spec);
            if (target && !seen.has(target)) {
              seen.add(target);
              queue.push(target);
            }
          } else {
            const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
            if (name && name !== p.name && touched.has(name)) pick = true;
          }
        }
      }
      if (pick) {
        picked.push(test);
        selected++;
      }
    }
  }
  return { packages: plan, selected, total };
}

/**
 * @typedef {{ files: Record<string, number>, whole?: number, features?: Record<string, number>, tools?: Record<string, number>, run?: string, capacity?: number[] }} Durations
 */

/**
 * @param {number[]} load
 * @param {number} ms
 * @param {number[] | undefined} capacity
 */
function leastLoaded(load, ms, capacity) {
  const cap = (/** @type {number} */ i) => (capacity && (capacity[i] ?? 0) > 0 ? /** @type {number} */ (capacity[i]) : 1);
  let to = 0;
  for (let i = 1; i < load.length; i++) if (((load[i] ?? 0) + ms) / cap(i) < ((load[to] ?? 0) + ms) / cap(to)) to = i;
  return to;
}

export const SHARD_DURATIONS_FILE = '.shard-durations.json';

const PART_FILE = /(^|\/)part-\d+\.test\.ts$/;

/**
 * @param {string} root
 * @returns {Durations | null}
 */
export function readDurations(root) {
  try {
    const parsed = JSON.parse(readFileSync(path.join(root, SHARD_DURATIONS_FILE), 'utf8'));
    return parsed && typeof parsed.files === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

const ACCEPTANCE_PART = /^test\/acceptance\/part-\d+\.test\.ts$/;

/**
 * @param {string} root
 * @param {{ dir: string }[]} packages
 * @returns {string[]}
 */
export function testFiles(root, packages) {
  return packages.flatMap((p) => sourceFiles(path.join(root, p.dir)).filter((f) => TEST_FILE.test(f)).sort().map((test) => `${p.dir}/${test}`));
}

/**
 * @param {string} root
 * @returns {string[]}
 */
export function featureIds(root) {
  const dir = path.join(root, 'features');
  if (!existsSync(dir)) return [];
  /** @type {string[]} */
  const ids = [];
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
    try {
      for (const feature of JSON.parse(readFileSync(path.join(dir, name), 'utf8')).features ?? []) if (typeof feature?.id === 'string') ids.push(feature.id);
    } catch {
    }
  }
  return ids;
}

/**
 * @param {string[]} ids
 * @param {Durations | null} durations
 * @param {number} of
 * @returns {{ shardOf: Map<string, number>, load: number[] }}
 */
export function dealFeatures(ids, durations, of) {
  const known = Object.values(durations?.features ?? {}).filter((ms) => ms > 0).sort((a, b) => a - b);
  const median = known.length ? (known[Math.floor(known.length / 2)] ?? 1) : 1;
  const weighed = [...new Set(ids)].map((id) => ({ id, ms: durations?.features?.[id] ?? median }));
  weighed.sort((a, b) => b.ms - a.ms || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const load = Array.from({ length: of }, () => 0);
  /** @type {Map<string, number>} */
  const shardOf = new Map();
  const capacity = durations?.capacity?.length === of ? durations.capacity : undefined;
  for (const { id, ms } of weighed) {
    const to = leastLoaded(load, ms, capacity);
    load[to] = (load[to] ?? 0) + ms;
    shardOf.set(id, to + 1);
  }
  return { shardOf, load };
}

/** @typedef {{ run: string, shard: number, of: number, features: string[] }} AcceptanceShare */

/**
 * @param {{ root: string, packages: { dir: string }[], shard: number, of: number, durations?: Durations | null }} input
 * @returns {{ packages: Record<string, string[]>, selected: number, total: number, acceptance?: AcceptanceShare }}
 */
export function shardTests({ root, packages, shard, of, durations = null }) {
  const files = testFiles(root, packages);
  const parts = new Set(packages.flatMap((p) => files.filter((f) => f.startsWith(`${p.dir}/`) && ACCEPTANCE_PART.test(f.slice(p.dir.length + 1)))));
  const split = of > 1 && typeof durations?.run === 'string' && durations.run !== '' && parts.size > 0;
  const known = Object.values(durations?.files ?? {}).filter((ms) => ms > 0).sort((a, b) => a - b);
  const median = known.length ? (known[Math.floor(known.length / 2)] ?? 1) : 1;
  const time = (/** @type {string} */ file) => durations?.files[file] ?? median;
  const load = Array.from({ length: of }, (_, i) => (i === 0 && known.length ? (durations?.whole ?? 0) : 0));
  /** @type {AcceptanceShare | undefined} */
  let acceptance;
  if (split) {
    const ids = featureIds(root);
    const dealt = dealFeatures(ids, durations, of);
    if (known.length) dealt.load.forEach((ms, i) => (load[i] = (load[i] ?? 0) + ms));
    acceptance = { run: /** @type {string} */ (durations?.run), shard, of, features: ids.filter((id) => dealt.shardOf.get(id) === shard) };
  }
  /** @type {Map<string, string[]>} */
  const units = new Map();
  for (const file of files) {
    if (split && parts.has(file)) continue;
    const key = PART_FILE.test(file) ? `${path.posix.dirname(file)}/part-*` : file;
    units.set(key, [...(units.get(key) ?? []), file]);
  }
  const weighed = [...units].map(([key, members]) => ({ key, members, ms: members.reduce((sum, f) => sum + time(f), 0) }));
  weighed.sort((a, b) => b.ms - a.ms || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  /** @type {Set<string>} */
  const mine = new Set(split ? parts : []);
  const capacity = split && durations?.capacity?.length === of ? durations.capacity : undefined;
  for (const unit of weighed) {
    const to = leastLoaded(load, unit.ms, capacity);
    load[to] = (load[to] ?? 0) + unit.ms;
    if (to === shard - 1) for (const f of unit.members) mine.add(f);
  }
  /** @type {Record<string, string[]>} */
  const plan = {};
  let selected = 0;
  for (const p of packages) {
    plan[p.dir] = files.filter((f) => f.startsWith(`${p.dir}/`) && mine.has(f)).map((f) => f.slice(p.dir.length + 1));
    selected += plan[p.dir]?.length ?? 0;
  }
  return { packages: plan, selected, total: files.length, ...(acceptance ? { acceptance } : {}) };
}
