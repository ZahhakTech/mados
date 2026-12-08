// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Tokens } from '@mados/pages';
import { uuidv7 } from '@mados/tools';
import { EMPTY_SITE, SITE_FILE, STYLE_FILE, TOKEN_NAME, pagePath, writeJson, type Files, type PageFile, type ProjectType, type SiteFile, type SiteNode } from './format.ts';

export function brandTokens(tokens: Tokens | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(tokens ?? {})) if (typeof value === 'string' && value !== '') out[name] = value;
  return out;
}

const section = (children: SiteNode[], id?: string): SiteNode => ({ type: 'section', ...(id ? { props: { id } } : {}), children });
const heading = (text: string, level = 1): SiteNode => ({ type: 'heading', props: { text, level } });
const text = (value: string): SiteNode => ({ type: 'text', props: { text: value } });
const button = (label: string, href: string): SiteNode => ({ type: 'button', props: { text: label, href } });

const page = (body: SiteNode[], title?: string): PageFile => ({ format: 1, kind: 'web', ...(title ? { seo: { title } } : {}), body });

interface StartPage {
  name: string;
  path: string;
  file: PageFile;
}

interface Start {
  pages: StartPage[];
}

function blank(type: ProjectType, name: string, projectId: string): Start {
  switch (type) {
    case 'funnel':
      return { pages: [{ name: 'Step 1', path: '/', file: page([section([heading(name), text('Tell visitors what they get.'), button('Continue', '#next')], 'hero')]) }] };
    case 'webinar':
      return {
        pages: [
          {
            name: 'Registration',
            path: '/',
            file: page([section([heading(name), text('A free online session. Pick the time that suits you and save your seat: we will email your personal link to join.'), { type: 'webinar-register', props: { next: '/confirmed' } }], 'hero')]),
          },
          { name: 'Confirmation', path: '/confirmed', file: page([section([heading('You are registered'), { type: 'webinar-confirmation', props: {} }])]) },
          { name: 'Watch', path: '/watch', file: page([section([heading(name), { type: 'webinar-watch', props: {} }])]) },
        ],
      };
    case 'form':
    case 'survey':
    case 'quiz':
      return { pages: [{ name, path: '/', file: page([section([{ type: 'form', props: { formId: projectId } }])]) }] };
    case 'blog':
      return { pages: [{ name: 'Blog', path: '/', file: page([section([heading(name), { type: 'posts', props: { limit: 10 } }], 'hero')]) }] };
    case 'store':
      return { pages: [{ name: 'Shop', path: '/', file: page([section([heading(name), { type: 'products', props: { limit: 24 } }], 'hero')]) }] };
    case 'website':
      return { pages: [{ name: 'Home', path: '/', file: page([section([heading(name), text('Welcome.')], 'hero')]) }] };
  }
}

export interface Template {
  id: string;
  name: string;
  type: ProjectType;
  description: string;
  start: Start;
}

export const TEMPLATES: readonly Template[] = [
  {
    id: 'lead-magnet-funnel',
    name: 'Lead magnet funnel',
    type: 'funnel',
    description: 'An opt-in page and a thank-you page.',
    start: {
      pages: [
        { name: 'Opt-in', path: '/', file: page([section([heading('Get the free guide'), text('Enter your details and we will send it straight away.'), button('Send me the guide', '#next')], 'hero')]) },
        { name: 'Thank you', path: '/thank-you', file: page([section([heading('Thank you'), text('Check your inbox for the guide.')])]) },
      ],
    },
  },
  {
    id: 'local-business',
    name: 'Local business',
    type: 'website',
    description: 'Home, services and contact pages for a local business.',
    start: {
      pages: [
        { name: 'Home', path: '/', file: page([section([heading('Trusted local service'), text('Fast, friendly and fairly priced.'), button('Get a quote', '/contact')], 'hero')]) },
        { name: 'Services', path: '/services', file: page([section([heading('Our services'), text('Everything we do, explained simply.')])]) },
        { name: 'Contact', path: '/contact', file: page([section([heading('Contact us'), text('Call or write and we will answer the same day.')])]) },
      ],
    },
  },
];

export function template(id: string): Template | undefined {
  return TEMPLATES.find((t) => t.id === id);
}

export function startFiles(type: ProjectType, name: string, projectId: string, tokens: Record<string, string>, from?: Template, notes: readonly string[] = [], pages?: StartPage[]): Files {
  const start = pages ? { pages } : (from?.start ?? blank(type, name, projectId));
  const entries = start.pages.map((page) => ({ id: uuidv7(), page }));
  const site: SiteFile = { ...EMPTY_SITE, pages: entries.map(({ id, page }) => ({ id, name: page.name, path: page.path })), seo: { title: name }, notes: [...notes] };
  const styles = Object.fromEntries(Object.entries(tokens).filter(([token]) => TOKEN_NAME.test(token)));
  const files: Files = { [STYLE_FILE]: writeJson({ tokens: styles, css: '', fonts: [] }), [SITE_FILE]: writeJson(site) };
  for (const { id, page } of entries) files[pagePath(id)] = writeJson(page.file);
  return files;
}

export type { StartPage };
