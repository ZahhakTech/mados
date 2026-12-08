// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { obj, str } from '../http.ts';
import { graphError, said, type Graph } from './graph.ts';
import type { NumberStore } from './store.ts';

export interface MetaCalls {
  permission(user: string, business: string): Promise<boolean>;
  request(user: string, business: string): Promise<{ ok: true } | { ok: false; reason: string }>;
  enable(business: string, sip: { hostname: string; port?: number }): Promise<{ ok: true } | { ok: false; reason: string }>;
}

const digits = (number: string): string => number.replace(/\D/g, '');

export function metaCalls(options: { graph: Graph; numbers: NumberStore; systemUserToken: string | null }): MetaCalls {
  const { graph, numbers } = options;
  const token = options.systemUserToken;
  const NO_TOKEN = 'WhatsApp calling is not set up on this server yet.';

  async function numberId(business: string): Promise<string | null> {
    return (await numbers.byDisplay(digits(business)))?.phoneNumberId ?? null;
  }

  return {
    async permission(user, business) {
      const id = token === null ? null : await numberId(business);
      if (token === null || id === null) return false;
      const answer = await graph.request({ method: 'GET', path: `/${id}/call_permissions`, token, query: { user_wa_id: digits(user) }, timeoutMs: 10_000 });
      if (graphError(answer) !== null) return false;
      const status = str(obj(obj(answer.json())['permission'])['status']);
      return status === 'granted' || status === 'temporary';
    },
    async request(user, business) {
      if (token === null) return { ok: false, reason: NO_TOKEN };
      const id = await numberId(business);
      if (id === null) return { ok: false, reason: `${business} is not a WhatsApp number connected here.` };
      const answer = await graph.request({
        method: 'POST',
        path: `/${id}/messages`,
        token,
        json: { messaging_product: 'whatsapp', recipient_type: 'individual', to: digits(user), type: 'interactive', interactive: { type: 'call_permission_request', action: { name: 'call_permission_request' }, body: { text: 'May we call you on WhatsApp?' } } },
        timeoutMs: 10_000,
      });
      const failed = graphError(answer);
      return failed === null ? { ok: true } : { ok: false, reason: `WhatsApp did not send the call permission request: ${said(failed)}` };
    },
    async enable(business, sip) {
      if (token === null) return { ok: false, reason: NO_TOKEN };
      const id = await numberId(business);
      if (id === null) return { ok: false, reason: `${business} is not a WhatsApp number connected here.` };
      const server = { hostname: sip.hostname, ...(sip.port === undefined ? {} : { port: sip.port }) };
      const answer = await graph.request({ method: 'POST', path: `/${id}/settings`, token, json: { calling: { status: 'ENABLED', call_icon_visibility: 'DEFAULT', sip: { status: 'ENABLED', servers: [server] } } }, timeoutMs: 15_000 });
      const failed = graphError(answer);
      return failed === null ? { ok: true } : { ok: false, reason: `WhatsApp did not turn calling on for ${business}: ${said(failed)}` };
    },
  };
}
