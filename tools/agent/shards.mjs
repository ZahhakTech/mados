// @ts-check
// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: MIT

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { listPackages } from './lib.mjs';
import { featureIds, testFiles } from './sample.mjs';

const PART = /(^|\/)test\/acceptance\/part-\d+\.test\.ts$/;

/**
 * @param {string} folder
 * @returns {string[]}
 */
export function reportedFiles(folder) {
  if (!folder || !existsSync(folder)) return [];
  /** @type {string[]} */
  const files = [];
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const report = path.join(folder, entry.name, 'vitest.json');
    if (!entry.isDirectory() || !existsSync(report)) continue;
    try {
      for (const result of JSON.parse(readFileSync(report, 'utf8')).testResults ?? []) {
        const rel = /\/ps\/wt\/[^/]+\/(.+)$/.exec(String(result.name))?.[1];
        if (rel) files.push(rel);
      }
    } catch {
    }
  }
  return files;
}

/**
 * @param {string[]} logs
 * @param {{ dir: string, short: string }[]} packages
 * @param {string[]} all
 */
function unreported(logs, packages, all) {
  /** @type {Set<string>} */
  const out = new Set();
  for (const folder of logs) {
    if (!folder || !existsSync(folder)) continue;
    const summary = existsSync(path.join(folder, 'summary.txt')) ? readFileSync(path.join(folder, 'summary.txt'), 'utf8') : '';
    /** @type {Record<string, string[]> | null} */
    let dealt = null;
    try {
      dealt = JSON.parse(readFileSync(path.join(folder, 'test-plan.json'), 'utf8')).packages ?? null;
    } catch {
    }
    for (const p of packages) {
      if (existsSync(path.join(folder, p.short, 'vitest.json')) || !summary.split('\n').some((l) => l.startsWith(`ERROR ${p.short} test failed with exit code`))) continue;
      const files = dealt ? (dealt[p.dir] ?? []).map((f) => `${p.dir}/${f}`) : all.filter((f) => f.startsWith(`${p.dir}/`));
      for (const f of files) out.add(f);
    }
  }
  return out;
}

/** @param {string | undefined} body */
export function notRunReason(body) {
  if (body === undefined) return undefined;
  try {
    const reason = JSON.parse(body).notRun;
    return typeof reason === 'string' ? reason : undefined;
  } catch {
    return undefined;
  }
}

/**
 * @param {string[]} logs
 * @returns {{ shardOf: Map<string, number>, twice: Set<string> }}
 */
export function sharesOf(logs) {
  /** @type {Map<string, number>} */
  const shardOf = new Map();
  /** @type {Set<string>} */
  const twice = new Set();
  logs.forEach((folder, i) => {
    const plan = folder ? path.join(folder, 'test-plan.json') : '';
    if (!plan || !existsSync(plan)) return;
    try {
      for (const id of JSON.parse(readFileSync(plan, 'utf8')).acceptance?.features ?? []) {
        if (shardOf.has(id)) twice.add(id);
        else shardOf.set(id, i + 1);
      }
    } catch {
    }
  });
  return { shardOf, twice };
}

/**
 * @param {object} input
 * @param {string} input.where
 * @param {string[]} input.logs
 * @param {boolean} input.split
 * @param {Map<string, { shard: number, also: number[], body?: string }> | null} input.published
 * @param {string[]} input.counts
 * @returns {string[]}
 */
export function coverage({ where, logs, split, published, counts }) {
  /** @type {string[]} */
  const errors = [];
  const n = logs.length;
  const packages = listPackages(where);
  const all = testFiles(where, packages);
  const explained = unreported(logs, packages, all);
  /** @type {Map<string, number[]>} */
  const ranOn = new Map(all.map((f) => [f, []]));
  logs.forEach((folder, i) => {
    for (const file of new Set(reportedFiles(folder))) ranOn.set(file, [...(ranOn.get(file) ?? []), i + 1]);
  });
  for (const [file, shards] of ranOn) {
    const want = split && PART.test(file) ? n : 1;
    if (shards.length === want) continue;
    if (shards.length < want && explained.has(file)) continue;
    if (shards.length === 0) errors.push(`ERROR env coverage ${file} ran on no machine`);
    else if (want === n && shards.length < n) errors.push(`ERROR env coverage ${file} ran on shards ${shards.join(', ')} of ${n}, not on every one`);
    else errors.push(`ERROR env coverage ${file} ran ${shards.length} times (shards ${shards.join(', ')})`);
  }
  if (split && published) {
    const ids = featureIds(where);
    const { shardOf, twice } = sharesOf(logs);
    for (const id of twice) errors.push(`ERROR env coverage feature ${id} is in more than one shard's share`);
    for (const id of ids) {
      const p = published.get(id);
      if (!shardOf.has(id)) errors.push(`ERROR env coverage feature ${id} is in no shard's share`);
      if (!p) errors.push(`ERROR env coverage feature ${id} ran on no machine (its share is shard ${shardOf.get(id) ?? 'none'})`);
      else if (p.also.length) errors.push(`ERROR env coverage feature ${id} ran on shards ${[p.shard, ...p.also].join(', ')}`);
      else if (p.shard !== shardOf.get(id)) errors.push(`ERROR env coverage feature ${id} ran on shard ${p.shard}, not on shard ${shardOf.get(id)} whose share it is`);
    }
    for (const id of published.keys()) if (!ids.includes(id)) errors.push(`ERROR env coverage feature ${id} ran but no feature list has it`);
    /** @type {Map<number, { reason: string, n: number }>} */
    const notRun = new Map();
    for (const p of published.values()) {
      const reason = notRunReason(p.body);
      if (reason === undefined) continue;
      const had = notRun.get(p.shard) ?? { reason, n: 0 };
      had.n++;
      notRun.set(p.shard, had);
    }
    for (const [k, { reason, n }] of [...notRun].sort(([a], [b]) => a - b)) {
      errors.push(`ERROR env shard ${k}'s acceptance parts all failed to set up, so ${n} features of its share never ran: ${reason}`);
    }
  }
  const listed = featureIds(where).length;
  for (const [i, folder] of logs.entries()) {
    const log = folder ? path.join(folder, 'e2e', 'test.log') : '';
    if (!log || !existsSync(log)) continue;
    const m = /^features (\{.*?\}), steps /m.exec(readFileSync(log, 'utf8'));
    if (!m) continue;
    try {
      const counted = Object.values(JSON.parse(m[1] ?? '{}')).reduce((/** @type {number} */ sum, n) => sum + Number(n), 0);
      if (counted !== listed) errors.push(`ERROR env coverage shard ${i + 1} counted ${counted} features at the end, but the lists have ${listed}`);
    } catch {
    }
  }
  const printed = [...new Set(counts.filter(Boolean))];
  if (printed.length > 1) errors.push(`ERROR env coverage the shards printed different acceptance counts: ${printed.join(' | ')}`);
  if (split && printed.length === 0 && logs.some(Boolean)) errors.push('ERROR env coverage no shard printed the acceptance counts');
  return errors;
}

/**
 * @param {string} where
 * @param {string} featureTimesFile
 * @returns {import('./sample.mjs').Durations | null}
 */
export function measuredDurations(where, featureTimesFile) {
  const logs = path.join(where, '.check', 'logs');
  const runs = existsSync(logs) ? readdirSync(logs).filter((d) => /-shard\d+of\d+$/.test(d)).sort().reverse().slice(0, 12) : [];
  /** @type {Record<string, number>} */
  const files = {};
  /** @type {Record<string, number>} */
  const tools = {};
  /** @type {Set<string>} */
  const counted = new Set();
  /** @type {number | undefined} */
  let whole;
  for (const run of runs) {
    for (const pkg of readdirSync(path.join(logs, run), { withFileTypes: true })) {
      const report = path.join(logs, run, pkg.name, 'vitest.json');
      if (!pkg.isDirectory() || !existsSync(report)) continue;
      try {
        for (const file of JSON.parse(readFileSync(report, 'utf8')).testResults ?? []) {
          const rel = /\/ps\/wt\/[^/]+\/(.+)$/.exec(String(file.name))?.[1];
          const ms = Number(file.endTime) - Number(file.startTime);
          if (rel && files[rel] === undefined && ms > 0) files[rel] = Math.round(ms);
          if (rel && /\/test\/invariants\/shard-\d+\.test\.ts$/.test(rel) && !counted.has(rel)) {
            counted.add(rel);
            for (const a of file.assertionResults ?? []) {
              const tool = Array.isArray(a.ancestorTitles) ? String(a.ancestorTitles[0] ?? '') : '';
              if (tool && tools[tool] === undefined) tools[tool] = 0;
              if (tool) tools[tool] = (tools[tool] ?? 0) + Math.round(Number(a.duration) || 0);
            }
          }
        }
      } catch {
      }
    }
    if (whole === undefined && /-shard1of\d+$/.test(run) && existsSync(path.join(logs, run, 'task-times.json'))) {
      try {
        const times = /** @type {Record<string, number>} */ (JSON.parse(readFileSync(path.join(logs, run, 'task-times.json'), 'utf8')));
        whole = Object.entries(times).filter(([task]) => /#(typecheck|lint)$/.test(task)).reduce((sum, [, ms]) => sum + ms, 0);
      } catch {
      }
    }
  }
  const features = readFeatureTimes(featureTimesFile);
  const hasFeatures = Object.keys(features).length > 0;
  const hasTools = Object.keys(tools).length > 0;
  return Object.keys(files).length || hasFeatures ? { files, ...(whole ? { whole } : {}), ...(hasFeatures ? { features } : {}), ...(hasTools ? { tools } : {}) } : null;
}

/**
 * @param {string} file
 * @param {Map<string, { body: string }>} published
 */
export function saveFeatureTimes(file, published) {
  /** @type {Record<string, number>} */
  let times = {};
  try {
    times = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
  }
  for (const [id, p] of published) {
    if (notRunReason(p.body) !== undefined) continue;
    try {
      const steps = Object.values(JSON.parse(p.body).steps ?? {});
      const ran = steps.filter((s) => typeof s?.ms === 'number');
      times[id] = ran.length ? ran.reduce((sum, s) => sum + s.ms, 0) + 1_000 : 0;
    } catch {
    }
  }
  writeFileSync(file, `${JSON.stringify(times)}\n`);
  return times;
}

/**
 * @param {string} file
 * @returns {Record<string, number>}
 */
export function readFeatureTimes(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

/**
 * @param {Map<string, { body: string }>} published
 * @returns {Record<string, Record<string, string>>}
 */
export function stepResults(published) {
  /** @type {Record<string, Record<string, string>>} */
  const out = {};
  for (const [id, p] of [...published].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (notRunReason(p.body) !== undefined) continue;
    try {
      out[id] = Object.fromEntries(Object.entries(JSON.parse(p.body).steps ?? {}).map(([step, s]) => [step, String(/** @type {any} */ (s)?.result)]));
    } catch {
      out[id] = {};
    }
  }
  return out;
}

export const IMPACTED_SHARES_FILE = '.check/impacted-shards.json';

/** @param {{ tools: string[], run: string[], tests: Record<string, string[]> }} plan */
export function planHash(plan) {
  const tests = Object.fromEntries(Object.entries(plan.tests).filter(([, f]) => f.length).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([d, f]) => [d, [...f].sort()]));
  return createHash('sha256').update(JSON.stringify({ tools: [...plan.tools].sort(), run: [...plan.run].sort(), tests })).digest('hex').slice(0, 16);
}

/**
 * @typedef {object} ImpactedShares
 * @property {string} hash
 * @property {string} run
 * @property {number} of
 * @property {Record<string, number>} tools
 * @property {Record<string, number>} features
 * @property {Record<string, number>} files
 * @property {{ tools: string[], features: string[], files: string[] }} left
 * @property {number[]} estimate
 */

export const IMPACTED_PARALLEL = 10;

/**
 * @param {{ tools: string[], run: string[], tests: Record<string, string[]> }} plan
 * @param {number} of
 * @param {import('./sample.mjs').Durations | null} durations
 * @param {{ run: string, budgetMs: number, longestMs?: number }} options
 * @returns {ImpactedShares}
 */
export function splitImpacted(plan, of, durations, { run, budgetMs, longestMs = Infinity }) {
  const median = (/** @type {Record<string, number> | undefined} */ times) => {
    const known = Object.values(times ?? {}).filter((ms) => ms > 0).sort((a, b) => a - b);
    return known.length ? (known[Math.floor(known.length / 2)] ?? 1) : 1;
  };
  const files = Object.entries(plan.tests).flatMap(([dir, list]) => list.map((f) => `${dir}/${f}`));
  /** @type {{ kind: 'tools' | 'features' | 'files', id: string, ms: number }[]} */
  const items = [
    ...plan.tools.map((id) => ({ kind: /** @type {const} */ ('tools'), id, ms: durations?.tools?.[id] ?? median(durations?.tools) })),
    ...plan.run.map((id) => ({ kind: /** @type {const} */ ('features'), id, ms: durations?.features?.[id] ?? median(durations?.features) })),
    ...files.map((id) => ({ kind: /** @type {const} */ ('files'), id, ms: durations?.files[id] ?? median(durations?.files) })),
  ];
  /** @type {ImpactedShares['left']} */
  const left = { tools: [], features: [], files: [] };
  const deal = (/** @type {typeof items} */ list) => {
    const load = Array.from({ length: of }, () => 0);
    /** @type {Map<string, number>} */
    const to = new Map();
    for (const item of [...list].sort((a, b) => b.ms - a.ms || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
      let at = 0;
      for (let i = 1; i < of; i++) if ((load[i] ?? 0) < (load[at] ?? 0)) at = i;
      load[at] = (load[at] ?? 0) + item.ms;
      to.set(`${item.kind}:${item.id}`, at + 1);
    }
    const longest = Math.max(0, ...list.map((i) => i.ms));
    const estimate = load.map((ms) => Math.max(longest, ms / IMPACTED_PARALLEL));
    return { to, estimate };
  };
  let kept = items.filter((i) => i.ms <= longestMs);
  for (const i of items) if (i.ms > longestMs) left[i.kind].push(i.id);
  let dealt = deal(kept);
  const order = { features: 0, tools: 1, files: 2 };
  const cuttable = [...kept].sort((a, b) => order[a.kind] - order[b.kind] || b.ms - a.ms);
  while (kept.length > 0 && Math.max(...dealt.estimate) > budgetMs) {
    const cut = cuttable.shift();
    if (!cut) break;
    kept = kept.filter((i) => i !== cut);
    left[cut.kind].push(cut.id);
    dealt = deal(kept);
  }
  /** @type {Record<string, number>} */
  const toolsTo = {};
  /** @type {Record<string, number>} */
  const featuresTo = {};
  /** @type {Record<string, number>} */
  const filesTo = {};
  for (const item of kept) {
    const k = dealt.to.get(`${item.kind}:${item.id}`) ?? 1;
    if (item.kind === 'tools') toolsTo[item.id] = k;
    else if (item.kind === 'features') featuresTo[item.id] = k;
    else filesTo[item.id] = k;
  }
  for (const list of Object.values(left)) list.sort();
  return { hash: planHash(plan), run, of, tools: toolsTo, features: featuresTo, files: filesTo, left, estimate: dealt.estimate.map((ms) => Math.round(ms)) };
}

/**
 * @template {{ tools: string[], run: string[], tests: Record<string, string[]>, shards: number, parts: number }} P
 * @param {P} plan
 * @param {ImpactedShares} shares
 * @param {number} k
 * @param {string[]} allFeatures
 * @returns {{ plan: P, share: { run: string, shard: number, of: number, features: string[] } }}
 */
export function impactedShare(plan, shares, k, allFeatures) {
  const hash = planHash(plan);
  if (hash !== shares.hash) throw new Error(`this machine's plan (${hash}) is not the one the computer split (${shares.hash}): the synced files or main differ`);
  const leftFeatures = new Set(shares.left.features);
  const tools = plan.tools.filter((t) => shares.tools[t] === k);
  const run = plan.run.filter((id) => !leftFeatures.has(id));
  const mine = run.filter((id) => shares.features[id] === k);
  const planned = new Set(run);
  const share = k === 1 ? [...mine, ...allFeatures.filter((id) => !planned.has(id))] : mine;
  const tests = Object.fromEntries(Object.entries(plan.tests).map(([dir, list]) => [dir, list.filter((f) => shares.files[`${dir}/${f}`] === k)]));
  return {
    plan: { ...plan, tools, run, tests, shards: Math.min(tools.length, plan.shards || tools.length), parts: run.length ? plan.parts : 0 },
    share: { run: shares.run, shard: k, of: shares.of, features: share },
  };
}
