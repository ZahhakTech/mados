// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import type { Harness } from '../boot.ts';
import type { Outcome } from '../drivers.ts';
import { missedBudget } from './timing.ts';
import type { BindingFile, Bindings, Expect, Feature, FeatureList, Step } from './types.ts';

export type StepResult = 'pass' | 'fail' | 'not-built' | 'unbound' | 'ui' | 'blocked' | 'deferred';
export type FeatureState = 'passing' | 'failing' | 'blocked' | 'untested' | 'not-built' | 'deferred';
export type Counts<K extends string> = Record<Exclude<K, 'deferred'>, number> & { deferred?: number };

export interface StepStatus {
  kind: Step['kind'];
  result: StepResult;
  reason?: string;
  ms?: number;
  load?: true;
  ownNeeds?: true;
  stage?: number;
  timing?: true;
}

export interface FeatureStatus {
  module: string;
  title: string;
  status: FeatureState;
  stage?: number;
  missingTools?: string[];
  steps: Record<string, StepStatus>;
  recheck?: true;
  first?: FeatureStatus;
  left?: true;
  notRun?: string;
}

export interface StatusFile {
  about: string;
  generatedAt: string;
  tools: string[];
  features: Record<string, FeatureStatus>;
  counts: {
    features: Counts<FeatureState>;
    steps: Counts<StepResult>;
    stage?: { stage: number; features: Counts<FeatureState>; steps: Counts<StepResult> };
    stages?: Record<string, { stage: number; features: Counts<FeatureState>; steps: Counts<StepResult> }>;
  };
  orphanBindings: string[];
}

export interface RunOptions {
  root: string;
  featuresDir?: string;
  tools: readonly string[];
  boot: () => Promise<Harness>;
  only?: (feature: Feature) => boolean;
  othersPass?: boolean;
  stage?: number;
  listStage?: number;
  toolStages?: Readonly<Record<string, number>>;
  pool?: AcceptancePool;
  share?: ReadonlySet<string>;
  deadline?: number;
}

export const LEFT_PAST_DEADLINE = 'left to the full-suite run: past the time limit';

export interface AcceptancePool {
  claim(id: string): boolean;
  read(id: string): FeatureStatus | undefined;
  publish(id: string, status: FeatureStatus): void;
  pollMs?: number;
}

const ABOUT = 'Computed by the acceptance runner in @mados/e2e from a run of the feature lists. Never edit it by hand.';

function only(lead: RegExp, reasons: readonly string[]): boolean {
  return reasons.length > 0 && reasons.every((reason) => lead.test(reason) && !/\bit also\b|\bwaits? (on|for)\b/i.test(reason));
}

export function loadOnly(reasons: readonly string[]): boolean {
  return only(/^a load step\b/i, reasons);
}

export function webOnly(reasons: readonly string[]): boolean {
  return only(/^a web step\b/i, reasons);
}

export function passingForDependents(status: FeatureStatus | undefined): boolean {
  if (!status) return false;
  if (status.status === 'passing') return true;
  const steps = Object.values(status.steps);
  return (
    (status.status === 'untested' || status.status === 'blocked' || status.status === 'deferred' || status.status === 'failing') &&
    steps.some((step) => step.result === 'pass') &&
    steps.every((step) => step.result === 'pass' || holdsNothingBack(step))
  );
}

function holdsNothingBack(step: StepStatus): boolean {
  return (
    step.result === 'unbound' ||
    step.result === 'ui' ||
    (step.result === 'blocked' && step.ownNeeds === true) ||
    step.result === 'deferred' ||
    (step.result === 'fail' && step.timing === true)
  );
}

function deferredStage(status: FeatureStatus | undefined, current: number): number | undefined {
  if (!status || passingForDependents(status)) return undefined;
  if (status.stage !== undefined && status.stage > current) return status.stage;
  const steps = Object.values(status.steps);
  if (!steps.every((step) => step.result === 'pass' || holdsNothingBack(step))) return undefined;
  const stages = steps.flatMap((step) => (step.result === 'deferred' && step.stage !== undefined ? [step.stage] : []));
  return stages.length ? Math.max(...stages) : undefined;
}

function allLater(stages: readonly (number | undefined)[], current: number): number | undefined {
  if (stages.length === 0 || stages.some((stage) => stage === undefined || stage <= current)) return undefined;
  return Math.max(...(stages as number[]));
}

function citedStages(reason: string, lookup: { feature(id: string): number | undefined; tool(name: string): number | undefined; list(name: string): number | undefined }): number[] {
  const out: number[] = [];
  for (const [n] of reason.matchAll(/\bstage (\d)\b/gi)) out.push(Number(n.slice(-1)));
  for (const [, name = ''] of reason.matchAll(/\bthe ([a-z][a-z0-9-]*) list\b/g)) {
    const stage = lookup.list(name);
    if (stage !== undefined) out.push(stage);
  }
  for (const [name] of reason.matchAll(/(?<![\w./-])[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+(?![\w/-])/g)) {
    const stage = lookup.feature(name) ?? lookup.tool(name);
    if (stage !== undefined) out.push(stage);
  }
  return out;
}

function indexedStages(root: string): Record<string, number> {
  const file = path.join(root, 'acceptance', 'contracts', 'index.json');
  if (!existsSync(file)) return {};
  const index = JSON.parse(readFileSync(file, 'utf8')) as { tools?: Record<string, { stage?: unknown }> };
  return Object.fromEntries(Object.entries(index.tools ?? {}).flatMap(([name, entry]) => (typeof entry.stage === 'number' ? [[name, entry.stage]] : [])));
}

export function loadFeatureLists(dir: string): FeatureList[] {
  return readdirSync(dir)
    .filter((file) => file.endsWith('.json'))
    .sort()
    .map((file) => JSON.parse(readFileSync(path.join(dir, file), 'utf8')) as FeatureList);
}

function links(step: Step): { file: string; key: string }[] {
  return (Array.isArray(step.test) ? step.test : [step.test]).map((link) => {
    const [file = '', key = ''] = link.split('#');
    return { file, key };
  });
}

const expect: Expect = {
  ok(condition, message) {
    if (!condition) throw new Error(message);
  },
  equal(actual, expected, message) {
    if (!isDeepStrictEqual(actual, expected)) {
      throw new Error(`${message}\n  expected: ${JSON.stringify(expected)}\n  actual:   ${JSON.stringify(actual)}`);
    }
  },
  done<T>(outcome: Outcome, message: string): T {
    if (!outcome.ok) throw new Error(`${message}: ${JSON.stringify(outcome.error)}`);
    return outcome.data as T;
  },
  refused(outcome, code, message) {
    if (outcome.ok || outcome.error.code !== code) throw new Error(`${message}: expected ${code}, got ${JSON.stringify(outcome)}`);
  },
};

function ordered(features: Feature[]): Feature[] {
  const byId = new Map(features.map((feature) => [feature.id, feature]));
  const known = (ids: readonly string[], self: string) => [...new Set(ids)].filter((id) => id !== self && byId.has(id));
  const deps = new Map(features.map((f) => [f.id, known(f.dependsOn ?? [], f.id)]));
  const needs = new Map(features.map((f) => [f.id, known(f.acceptance.flatMap((step) => step.needs ?? []), f.id)]));
  const out: Feature[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (id: string): boolean => {
    const now = state.get(id);
    if (now) return now === 'done';
    state.set(id, 'visiting');
    for (const dependency of deps.get(id) ?? []) {
      if (!visit(dependency)) {
        state.delete(id);
        return false;
      }
    }
    for (const needed of needs.get(id) ?? []) visit(needed);
    state.set(id, 'done');
    const feature = byId.get(id);
    if (feature) out.push(feature);
    return true;
  };
  for (let placed = -1; out.length < features.length && placed !== out.length; ) {
    placed = out.length;
    for (const feature of features) visit(feature.id);
  }
  for (const feature of features) if (state.get(feature.id) !== 'done') out.push(feature);
  return out;
}

function ownNeedsSteps(status: FeatureStatus): string[] {
  return Object.entries(status.steps).flatMap(([id, step]) => (step.result === 'blocked' && step.ownNeeds ? [id] : []));
}

function featureState(status: FeatureStatus): FeatureState {
  const results = Object.values(status.steps).map((step) => step.result);
  if (results.includes('not-built') || (status.missingTools?.length && !results.includes('deferred'))) return 'not-built';
  if (results.includes('fail')) return 'failing';
  if (results.includes('blocked')) return 'blocked';
  if (results.includes('unbound') || results.includes('ui') || results.length === 0) return 'untested';
  if (results.includes('deferred')) return 'deferred';
  return 'passing';
}

function firstLines(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return text.split('\n').slice(0, 6).join('\n');
}

export async function runAcceptance(options: RunOptions): Promise<StatusFile> {
  const featuresDir = options.featuresDir ?? path.join(options.root, 'features');
  const lists = loadFeatureLists(featuresDir);
  const moduleOf = new Map<string, string>();
  for (const list of lists) for (const feature of list.features) moduleOf.set(feature.id, list.module);
  const features = ordered(lists.flatMap((list) => list.features));
  const registered = new Set(options.tools);

  const current = options.stage;
  const toolStages: Record<string, number> = current === undefined ? {} : { ...indexedStages(options.root), ...options.toolStages };
  const unstaged = options.listStage ?? current;
  const listStages = new Map(lists.map((list) => [list.module, list.stage ?? unstaged]));
  const featureStages = new Map<string, number>();
  if (current !== undefined) {
    for (const list of lists) {
      for (const feature of list.features) {
        const own = list.stage ?? options.listStage ?? current;
        featureStages.set(feature.id, Math.max(own, ...feature.tools.map((tool) => toolStages[tool] ?? own)));
      }
    }
  }
  const lookup = {
    feature: (id: string) => featureStages.get(id),
    tool: (name: string) => toolStages[name],
    list: (name: string) => listStages.get(name),
  };
  const deferOr = (step: Step, stage: number | undefined, otherwise: StepStatus): StepStatus =>
    current === undefined || stage === undefined
      ? otherwise
      : { kind: step.kind, result: 'deferred', stage, reason: `deferred (stage ${stage}): ${otherwise.reason ?? otherwise.result}` };

  const bindingFiles = new Map<string, Bindings | Error>();
  const usesOf = new Map<string, readonly string[]>();
  const pendingOf = new Map<string, string>();
  const linkedKeys = new Set<string>();
  for (const feature of features) {
    for (const step of feature.acceptance) {
      for (const { file, key } of links(step)) {
        linkedKeys.add(`${file}#${key}`);
        if (bindingFiles.has(file)) continue;
        const full = path.join(options.root, file);
        if (!existsSync(full)) continue;
        try {
          const module = (await import(pathToFileURL(full).href)) as Partial<Record<keyof BindingFile, unknown>>;
          if (!module.default || typeof module.default !== 'object') throw new Error(`${file} has no default export of bindings`);
          bindingFiles.set(file, module.default as Bindings);
          for (const [key, tools] of Object.entries((module.uses ?? {}) as BindingFile['uses'] & object)) usesOf.set(`${file}#${key}`, tools);
          for (const [key, why] of Object.entries((module.pending ?? {}) as BindingFile['pending'] & object)) pendingOf.set(`${file}#${key}`, why);
        } catch (error) {
          bindingFiles.set(file, error instanceof Error ? error : new Error(String(error)));
        }
      }
    }
  }
  const orphanBindings: string[] = [];
  for (const [file, bindings] of bindingFiles) {
    if (bindings instanceof Error) continue;
    for (const key of Object.keys(bindings)) if (!linkedKeys.has(`${file}#${key}`)) orphanBindings.push(`${file}#${key}`);
  }
  for (const link of [...usesOf.keys(), ...pendingOf.keys()]) if (!linkedKeys.has(link)) orphanBindings.push(link);

  const statuses: Record<string, FeatureStatus> = {};
  const byIdAll = new Map(features.map((feature) => [feature.id, feature]));
  const assumed = (id: string): boolean => {
    const feature = byIdAll.get(id);
    return options.othersPass === true && options.only !== undefined && feature !== undefined && !options.only(feature);
  };
  const place = new Map(features.map((feature, i) => [feature.id, i]));

  const kept = new Map<string, { ran: string[]; steps: Record<string, StepStatus> }>();

  const evaluate = async (feature: Feature, late?: FeatureStatus, early?: 'early'): Promise<FeatureStatus> => {
    const at = place.get(feature.id) ?? 0;
    const seen = (id: string): FeatureStatus | undefined => (late ? (id === feature.id ? undefined : (place.get(id) ?? Infinity) < at ? statuses[id] : (statuses[id]?.first ?? statuses[id])) : (place.get(id) ?? Infinity) < at ? (statuses[id]?.first ?? statuses[id]) : undefined);
    const passing = (id: string) => assumed(id) || (early !== undefined && (place.get(id) ?? Infinity) < at && !statuses[id]) || passingForDependents(seen(id));
    const stage = featureStages.get(feature.id);
    const status: FeatureStatus = {
      module: moduleOf.get(feature.id) ?? '',
      title: feature.title,
      status: 'untested',
      ...(stage === undefined ? {} : { stage }),
      steps: late ? { ...late.steps } : {},
      ...(late?.left ? { left: true as const } : {}),
    };
    if (!early) statuses[feature.id] = status;
    const again = late ? new Set(ownNeedsSteps(late)) : undefined;
    const missingTools = feature.tools.filter((tool) => !registered.has(tool));
    if (missingTools.length) status.missingTools = missingTools;
    const selected = options.only ? options.only(feature) : true;
    const blockedBy = (feature.dependsOn ?? []).filter((id) => !passing(id));
    const later = current !== undefined && stage !== undefined && stage > current ? stage : undefined;
    const waitingOn = (ids: readonly string[]) => (current === undefined ? undefined : allLater(ids.map((id) => deferredStage(seen(id), current)), current));

    const runnable: { step: Step; bindings: { file: string; key: string; run: Bindings[string] }[] }[] = [];
    for (const step of feature.acceptance) {
      if (again && !again.has(step.id)) continue;
      if (missingTools.length) {
        const notBuilt: StepStatus = { kind: step.kind, result: 'not-built', reason: `not registered: ${missingTools.join(', ')}` };
        status.steps[step.id] = deferOr(step, later ?? (current === undefined ? undefined : allLater(missingTools.map(lookup.tool), current)), notBuilt);
        continue;
      }
      const needed = [...new Set([...blockedBy, ...(step.needs ?? []).filter((id) => !passing(id))])];
      if (needed.length) {
        const blocked: StepStatus = {
          kind: step.kind,
          result: 'blocked',
          reason: `not passing yet: ${needed.join(', ')}`,
          ...(blockedBy.length === 0 ? { ownNeeds: true as const } : {}),
        };
        status.steps[step.id] = deferOr(step, later ?? waitingOn(needed), blocked);
        continue;
      }
      const bound: { file: string; key: string; run: Bindings[string] }[] = [];
      const problems: string[] = [];
      for (const { file, key } of links(step)) {
        const bindings = bindingFiles.get(file);
        if (bindings instanceof Error) problems.push(`${file} does not load: ${firstLines(bindings)}`);
        const run = bindings instanceof Error ? undefined : bindings?.[key];
        if (run) bound.push({ file, key, run });
      }
      if (problems.length) {
        status.steps[step.id] = { kind: step.kind, result: 'fail', reason: problems.join('\n') };
        continue;
      }
      const unregistered = [...new Set(links(step).flatMap((l) => usesOf.get(`${l.file}#${l.key}`) ?? []))].filter((tool) => !registered.has(tool));
      if (unregistered.length) {
        const notBuilt: StepStatus = { kind: step.kind, result: 'not-built', reason: `not registered: ${unregistered.join(', ')} (used by the binding)` };
        status.steps[step.id] = deferOr(step, later ?? (current === undefined ? undefined : allLater(unregistered.map(lookup.tool), current)), notBuilt);
        continue;
      }
      const pending = links(step).flatMap((l) => pendingOf.get(`${l.file}#${l.key}`) ?? []);
      if (webOnly(pending)) {
        const ui: StepStatus = { kind: step.kind, result: 'ui', reason: `pending: ${pending.join('; ')}` };
        const cited = current === undefined ? undefined : allLater(pending.map((why) => allLater(citedStages(why, lookup), current)), current);
        status.steps[step.id] = deferOr(step, later ?? cited, ui);
        continue;
      }
      if (bound.length === 0) {
        const reason = pending.length ? `pending: ${pending.join('; ')}` : `no binding for ${links(step).map((l) => `${l.file}#${l.key}`).join(', ')}`;
        const unbound: StepStatus = { kind: step.kind, result: 'unbound', reason, ...(loadOnly(pending) ? { load: true as const } : {}) };
        const cited = current === undefined || pending.length === 0 ? undefined : allLater(pending.map((why) => allLater(citedStages(why, lookup), current)), current);
        status.steps[step.id] = deferOr(step, later ?? cited, unbound);
        continue;
      }
      if (!selected) {
        status.steps[step.id] = { kind: step.kind, result: 'unbound', reason: 'not selected for this run' };
        continue;
      }
      runnable.push({ step, bindings: bound });
    }

    const past = () => options.deadline !== undefined && Date.now() >= options.deadline;
    const leave = (from: number) => {
      for (const { step } of runnable.slice(from)) status.steps[step.id] = { kind: step.kind, result: 'unbound', reason: LEFT_PAST_DEADLINE };
      if (from < runnable.length) status.left = true;
    };
    const had = late || early ? undefined : kept.get(feature.id);
    if (!early) kept.delete(feature.id);
    let from = 0;
    while (had && from < runnable.length && had.ran[from] === runnable[from]?.step.id) from++;
    const ran: string[] = [];
    if (from === runnable.length || past()) {
      for (const { step } of runnable.slice(0, from)) status.steps[step.id] = had?.steps[step.id] ?? { kind: step.kind, result: 'unbound' };
      leave(from);
    } else {
      const h = await options.boot();
      try {
        for (const [i, { step, bindings }] of runnable.entries()) {
          if (past()) {
            leave(i);
            break;
          }
          h.currentStep = `${feature.id}.${step.id}`;
          const started = Date.now();
          try {
            for (const binding of bindings) await binding.run({ h, feature, step, expect });
            status.steps[step.id] = { kind: step.kind, result: 'pass', ms: Date.now() - started };
          } catch (error) {
            const reason = firstLines(error);
            status.steps[step.id] = { kind: step.kind, result: 'fail', reason, ms: Date.now() - started, ...(missedBudget(step, reason) ? { timing: true as const } : {}) };
          }
          ran.push(step.id);
        }
      } finally {
        await h.close();
      }
    }
    if (early) kept.set(feature.id, { ran, steps: status.steps });
    status.steps = Object.fromEntries(feature.acceptance.map((step) => [step.id, status.steps[step.id] ?? { kind: step.kind, result: 'unbound' as const }]));
    status.status = featureState(status);
    if (!late && ownNeedsSteps(status).length) status.recheck = true;
    if (late) {
      const asLeft = { ...late };
      delete asLeft.recheck;
      status.first = late.first ?? asLeft;
    }
    return status;
  };

  const mine: string[] = [];
  const pool = options.pool;
  const byId = new Map(features.map((feature) => [feature.id, feature]));
  if (!pool) {
    for (const feature of features) {
      await evaluate(feature);
      mine.push(feature.id);
    }
    for (const id of mine) {
      const first = statuses[id];
      const feature = byId.get(id);
      if (first?.recheck && feature) await evaluate(feature, first);
    }
  } else {
    const before = new Map(
      features.map((feature) => {
        const at = place.get(feature.id) ?? 0;
        const named = [...(feature.dependsOn ?? []), ...feature.acceptance.flatMap((step) => step.needs ?? [])];
        return [feature.id, [...new Set(named)].filter((id) => (place.get(id) ?? Infinity) < at)];
      }),
    );
    const done = (id: string): boolean => {
      if (statuses[id]) return true;
      const published = pool.read(id);
      if (published) statuses[id] = published;
      return published !== undefined;
    };
    const left = new Set(features.filter((feature) => options.share?.has(feature.id) ?? true).map((feature) => feature.id));
    const ready = (feature: Feature) => (before.get(feature.id) ?? []).every(done);
    const waiting: Feature[] = [];
    while (left.size > 0 || waiting.length > 0) {
      const settled = waiting.find(ready);
      if (settled) {
        waiting.splice(waiting.indexOf(settled), 1);
        pool.publish(settled.id, await evaluate(settled));
        mine.push(settled.id);
        continue;
      }
      let next: Feature | undefined;
      for (const feature of features) {
        if (!left.has(feature.id)) continue;
        left.delete(feature.id);
        if (pool.claim(feature.id)) {
          next = feature;
          break;
        }
      }
      if (!next) {
        if (options.share) for (const id of options.share) done(id);
        if (left.size > 0 || waiting.length > 0) await new Promise((resolve) => setTimeout(resolve, pool.pollMs ?? 250));
        continue;
      }
      if (ready(next)) {
        pool.publish(next.id, await evaluate(next));
        mine.push(next.id);
        continue;
      }
      for (const id of before.get(next.id) ?? []) done(id);
      await evaluate(next, undefined, 'early').catch(() => undefined);
      waiting.push(next);
    }
    if (options.share) for (const id of options.share) done(id);
    const last = (id: string): boolean => {
      const published = pool.read(id);
      if (!published || published.recheck) return false;
      statuses[id] = published;
      return true;
    };
    for (const id of [...mine].sort((a, b) => (place.get(a) ?? 0) - (place.get(b) ?? 0))) {
      const first = statuses[id];
      const feature = byId.get(id);
      if (!first?.recheck || !feature) continue;
      const at = place.get(id) ?? 0;
      const again = ownNeedsSteps(first);
      const named = [...(feature.dependsOn ?? []), ...feature.acceptance.filter((step) => again.includes(step.id)).flatMap((step) => step.needs ?? [])];
      const needed = [...new Set(named)].filter((n) => place.has(n) && n !== id);
      while (!needed.every((n) => ((place.get(n) ?? Infinity) < at ? last(n) : done(n)))) await new Promise((resolve) => setTimeout(resolve, pool.pollMs ?? 250));
      pool.publish(id, await evaluate(feature, first));
    }
  }
  return statusFile(
    mine.map((id) => [id, statuses[id] as FeatureStatus]),
    { tools: [...registered], current, orphanBindings },
  );
}

export function statusFile(
  entries: readonly (readonly [string, FeatureStatus])[],
  run: { tools: readonly string[]; current: number | undefined; orphanBindings: readonly string[] },
): StatusFile {
  const { current } = run;
  const count = (of: readonly FeatureStatus[]) => {
    const featureCounts: Counts<FeatureState> = { passing: 0, failing: 0, blocked: 0, untested: 0, 'not-built': 0, ...(current === undefined ? {} : { deferred: 0 }) };
    const stepCounts: Counts<StepResult> = { pass: 0, fail: 0, 'not-built': 0, unbound: 0, ui: 0, blocked: 0, ...(current === undefined ? {} : { deferred: 0 }) };
    for (const status of of) {
      (featureCounts as Record<FeatureState, number>)[status.status]++;
      for (const step of Object.values(status.steps)) (stepCounts as Record<StepResult, number>)[step.result]++;
    }
    return { features: featureCounts, steps: stepCounts };
  };
  const all = entries.map(([, status]) => status);
  return {
    about: ABOUT,
    generatedAt: new Date().toISOString(),
    tools: [...run.tools].sort(),
    features: Object.fromEntries(
      [...entries]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([id, status]) => {
        const kept = { ...status };
        delete kept.first;
        return [id, kept];
      }),
    ),
    counts: {
      ...count(all),
      ...(current === undefined
        ? {}
        : {
            stage: { stage: current, ...count(all.filter((status) => (status.stage ?? current) <= current)) },
            stages: Object.fromEntries(
              [...new Set(all.map((status) => status.stage ?? current))]
                .filter((stage) => stage <= current)
                .sort((a, b) => a - b)
                .map((stage) => [String(stage), { stage, ...count(all.filter((status) => (status.stage ?? current) <= stage)) }]),
            ),
          }),
    },
    orphanBindings: [...run.orphanBindings].sort(),
  };
}

export function writeStatusFile(file: string, status: StatusFile): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(status, null, 2)}\n`);
}

export function failures(status: StatusFile): string[] {
  return Object.entries(status.features).flatMap(([id, feature]) =>
    Object.entries(feature.steps)
      .filter(([, step]) => step.result === 'fail')
      .map(([stepId, step]) => `${id}.${stepId}: ${step.reason ?? 'failed'}`),
  );
}
