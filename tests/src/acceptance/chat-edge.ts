// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../boot.ts';
import type { BrowserPage } from '../browser.ts';

const OPEN_SHADOWS = "(() => { const attach = Element.prototype.attachShadow; Element.prototype.attachShadow = function (init) { return attach.call(this, { ...init, mode: 'open' }); }; })();";

export async function throughEdge(h: Harness, page: BrowserPage, address: string): Promise<void> {
  const context = page.context();
  await context.addInitScript({ content: OPEN_SHADOWS });
  await context.route(/^https:\/\//, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    try {
      const body = request.postData();
      const headers = { ...(await request.allHeaders()), host: url.host, 'x-forwarded-for': address };
      const answer = await h.fetch(url.href, { method: request.method(), headers, ...(body === null ? {} : { body }) });
      await route.fulfill({ status: answer.status, headers: Object.fromEntries(answer.headers), body: Buffer.from(await answer.arrayBuffer()) });
    } catch (error) {
      if (/Request context disposed|has been closed|Target closed|Fetch response has been disposed/i.test(String(error))) return;
      throw error;
    }
  });
}
