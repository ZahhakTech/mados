// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { entryName, fileJournalStore, heartbeatName, latestHeartbeat } from '@mados/journal';
import { afterEach, beforeEach, expect, it } from 'vitest';

let directory: string;
let recoveryDirectory: string;
let thirdDirectory: string;
const cell = 'dental';
const consent = entryName(cell, 2, '00000000-0000-4000-8000-000000000002');
const erasure = entryName(cell, 10, '00000000-0000-4000-8000-000000000010');
const other = entryName('clinic', 1, '00000000-0000-4000-8000-000000000001');
const withdrawal = JSON.stringify({ kind: 'consent-withdrawal', reference: 'synthetic-☀' });

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'mados-file-journal-'));
  recoveryDirectory = path.join(directory, 'recovery');
  thirdDirectory = path.join(directory, 'third');
  await Promise.all([mkdir(recoveryDirectory), mkdir(thirdDirectory)]);
});

afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

it('reopens each recovery mount independently and lists journal entry names by cell and sequence', async () => {
  const recovery = fileJournalStore({ directory: recoveryDirectory, name: 'recovery' });
  const third = fileJournalStore({ directory: thirdDirectory, name: 'third' });
  expect([recovery.name, third.name]).toEqual(['recovery', 'third']);
  expect(await recovery.get(consent)).toBeNull();
  await recovery.putOnce(erasure, 'erasure');
  await recovery.putOnce(other, 'other cell');
  await recovery.putOnce(consent, withdrawal);
  await third.putOnce(consent, 'independent copy');
  const reopened = fileJournalStore({ directory: recoveryDirectory, name: 'recovery' });
  expect(await reopened.list('journal/dental/')).toEqual([consent, erasure]);
  expect(await reopened.list('journal/')).toEqual([other, consent, erasure]);
  expect(await reopened.list('heartbeat/')).toEqual([]);
  expect(await reopened.get(consent)).toBe(withdrawal);
  expect(await third.get(consent)).toBe('independent copy');
  expect(await third.get(erasure)).toBeNull();
});

it('returns one complete immutable body to concurrent readers, competing writers and later retries', async () => {
  const open = () => fileJournalStore({ directory: recoveryDirectory, name: 'recovery' });
  const reader = open();
  const candidates = Array.from({ length: 8 }, (_, index) => JSON.stringify({ index, payload: String(index).repeat(256_000) }));
  const writers = candidates.map((body) => open().putOnce(consent, body));
  const seen = new Set<string | null>();
  const listed = new Set<string>();
  const read = async () => {
    for (const name of await reader.list('')) {
      listed.add(name);
      seen.add(await reader.get(name));
    }
  };
  await Promise.all([...writers, ...Array.from({ length: 12 }, read)]);
  const winner = await reader.get(consent);
  expect(candidates).toContain(winner);
  await read();
  expect([...listed]).toEqual([consent]);
  expect([...seen]).toEqual([winner]);
  await open().putOnce(consent, 'a retried write with a different body');
  expect(await open().get(consent)).toBe(winner);
});

it('a second backup and a restored filesystem snapshot retain the original entries and heartbeat', async () => {
  const recovery = fileJournalStore({ directory: recoveryDirectory, name: 'recovery' });
  const third = fileJournalStore({ directory: thirdDirectory, name: 'third' });
  const firstAt = new Date('2026-01-15T12:30:00.000Z');
  const first = { position: 2, at: firstAt.toISOString(), region: 'self-host' };
  const beat = heartbeatName(cell, first.position, firstAt.getTime());
  for (const store of [recovery, third]) {
    await store.putOnce(consent, withdrawal);
    await store.putOnce(beat, JSON.stringify(first));
  }
  const snapshotDirectory = path.join(directory, 'snapshot');
  await cp(recoveryDirectory, snapshotDirectory, { recursive: true });
  const laterAt = new Date('2026-01-15T12:31:00.000Z');
  const later = { ...first, position: 10, at: laterAt.toISOString() };
  await recovery.putOnce(consent, 'retry');
  await recovery.putOnce(erasure, 'later entry');
  await recovery.putOnce(heartbeatName(cell, later.position, laterAt.getTime()), JSON.stringify(later));
  expect(await latestHeartbeat(recovery, cell)).toEqual(later);
  for (const stored of [third, fileJournalStore({ directory: snapshotDirectory, name: 'restored' })]) {
    expect(await stored.get(consent)).toBe(withdrawal);
    expect(await stored.get(erasure)).toBeNull();
    expect(await latestHeartbeat(stored, cell)).toEqual(first);
  }
});
