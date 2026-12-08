// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Driver, Outcome } from '../src/drivers.ts';
import { asRole as withRole } from './attack-records.ts';
import { article, centreOf, fieldOn, lacking, northwind, queue, ticketFor, visitor } from './attack-helpdesk.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
});
afterAll(async () => {
  await h.close();
});

const as = (who: string, subAccount = 'Acme'): Driver => h.as(who, { subAccount }).driver('rest');
const sam = (): Driver => as('Sam');
const admin = (): Driver => as('Acme Admin');
const code = (outcome: Outcome): string => (outcome.ok ? 'ok' : outcome.error.code);
function data<T>(outcome: Outcome, what: string): T {
  if (!outcome.ok) throw new Error(`${what}: ${outcome.error.code} ${outcome.error.message}`);
  return outcome.data as T;
}

interface PublicArticle {
  slug: string;
  title: string;
  body: string;
}
interface Home {
  name: string;
  categories: { name: string | null; articles: { slug: string; title: string; excerpt: string }[] }[];
  results: { slug: string; title: string; excerpt: string }[] | null;
}

it('holds: script, event handlers, javascript: and data: links, frames, SVG and styles are stripped from an article before the help centre serves it', async () => {
  const centre = await centreOf(h);
  const hostile = [
    '<p>Steps</p><script>alert(1)</script>',
    '<img src="x" onerror="alert(2)">',
    '<a href="javascript:alert(3)">click</a>',
    '<a href="JaVaScRiPt&#x3A;alert(4)">click</a>',
    '<a href="java&#x09;script:alert(5)">click</a>',
    '<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCg2KTwvc2NyaXB0Pg==">click</a>',
    '<iframe src="https://evil.example/"></iframe>',
    '<svg onload="alert(7)"><circle r="1"/></svg>',
    '<math><mtext><table><mglyph><style><img src=x onerror=alert(8)></style></mglyph></table></mtext></math>',
    '<p style="background:url(javascript:alert(9))">styled</p>',
    '<form action="https://evil.example/"><input name="card"></form>',
    '<object data="https://evil.example/x.swf"></object><embed src="https://evil.example/x.swf">',
    '<img srcset="javascript:alert(10) 1x">',
    '<base href="https://evil.example/"><meta http-equiv="refresh" content="0;url=https://evil.example/">',
  ].join('');
  const made = await article(h, 'How to return an item', { body: hostile });
  const page = data<PublicArticle>(await visitor(h).call('help-centre.articles.get', { centre: centre.slug, article: made.slug }), 'a visitor opens the article');
  for (const body of [made.body, page.body]) {
    expect(body).not.toMatch(/<script|onerror|onload|javascript:|data:text|<iframe|<svg|<style|style=|<form|<input|<object|<embed|<base|<meta/i);
    expect(body).toContain('Steps');
  }
});

it('holds: the public token never reaches a draft, an unpublished or deleted article, a private help centre, or another Sub-account', async () => {
  const centre = await centreOf(h);
  const birch = await centreOf(h, 'Birch');
  const draft = await article(h, 'Refund rules', { draft: true });
  const unpublished = await article(h, 'Refund times');
  const deleted = await article(h, 'Refund steps');
  data(await admin().call('help-articles.update', { id: unpublished.id, status: 'draft' }), 'unpublishing');
  data(await admin().call('help-articles.delete', { id: deleted.id }), 'deleting');
  const v = visitor(h);
  const tries = {
    unpublished: code(await v.call('help-centre.articles.get', { centre: centre.slug, article: unpublished.slug })),
    deleted: code(await v.call('help-centre.articles.get', { centre: centre.slug, article: deleted.slug })),
    acmeOnBirch: code(await visitor(h, 'Birch').call('help-centre.articles.get', { centre: birch.slug, article: deleted.slug })),
    staffList: code(await v.call('help-articles.list', {})),
    staffGet: code(await v.call('help-articles.get', { id: draft.id })),
    staffSearch: code(await v.call('help-articles.search', { query: 'refund' })),
    wrongToken: code(await v.call('help-centre.home', { centre: 'help-000000000000000000000000' })),
    otherBrand: code(await h.anonymous('Juniper', 'Acme').driver('rest').call('help-centre.home', { centre: centre.slug })),
  };
  expect({ unpublished: tries.unpublished, deleted: tries.deleted, acmeOnBirch: tries.acmeOnBirch }).toEqual({ unpublished: 'not_found', deleted: 'not_found', acmeOnBirch: 'not_found' });
  for (const tool of ['wrongToken', 'otherBrand'] as const) expect(['not_found', 'unauthenticated']).toContain(tries[tool]);
  for (const tool of ['staffList', 'staffGet', 'staffSearch'] as const) expect(['unauthenticated', 'forbidden', 'closed_to_surface', 'not_found']).toContain(tries[tool]);
  const home = data<Home>(await v.call('help-centre.home', { centre: centre.slug, query: 'refund' }), 'the home with a search');
  const shown = JSON.stringify(home);
  for (const a of [draft, unpublished, deleted]) expect(shown).not.toContain(a.title);
});

it('holds: search words built to break the full-text query answer a list, never an error', async () => {
  const centre = await centreOf(h);
  await article(h, 'How to return an item');
  const queries = ["return' OR 1=1 --", 'return & | ! ( ) : * <-> \\', '%_%', ':*', '!!!', 'the a an', "'", 'é'.repeat(200), 'a '.repeat(100), 'return:* | (a & !b)', '\u0000x'.slice(1), 'returns'];
  for (const query of queries) {
    const staff = await sam().call('help-articles.search', { query });
    const listed = await sam().call('help-articles.list', { query });
    const pub = await visitor(h).call('help-centre.home', { centre: centre.slug, query });
    expect({ query, codes: [code(staff), code(listed), code(pub)] }).toMatchObject({ query, codes: [expect.stringMatching(/^(ok|invalid_input)$/), expect.stringMatching(/^(ok|invalid_input)$/), expect.stringMatching(/^(ok|invalid_input)$/)] });
  }
  const stemmed = data<{ articles: { title: string }[] }>(await sam().call('help-articles.search', { query: 'returns' }), "searching 'returns'");
  expect(stemmed.articles.length).toBeGreaterThan(0);
});

it('regression: a Role with no view in Tickets still reads Tickets, subject and all, from a Company\'s links and a Ticket\'s timeline', async () => {
  const nw = await northwind(h);
  const { ticket } = await ticketFor(h, 'Ada Lovelace', undefined, { links: [{ kind: 'company', id: nw.id }] });
  const seen = await withRole(h, 'Sam', lacking('tickets', ['view', 'create', 'edit', 'delete', 'export', 'send']), async () => {
    const direct = code(await sam().call('tickets.get', { id: ticket.id }));
    const links = await sam().call('records.links.list', { recordId: nw.id });
    const timeline = code(await sam().call('records.timeline.list', { recordId: ticket.id }));
    const listed = links.ok ? (links.data as { links: { other: { id: string; kind: string; name: string } }[] }).links.filter((l) => l.other.id === ticket.id) : [];
    return { direct, onNorthwind: listed.length, timeline };
  });
  expect({ direct: seen.direct, onNorthwind: seen.onNorthwind }).toEqual({ direct: 'forbidden', onNorthwind: 0 });
  expect(['forbidden', 'not_found']).toContain(seen.timeline);
});

it('holds: a User who may see only their own Contacts never reaches a Ticket of a Contact they do not own, through the queue, the Ticket, a Company\'s links or the Records tools', async () => {
  const nw = await northwind(h);
  const bob = await ticketFor(h, 'Bob', undefined, { links: [{ kind: 'company', id: nw.id }] });
  const owner = as('Owner of Harbor', 'Acme');
  data(await owner.call('records.owner.set', { recordId: bob.contact.id, ownerId: h.world.user('Kim').id }), 'Kim owns Bob');
  data(await owner.call('records.owner.set', { recordId: nw.id, ownerId: h.world.user('Sam').id }), 'Sam owns Northwind');
  const seen = await withRole(h, 'Sam', lacking('tickets', [], { onlyAssigned: true }), async () => {
    const q = await queue(sam(), { contactId: bob.contact.id });
    const links = data<{ links: { other: { id: string } }[] }>(await sam().call('records.links.list', { recordId: nw.id }), "Northwind's links");
    return {
      queue: q.count,
      get: code(await sam().call('tickets.get', { id: bob.ticket.id })),
      update: code(await sam().call('tickets.update', { id: bob.ticket.id, subject: 'mine now' })),
      tag: code(await sam().call('records.tags.add', { recordId: bob.ticket.id, tags: ['peek'] })),
      note: code(await sam().call('records.notes.create', { recordIds: [bob.ticket.id], body: 'peek' })),
      follow: code(await sam().call('records.followers.add', { recordId: bob.ticket.id, userIds: [h.world.user('Sam').id] })),
      timeline: code(await sam().call('records.timeline.list', { recordId: bob.ticket.id })),
      onNorthwind: links.links.filter((l) => l.other.id === bob.ticket.id).length,
    };
  });
  expect(seen).toEqual({ queue: 0, get: 'not_found', update: 'not_found', tag: 'not_found', note: 'not_found', follow: 'not_found', timeline: 'not_found', onNorthwind: 0 });
});

it('holds: a custom field the Role hides is never shown on a Ticket nor written to it, and a Role without edit in Tickets changes nothing through the Records tools', async () => {
  const field = await fieldOn(h, 'ticket', 'Internal code', { type: 'text' });
  const { ticket } = await ticketFor(h);
  data(await sam().call('tickets.update', { id: ticket.id, fields: { [field.key]: 'X-9' } }), 'setting the field');
  const hidden = await withRole(h, 'Sam', { ...lacking('tickets', []), hiddenFields: [field.key] }, async () => {
    const got = data<{ fields?: Record<string, unknown> }>(await sam().call('tickets.get', { id: ticket.id }), 'reading the Ticket');
    const listed = await queue(sam(), { contactId: ticket.contactId });
    return {
      onGet: got.fields?.[field.key] ?? null,
      onList: listed.tickets.find((t) => t.id === ticket.id)?.fields?.[field.key] ?? null,
      write: code(await sam().call('tickets.update', { id: ticket.id, fields: { [field.key]: 'leak' } })),
    };
  });
  expect(hidden).toEqual({ onGet: null, onList: null, write: 'invalid_input' });
  const noEdit = await withRole(h, 'Sam', lacking('tickets', ['edit']), async () => ({
    owner: code(await sam().call('records.owner.set', { recordId: ticket.id, ownerId: h.world.user('Sam').id })),
    followers: code(await sam().call('records.followers.add', { recordId: ticket.id, userIds: [h.world.user('Kim').id] })),
    subject: code(await sam().call('tickets.update', { id: ticket.id, subject: 'Renamed' })),
  }));
  expect(noEdit).toEqual({ owner: 'forbidden', followers: 'forbidden', subject: 'forbidden' });
  const after = data<{ subject?: string; fields?: Record<string, unknown> }>(await sam().call('tickets.get', { id: ticket.id }), 'reading the Ticket');
  expect(after.fields?.[field.key]).toBe('X-9');
});

it("holds: Birch reaches nothing of Acme's helpdesk by id: Tickets, links, help articles, the help centre's settings and its Activity log entries", async () => {
  const nw = await northwind(h);
  const { ticket } = await ticketFor(h);
  const made = await article(h, 'Shipping times');
  const birch = as('Birch Admin', 'Birch');
  const labels = data<{ labels: { id: string; fromKind: string; toKind: string }[] }>(await birch.call('records.link-labels.list', {}), "Birch's labels");
  const label = labels.labels.find((l) => l.fromKind === 'ticket' && l.toKind === 'company');
  const tries = {
    get: code(await birch.call('tickets.get', { id: ticket.id })),
    update: code(await birch.call('tickets.update', { id: ticket.id, status: 'closed' })),
    link: label ? code(await birch.call('records.links.add', { fromId: ticket.id, toId: nw.id, labelId: label.id })) : 'no label',
    article: code(await birch.call('help-articles.update', { id: made.id, status: 'draft' })),
  };
  expect(tries).toEqual({ get: 'not_found', update: 'not_found', link: 'not_found', article: 'not_found' });
  const { rows } = await h.pools.migrator.query<{ id: string }>(
    "SELECT e.id FROM activity_log e JOIN activity_log_lines l ON l.account_id = e.account_id AND l.entry_id = e.id WHERE l.record_id = $1 ORDER BY e.at DESC LIMIT 1",
    [made.id],
  );
  const entry = rows[0]?.id;
  expect(entry).toBeTruthy();
  expect(code(await birch.call('activity-log.undo', { entryId: entry }))).toMatch(/^(not_found|invalid_input)$/);
  expect(data<{ status: string }>(await admin().call('help-articles.get', { id: made.id }), 'reading it').status).toBe('published');
});

async function bulkArticles(): Promise<string> {
  const acme = h.world.subAccount('Acme');
  await h.pools.migrator.query(
    `INSERT INTO help_articles (sub_account_id, account_id, id, title, body, body_text, category, status, slug, published_at)
     SELECT $1, $2, gen_random_uuid(), 'Bulk article ' || n, '<p>' || repeat('lorem ', 34000) || '</p>', repeat('lorem ', 34000), 'Bulk', 'published', 'bulk-article-' || n, now()
       FROM generate_series(1, 1005) n`,
    [acme.id, acme.accountId],
  );
  return (await centreOf(h)).slug;
}

async function fastest(times: number, run: () => Promise<Outcome>): Promise<{ ms: number; last: Outcome }> {
  let ms = Infinity;
  let last: Outcome = { ok: false, error: { code: 'internal', message: 'not run' } } as Outcome;
  for (let i = 0; i < times; i++) {
    const started = performance.now();
    last = await run();
    ms = Math.min(ms, performance.now() - started);
  }
  return { ms, last };
}

let bulk: string | null = null;

it("regression: every visitor's help centre home and search read each published article's whole text, so one anonymous request takes seconds", async () => {
  bulk ??= await bulkArticles();
  const centre = bulk;
  const v = visitor(h);
  const home = await fastest(3, () => v.call('help-centre.home', { centre }));
  const search = await fastest(3, () => v.call('help-centre.home', { centre, query: 'lorem' }));
  expect({ home: code(home.last), search: code(search.last) }).toEqual({ home: 'ok', search: 'ok' });
  expect({ homeFast: home.ms < 1000, searchFast: search.ms < 1000 }, `home ${Math.round(home.ms)} ms, search ${Math.round(search.ms)} ms`).toEqual({ homeFast: true, searchFast: true });
}, 600_000);

it('regression: the help centre home shows at most 1,000 published articles, and the rest never show on it, with no next page', async () => {
  bulk ??= await bulkArticles();
  const centre = bulk;
  const expected = Array.from({ length: 1005 }, (_, i) => `bulk-article-${i + 1}`).sort();
  for (const limit of [undefined, 100, 7]) {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const input: Record<string, unknown> = { centre, ...(limit === undefined ? {} : { limit }), ...(cursor === null ? {} : { cursor }) };
      const page = data<Home & { cursor: string | null }>(await visitor(h).call('help-centre.home', input), `page ${pages + 1} of the help centre at limit ${String(limit)}`);
      const on = page.categories.flatMap((c) => c.articles).map((a) => a.slug).filter((slug) => slug.startsWith('bulk-article-'));
      if (limit !== undefined) expect(page.categories.flatMap((c) => c.articles).length, `page ${pages + 1} at limit ${limit} holds at most ${limit}`).toBeLessThanOrEqual(limit);
      seen.push(...on);
      cursor = page.cursor;
      pages += 1;
    } while (cursor !== null && pages < 1100);
    expect(cursor, `the cursor ends at limit ${String(limit)}`).toBeNull();
    const repeated = seen.filter((slug, i) => seen.indexOf(slug) !== i);
    const missing = expected.filter((slug) => !seen.includes(slug));
    expect({ limit, repeated, missing, count: seen.length }).toEqual({ limit, repeated: [], missing: [], count: 1005 });
  }
}, 600_000);
