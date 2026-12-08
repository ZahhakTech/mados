// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: MIT

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { importsOf, inSample, planTests } from '../sample.mjs';

describe('inSample', () => {
  it('keeps a fixed sample of about 10% per seed, different between seeds', () => {
    const files = Array.from({ length: 2000 }, (_, i) => `packages/x/src/t${i}.test.ts`);
    const a = files.filter((f) => inSample('7f3a', f));
    const b = files.filter((f) => inSample('0c19', f));
    expect(a.length / files.length).toBeGreaterThan(0.07);
    expect(a.length / files.length).toBeLessThan(0.13);
    expect(files.filter((f) => inSample('7f3a', f))).toEqual(a);
    expect(a).not.toEqual(b);
  });
});

describe('importsOf', () => {
  it('finds static, side-effect, dynamic and require imports', () => {
    const text = [
      "import { a } from './a.ts';",
      "import type { B } from '@mados/shared';",
      "export * from './c.ts';",
      "import './d.ts';",
      "const e = await import('./e.ts');",
      "const f = require('f');",
    ].join('\n');
    expect(importsOf(text)).toEqual(['./a.ts', '@mados/shared', './c.ts', './d.ts', './e.ts', 'f']);
  });
});

describe('planTests', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'plan-'));
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  write('packages/shared/src/name.ts', 'export const n = 1;');
  write('packages/shared/src/name.test.ts', "import { n } from './name.ts';");
  write('packages/shared/src/other.test.ts', 'export {};');
  write('apps/web/src/title.ts', "import { n } from '@mados/shared';");
  write('apps/web/src/title.test.ts', "import { t } from './title.ts';");
  write('apps/web/src/alone.test.ts', 'export {};');
  const packages = [
    { dir: 'packages/shared', name: '@mados/shared', manifest: {} },
    { dir: 'apps/web', name: '@mados/web', manifest: { dependencies: { '@mados/shared': 'workspace:*' } } },
  ];
  const seed = Array.from({ length: 500 }, (_, i) => `s${i}`).find((s) =>
    ['packages/shared/src/name.test.ts', 'packages/shared/src/other.test.ts', 'apps/web/src/title.test.ts', 'apps/web/src/alone.test.ts'].every(
      (f) => !inSample(s, f),
    ),
  ) as string;

  it('picks tests that reach a changed file, in the package or through a dependency', () => {
    const plan = planTests({ root, packages, changed: ['packages/shared/src/name.ts'], lastFailures: [], seed });
    expect(plan.packages).toEqual({ 'packages/shared': ['src/name.test.ts'], 'apps/web': ['src/title.test.ts'] });
    expect(plan).toMatchObject({ selected: 2, total: 4 });
  });

  it("adds last run's failures, and picks nothing else when nothing changed", () => {
    const plan = planTests({ root, packages, changed: [], lastFailures: ['apps/web/src/alone.test.ts'], seed });
    expect(plan.packages).toEqual({ 'packages/shared': [], 'apps/web': ['src/alone.test.ts'] });
  });
});
