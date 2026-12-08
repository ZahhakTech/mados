// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import type { HarnessBrowser } from '../src/browser.ts';

let h: Harness;
let browser: HarnessBrowser;
beforeAll(async () => {
  h = await boot();
  browser = await h.browser({ source: true });
}, 10 * 60_000);
afterAll(async () => {
  await browser?.close();
  await h?.close();
});

async function opened(nexts: readonly string[]): Promise<Record<string, string>> {
  const page = await browser.page();
  await page.goto(`${browser.origin}/sign-in?next=${encodeURIComponent(nexts[0] ?? '/')}`);
  const script = `(async () => {
    const oidc = await import('/src/api/oidc.ts');
    const out = {};
    for (const next of ${JSON.stringify(nexts)}) {
      const kept = oidc.safeNext(next);
      if (kept === null) out[JSON.stringify(next)] = 'dropped';
      else {
        const url = new URL(kept, window.location.origin);
        out[JSON.stringify(next)] = url.origin === window.location.origin ? 'stays' : url.host;
      }
    }
    return out;
  })()`;
  return page.evaluate<Record<string, string>>(script);
}

describe("a sign-in's next address", () => {
  it('regression: a next address hiding a host behind a control character the URL parser drops leaves the app', async () => {
    const leaving = ['/\t/evil.example', '/\n/evil.example', '/\r/evil.example', '/\t\\evil.example', '//evil.example', '/\\evil.example'];
    const out = await opened(leaving);
    expect(Object.entries(out).filter(([, where]) => where !== 'dropped' && where !== 'stays'), JSON.stringify(out)).toEqual([]);
  }, 120_000);

  it('holds: a path inside the app is kept as it is', async () => {
    const out = await opened(['/s/abc/contacts?view=all#top', '/settings']);
    expect(out).toEqual({ [JSON.stringify('/s/abc/contacts?view=all#top')]: 'stays', [JSON.stringify('/settings')]: 'stays' });
  }, 120_000);
});
