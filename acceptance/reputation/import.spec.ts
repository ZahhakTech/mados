// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { DAY, MINUTE, SAM, asLacking, call, done, mentions, now, pass, refused, rest, undoLast } from './helpers.ts';
import { ImportTemplate, ReviewAdd, ReviewImport, ReviewRead, ReviewsOf, csv, pageAverage, type HandReview } from './support-b.ts';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const LIST = ['reviews.list'];

export const uses: BindingFile['uses'] = {
  'reputation.review.import.ac1': LIST,
  'reputation.review.import.ac2': LIST,
  'reputation.review.import.ac3': LIST,
  'reputation.review.import.ac4': LIST,
  'reputation.review.import.ac5': LIST,
  'reputation.review.import.ac6': [...LIST, 'reviews.get', 'activity-log.undo'],
  'reputation.review.import.ac7': LIST,
};

const line = (cells: readonly (string | number)[]): string => cells.map((c) => (/[",\r\n]/.test(String(c)) ? `"${String(c).replace(/"/g, '""')}"` : String(c))).join(',');

const daysAgo = (h: Harness, back: number): string => new Date(now(h) - back * DAY).toISOString().slice(0, 10);

interface Row {
  rating: number;
  text: string;
  name: string;
  date: string;
}

const three = (h: Harness): Row[] => [
  { rating: 5, text: 'The new boiler went in quickly and the fitter tidied up after himself.', name: 'Maya Patel', date: daysAgo(h, 3) },
  { rating: 4, text: 'Fair price and friendly people; the van came an hour late.', name: 'Tom Reed', date: daysAgo(h, 6) },
  { rating: 2, text: 'The radiator still knocks at night.', name: 'Lena Ortiz', date: daysAgo(h, 11) },
];

async function filled(h: Harness, expect: Expect, rows: readonly Row[]): Promise<string> {
  const template = await done(expect, rest(h, SAM), ImportTemplate, {}, 'downloading the template');
  const header = (template.csv.split(/\r?\n/)[0] ?? '').split(',').map((c) => c.trim());
  expect.ok(['rating', 'text', 'name', 'date'].every((c) => header.includes(c)), `the template names the rating, text, name and date columns (${header.join(', ')})`);
  const cell = (row: Row, column: string): string | number => (column === 'rating' ? row.rating : column === 'text' ? row.text : column === 'name' ? row.name : column === 'date' ? row.date : '');
  return [header.join(','), ...rows.map((row) => line(header.map((column) => cell(row, column))))].join('\n');
}

async function handAdded(h: Harness, expect: Expect): Promise<number> {
  return (await done(expect, rest(h, SAM), ReviewsOf, { site: 'manual', limit: 1 }, 'counting the reviews added by hand')).count;
}

async function listed(h: Harness, expect: Expect, ids: readonly string[], platform: string): Promise<HandReview[]> {
  const out = await done(expect, rest(h, SAM), ReviewsOf, { platform, limit: 200 }, `listing the reviews on ${platform}`);
  return ids.map((id) => out.reviews.find((r) => r.id === id)).filter((r): r is HandReview => r !== undefined);
}

export default {
  'reputation.review.import.ac1': async ({ h, expect }) => {
    const rows = three(h);
    const file = await filled(h, expect, rows);
    const before = await pageAverage(h, expect);
    const out = await done(expect, rest(h, SAM), ReviewImport, { csvBase64: csv(file), platform: 'Town guide' }, "bringing the file in for 'Town guide'");
    expect.equal([out.imported, out.rejected.length], [3, 0], `the 3 reviews come in (${JSON.stringify(out.rejected)})`);
    const shown = await listed(h, expect, out.reviews.map((r) => r.id), 'Town guide');
    expect.equal(shown.length, 3, "the 3 reviews show on 'Town guide'");
    const seen = shown.map((r) => ({ hand: r.addedByHand, platform: r.platform, rating: r.rating, words: r.body, author: r.author, day: r.leftAt.slice(0, 10) })).sort((a, b) => b.rating - a.rating);
    expect.equal(
      seen,
      rows.map((r) => ({ hand: true, platform: 'Town guide', rating: r.rating, words: r.text, author: r.name, day: r.date })),
      'each added by hand, with its rating, words, author and date',
    );
    const after = await pageAverage(h, expect);
    expect.equal([after.total, after.points], [before.total + 3, before.points + 11], `the average includes them (before ${JSON.stringify(before)}, after ${JSON.stringify(after)})`);
  },

  'reputation.review.import.ac2': async ({ h, expect }) => {
    const before = await handAdded(h, expect);
    const file = [line(['rating', 'text', 'name', 'date']), line([5, 'Spotless work on the kitchen.', 'Ines Wood', daysAgo(h, 2)]), line([7, 'Off the scale!', 'Owen Hart', daysAgo(h, 2)]), line([4, 'Good value.', 'Pia Lund', daysAgo(h, 4)])].join('\n');
    const out = await done(expect, rest(h, SAM), ReviewImport, { csvBase64: csv(file) }, 'bringing in a file whose second row has a rating of 7');
    const kept = await done(expect, rest(h, SAM), ReviewsOf, { site: 'manual', limit: 200 }, 'listing the reviews added by hand');
    const mine = out.reviews.map((r) => kept.reviews.find((k) => k.id === r.id)).filter((r) => r !== undefined);
    expect.equal(mine.map((r) => [r.author, r.rating, r.body]).sort(), [['Ines Wood', 5, 'Spotless work on the kitchen.'], ['Pia Lund', 4, 'Good value.']], 'the other rows are kept');
    expect.equal(await handAdded(h, expect), before + 2, 'and only they');
    expect.equal(out.rejected.map((r) => r.row), [2], `row 2 is listed as not brought in (${JSON.stringify(out.rejected)})`);
    mentions(expect, out.rejected[0]?.reason ?? '', ['rating'], 'naming the rating');
    expect.ok(!kept.reviews.some((r) => r.author === 'Owen Hart'), 'and nothing of it is kept');
  },

  'reputation.review.import.ac3': async ({ h, expect }) => {
    const before = await handAdded(h, expect);
    const words = 'The team was on time, careful in the house and clear about the price. '.repeat(125).slice(0, 8_600).replace(/,/g, ';');
    const rows = Array.from({ length: 700 }, (_, i) => line([4, words, `Guest ${i + 1}`, daysAgo(h, 1)]));
    const file = [line(['rating', 'text', 'name', 'date']), ...rows].join('\n');
    expect.ok(Buffer.byteLength(file) > 6_000_000 && Buffer.byteLength(file) < 6_300_000, `the file is about 6 MB (${Buffer.byteLength(file)} bytes)`);
    const message = refused(expect, await call(rest(h, SAM), ReviewImport, { csvBase64: csv(file) }), 'invalid_input', 'bringing in a 6 MB file');
    mentions(expect, message, ['5 MB'], 'naming the 5 MB limit');
    expect.equal(await handAdded(h, expect), before, 'nothing is kept');
  },

  'reputation.review.import.ac4': async ({ h, expect }) => {
    const before = await handAdded(h, expect);
    const file = await filled(h, expect, three(h));
    await asLacking(h, 'reputation', ['create'], async (d) => refused(expect, await call(d, ReviewImport, { csvBase64: csv(file), platform: 'Town guide' }), 'forbidden', 'bringing a good file in'));
    expect.equal(await handAdded(h, expect), before, 'nothing is kept');
  },

  'reputation.review.import.ac5': async ({ h, expect }) => {
    const made = await done(
      expect,
      rest(h, SAM),
      ReviewAdd,
      { rating: 4, body: 'They fixed the leak the same afternoon.', author: 'Rosa Diaz', leftAt: new Date(now(h) - DAY).toISOString(), platform: 'Town guide', photo: { name: 'Rosa.png', contentType: 'image/png', contentBase64: PNG } },
      'adding a 4-star review with its picture and site',
    );
    const [shown] = await listed(h, expect, [made.id], 'Town guide');
    expect.ok(shown !== undefined, "the review shows on 'Town guide'");
    expect.equal([shown?.rating, shown?.platform, shown?.addedByHand], [4, 'Town guide', true], 'with its 4 stars and the site');
    const photo = shown?.photoUrl ?? '';
    expect.ok(photo.startsWith('https://'), `and the picture (${photo || 'none'})`);
    const opened = await h.fetch(photo, { method: 'GET', headers: {} });
    expect.equal(opened.status, 200, `the picture opens (${opened.status})`);
    expect.ok((opened.headers.get('content-type') ?? '').startsWith('image/'), `as an image (${opened.headers.get('content-type') ?? 'no type'})`);
  },

  'reputation.review.import.ac6': async ({ h, expect }) => {
    const before = await pageAverage(h, expect);
    const out = await done(expect, rest(h, SAM), ReviewImport, { csvBase64: csv(await filled(h, expect, three(h))), platform: 'Town guide' }, 'bringing in 3 reviews');
    expect.equal(out.imported, 3, 'the 3 reviews came in');
    const first = out.reviews[0];
    if (!first) throw new Error('the import answered no review');
    await pass(h, MINUTE);
    await undoLast(h, expect, rest(h, SAM), first.id, 'undoing the import');
    const left = await listed(h, expect, out.reviews.map((r) => r.id), 'Town guide');
    expect.equal(left.length, 0, `the 3 reviews are gone (${left.map((r) => r.body).join(' | ')})`);
    for (const r of out.reviews) refused(expect, await call(rest(h, SAM), ReviewRead, { id: r.id }), 'not_found', `opening "${r.body.slice(0, 30)}" by id`);
    const after = await pageAverage(h, expect);
    expect.equal([after.total, after.points], [before.total, before.points], `the average is as before (before ${JSON.stringify(before)}, after ${JSON.stringify(after)})`);
  },

  'reputation.review.import.ac7': async ({ h, expect }) => {
    const day = daysAgo(h, 5);
    const file = [line(['name', 'date', 'platform', 'text', 'rating']), line(['Hugo Lam', day, 'Town guide', 'Clean work and a fair quote.', 3])].join('\n');
    const out = await done(expect, rest(h, SAM), ReviewImport, { csvBase64: csv(file) }, 'bringing in a file with its columns in another order');
    expect.equal(out.imported, 1, `the review comes in (${JSON.stringify(out.rejected)})`);
    const [r] = await listed(h, expect, out.reviews.map((x) => x.id), 'Town guide');
    expect.equal(
      { rating: r?.rating, words: r?.body, author: r?.author, day: r?.leftAt.slice(0, 10), platform: r?.platform },
      { rating: 3, words: 'Clean work and a fair quote.', author: 'Hugo Lam', day, platform: 'Town guide' },
      'each value lands in the field its column names',
    );
  },
} satisfies Bindings;
