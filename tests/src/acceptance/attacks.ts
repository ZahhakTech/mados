// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Harness } from '../boot.ts';
import type { Expect } from './types.ts';

export interface AttackContext {
  h: Harness;
  expect: Expect;
  given?: Readonly<Record<string, string>>;
}

export type AttackChecks = Record<string, (ctx: AttackContext) => Promise<unknown>>;

const ROOT = fileURLToPath(new URL('../../../acceptance/_attacks/', import.meta.url));

export async function attackCheck<T = void>(file: string, name: string, ctx: AttackContext): Promise<T> {
  const loaded = (await import(pathToFileURL(path.join(ROOT, file)).href)) as { default?: AttackChecks };
  const check = loaded.default?.[name];
  if (!check) throw new Error(`acceptance/_attacks/${file} has no check named ${name}`);
  return (await check(ctx)) as T;
}
