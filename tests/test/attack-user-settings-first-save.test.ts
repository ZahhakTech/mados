// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { loggedBy } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const said = (o: Outcome): string => (o.ok ? 'ok' : `${o.error.code}: ${o.error.message}`);

async function firstSave(reader: string, writer: string): Promise<{ saved: string; entries: number; lines: unknown[] }> {
  const owner = h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest');
  const read = await owner.call(reader, {});
  if (!read.ok) throw new Error(`${reader}: ${said(read)}`);
  const shape = h.registry.get(writer)?.input.shape ?? {};
  const current = read.data as Record<string, unknown>;
  const input = Object.fromEntries(Object.keys(shape).flatMap((key) => (key in current ? [[key, current[key]]] : [])));
  const { outcome, entries, lines } = await loggedBy(h, writer, () => owner.call(writer, input));
  return { saved: said(outcome), entries, lines };
}

describe("a User's own settings saved for the first time with what they read", () => {
  it('regression: users.preferences.set sent what users.preferences.get reads, with nothing saved, is kept with no Activity log entry', async () => {
    expect(await firstSave('users.preferences.get', 'users.preferences.set')).toEqual({ saved: 'ok', entries: 0, lines: [] });
  });

  it('regression: assistant.settings.update sent what assistant.settings.get reads, with nothing saved, is kept with no Activity log entry', async () => {
    expect(await firstSave('assistant.settings.get', 'assistant.settings.update')).toEqual({ saved: 'ok', entries: 0, lines: [] });
  });
});
