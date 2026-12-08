// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { COMPONENT_SETS, STARTERS, checkDocument, type Component } from '@mados/pages';
import { BLOCK_SAMPLES, BRAND_LOGO, EMAIL_RENDERS_DIR, emailRenderFiles, renderCase, renderCases } from '../src/email-renders.ts';

const AGAIN = 'run pnpm email:renders and commit the files, once the change it shows is meant';

function committedFiles(): string[] {
  try {
    return readdirSync(EMAIL_RENDERS_DIR, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(EMAIL_RENDERS_DIR, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
      .sort();
  } catch {
    return [];
  }
}

function committed(file: string): string | null {
  try {
    return readFileSync(path.join(EMAIL_RENDERS_DIR, file), 'utf8');
  } catch {
    return null;
  }
}

function without(body: readonly Component[], type: string): Component[] {
  return body.filter((one) => one.type !== type).map((one) => (one.children === undefined ? one : { ...one, children: without(one.children, type) }));
}

const cases = renderCases();
let files = new Map<string, string>();
beforeAll(async () => {
  files = await emailRenderFiles();
});

describe("renderEmail's output for every ready email and every email block, as committed", () => {
  it('covers every ready email starter and every block type of the email set, each with a sample of its own', () => {
    expect({
      starters: cases.filter((one) => one.name.startsWith('starters/')).map((one) => one.name.slice('starters/'.length)),
      samples: Object.keys(BLOCK_SAMPLES).sort(),
    }).toEqual({
      starters: STARTERS.filter((s) => s.kind === 'email').map((s) => s.id),
      samples: COMPONENT_SETS.email.map((spec) => spec.type).sort(),
    });
  });

  it('renders every case from a valid email document, with no warning', async () => {
    const problems: Record<string, unknown> = {};
    for (const one of cases) {
      const found = checkDocument(one.document, one.name, 'email');
      const { warnings } = await renderCase(one);
      if (found.length > 0 || warnings.length > 0) problems[one.name] = { found, warnings };
    }
    expect(problems).toEqual({});
  });

  it("draws every block sample's own block, and the Brand's logo in every ready email that places a logo", async () => {
    const drawsNothing: string[] = [];
    for (const one of cases) {
      if (one.block === undefined) continue;
      const whole = await renderCase(one);
      const rest = await renderCase(one, { ...one.document, body: without(one.document.body, one.block) });
      if (whole.html === rest.html) drawsNothing.push(one.block);
    }
    const logoMissing = cases
      .filter((one) => one.name.startsWith('starters/') && JSON.stringify(one.document.body).includes('"logo"'))
      .filter((one) => !(files.get(`${one.name}.html`) ?? '').includes(BRAND_LOGO))
      .map((one) => one.name);
    expect({ drawsNothing, logoMissing }).toEqual({ drawsNothing: [], logoMissing: [] });
  });

  it('keeps exactly the HTML and the text file of each case, none missing and none left over', () => {
    expect(committedFiles(), `the files in ${path.relative(process.cwd(), EMAIL_RENDERS_DIR)} are not the cases': ${AGAIN}`).toEqual([...files.keys()].sort());
  });

  for (const one of cases) {
    for (const part of ['html', 'txt'] as const) {
      const file = `${one.name}.${part}`;
      it(`${file} is what renderEmail writes now`, () => {
        expect(committed(file), `${file} differs from what renderEmail writes now: ${AGAIN}`).toBe(files.get(file));
      });
    }
  }
});
