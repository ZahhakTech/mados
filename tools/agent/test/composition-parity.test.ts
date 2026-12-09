// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: MIT

import { readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');

const PARTS: readonly { fn: string; production: string; harness: string }[] = [
  { fn: 'createRuntime', production: 'apps/api/src/compose.ts', harness: 'tests/src/boot.ts' },
  { fn: 'createAuthenticate', production: 'apps/api/src/compose.ts', harness: 'tests/src/boot.ts' },
  { fn: 'createApiApp', production: 'apps/api/src/compose.ts', harness: 'tests/src/boot.ts' },
  { fn: 'createEngine', production: 'apps/api/src/worker.ts', harness: 'tests/src/engine.ts' },
  { fn: 'createDispatcher', production: 'apps/api/src/worker.ts', harness: 'tests/src/dispatch.ts' },
];

const HARNESS_ONLY: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  createEngine: {
    now: "the harness's clock, which it moves; production reads the process clock",
    stepContracts: 'the step contracts a test deploys (h.engine.deploy); production runs the ones it ships',
  },
  createDispatcher: {
    now: "the harness's clock, which it moves; production reads the process clock",
    leaseSeconds: 'a longer lease and stall limit for a busy test process; production keeps the defaults the send bound is proved with',
    stallLimitMs: 'a longer lease and stall limit for a busy test process; production keeps the defaults the send bound is proved with',
    loops: 'one claim loop, which settle() drives batch by batch',
    rates: 'no rate limit: steps send many messages from one fake number at once',
  },
};

const PRODUCTION_ONLY: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  createRuntime: {
    journal: "the recovery journal's writer, flushed before a journaled write answers; the harness keeps no buckets, and the journal's own tests drive the writer",
  },
  createAuthenticate: {
    visitorSessionKey: "the configured key visitors' sessions are signed with, the same in every process; one harness process makes its own",
    front: 'the one MCP address in front of every workspace, built only when MADOS_MCP_HOST names it; the harness answers each Brand on its own host',
    sessionsFrom: "after a restore whose recovery journal is not proven complete, staff sessions from before its window sign in again, read from recovery.sessions_from(); the harness restores no backup, and the restore drills prove it on a real one",
  },
};

const OPEN: Readonly<Record<string, string>> = {};

function optionsOf(file: string, fn: string): Set<string> {
  const source = ts.createSourceFile(file, readFileSync(path.join(ROOT, file), 'utf8'), ts.ScriptTarget.Latest, true);
  const names = new Set<string>();
  let found = false;
  const fromObject = (object: ts.ObjectLiteralExpression) => {
    for (const property of object.properties) {
      if ((ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property) || ts.isMethodDeclaration(property)) && property.name && !ts.isComputedPropertyName(property.name)) {
        names.add(property.name.text);
      } else if (ts.isSpreadAssignment(property)) {
        const inner = (node: ts.Node): void => {
          if (ts.isObjectLiteralExpression(node)) fromObject(node);
          else ts.forEachChild(node, inner);
        };
        inner(property.expression);
      }
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === fn) {
      const first = node.arguments[0];
      if (first && ts.isObjectLiteralExpression(first)) {
        found = true;
        fromObject(first);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!found) throw new Error(`${file} makes no ${fn}({ ... })`);
  return names;
}

function differences(): string[] {
  const out: string[] = [];
  for (const { fn, production, harness } of PARTS) {
    const prod = optionsOf(production, fn);
    const test = optionsOf(harness, fn);
    for (const name of test) if (!prod.has(name) && !(name in (HARNESS_ONLY[fn] ?? {}))) out.push(`${fn} ${name} (harness only)`);
    for (const name of prod) if (!test.has(name) && !(name in (PRODUCTION_ONLY[fn] ?? {}))) out.push(`${fn} ${name} (production only)`);
  }
  return out.sort();
}

describe('the production composition and the harness', () => {
  it('pass each part the same options, but those listed with why', () => {
    expect(differences().filter((d) => !(d in OPEN))).toEqual([]);
  });

  for (const [difference, why] of Object.entries(OPEN)) {
    it.fails(`BUG: ${difference}: ${why}`, () => {
      expect(differences()).not.toContain(difference);
    });
  }
});
