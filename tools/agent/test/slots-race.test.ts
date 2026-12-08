// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: MIT

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const slotsUrl = pathToFileURL(path.join(import.meta.dirname, '..', 'slots.mjs')).href;
const CLAIMERS = 16;
const ROUNDS = 5;

const child = `
const [slotsUrl, dir, worktree, at] = process.argv.slice(1);
const { claimSlot } = await import(slotsUrl);
const ready = Date.now() < Number(at);
while (Date.now() < Number(at)) {}
let out;
try { out = { ready, slot: claimSlot(dir, worktree) }; } catch (err) { out = { ready, error: String(err instanceof Error ? err.stack : err) }; }
process.stdout.write(JSON.stringify(out));
`;

type Claim = { worktree: string; ready?: boolean; slot?: number; error?: string };

function claimFrom(dir: string, worktree: string, at: number): Promise<Claim> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', child, slotsUrl, dir, worktree, String(at)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d: Buffer) => (out += d.toString()));
    p.stderr.on('data', (d: Buffer) => (err += d.toString()));
    p.on('close', (code) => {
      try {
        resolve({ worktree, ...(JSON.parse(out) as Omit<Claim, 'worktree'>) });
      } catch {
        resolve({ worktree, error: `exit ${code}: ${out}${err}` });
      }
    });
  });
}

async function claimAtOnce(dir: string, worktrees: string[]): Promise<Claim[]> {
  for (let attempt = 1; ; attempt++) {
    const claims = await Promise.all(worktrees.map((w) => claimFrom(dir, w, Date.now() + 1500 * attempt)));
    const late = claims.filter((c) => c.ready === false);
    if (late.length === 0 || attempt === 3) {
      expect(late.map((c) => c.worktree), 'claimers that started after the shared moment').toEqual([]);
      return claims;
    }
    for (const name of readdirSync(dir)) if (/^slot-\d{2}\.json$/.test(name)) rmSync(path.join(dir, name));
  }
}

const slotFiles = (dir: string) => readdirSync(dir).filter((n) => /^slot-\d{2}\.json$/.test(n));
const ownerIn = (dir: string, n: number) =>
  (JSON.parse(readFileSync(path.join(dir, `slot-${String(n).padStart(2, '0')}.json`), 'utf8')) as { worktree?: string }).worktree;

function expectOwnSlots(dir: string, claims: Claim[]) {
  expect(claims.filter((c) => c.error).map((c) => `${c.worktree}: ${c.error}`), 'claims that failed').toEqual([]);
  const slots = claims.map((c) => c.slot);
  const shared = slots.filter((s, i) => slots.indexOf(s) !== i);
  expect(shared, `slots given to two claimers (${JSON.stringify(slots)})`).toEqual([]);
  for (const c of claims) expect(ownerIn(dir, c.slot ?? 0), `slot ${c.slot}'s file`).toBe(c.worktree);
  expect(existsSync(path.join(dir, 'slots.lock')), 'the folder lock is released').toBe(false);
}

const worktrees = (n: number) => Array.from({ length: n }, (_, i) => mkdtempSync(path.join(tmpdir(), `wt-${i}-`)));

describe('slot claims from many processes at once', () => {
  it(`gives ${CLAIMERS} worktrees claiming at the same moment ${CLAIMERS} slots of their own, round after round`, async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const dir = mkdtempSync(path.join(tmpdir(), 'slots-race-'));
      const claims = await claimAtOnce(dir, worktrees(CLAIMERS));
      expectOwnSlots(dir, claims);
      expect(slotFiles(dir)).toHaveLength(CLAIMERS);
      expect(new Set(claims.map((c) => c.slot))).toEqual(new Set(Array.from({ length: CLAIMERS }, (_, i) => i + 1)));
    }
  }, 120_000);

  it('takes over slots whose worktree folders are gone exactly once each, and never a live worktree’s slot', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const dir = mkdtempSync(path.join(tmpdir(), 'slots-race-'));
      for (let n = 1; n <= 6; n++) {
        const gone = mkdtempSync(path.join(tmpdir(), 'wt-gone-'));
        rmSync(gone, { recursive: true });
        writeFileSync(path.join(dir, `slot-0${n}.json`), `${JSON.stringify({ worktree: gone })}\n`);
      }
      const live = mkdtempSync(path.join(tmpdir(), 'wt-live-'));
      const liveFile = path.join(dir, 'slot-07.json');
      writeFileSync(liveFile, `${JSON.stringify({ worktree: live })}\n`);
      const liveBefore = readFileSync(liveFile, 'utf8');

      const claims = await claimAtOnce(dir, worktrees(CLAIMERS));
      expectOwnSlots(dir, claims);
      expect(readFileSync(liveFile, 'utf8'), 'the live worktree’s slot file').toBe(liveBefore);
      expect(claims.map((c) => c.slot)).not.toContain(7);
      expect(slotFiles(dir)).toHaveLength(CLAIMERS + 1);
    }
  }, 120_000);
  it('breaks a folder lock left by a process that died, and the claimers waiting on it still get slots of their own', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const dir = mkdtempSync(path.join(tmpdir(), 'slots-race-'));
      const lock = path.join(dir, 'slots.lock');
      writeFileSync(lock, '');
      const old = new Date(Date.now() - 60_000);
      utimesSync(lock, old, old);
      const claims = await claimAtOnce(dir, worktrees(CLAIMERS));
      expectOwnSlots(dir, claims);
      expect(slotFiles(dir)).toHaveLength(CLAIMERS);
    }
  }, 120_000);
});
