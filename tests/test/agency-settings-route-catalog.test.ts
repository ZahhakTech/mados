// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { workspaceRoot } from '@mados/db';
import { isAppPage } from '@mados/tools';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { appRoutes } from '../src/app-routes.ts';

it('lists every declared agency Settings section in route discovery and the published catalog', () => {
  const root = workspaceRoot();
  const file = path.join(root, 'apps/web/src/account/agency-settings.tsx');
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  const sections = source.statements.filter(ts.isVariableStatement)
    .flatMap((s) => s.declarationList.declarations)
    .find((d) => ts.isIdentifier(d.name) && d.name.text === 'AGENCY_SECTIONS')?.initializer;
  if (!sections || !ts.isArrayLiteralExpression(sections)) throw new Error('Expected the agency Settings list');

  const prefix = '/agency/settings/';
  const declared = sections.elements.map((section) => {
    if (!ts.isObjectLiteralExpression(section)) throw new Error('Expected a Settings section definition');
    const id = section.properties.find((p) => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === 'id');
    if (!id || !ts.isPropertyAssignment(id) || !ts.isStringLiteral(id.initializer)) throw new Error('Expected a section id');
    return prefix + id.initializer.text;
  }).sort();
  expect(declared.length).toBeGreaterThan(0);
  expect(appRoutes(root).filter((route) => route.startsWith(prefix))).toEqual(declared);
  for (const route of declared) expect(isAppPage(route), route).toBe(true);
});
