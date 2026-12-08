// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { rolldown, type Plugin } from 'rolldown';
import { appHostsOf } from '@mados/identity';
import { LIBRARY } from './library.ts';

const require = createRequire(import.meta.url);

let bundled: Promise<string> | null = null;

function editorScript(): Promise<string> {
  bundled ??= (async () => {
    const noOutside: Plugin = { name: 'no-outside', resolveId: (id) => (/^https?:\/\//.test(id) ? '\0empty' : null), load: (id) => (id === '\0empty' ? '' : null) };
    const built = await rolldown({ input: fileURLToPath(new URL('../editor/main.tsx', import.meta.url)), platform: 'browser', logLevel: 'silent', transform: { define: { 'process.env.NODE_ENV': '"production"' } }, plugins: [noOutside] });
    const out = await built.generate({ format: 'esm', minify: true, codeSplitting: false });
    await built.close();
    const chunk = out.output[0];
    return chunk.type === 'chunk' ? chunk.code : '';
  })();
  return bundled;
}

let styles: string | null = null;
const puckCss = () => (styles ??= readFileSync(require.resolve('@puckeditor/core/no-external.css'), 'utf8'));

const escapeJson = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');

function page(formBase: string): string {
  const library = LIBRARY.map((spec) => ({
    type: spec.type,
    title: spec.title,
    children: spec.children,
    props: spec.props.map((p) => ({ name: p.name, type: p.type, required: p.required, ...(p.choices ? { choices: p.choices } : {}), ...(p.fields ? { fields: p.fields } : {}) })),
  }));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>Editor</title><link rel="stylesheet" href="/puck.css"><style>body{margin:0;font-family:system-ui,sans-serif}</style></head><body><div id="root"></div><script type="application/json" id="library">${escapeJson(library)}</script><script type="application/json" id="editor-config">${escapeJson({ formBase })}</script><script type="module" src="/editor.js"></script></body></html>`;
}

const HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex, nofollow',
  'content-security-policy': "default-src 'none'",
};

function editorPolicy(apiHosts: readonly string[], local: boolean, framed: { previewDomain: string; formBase: string }): string {
  const apps = apiHosts.map((host) => `https://${host}`);
  const connect = local ? 'https: http:' : apps.length > 0 ? apps.join(' ') : "'none'";
  const formOrigin = URL.canParse(framed.formBase) ? new URL(framed.formBase).origin : '';
  const frames = local ? 'https: http:' : ["'self'", `https://*.${framed.previewDomain}`, formOrigin, ...apps].filter(Boolean).join(' ');
  return `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src https: http: data:; font-src 'self' data:; connect-src ${connect}; frame-src ${frames}; base-uri 'none'; form-action 'none'`;
}

const PART_PAGE = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style id="css"></style></head><body style="margin:0"><div id="part" style="display:flow-root"></div><script src="/part.js"></script></body></html>';
const PART_SCRIPT = `(function () {
  var origin = location.protocol + '//' + location.host;
  var el = document.getElementById('part'), css = document.getElementById('css'), source = null, loaded = null, editor = null;
  function size() { var height = Math.ceil(el.getBoundingClientRect().height); if (editor && height > 0) editor.postMessage({ type: 'mados-part-size', height: height }, origin); }
  new ResizeObserver(size).observe(el);
  new MutationObserver(size).observe(el, { subtree: true, childList: true, attributes: true, characterData: true });
  el.addEventListener('load', size, true);

  addEventListener('message', function (event) {
    var d = event.data;
    if (event.origin !== origin || !event.source || !d || d.type !== 'mados-part' || typeof d.source !== 'string' || typeof d.name !== 'string') return;
    editor = event.source;
    css.textContent = typeof d.css === 'string' ? d.css : '';
    if (d.source !== source) { source = d.source; loaded = import(URL.createObjectURL(new Blob([d.source], { type: 'text/javascript' }))); }
    loaded.then(function (m) { if (!m.mount(el, d.name, d.props || {})) throw new Error('no such component'); size(); }).catch(function () { el.textContent = 'This component could not be drawn here; the preview shows it.'; size(); });
  });
})();`;
const PART_HEADERS = {
  ...HEADERS,
  'content-security-policy': "sandbox allow-scripts; default-src 'none'; script-src 'self' blob:; style-src 'unsafe-inline'; img-src https: http: data: blob:; media-src https: data: blob:; font-src https: data:; connect-src https: http:; frame-src https:; base-uri 'none'; form-action 'none'",
};

export interface EditorHost {
  matches(host: string): boolean;
  fetch(request: Request): Promise<Response>;
}

export function editorHost(options: { reader: Pool; editorDomain: string; previewDomain: string; formBase: string }): EditorHost {
  const suffix = `.${options.editorDomain}`;
  const local = options.editorDomain === 'localhost' || options.editorDomain.endsWith('.localhost');
  const keyOf = (host: string) => {
    const name = host.toLowerCase().split(':')[0] ?? '';
    if (!name.endsWith(suffix)) return null;
    const key = name.slice(0, -suffix.length);
    return /^[a-z0-9]{8,40}$/.test(key) ? key : null;
  };
  return {
    matches: (host) => keyOf(host) !== null,
    async fetch(request) {
      if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed.', { status: 405, headers: HEADERS });
      const url = new URL(request.url);
      const key = keyOf(url.host);
      const { rows } = key === null ? { rows: [] } : await options.reader.query<{ account_id: string }>('SELECT account_id::text FROM sites_projects WHERE site_key = $1 AND deleted_at IS NULL AND purged_at IS NULL AND tenancy.sub_account_live(account_id, sub_account_id)', [key]);
      const accountId = rows[0]?.account_id;
      if (accountId === undefined) return new Response('Not found.', { status: 404, headers: { ...HEADERS, 'content-type': 'text/plain; charset=utf-8' } });
      if (url.pathname === '/editor.js') return new Response(await editorScript(), { headers: { ...HEADERS, 'content-type': 'text/javascript; charset=utf-8' } });
      if (url.pathname === '/puck.css') return new Response(puckCss(), { headers: { ...HEADERS, 'content-type': 'text/css; charset=utf-8' } });
      if (url.pathname === '/') {
        const policy = editorPolicy(await appHostsOf(options.reader, accountId), local, options);
        return new Response(page(options.formBase), { headers: { ...HEADERS, 'content-security-policy': policy, 'content-type': 'text/html; charset=utf-8' } });
      }
      if (url.pathname === '/part.html') return new Response(PART_PAGE, { headers: { ...PART_HEADERS, 'content-type': 'text/html; charset=utf-8' } });
      if (url.pathname === '/part.js') return new Response(PART_SCRIPT, { headers: { ...PART_HEADERS, 'content-type': 'text/javascript; charset=utf-8' } });
      return new Response('Not found.', { status: 404, headers: { ...HEADERS, 'content-type': 'text/plain; charset=utf-8' } });
    },
  };
}
