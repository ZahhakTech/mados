// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type * as Fs from 'node:fs';
import { readdirSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { dealtByTime, registeredTools } from './suite.ts';

const durations = vi.hoisted(() => ({ content: undefined as string | Error | undefined }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>();
  const readFileSync = ((file: unknown, ...rest: unknown[]) => {
    if (durations.content !== undefined && String(file).endsWith('/.shard-durations.json')) {
      if (durations.content instanceof Error) throw durations.content;
      return durations.content;
    }
    return (actual.readFileSync as (...args: unknown[]) => unknown)(file, ...rest);
  }) as typeof actual.readFileSync;
  return { ...actual, readFileSync, default: { ...actual, readFileSync } };
});

const SHARD = /^shard-(\d+)\.test\.ts$/;
const files = readdirSync(new URL('.', import.meta.url)).filter((name) => SHARD.test(name)).length;
const names = (await registeredTools()).tools.map((tool) => tool.name);
const SETUP_MS = 3_000;

function withTimes(content: string | Error | undefined, deal: () => Map<string, number> | null): Map<string, number> | null {
  durations.content = content;
  try {
    return deal();
  } finally {
    durations.content = undefined;
  }
}

function expectPartition(shardOf: Map<string, number>, count: number, tools: readonly string[] = names): void {
  expect(shardOf.size).toBe(tools.length);
  expect([...shardOf.keys()].sort()).toEqual([...tools].sort());
  for (const [name, shard] of shardOf) {
    expect(Number.isInteger(shard), `${name} is dealt to ${shard}`).toBe(true);
    expect(shard, name).toBeGreaterThanOrEqual(0);
    expect(shard, name).toBeLessThan(count);
  }
}

function dealtByPosition(tools: readonly string[], count: number): Map<string, number> {
  return new Map(tools.map((name, index) => [name, index % count]));
}

function sampleTimes(tools: readonly string[]): Record<string, number> {
  let seed = 20261120;
  const next = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  return Object.fromEntries(tools.map((name, index) => [name, index % 97 === 0 ? 90_000 + Math.round(next() * 60_000) : 500 + Math.round(next() ** 3 * 40_000)]));
}

function loads(shardOf: Map<string, number>, ms: (name: string) => number, count: number): number[] {
  const out = Array.from({ length: count }, () => 0);
  for (const [name, shard] of shardOf) out[shard] = (out[shard] ?? 0) + ms(name);
  return out;
}

describe('the invariant shard deal', () => {
  it('has shard files numbered 1 to N and a registry to deal', () => {
    expect(files).toBeGreaterThan(0);
    expect(names.length).toBeGreaterThan(files);
    expect(new Set(names).size).toBe(names.length);
  });

  it('deals by position without measured times: every tool in one file, none left empty', () => {
    const missing = Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
    expect(withTimes(missing, () => dealtByTime(names, files))).toBeNull();
    const byPosition = dealtByPosition(names, files);
    expectPartition(byPosition, files);
    expect(new Set(byPosition.values()).size).toBe(files);
  });

  it('deals by measured time: every tool in exactly one file 0..N-1, none left empty', () => {
    const shardOf = withTimes(JSON.stringify({ files: {}, tools: sampleTimes(names) }), () => dealtByTime(names, files));
    expect(shardOf, 'the injected times were read').not.toBeNull();
    if (!shardOf) return;
    expectPartition(shardOf, files);
    expect(new Set(shardOf.values()).size).toBe(files);
  });

  it('leaves the files about equal: the most loaded is within one tool of the least, and no worse than by position', () => {
    const times = sampleTimes(names);
    const shardOf = withTimes(JSON.stringify({ tools: times }), () => dealtByTime(names, files));
    expect(shardOf).not.toBeNull();
    if (!shardOf) return;
    const ms = (name: string) => (times[name] ?? 0) + SETUP_MS;
    const byTime = loads(shardOf, ms, files);
    const byPosition = loads(dealtByPosition(names, files), ms, files);
    const longest = Math.max(...names.map(ms));
    expect(Math.max(...byTime) - Math.min(...byTime)).toBeLessThanOrEqual(longest);
    expect(Math.max(...byTime)).toBeLessThanOrEqual(Math.max(...byPosition));
  });

  it('deals tools missing from the times as the median, still each exactly once', () => {
    const times = sampleTimes(names);
    const some = Object.fromEntries(Object.entries(times).filter((_, i) => i % 3 === 0));
    const shardOf = withTimes(JSON.stringify({ tools: { ...some, 'a.tool.no.longer.registered': 50_000 } }), () => dealtByTime(names, files));
    expect(shardOf).not.toBeNull();
    if (shardOf) expectPartition(shardOf, files);
  });

  it('is the same deal on every call, ties going by registry order to the lower file', () => {
    const content = JSON.stringify({ tools: sampleTimes(names) });
    const first = withTimes(content, () => dealtByTime(names, files));
    const second = withTimes(content, () => dealtByTime(names, files));
    expect(first && [...first]).toEqual(second && [...second]);
    const equal = withTimes(JSON.stringify({ tools: Object.fromEntries(names.map((name) => [name, 1_000])) }), () => dealtByTime(names, files));
    expect(equal && [...equal]).toEqual([...dealtByPosition(names, files)]);
  });

  it('deals to one file, and to more files than tools, each tool once', () => {
    const content = JSON.stringify({ tools: sampleTimes(names) });
    const one = withTimes(content, () => dealtByTime(names, 1));
    expect(one).not.toBeNull();
    if (one) expectPartition(one, 1);
    const few = names.slice(0, 7);
    const many = withTimes(content, () => dealtByTime(few, files));
    expect(many).not.toBeNull();
    if (many) {
      expectPartition(many, files, few);
      expect(new Set(many.values()).size, 'each of fewer tools than files has a file of its own').toBe(few.length);
    }
  });

  it('falls back to position for a times file without usable times', () => {
    for (const content of ['not json', 'null', '[]', '{}', '{"files":{}}', '{"tools":null}', '{"tools":"slow"}', '{"tools":[]}', '{"tools":{}}', '{"tools":{"x":0,"y":-5}}']) {
      expect(withTimes(content, () => dealtByTime(names, files)), content).toBeNull();
    }
  });

  it('still deals every tool once when some times are not numbers', () => {
    const times: Record<string, unknown> = sampleTimes(names);
    names.slice(0, 40).forEach((name, i) => {
      times[name] = [null, '1200', -300, 0, true][i % 5];
    });
    const shardOf = withTimes(JSON.stringify({ tools: times }), () => dealtByTime(names, files));
    expect(shardOf).not.toBeNull();
    if (shardOf) expectPartition(shardOf, files);
  });

  it("deals by the machine's own times file, when it has one, each tool once", () => {
    const shardOf = dealtByTime(names, files);
    const deal = shardOf ?? dealtByPosition(names, files);
    expectPartition(deal, files);
    const file150 = (map: Map<string, number>) => [...map].filter(([, shard]) => shard === 149).map(([name]) => name);
    console.log(`deal: ${names.length} tools, ${files} files, ${shardOf ? 'by measured time' : 'by position (no times file)'}`);
    console.log(`deal: shard-150 by time: ${shardOf ? file150(shardOf).join(', ') : '-'}`);
    console.log(`deal: shard-150 by position: ${file150(dealtByPosition(names, files)).join(', ')}`);
  });
});
