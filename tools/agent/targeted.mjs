// @ts-check
// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: MIT

import { wholeFileFailure } from './report.mjs';

const PART = /^test\/acceptance\/part-\d+\.test\.ts$/;
const SHARD = /^test\/invariants\/shard-\d+\.test\.ts$/;
const FEATURE = /^acceptance part \d+ of \d+ (\S+)$/;
const TOOL = /^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)+$/;

/** @param {string} key */
export function canonicalKey(key) {
  const m = /^(\S+) test (\S+) (.*)$/.exec(key);
  if (!m) return key;
  const [, pkg, file = '', name = ''] = m;
  if (PART.test(file)) {
    const feature = FEATURE.exec(name)?.[1];
    return feature ? `${pkg} acceptance ${feature}` : key;
  }
  if (SHARD.test(file) && !wholeFileFailure(name)) return `${pkg} invariants ${name}`;
  return key;
}

/**
 * @typedef {object} TargetedPlan
 * @property {string[]} features
 * @property {string[]} tools
 * @property {Record<string, string[]>} tests
 * @property {Record<string, string[]>} tasks
 */

/**
 * @param {string[]} keys
 * @param {{ short: string, dir: string }[]} packages
 * @returns {TargetedPlan | null}
 */
export function targetedPlan(keys, packages) {
  const dirOf = new Map(packages.map((p) => [p.short, p.dir]));
  /** @type {Set<string>} */
  const features = new Set();
  /** @type {Set<string>} */
  const tools = new Set();
  /** @type {Record<string, Set<string>>} */
  const tests = {};
  /** @type {Record<string, Set<string>>} */
  const tasks = {};
  for (const key of keys) {
    const m = /^(\S+) (\S+) (\S+) (.*)$/.exec(key);
    if (!m) return null;
    const [, pkg = '', task = '', file = '', name = ''] = m;
    const dir = dirOf.get(pkg);
    if (dir === undefined) return null;
    if (task === 'typecheck' || task === 'lint') {
      (tasks[dir] ??= new Set()).add(task);
      continue;
    }
    if (task !== 'test' || !/\.test\.\w+$/.test(file)) return null;
    if (PART.test(file)) {
      const feature = FEATURE.exec(name)?.[1];
      if (!feature) return null;
      features.add(feature);
    } else if (SHARD.test(file)) {
      const tool = name.split(' ')[0] ?? '';
      if (!TOOL.test(tool) || wholeFileFailure(name)) return null;
      tools.add(tool);
    } else {
      (tests[dir] ??= new Set()).add(file);
    }
  }
  /** @param {Record<string, Set<string>>} by */
  const lists = (by) => Object.fromEntries(Object.entries(by).map(([d, s]) => [d, [...s].sort()]));
  return { features: [...features].sort(), tools: [...tools].sort(), tests: lists(tests), tasks: lists(tasks) };
}

/** @param {TargetedPlan} plan */
export const encodePlan = (plan) => Buffer.from(JSON.stringify(plan)).toString('base64url');

/**
 * @param {string} value
 * @returns {TargetedPlan}
 */
export function decodePlan(value) {
  const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  /** @param {unknown} v */
  const strings = (v) => (Array.isArray(v) ? v.filter((s) => typeof s === 'string') : []);
  /** @param {unknown} v */
  const byDir = (v) => Object.fromEntries(Object.entries(v && typeof v === 'object' ? v : {}).map(([d, l]) => [d, strings(l)]));
  return { features: strings(parsed.features), tools: strings(parsed.tools), tests: byDir(parsed.tests), tasks: byDir(parsed.tasks) };
}
