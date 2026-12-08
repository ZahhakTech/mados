// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { workspaceRoot } from '@mados/db';
import { beforeAll, describe, expect, inject, it } from 'vitest';
import { boot } from '../../src/index.ts';
import { ACCEPTANCE_STAGE, FEATURE_STATUS_FILE, LEFT_PAST_DEADLINE, LIST_STAGE, acceptanceTemplate, loadFeatureLists, runAcceptance, statusFile, writeStatusFile } from '../../src/acceptance/index.ts';
import { filePool } from '../../src/acceptance/pool.ts';
import { TIMING_MARK, missedBudget } from '../../src/acceptance/timing.ts';
import { selection } from '../../src/plan.ts';

const PART = /^part-(\d+)\.test\.ts$/;
const DIR = path.dirname(fileURLToPath(import.meta.url));

function partCount(): number {
  const numbers = readdirSync(DIR)
    .map((name) => PART.exec(name)?.[1])
    .filter((n): n is string => n !== undefined)
    .map(Number)
    .sort((a, b) => a - b);
  numbers.forEach((n, i) => {
    if (n !== i + 1) throw new Error(`the acceptance part files must be numbered 1 to ${numbers.length} with none missing; found ${numbers.join(', ')}`);
  });
  return numbers.length;
}

const REPORTERS = 10;

function reporter(id: string, of: number): number {
  return (createHash('sha256').update(id).digest().readUInt32BE(0) % Math.min(of, REPORTERS)) + 1;
}

function lastHere(poolDir: string, part: number, of: number): boolean {
  const dir = path.join(poolDir, 'parts');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, String(part)), '');
  if (readdirSync(dir).filter((name) => /^\d+$/.test(name)).length < of) return false;
  try {
    writeFileSync(path.join(dir, 'last'), String(part), { flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}

function firstLine(error: unknown): string {
  const line = (error instanceof Error ? error.message : String(error)).split('\n').find((l) => l.trim()) ?? 'failed';
  return line.length > 300 ? `${line.slice(0, 297)}...` : line;
}

function setupFailed(poolDir: string, pool: ReturnType<typeof filePool>, part: number, of: number, ids: readonly string[], reason: string): void {
  const dir = path.join(poolDir, 'setup-failed');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, String(part)), reason);
  if (readdirSync(dir).filter((name) => /^\d+$/.test(name)).length < of) return;
  try {
    writeFileSync(path.join(dir, 'last'), String(part), { flag: 'wx' });
  } catch {
    return;
  }
  let n = 0;
  for (const id of ids) {
    if (pool.read(id) !== undefined || !pool.claim(id)) continue;
    pool.publish(id, {
      module: '',
      title: id,
      status: 'failing',
      notRun: reason,
      steps: { setup: { kind: 'failure', result: 'fail', reason: `not run: no acceptance part on this machine could set up: ${reason}` } },
    });
    n++;
  }
  console.error(`acceptance: none of the ${of} parts on this machine could set up; ${n} features published as never run: ${reason}`);
}

export function definePart(url: string): void {
  const name = path.basename(fileURLToPath(url));
  const part = Number(PART.exec(name)?.[1]);
  const of = partCount();
  const root = workspaceRoot();
  const features = loadFeatureLists(path.join(root, 'features')).flatMap((list) => list.features);
  const { features: only, share, deadline } = selection();
  const named = only ? features.filter((f) => only.has(f.id)) : features;
  const reported = share ? named.filter((f) => share.features.has(f.id)) : named;
  const reportedBy = only ? new Map(named.map((f, i) => [f.id, (i % Math.min(of, named.length)) + 1])) : undefined;
  const poolDir = inject('acceptancePool');
  const pool = filePool(poolDir);
  let orphans: readonly string[] = [];
  let took = false;

  beforeAll(async () => {
    const setUp = async () => {
      const first = await boot();
      const tools = first.registry.tools.map((tool) => tool.name);
      await first.close();
      return { tools, template: await acceptanceTemplate() };
    };
    const { tools, template } = await setUp().catch((error: unknown) => {
      const reason = firstLine(error);
      if (!only) setupFailed(poolDir, pool, part, of, reported.map((f) => f.id), reason);
      throw new Error(`acceptance part ${part} could not set up: ${reason}`, { cause: error });
    });
    const status = await runAcceptance({
      root,
      tools,
      stage: ACCEPTANCE_STAGE,
      listStage: LIST_STAGE,
      pool,
      ...(share ? { share: share.features } : {}),
      ...(only ? { only: (f) => only.has(f.id), othersPass: true } : {}),
      ...(deadline !== undefined ? { deadline } : {}),
      boot: () => boot({ template, engine: true }),
    });
    orphans = status.orphanBindings;
    writeStatusFile(FEATURE_STATUS_FILE.replace(/\.json$/, `.part-${String(part).padStart(2, '0')}.json`), status);
    console.log(`part ${part}: ${Object.keys(status.features).length} features, ${JSON.stringify(status.counts.steps)}`);

    const last = share ? lastHere(poolDir, part, of) : true;
    if (share && last) {
      const complete = () => {
        for (const feature of reported) pool.read(feature.id);
        const published = pool.published();
        return published.size >= features.length && [...published.values()].every((s) => !s.recheck);
      };
      while (!complete()) await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    const all = pool.published();
    took = true;
    if (last && !only && all.size === features.length && features.length > 0 && [...all.values()].every((s) => !s.recheck)) {
      const whole = statusFile([...all], { tools, current: ACCEPTANCE_STAGE, orphanBindings: status.orphanBindings });
      writeStatusFile(FEATURE_STATUS_FILE, whole);
      console.log(`features ${JSON.stringify(whole.counts.features)}, steps ${JSON.stringify(whole.counts.steps)}, in ${FEATURE_STATUS_FILE}`);
      for (const counted of Object.values(whole.counts.stages ?? {})) console.log(`stage ${counted.stage} and earlier: ${JSON.stringify(counted)}`);
    }
  }, 3_600_000);

  describe(`acceptance part ${part} of ${of}`, () => {
    const leftFile = path.join(path.dirname(FEATURE_STATUS_FILE), `impacted-left.part-${String(part).padStart(2, '0')}.json`);
    const left: string[] = [];
    for (const feature of reported.filter((f) => (reportedBy ? reportedBy.get(f.id) : reporter(f.id, of)) === part)) {
      it(feature.id, async (context) => {
        let status = pool.read(feature.id);
        while (!status || status.recheck) {
          await new Promise((resolve) => setTimeout(resolve, 1_000));
          status = pool.read(feature.id);
        }
        const failures = Object.entries(status.steps).flatMap(([step, result]) => (result.result === 'fail' ? [{ step, reason: result.reason ?? 'failed' }] : []));
        const failed = failures.map((f) => `${feature.id}.${f.step}: ${f.reason}`);
        if (status.left) {
          left.push(feature.id);
          mkdirSync(path.dirname(leftFile), { recursive: true });
          writeFileSync(leftFile, `${JSON.stringify({ features: left })}\n`);
          if (failures.length === 0) context.skip(LEFT_PAST_DEADLINE);
        }
        const timing = failures.length > 0 && failures.every((f) => {
          const step = feature.acceptance.find((s) => s.id === f.step);
          return step !== undefined && missedBudget(step, f.reason);
        });
        expect(failed, `${timing ? `${TIMING_MARK} ` : ''}${failed.join(' | ')}`).toEqual([]);
      }, 3_600_000);
    }

    if (share || part > REPORTERS) {
      it('took its share of the features', () => {
        expect(took).toBe(true);
      });
    }

    if (part === 1 && (!share || share.shard === 1)) {
      it('every binding is linked from a step', () => {
        expect(orphans, 'bindings that no step links to').toEqual([]);
      });
    }
  });
}
