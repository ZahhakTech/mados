// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: MIT

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { claimSlot, databaseName, findSlot, portsFor, releaseSlot, templateName } from '../slots.mjs';

describe('slots', () => {
  it('the database create command names the full slot directory once and exits with the environment error code', () => {
    const checkout = mkdtempSync(path.join(tmpdir(), 'slot-diagnostic-'));
    execFileSync('git', ['init', '--quiet', checkout]);
    const slots = path.join(checkout, '.git', 'mados-slots');
    const bin = path.join(checkout, 'bin');
    mkdirSync(slots);
    mkdirSync(bin);
    writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\ncase " $* " in *" up "*) exit 0;; *) exit 1;; esac\n', { mode: 0o700 });
    for (let n = 1; n <= 99; n++) {
      const owner = path.join(checkout, 'owner-' + n);
      mkdirSync(owner);
      writeFileSync(path.join(slots, 'slot-' + String(n).padStart(2, '0') + '.json'), JSON.stringify({ worktree: owner }));
    }
    const cli = fileURLToPath(new URL('../worktree-db.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [cli, 'create'], {
      cwd: checkout, encoding: 'utf8', env: { ...process.env, PATH: [bin, process.env['PATH']].filter(Boolean).join(path.delimiter) },
    });
    expect(result.status).toBe(3);
    expect(result.stdout.trim()).toBe(`ERROR env all 99 slots in ${slots} are taken`);
    expect(result.stderr).toBe('');
    expect(readFileSync(path.join(slots, 'slot-99.json'), 'utf8')).toBe(JSON.stringify({ worktree: path.join(checkout, 'owner-99') }));
  });

  it('gives each worktree its own slot, keeps it on a second claim, and frees it', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'slots-'));
    const a = mkdtempSync(path.join(tmpdir(), 'wt-a-'));
    const b = mkdtempSync(path.join(tmpdir(), 'wt-b-'));
    expect(claimSlot(dir, a)).toBe(1);
    expect(claimSlot(dir, b)).toBe(2);
    expect(claimSlot(dir, a)).toBe(1);
    expect(releaseSlot(dir, a)).toBe(1);
    expect(findSlot(dir, a)).toBeNull();
    expect(claimSlot(dir, b)).toBe(2);
  });

  it('takes over a slot whose worktree folder is gone', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'slots-'));
    writeFileSync(path.join(dir, 'slot-01.json'), JSON.stringify({ worktree: path.join(dir, 'deleted-worktree') }));
    const c = mkdtempSync(path.join(tmpdir(), 'wt-c-'));
    expect(claimSlot(dir, c)).toBe(1);
  });

  it('derives the database name and ports from the slot', () => {
    expect(databaseName(3)).toBe('mados_w3');
    expect(portsFor(3)).toEqual({ api: 40060, web: 40061, fakes: 40062, realtime: 40063 });
    expect(portsFor(99).realtime).toBe(41983);
  });

  it('names the template after the migrations, so a changed migration gets a new template', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'repo-'));
    const pkg = path.join(root, 'packages', 'platform', 'x');
    mkdirSync(path.join(pkg, 'migrations', 'meta'), { recursive: true });
    writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'x', mados: { migrations: { table: '__x' } } }));
    writeFileSync(path.join(pkg, 'migrations', '0001_x.sql'), 'CREATE TABLE x (id int);');
    const first = templateName(root);
    expect(first).toMatch(/^mados_template_[0-9a-f]{12}$/);
    expect(templateName(root)).toBe(first);
    writeFileSync(path.join(pkg, 'README.md'), 'not a migration');
    expect(templateName(root)).toBe(first);
    writeFileSync(path.join(pkg, 'migrations', '0001_x.sql'), 'CREATE TABLE x (id bigint);');
    const second = templateName(root);
    expect(second).not.toBe(first);
    writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'x', mados: { migrations: { table: '__y' } } }));
    expect(templateName(root)).not.toBe(second);
  });
});
