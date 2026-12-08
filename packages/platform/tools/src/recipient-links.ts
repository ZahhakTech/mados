// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

const ONE_CLICK = 'List-Unsubscribe=One-Click';

export type LinkOutcome = { ok: true; said: string } | { ok: false; said: string };

export interface RecipientLink {
  path: string;
  ask: string;
  choices: { value: string; label: string }[];
  oneClick: boolean;
  act(request: Request, token: string, choice: string): Promise<LinkOutcome>;
}

const escape = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title: string, body: string, status = 200): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${escape(title)}</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#1f2328;line-height:1.5}button{font:inherit;padding:.6rem 1rem;margin:.25rem .5rem .25rem 0;border-radius:6px;border:1px solid #8c959f;background:#f6f8fa;cursor:pointer}button:first-of-type{background:#1f2328;color:#fff;border-color:#1f2328}</style></head><body><!--email_off-->${body}<!--/email_off--></body></html>`;
  return new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY' } });
}

const NOT_VALID = 'This link is not valid. It may have been cut short or changed: open it again from the email.';

export interface RecipientLinks {
  matches(request: Request): boolean;
  fetch(request: Request): Promise<Response>;
}

export function recipientLinks(links: readonly RecipientLink[]): RecipientLinks {
  const byPath = new Map(links.map((link) => [link.path, link]));
  const isJson = (request: Request) => (request.headers.get('content-type') ?? '').toLowerCase().includes('application/json');
  return {
    matches(request) {
      if (!byPath.has(new URL(request.url).pathname)) return false;
      return request.method === 'GET' || request.method === 'HEAD' || (request.method === 'POST' && !isJson(request));
    },
    async fetch(request) {
      const url = new URL(request.url);
      const link = byPath.get(url.pathname);
      const token = url.searchParams.get('token') ?? '';
      if (!link) return page('Not found', '<p>Not found.</p>', 404);
      if (request.method === 'GET' || request.method === 'HEAD') {
        if (token === '') return page('Link not valid', `<p>${escape(NOT_VALID)}</p>`, 400);
        const buttons = link.choices.map((c) => `<button type="submit" name="choice" value="${escape(c.value)}">${escape(c.label)}</button>`).join('');
        return page(link.ask, `<h1>${escape(link.ask)}</h1><form method="post" action="${escape(`${url.pathname}?token=${encodeURIComponent(token)}`)}">${buttons}</form>`);
      }
      const form = new URLSearchParams(await request.text());
      if (link.oneClick && (form.get('List-Unsubscribe') === 'One-Click' || form.toString() === ONE_CLICK)) {
        if (token === '') return new Response(null, { status: 400 });
        const done = await link.act(request, token, link.choices[0]?.value ?? '');
        return new Response(null, { status: done.ok ? 200 : 400 });
      }
      const choice = form.get('choice') ?? '';
      if (token === '' || !link.choices.some((c) => c.value === choice)) return page('Link not valid', `<p>${escape(NOT_VALID)}</p>`, 400);
      const done = await link.act(request, token, choice);
      return page(done.ok ? 'Done' : 'Not done', `<p>${escape(done.said)}</p>`, done.ok ? 200 : 400);
    },
  };
}

export async function asVisitor(api: (request: Request) => Promise<Response>, request: Request, route: string, input: unknown): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; message: string }> {
  const answer = await api(new Request(new URL(route, request.url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) }));
  const body = (await answer.json().catch(() => null)) as { data?: Record<string, unknown>; error?: { message?: string } } | null;
  if (answer.ok && body?.data) return { ok: true, data: body.data };
  if (answer.status === 401) return { ok: false, message: NOT_VALID };
  return { ok: false, message: body?.error?.message ?? NOT_VALID };
}
