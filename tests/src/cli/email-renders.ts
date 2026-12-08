// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { EMAIL_RENDERS_DIR, emailRenderFiles } from '../email-renders.ts';

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
}

async function main(): Promise<void> {
  const files = await emailRenderFiles();
  mkdirSync(EMAIL_RENDERS_DIR, { recursive: true });
  const gone = filesUnder(EMAIL_RENDERS_DIR).filter((file) => !files.has(file));
  for (const file of gone) rmSync(path.join(EMAIL_RENDERS_DIR, file));
  for (const [file, text] of files) {
    mkdirSync(path.dirname(path.join(EMAIL_RENDERS_DIR, file)), { recursive: true });
    writeFileSync(path.join(EMAIL_RENDERS_DIR, file), text);
  }
  console.log(`Wrote ${files.size} files in ${path.relative(process.cwd(), EMAIL_RENDERS_DIR) || '.'}${gone.length > 0 ? `; removed ${gone.join(', ')}` : ''}.`);
}

main().catch((error: unknown) => {
  console.log(`ERROR env ${String((error as Error).message ?? error).replaceAll('\n', ' ')}`);
  process.exit(3);
});
