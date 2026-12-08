// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { execFile } from 'node:child_process';
import { readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export const WEB_ROOT = fileURLToPath(new URL('../../apps/web/', import.meta.url));

export const WEB_BUILD_ENV = 'MADOS_WEB_BUILD';

export async function buildWebApp(run: string): Promise<string> {
  const outDir = path.join(tmpdir(), `mados-web-${run}`);
  for (const name of readdirSync(tmpdir())) {
    const old = path.join(tmpdir(), name);
    if (name.startsWith('mados-web-') && Date.now() - (statSync(old, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > 6 * 3_600_000) rmSync(old, { recursive: true, force: true });
  }
  rmSync(outDir, { recursive: true, force: true });
  const vite = path.join(WEB_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  await promisify(execFile)(process.execPath, [vite, 'build', '--mode', 'development', '--outDir', outDir, '--emptyOutDir', '--sourcemap', 'false', '--minify', 'false', '--logLevel', 'error'], {
    cwd: WEB_ROOT,
    env: { ...process.env, NODE_ENV: 'development' },
    maxBuffer: 16 * 1024 * 1024,
  });
  return outDir;
}
