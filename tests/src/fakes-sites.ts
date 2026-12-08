// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { FakeHttp, HttpAnswer } from './fakes-http.ts';

export interface FixturePage {
  title: string;
  text: string;
  links?: readonly string[];
}

export interface FakeSite {
  readonly host: string;
  readonly url: string;
  set(path: string, page: FixturePage): void;
  remove(path: string): void;
  robots(text: string | null): void;
  down(answer: { status: number } | 'refuse' | null): void;
  readonly fetched: readonly string[];
}

export interface FakeSites {
  site(host: string, pages: Readonly<Record<string, FixturePage>>, options?: { robots?: string }): FakeSite;
  get(host: string): FakeSite;
  reset(): void;
}

export const ROBOTS_REFUSE_ALL = 'User-agent: *\nDisallow: /\n';

const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function html(page: FixturePage): string {
  const links = (page.links ?? []).map((href) => `<li><a href="${escape(href)}">${escape(href)}</a></li>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escape(page.title)}</title></head><body><main><h1>${escape(page.title)}</h1><p>${escape(page.text)}</p>${links ? `<ul>${links}</ul>` : ''}</main></body></html>`;
}

export function createFakeSites(http: Pick<FakeHttp, 'serve'>): FakeSites {
  const sites = new Map<string, FakeSite>();
  return {
    site(host, initial, options = {}) {
      const name = host.toLowerCase();
      const pages = new Map<string, FixturePage>(Object.entries(initial));
      const fetched: string[] = [];
      let rules: string | null = options.robots ?? null;
      let outage: { status: number } | 'refuse' | null = null;
      http.serve(name, (request): HttpAnswer => {
        const url = new URL(request.url);
        fetched.push(`${url.pathname}${url.search}`);
        if (outage === 'refuse') return { refuse: true };
        if (outage) return { status: outage.status, body: 'Unavailable', headers: { 'content-type': 'text/plain' } };
        if (url.pathname === '/robots.txt') return rules === null ? { status: 404, body: 'Not found', headers: { 'content-type': 'text/plain' } } : { status: 200, body: rules, headers: { 'content-type': 'text/plain' } };
        const page = pages.get(url.pathname) ?? pages.get(url.pathname.replace(/\/$/, '') || '/');
        if (!page) return { status: 404, body: 'Not found', headers: { 'content-type': 'text/plain' } };
        return { status: 200, body: html(page), headers: { 'content-type': 'text/html; charset=utf-8' } };
      });
      const site: FakeSite = {
        host: name,
        url: `https://${name}/`,
        set: (path, page) => void pages.set(path, page),
        remove: (path) => void pages.delete(path),
        robots: (text) => {
          rules = text;
        },
        down: (answer) => {
          outage = answer;
        },
        fetched,
      };
      sites.set(name, site);
      return site;
    },
    get(host) {
      const found = sites.get(host.toLowerCase());
      if (!found) throw new Error(`the fake sites hold no site ${host}`);
      return found;
    },
    reset() {
      sites.clear();
    },
  };
}
