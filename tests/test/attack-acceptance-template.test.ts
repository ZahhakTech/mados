// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, expect, it } from 'vitest';
import type { Harness } from '../src/boot.ts';
import { serverUrl } from '../src/database.ts';
import { bootInjection, emailIn, emailThread, person } from './attack-prompt-injection.ts';

const SEEDED = fileURLToPath(new URL('../src/acceptance/seeded.ts', import.meta.url));

function askInAnotherProcess(n: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const code = `const { acceptanceTemplate } = await import(${JSON.stringify(SEEDED)}); const t = await acceptanceTemplate(); console.log('TEMPLATE ' + t.name); process.exit(0);`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const take = (chunk: Buffer) => {
      out += chunk.toString();
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', reject);
    child.on('exit', (status) => {
      const name = /TEMPLATE (\S+)/.exec(out)?.[1];
      if (status === 0 && name !== undefined) resolve(name);
      else reject(new Error(`asker ${n} exited ${String(status)}: ${out.slice(-1500)}`));
    });
  });
}

let h: Harness | undefined;
afterAll(async () => {
  await h?.close();
});

it('three files asking at once all get one sealed, finished template', async () => {
  const names = await Promise.all([1, 2, 3].map(askInAnotherProcess));
  expect(new Set(names).size).toBe(1);
  const client = new pg.Client({ connectionString: serverUrl() });
  await client.connect();
  try {
    const { rows } = await client.query<{ datallowconn: boolean; said: string | null }>("SELECT datallowconn, shobj_description(oid, 'pg_database') AS said FROM pg_database WHERE datname = $1", [names[0]]);
    expect(rows[0]?.datallowconn).toBe(false);
    expect(rows[0]?.said ?? null).not.toBeNull();
  } finally {
    await client.end();
  }
}, 120_000);

it('a file that did not build the template takes an email reply to Acme', async () => {
  h = await bootInjection();
  const ada = await person(h, 'Ada');
  const replyTo = await emailThread(h, ada);
  await emailIn(h, ada.email, replyTo, 'Question about my visit', 'Hello, is Tuesday free?');
}, 120_000);
