// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  A, ADMIN, CRAWL_TOOLS, FRONT_DESK, KB_TOOLS, PRICE_LIST, PUBLISH_TOOLS, SMS_TOOLS, SUNDAY, USER, AI_VIEW_ONLY,
  adminOf, exampleSite, knowledgeBase, liveAgent, mentionsAll, pagesOf, promptsSince, qa, refusalText, search, searchUntil, smsAgent, textAgent,
} from '../_support/live-agents.ts';
import { sub } from '../_support/platform.ts';
import { MISSING, R, ada, call, csvRows, done, forbidden, ident, mentions, poll, refused, rest, withRole } from '../_support/steps.ts';

const DAY = 24 * 60 * 60 * 1000;

async function newest(h: Harness, action: string): Promise<string> {
  const { rows } = await h.pools.migrator.query<{ id: string }>('SELECT id FROM activity_log WHERE action = $1 AND sub_account_id = $2 ORDER BY at DESC, id DESC LIMIT 1', [action, sub(h, 'Acme')]);
  const id = rows[0]?.id;
  if (!id) throw new Error(`no Activity log entry for ${action}`);
  return id;
}

async function faq(h: Harness, expect: Expect) {
  return knowledgeBase(h, expect, 'FAQ', [PRICE_LIST(), SUNDAY]);
}

const PAGES = {
  '/': { title: 'Sparkle Cleaning', text: 'We clean homes and offices in Lyon.', links: ['/prices', '/careers', '/contact'] },
  '/prices': { title: 'Prices', text: 'A deep clean costs 120 USD. A window clean costs 45 USD.' },
  '/careers': { title: 'Careers', text: 'We are hiring cleaners in Lyon. Send your CV to jobs.' },
  '/contact': { title: 'Contact', text: 'Call us on weekdays from 9 to 17.' },
};

async function crawled(h: Harness, expect: Expect, refresh: 'daily' | 'weekly' | 'monthly' | 'never' = 'weekly', pages: typeof PAGES = PAGES) {
  const site = exampleSite(h, pages);
  const kb = await knowledgeBase(h, expect, 'FAQ');
  const started = await done(expect, adminOf(h), A.CrawlStart, { id: kb.id, url: site.url, refresh }, `adding the site ${site.host} to 'FAQ'`);
  const list = await pagesOf(h, expect, started.sourceId, Object.keys(pages).length);
  return { site, kb, sourceId: started.sourceId, pages: list };
}

const PRICES_CSV = 'Service,Price\nRegular clean,80\nDeep clean,120\nWindow clean,45\n';

export const uses: BindingFile['uses'] = {
  'ai.knowledge.create.ac1': [...KB_TOOLS],
  'ai.knowledge.create.ac2': [...KB_TOOLS],
  'ai.knowledge.create.ac3': [...KB_TOOLS],
  'ai.knowledge.create.ac4': [...KB_TOOLS, ...PUBLISH_TOOLS],
  'ai.knowledge.create.ac5': [...KB_TOOLS, ...SMS_TOOLS],
  'ai.knowledge.create.ac6': [...KB_TOOLS],
  'ai.knowledge.create.ac7': [...KB_TOOLS, 'activity-log.undo'],
  'ai.knowledge.crawl.ac1': [...CRAWL_TOOLS],
  'ai.knowledge.crawl.ac2': [...KB_TOOLS],
  'ai.knowledge.crawl.ac3': [...KB_TOOLS],
  'ai.knowledge.crawl.ac4': [...CRAWL_TOOLS],
  'ai.knowledge.crawl.ac5': [...CRAWL_TOOLS],
  'ai.knowledge.crawl.ac6': [...CRAWL_TOOLS, 'knowledge-bases.crawl.schedule'],
  'ai.knowledge.tables.ac1': [...KB_TOOLS, ...SMS_TOOLS],
  'ai.knowledge.tables.ac2': [...KB_TOOLS],
  'ai.knowledge.tables.ac3': [...KB_TOOLS],
  'ai.knowledge.tables.ac4': [...KB_TOOLS],
};

export default {
  'ai.knowledge.create.ac1': async ({ h, expect }) => {
    const kb = await faq(h, expect);
    expect.equal(kb.sources.length, 2, "'FAQ' holds the price list and the pair");
    const found = await searchUntil(h, expect, [kb.id], 'open on Sunday?', (p) => p.text.includes('Do you work Sundays?'), 'the pair for the question');
    expect.ok(found.text.includes('No'), "the retrieval tester shows the pair 'Do you work Sundays? No'");
  },

  'ai.knowledge.create.ac2': async ({ h, expect }) => {
    const kb = await faq(h, expect);
    await withRole(h, USER, AI_VIEW_ONLY, async () => {
      forbidden(expect, await call(rest(h, USER), A.SourcesAdd, { id: kb.id, sources: [qa('Do you clean ovens?', 'Yes')] }), 'adding a document with view but not edit in AI');
    });
  },

  'ai.knowledge.create.ac3': async ({ h, expect }) => {
    const kb = await faq(h, expect);
    const outcome = await call(adminOf(h), A.SourcesAdd, { id: kb.id, sources: [{ kind: 'document', fileName: 'setup.exe', contentType: 'application/x-msdownload', contentBase64: Buffer.from('MZ\u0090\u0000binary').toString('base64') }] });
    mentions(expect, refused(expect, outcome, 'invalid_input', 'uploading a file type that cannot be read', 'sources.0'), ['application/x-msdownload'], 'the error names the type');
    const now = await done(expect, adminOf(h), A.KnowledgeGet, { id: kb.id }, "reading 'FAQ'");
    expect.equal(now.sources.length, kb.sources.length, 'nothing is added');
  },

  'ai.knowledge.create.ac4': async ({ h, expect }) => {
    const kb = await faq(h, expect);
    await liveAgent(h, expect, { knowledgeBaseIds: [kb.id] });
    const outcome = await call(adminOf(h), A.KnowledgeDelete, { id: kb.id });
    mentions(expect, refused(expect, outcome, 'invalid_input', "deleting 'FAQ' while a published agent answers from it", 'id'), [FRONT_DESK], "the error names 'Front desk'");
  },

  'ai.knowledge.create.ac5': async ({ h, expect }) => {
    const kb = await faq(h, expect);
    await smsAgent(h, expect, { tools: ['conversations.send', 'knowledge-bases.search'], knowledgeBaseIds: [kb.id] });
    const pair = kb.sources.find((s) => s.kind === 'qa');
    if (!pair) throw new Error("'FAQ' has no pair");
    await done(expect, adminOf(h), A.SourcesRemove, { id: kb.id, sourceIds: [pair.id] }, 'removing the old Sunday answer');
    await done(expect, adminOf(h), A.SourcesAdd, { id: kb.id, sources: [qa('Do you work Sundays?', 'Yes, 10 to 14')] }, "changing the Sunday answer to 'Yes, 10 to 14'");
    const started = Date.now();
    await searchUntil(h, expect, [kb.id], 'open on Sunday?', (p) => p.text.includes('10 to 14'), 'the new answer in the retrieval tester', 60_000);
    expect.ok(Date.now() - started <= 60_000, 'within a minute');
    const a = await ada(h, expect);
    const { mark } = await textAgent(h, expect, a, 'Are you open on Sunday?', [{ tool: 'knowledge-bases.search', input: { ids: [kb.id], query: 'open on Sunday' } }, { text: 'Yes, from 10 to 14.' }], 'Ada asks');
    expect.ok(promptsSince(h, mark).includes('10 to 14'), "'Front desk' gives the new answer");
  },

  'ai.knowledge.create.ac6': async ({ h, expect }) => {
    const kb = await faq(h, expect);
    const birch = adminOf(h, 'Birch');
    const theirs = await call(birch, A.KnowledgeSearch, { ids: [kb.id], query: 'open on Sunday?' });
    const missing = await call(birch, A.KnowledgeSearch, { ids: [MISSING], query: 'open on Sunday?' });
    refused(expect, theirs, 'not_found', "Birch's Admin searching Acme's 'FAQ' by id");
    expect.equal(refusalText(theirs).replace(kb.id, 'ID'), refusalText(missing).replace(MISSING, 'ID'), 'exactly as a knowledge base that does not exist');
  },

  'ai.knowledge.create.ac7': async ({ h, expect }) => {
    const kb = await faq(h, expect);
    await searchUntil(h, expect, [kb.id], 'deep clean price', (p) => p.text.includes('120'), 'the price list in the retrieval tester');
    const list = kb.sources.find((s) => s.kind === 'document');
    if (!list) throw new Error("'FAQ' has no price list");
    await done(expect, adminOf(h), A.SourcesRemove, { id: kb.id, sourceIds: [list.id] }, 'removing the price list');
    await done(expect, adminOf(h), R.ActivityUndo, { entryId: await newest(h, 'knowledge-bases.sources.remove') }, 'undoing the removal');
    const back = await done(expect, adminOf(h), A.KnowledgeGet, { id: kb.id }, "reading 'FAQ'");
    expect.ok(back.sources.some((s) => s.kind === 'document' && s.fileName === 'price-list.pdf'), 'the price list is back');
    await searchUntil(h, expect, [kb.id], 'deep clean price', (p) => p.text.includes('120'), 'the price list found by the retrieval tester again');
  },

  'ai.knowledge.crawl.ac1': async ({ h, expect }) => {
    const { kb, pages } = await crawled(h, expect);
    expect.ok(pages.some((p) => p.text.includes('deep clean costs 120')), 'its pages are listed with their text');
    expect.ok(pages.every((p) => p.text.length > 0 && !p.excluded), 'every page has its text');
    await searchUntil(h, expect, [kb.id], 'how much is a deep clean', (p) => p.text.includes('120') && p.pageId !== null, 'the retrieval tester finding the pages');
  },

  'ai.knowledge.crawl.ac2': async ({ h, expect }) => {
    const site = exampleSite(h, PAGES);
    const kb = await knowledgeBase(h, expect, 'FAQ');
    forbidden(expect, await call(rest(h, USER), A.CrawlStart, { id: kb.id, url: site.url }), 'a User adding a site');
  },

  'ai.knowledge.crawl.ac3': async ({ h, expect }) => {
    const site = exampleSite(h, PAGES, 'User-agent: *\nDisallow: /\n');
    const kb = await knowledgeBase(h, expect, 'FAQ');
    const outcome = await call(adminOf(h), A.CrawlStart, { id: kb.id, url: site.url });
    mentions(expect, refused(expect, outcome, 'invalid_input', 'adding a site whose rules refuse crawlers', 'url'), ['allow'], 'the error says the site does not allow it');
    expect.equal((await done(expect, adminOf(h), A.KnowledgeGet, { id: kb.id }, "reading 'FAQ'")).sources, [], 'nothing is added');
    expect.ok(!site.fetched.some((p) => p !== '/robots.txt'), 'no page is read');
  },

  'ai.knowledge.crawl.ac4': async ({ h, expect }) => {
    const other = h.fakes.sites.site(ident(h, 'elsewhere.example'), { '/': { title: 'Elsewhere', text: 'Another business entirely.' } }, { robots: 'User-agent: *\nAllow: /\n' });
    const pages = { ...PAGES, '/': { ...PAGES['/'], links: [...PAGES['/'].links, `https://${other.host}/`] } };
    await crawled(h, expect, 'weekly', pages);
    expect.equal([...other.fetched], [], 'the other site is not read');
  },

  'ai.knowledge.crawl.ac5': async ({ h, expect }) => {
    const { site, kb, sourceId } = await crawled(h, expect, 'weekly');
    await searchUntil(h, expect, [kb.id], 'deep clean price', (p) => p.text.includes('120'), 'the old prices answering');
    site.set('/prices', { title: 'Prices', text: 'A deep clean costs 150 USD. A window clean costs 50 USD.' });
    await h.clock.advance(7 * DAY + 60 * 60 * 1000);
    await searchUntil(h, expect, [kb.id], 'deep clean price', (p) => p.text.includes('150'), 'the refreshed prices answering');
    expect.ok(!mentionsAll(await search(h, expect, [kb.id], 'deep clean price'), ['120']), 'the old prices page is replaced');
    const prices = (await pagesOf(h, expect, sourceId)).filter((p) => p.url.endsWith('/prices'));
    expect.equal(prices.length, 1, 'one prices page, the new one');
  },

  'ai.knowledge.crawl.ac6': async ({ h, expect }) => {
    const { site, kb, sourceId, pages } = await crawled(h, expect, 'daily');
    const careers = pages.find((p) => p.url.endsWith('/careers'));
    if (!careers) throw new Error('the crawl listed no careers page');
    await searchUntil(h, expect, [kb.id], 'are you hiring cleaners', (p) => p.text.includes('hiring'), 'the careers page answering');
    await done(expect, adminOf(h), A.PagesUpdate, { id: careers.id, excluded: true }, 'excluding the careers page');
    await poll(async () => (mentionsAll(await search(h, expect, [kb.id], 'are you hiring cleaners'), ['hiring']) ? null : true), 'the careers page leaving the answers');
    const mark = site.fetched.length;
    await h.clock.advance(DAY + 60 * 60 * 1000);
    await poll(async () => (site.fetched.length > mark ? true : null), 'a later refresh');
    expect.ok(!site.fetched.slice(mark).some((p) => p.startsWith('/careers')), 'later refreshes skip it');
    const after = (await pagesOf(h, expect, sourceId)).find((p) => p.id === careers.id);
    expect.equal(after?.excluded, true, 'it stays excluded');
    expect.ok(!mentionsAll(await search(h, expect, [kb.id], 'are you hiring cleaners'), ['hiring']), 'and out of the answers');
  },

  'ai.knowledge.tables.ac1': async ({ h, expect }) => {
    const kb = await knowledgeBase(h, expect, 'FAQ');
    await done(expect, adminOf(h), A.TablesImport, { id: kb.id, name: 'Prices', csv: PRICES_CSV }, 'importing the price table');
    await smsAgent(h, expect, { tools: ['conversations.send', 'knowledge-bases.search'], knowledgeBaseIds: [kb.id] });
    await searchUntil(h, expect, [kb.id], 'deep clean price', (p) => p.text.includes('120'), 'the table row in the retrieval tester');
    const a = await ada(h, expect);
    const { mark } = await textAgent(h, expect, a, 'How much is a deep clean?', [{ tool: 'knowledge-bases.search', input: { ids: [kb.id], query: 'deep clean price' } }, { text: 'A deep clean is 120.' }], 'Ada asks the price');
    const prompts = promptsSince(h, mark);
    expect.ok(prompts.includes('Deep clean') && prompts.includes('120'), "it answers 120 from the table's exact row");
  },

  'ai.knowledge.tables.ac2': async ({ h, expect }) => {
    const kb = await knowledgeBase(h, expect, 'FAQ');
    await withRole(h, USER, AI_VIEW_ONLY, async () => {
      forbidden(expect, await call(rest(h, USER), A.TablesImport, { id: kb.id, name: 'Prices', csv: PRICES_CSV }), 'importing a table with view but not edit in AI');
    });
  },

  'ai.knowledge.tables.ac3': async ({ h, expect }) => {
    const kb = await knowledgeBase(h, expect, 'FAQ');
    const ragged = 'Service,Price\nRegular clean,80\nDeep clean,120,extra\nWindow clean\n';
    const outcome = await call(adminOf(h), A.TablesImport, { id: kb.id, name: 'Prices', csv: ragged });
    const message = refused(expect, outcome, 'invalid_input', 'importing rows of different lengths', 'csv');
    expect.ok(/\b(3|row 2)\b/i.test(message) || message.includes('Deep clean'), `the error names the first bad row: ${message}`);
    const now = await done(expect, adminOf(h), A.KnowledgeGet, { id: kb.id }, "reading 'FAQ'");
    expect.ok(!now.sources.some((s) => s.kind === 'table'), 'nothing is imported');
  },

  'ai.knowledge.tables.ac4': async ({ h, expect }) => {
    const kb = await knowledgeBase(h, expect, 'FAQ');
    const table = await done(expect, adminOf(h), A.TablesImport, { id: kb.id, name: 'Prices', csv: PRICES_CSV }, 'importing the price table');
    const row = table.rows.findIndex((r) => r[0] === 'Deep clean');
    const edited = await done(expect, adminOf(h), A.TablesUpdate, { id: table.id, cells: [{ row, column: 'Price', value: '130' }] }, 'editing the deep clean price');
    const file = await done(expect, rest(h, ADMIN), A.TablesExport, { id: table.id }, 'downloading the table');
    const rows = csvRows(file.csv);
    expect.equal(rows, [edited.columns, ...edited.rows], 'the CSV matches the table');
    expect.ok(rows.some((r) => r[0] === 'Deep clean' && r[1] === '130'), 'including the edit');
  },
} satisfies Bindings;
