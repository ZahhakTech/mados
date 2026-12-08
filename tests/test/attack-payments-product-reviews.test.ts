// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Outcome } from '../src/drivers.ts';
import { boot, type Harness } from '../src/index.ts';
import { entryOf } from './attack-records.ts';
import {
  ANIMATED_WEBP,
  BRAND,
  BROKEN_PNG,
  OWNER,
  FIRST_FRAME_WEBP,
  SMALL_PNG,
  type Shop,
  buy,
  contactOf,
  contactsWith,
  form,
  newAddress,
  ok,
  orderLink,
  pause,
  png,
  product,
  productDataOf,
  reviewsOf,
  rowsOf,
  send,
  sent,
  settings,
  shop,
  store,
} from './attack-payments-product-reviews.ts';

const TAG = randomUUID().slice(0, 6);
const mail = (who: string) => `${who}.${TAG}@baysidedental.example`;

let h: Harness;
let s: Shop;
beforeAll(async () => {
  h = await boot({ engine: true });
  s = shop(h);
  ok(await h.as(OWNER, { subAccount: null }).driver('rest').call('wallet.topups.create', { amount: { amountMicros: 250_000_000, currency: 'USD' } }), 'the Owner tops up the Wallet');
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});
let tests = 0;
beforeEach(() => {
  if (h) h.currentStep = `attack-payments-product-reviews.${++tests}`;
});

const owner = () => s.owner();
const errorOf = (outcome: Outcome) => (outcome.ok ? { ok: JSON.stringify(outcome.data).slice(0, 300) } : { code: outcome.error.code, message: outcome.error.message, fields: (outcome.error.fields ?? []).map((f) => f.path) });

async function staffContact(first: string | null, last: string | null, email: string): Promise<string> {
  return ok<{ id: string }>(await owner().call('contacts.create', { ...(first === null ? {} : { firstName: first }), ...(last === null ? {} : { lastName: last }), email }), `adding ${email}`).id;
}

async function calm(): Promise<void> {
  for (let i = 0; i < 2; i++) {
    await h.engine?.settle();
    await h.dispatch?.settle();
    await h.engine?.settle();
    await pause(500);
  }
}

async function mergeInto(keepId: string, mergeId: string, what: string): Promise<void> {
  await calm();
  const preview = ok<{ id: string }>(await owner().call('contacts.merge.preview', { keepId, mergeId }), `previewing ${what}`);
  ok(await owner().call('contacts.merge.apply', { previewId: preview.id }), what);
}

async function heldOf(ids: readonly string[]): Promise<{ id: string; words: string; photo: boolean; status: string; gone: boolean; reply: string | null; replyBy: string | null; draft: string | null; secret: string | null }[]> {
  const { rows } = await h.pools.admin.query<{ id: string; words: string; photo: boolean; status: string; gone: boolean; reply: string | null; replyBy: string | null; draft: string | null; secret: string | null }>(
    `SELECT id::text, title || body || author AS words, has_photo AS photo, status, deleted_at IS NOT NULL AS gone, reply_body AS reply, reply_by AS "replyBy", reply_draft AS draft, edit_secret_sha256 AS secret
       FROM payments.product_reviews WHERE id = ANY ($1::uuid[]) ORDER BY array_position($1::uuid[], id)`,
    [ids],
  );
  return rows;
}

describe("a review is a verified purchase only through its order's link", () => {
  it("a product page's send typing the buyer's email is never verified, whatever the settings, and leaves the buyer's order-link review as it was", async () => {
    await settings(s, { on: true, publish: 'verified', openReviews: true });
    const kettle = await product(s, 'Copper kettle');
    const maya = await buy(s, [kettle], { email: mail('maya'), firstName: 'Maya', lastName: 'Patel' });
    const own = await sent(s, { link: maya.link, productId: kettle.id, rating: 5, title: 'Boils in two minutes', body: 'Quiet and quick.', name: 'Maya Patel' }, "Maya's own review");
    expect(own, 'through her link: a verified purchase, published at once under "verified"').toEqual({ status: 'published', verified: true, editSecret: null });
    const before = (await rowsOf(s, kettle.id))[0];

    const fake = await sent(s, { productId: kettle.id, rating: 1, title: 'Rusted in a week', body: 'Awful.', name: 'Maya Patel', email: mail('maya') }, 'a page send with her email');
    expect({ status: fake.status, verified: fake.verified, secret: typeof fake.editSecret }, 'never verified; under "verified" it waits').toEqual({ status: 'pending', verified: false, secret: 'string' });
    ok(await send(s, { productId: kettle.id, edit: fake.editSecret, rating: 2, title: 'Rusted in a week', body: 'Still awful.', name: 'Maya Patel' }), 'changing the page review');
    await settings(s, { publish: 'all' });
    const again = await sent(s, { productId: kettle.id, rating: 1, title: 'Worst kettle', name: 'M. Patel', email: mail('maya') }, 'a second page send with her email');
    expect({ status: again.status, verified: again.verified }, 'published at once under "all", never verified').toEqual({ status: 'published', verified: false });

    const rows = await rowsOf(s, kettle.id);
    const mine = rows.find((r) => r.id === before?.id);
    expect(
      { rating: mine?.rating, title: mine?.title, body: mine?.body, author: mine?.author, verified: mine?.verified, via: mine?.via, status: mine?.status, version: mine?.version, order: mine?.order_id },
      "Maya's order-link review is exactly as she left it",
    ).toEqual({ rating: 5, title: 'Boils in two minutes', body: 'Quiet and quick.', author: 'Maya Patel', verified: true, via: 'order-link', status: 'published', version: before?.version, order: maya.id });
    expect(
      rows.filter((r) => r.id !== before?.id).map((r) => ({ via: r.via, verified: r.verified, contact: r.contact_id === maya.contactId, rating: r.rating })),
      "each page send is a review of its own on her Contact, none verified",
    ).toEqual([
      { via: 'product-page', verified: false, contact: true, rating: 2 },
      { via: 'product-page', verified: false, contact: true, rating: 1 },
    ]);
    const opened = ok<{ verified: boolean; products: { id: string; review: { rating: number; title: string } | null }[] }>(await form(s).call('payments.product-reviews.open', { link: maya.link }), 'her link opened');
    expect({ verified: opened.verified, review: opened.products.find((p) => p.id === kettle.id)?.review?.title }, 'her link shows her own review, never a page send').toEqual({ verified: true, review: 'Boils in two minutes' });
    expect((await reviewsOf(s, kettle.id)).filter((r) => r.verified).map((r) => r.title), 'staff see one verified purchase').toEqual(['Boils in two minutes']);
  });

  it("a page review sent first under the buyer's email never stands in for them: their link offers the product to review, it still counts as unreviewed, their review request still goes, and their own send makes a verified review beside it", async () => {
    await settings(s, { on: true, publish: 'manual', openReviews: true });
    const grinder = await product(s, 'Burr grinder');
    const omar = await buy(s, [grinder], { email: mail('omar'), firstName: 'Omar', lastName: 'Haddad' });
    const fake = await sent(s, { productId: grinder.id, rating: 1, title: 'Grinds unevenly', name: 'Omar Haddad', email: mail('omar') }, 'a page send with his email');
    expect(fake.verified).toBe(false);

    const link = await orderLink(s, omar.id);
    expect({ products: link.products.map((p) => ({ id: p.productId, reviewed: p.reviewed })), unreviewed: link.unreviewed }, 'the page send proves nothing: the grinder is still his to review').toEqual({ products: [{ id: grinder.id, reviewed: false }], unreviewed: 1 });
    const opened = ok<{ products: { id: string; review: unknown }[] }>(await form(s).call('payments.product-reviews.open', { link: omar.link }), 'his link opened');
    expect(opened.products.map((p) => ({ id: p.id, review: p.review })), 'his link shows nothing of the page send').toEqual([{ id: grinder.id, review: null }]);
    const asked = ok<{ status: string; statusDetail: string | null }>(await owner().call('review-requests.send', { contactId: omar.contactId, orderId: omar.id, channels: ['email'] }), 'his review request');
    expect({ status: asked.status, detail: asked.statusDetail }, 'his review request goes, never skipped as reviewed').toEqual({ status: 'sent', detail: null });

    const own = await sent(s, { link: omar.link, productId: grinder.id, rating: 4, title: 'Even grind', name: 'Omar Haddad' }, 'his own review');
    expect(own, 'his own send is a new, verified review (waiting under "manual")').toEqual({ status: 'pending', verified: true, editSecret: null });
    const rows = await rowsOf(s, grinder.id);
    expect(
      rows.map((r) => ({ via: r.via, verified: r.verified, rating: r.rating, title: r.title, version: r.version })),
      'the page review is untouched; his is a row of its own',
    ).toEqual([
      { via: 'product-page', verified: false, rating: 1, title: 'Grinds unevenly', version: '1' },
      { via: 'order-link', verified: true, rating: 4, title: 'Even grind', version: '1' },
    ]);
    ok(await send(s, { productId: grinder.id, edit: fake.editSecret, rating: 1, title: 'Took it back', name: 'Omar Haddad' }), 'the page review changed by its secret');
    expect((await rowsOf(s, grinder.id)).find((r) => r.via === 'order-link')?.title, 'his review keeps its words').toBe('Even grind');
    expect((await orderLink(s, omar.id)).unreviewed).toBe(0);
    const again = ok<{ status: string; statusDetail: string | null }>(await owner().call('review-requests.send', { contactId: omar.contactId, orderId: omar.id, channels: ['email'] }), 'asking again');
    expect({ status: again.status, detail: again.statusDetail }).toEqual({ status: 'skipped', detail: 'Already reviewed everything this order bought.' });
  });

  it('a review through the link of an order refunded in full is no verified purchase, and changing a verified one after the refund takes the mark away', async () => {
    await settings(s, { on: true, publish: 'all', openReviews: false });
    const press = await product(s, 'French press');
    const lena = await buy(s, [press], { email: mail('lena'), firstName: 'Lena', lastName: 'Fischer' });
    const first = await sent(s, { link: lena.link, productId: press.id, rating: 5, title: 'Rich coffee', name: 'Lena Fischer' }, 'her review while paid');
    expect(first.verified).toBe(true);
    ok(await owner().call('payments.refunds.create', { paymentId: lena.paymentId }), 'refunding her order in full');
    const changed = await sent(s, { link: lena.link, productId: press.id, rating: 4, title: 'Rich coffee', name: 'Lena Fischer' }, 'her change after the refund');
    expect({ verified: changed.verified, row: (await rowsOf(s, press.id)).map((r) => r.verified) }, 'refunded: no verified purchase').toEqual({ verified: false, row: [false] });
    const page = await send(s, { productId: press.id, rating: 5, name: 'Someone', email: mail('someone') });
    expect(errorOf(page).code, 'the page form is closed while anyone may not review').toBe('invalid_input');
  });
});

describe('the email typed on a product page', () => {
  it('gives the Contact it finds only a first or last name it lacks, and changes nothing else of it', async () => {
    await settings(s, { on: true, publish: 'manual', openReviews: true });
    const mug = await product(s, 'Stoneware mug');
    const rosa = await staffContact('Rosa', 'Delgado', mail('rosa'));
    const blank = ok<{ contact: { id: string } }>(await owner().call('contacts.upsert', { email: mail('blank') }), 'a Contact with only an email').contact.id;
    const lena = await staffContact('Lena', null, mail('lena.only'));
    const before = { rosa: await contactOf(s, rosa), blank: await contactOf(s, blank), lena: await contactOf(s, lena) };

    for (const [email, at] of [
      [mail('rosa'), 'rosa'],
      [mail('rosa').toUpperCase(), 'ROSA'],
      [mail('blank'), 'blank'],
      [mail('lena.only'), 'lena'],
    ] as const) {
      ok(await send(s, { productId: mug.id, rating: 3, body: `From ${at}`, name: 'Mallory Mischief', email }), `a page send typing ${at}`);
    }
    ok(await send(s, { productId: mug.id, rating: 4, body: 'From someone new', name: 'Priya Shah', email: mail('priya') }), 'a page send with a new email');

    const after = { rosa: await contactOf(s, rosa), blank: await contactOf(s, blank), lena: await contactOf(s, lena) };
    const look = (c: Awaited<ReturnType<typeof contactOf>>) => ({ first: c.firstName ?? null, last: c.lastName ?? null, email: c.email ?? null, phone: c.phone ?? null, tags: c.tags.length });
    expect(look(after.rosa), 'a named Contact keeps her names and everything else').toEqual(look(before.rosa));
    expect(after.rosa.version, 'and is not even written').toBe(before.rosa.version);
    expect(look(after.blank), 'a Contact with no name takes the typed one, and nothing else').toEqual({ ...look(before.blank), first: 'Mallory', last: 'Mischief' });
    expect(look(after.lena), 'a Contact with only a first name takes only the last name').toEqual({ ...look(before.lena), last: 'Mischief' });
    const priya = await contactsWith(s, mail('priya'));
    expect(priya.length, 'a new email adds one Contact').toBe(1);
    expect(look(await contactOf(s, priya[0] ?? '')), 'named as typed').toMatchObject({ first: 'Priya', last: 'Shah', email: mail('priya') });
    expect((await reviewsOf(s, mug.id)).map((r) => r.author).sort(), "each page review shows the name typed with it, not the Contact's").toEqual(['Mallory Mischief', 'Mallory Mischief', 'Mallory Mischief', 'Mallory Mischief', 'Priya Shah']);
  });
});

describe('one order-link review per Contact per product', () => {
  it("sends through one link again, and through a second order's link for the same product, change the one review; a page review under the default settings waits for staff", async () => {
    const defaults = ok<{ publish: string; openReviews: boolean }>(await owner().call('payments.product-reviews.settings.get', {}), 'the settings');
    void defaults;
    await settings(s, { on: true, publish: 'manual', openReviews: true });
    const pan = await product(s, 'Cast iron pan');
    const lid = await product(s, 'Glass lid');
    const ken = await buy(s, [pan, lid], { email: mail('ken'), firstName: 'Ken', lastName: 'Ito' });
    const again = await buy(s, [pan], { email: mail('ken'), firstName: 'Ken', lastName: 'Ito' });
    expect(again.contactId, 'both orders are the same Contact').toBe(ken.contactId);

    const first = await sent(s, { link: ken.link, productId: pan.id, rating: 4, title: 'Heavy but great', name: 'Ken Ito' }, 'his first review');
    expect(first, 'under the default settings even a verified review waits for staff').toEqual({ status: 'pending', verified: true, editSecret: null });
    await sent(s, { link: ken.link, productId: pan.id, rating: 5, title: 'Seasoned nicely now', name: 'Ken Ito' }, 'changed through the same link');
    await sent(s, { link: again.link, productId: pan.id, rating: 3, title: 'The second one chipped', name: 'Ken Ito' }, "through the second order's link");
    await sent(s, { link: ken.link, productId: lid.id, rating: 5, title: 'Fits', name: 'Ken Ito' }, 'the other product');
    const page = await sent(s, { productId: pan.id, rating: 2, title: 'Page words', name: 'Ken I.', email: mail('ken') }, 'a page send with his email');
    expect({ status: page.status, verified: page.verified }, 'a page review waits for staff under the default settings').toEqual({ status: 'pending', verified: false });

    const live = (await rowsOf(s, pan.id)).filter((r) => r.deleted_at === null);
    const links = live.filter((r) => r.via === 'order-link');
    expect(
      links.map((r) => ({ contact: r.contact_id === ken.contactId, rating: r.rating, title: r.title, order: r.order_id === again.id, version: r.version })),
      "one order-link review of the pan, changed twice, now the second order's",
    ).toEqual([{ contact: true, rating: 3, title: 'The second one chipped', order: true, version: '3' }]);
    expect(live.filter((r) => r.via === 'product-page').length, 'the page review stands apart').toBe(1);
    expect((await orderLink(s, ken.id)).unreviewed, 'both products reviewed through his links').toBe(0);
  });

  it('four first sends through one link at once make one review and three changes; two orders\' links at once make one', async () => {
    await settings(s, { on: true, publish: 'manual', openReviews: false });
    const scale = await product(s, 'Kitchen scale');
    const jo = await buy(s, [scale], { email: mail('jo'), firstName: 'Jo', lastName: 'Byrne' });
    const outcomes = await Promise.all([1, 2, 3, 4].map((n) => send(s, { link: jo.link, productId: scale.id, rating: n + 1, title: `Take ${n}`, name: 'Jo Byrne' })));
    expect(outcomes.map((o) => errorOf(o)).filter((o) => !('ok' in o)), 'every send answered').toEqual([]);
    const rows = (await rowsOf(s, scale.id)).filter((r) => r.deleted_at === null);
    expect({ rows: rows.length, version: rows[0]?.version }, 'one row: the first send and three changes').toEqual({ rows: 1, version: '4' });

    const tray = await product(s, 'Baking tray');
    const sam = await buy(s, [tray], { email: mail('sam'), firstName: 'Sam', lastName: 'Okoro' });
    const sam2 = await buy(s, [tray], { email: mail('sam'), firstName: 'Sam', lastName: 'Okoro' });
    for (let round = 0; round < 3; round++) {
      const both = await Promise.all([sam, sam2, sam, sam2].map((o, i) => send(s, { link: o.link, productId: tray.id, rating: ((round + i) % 5) + 1, title: `Round ${round} send ${i}`, name: 'Sam Okoro' })));
      expect(both.map((o) => errorOf(o)).filter((o) => !('ok' in o)), `round ${round}: every send answered`).toEqual([]);
    }
    const trays = (await rowsOf(s, tray.id)).filter((r) => r.deleted_at === null && r.via === 'order-link');
    expect(trays.length, "two orders' links of one Contact, sent at once: one review").toBe(1);
    const { rows: doubles } = await h.pools.admin.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM (SELECT 1 FROM payments.product_reviews WHERE via = 'order-link' AND deleted_at IS NULL GROUP BY sub_account_id, product_id, contact_id HAVING count(*) > 1) d",
    );
    expect(doubles[0]?.n, 'nowhere in the database two live order-link reviews of one product by one Contact').toBe(0);
  });
});

describe('what a published store shows', () => {
  it("pending and hidden reviews and their pictures never show: not on the list's card, the product page, its sort orders, the schema.org AggregateRating and reviews, or a picture's address", async () => {
    await settings(s, { on: true, publish: 'all', openReviews: true });
    const teapot = await product(s, 'Stoneware teapot');
    const shopfront = await store(s, [teapot]);
    const page = (input: Record<string, unknown>, what: string) => sent(s, { productId: teapot.id, ...input }, what);

    const ada = await page({ rating: 5, title: 'Pours like a dream', body: 'Keeps tea hot.', name: 'Ada Lovelace', email: mail('ada') }, 'a five-star review, published at once');
    expect(ada.status).toBe('published');
    await page({ rating: 4, title: 'Lovely glaze', body: 'A picture of mine.', name: 'Alan Turing', email: mail('alan'), photo: { contentBase64: SMALL_PNG() } }, 'a four-star review with a picture (waits)');
    await page({ rating: 1, title: 'PENDING-WORDS', body: 'pending-body', name: 'Pending Person', email: mail('pending'), photo: { contentBase64: SMALL_PNG() } }, 'a one-star review left waiting');
    await page({ rating: 1, title: 'HIDDEN-WORDS', body: 'hidden-body', name: 'Hidden Person', email: mail('hidden'), photo: { contentBase64: SMALL_PNG() } }, 'a one-star review with a picture, to hide');
    const edits = await page({ rating: 2, title: 'HIDDEN-AFTER-EDIT', body: 'hidden-edited', name: 'Edited Person', email: mail('edited') }, 'a two-star review, published at once, to hide');
    const byTitle = async () => new Map((await reviewsOf(s, teapot.id)).map((r) => [r.title, r]));
    let all = await byTitle();
    const id = (title: string) => all.get(title)?.id ?? '';
    ok(await owner().call('payments.product-reviews.moderate', { ids: [id('Lovely glaze'), id('HIDDEN-WORDS')], status: 'published' }), 'publishing two');
    const hiddenPic = await shopfront.get(`/products/${teapot.id}/review-photos/${id('HIDDEN-WORDS')}`);
    expect(hiddenPic.status, 'published, its picture shows').toBe(200);
    ok(await owner().call('payments.product-reviews.moderate', { ids: [id('HIDDEN-WORDS'), id('HIDDEN-AFTER-EDIT')], status: 'hidden' }), 'hiding two');
    const changed = await sent(s, { productId: teapot.id, edit: edits.editSecret, rating: 5, title: 'HIDDEN-AFTER-EDIT', body: 'hidden-edited again', name: 'Edited Person' }, 'the hidden review changed by its author');
    expect(changed.status, 'staff hid it: it stays hidden').toBe('hidden');
    all = await byTitle();
    expect([...all.values()].map((r) => `${r.title}: ${r.status}`).sort()).toEqual(['HIDDEN-AFTER-EDIT: hidden', 'HIDDEN-WORDS: hidden', 'Lovely glaze: published', 'PENDING-WORDS: pending', 'Pours like a dream: published']);

    const secret = ['PENDING-WORDS', 'pending-body', 'Pending Person', 'HIDDEN-WORDS', 'hidden-body', 'Hidden Person', 'HIDDEN-AFTER-EDIT', 'hidden-edited', 'Edited Person'];
    const leaks = (html: string) => secret.filter((w) => html.includes(w));
    const home = await shopfront.get('/');
    expect({ card: /Rated [0-9.]+ out of 5 from \d+ reviews?/.exec(home.body)?.[0], leaks: leaks(home.body) }, "the list's card counts the two published").toEqual({ card: 'Rated 4.5 out of 5 from 2 reviews', leaks: [] });
    for (const order of ['', '?reviews=lowest', '?reviews=oldest', '?reviews=highest']) {
      const shown = await shopfront.get(`/products/${teapot.id}${order}`);
      expect({ status: shown.status, leaks: leaks(shown.body), ada: shown.body.includes('Pours like a dream'), alan: shown.body.includes('Lovely glaze') }, `the page${order}`).toEqual({ status: 200, leaks: [], ada: true, alan: true });
      const data = productDataOf(shown.body);
      expect(
        { rating: data.aggregateRating, reviews: (data.review ?? []).map((r) => `${r.name ?? ''} ${r.reviewRating?.ratingValue ?? ''}`).sort() },
        `the schema.org data${order}: the two published alone`,
      ).toEqual({ rating: { '@type': 'AggregateRating', ratingValue: 4.5, reviewCount: 2, bestRating: 5, worstRating: 1 }, reviews: ['Lovely glaze 4', 'Pours like a dream 5'] });
    }
    const pictures = async () => ({
      published: (await shopfront.get(`/products/${teapot.id}/review-photos/${id('Lovely glaze')}`)).status,
      pending: (await shopfront.get(`/products/${teapot.id}/review-photos/${id('PENDING-WORDS')}`)).status,
      hidden: (await shopfront.get(`/products/${teapot.id}/review-photos/${id('HIDDEN-WORDS')}`)).status,
      noPicture: (await shopfront.get(`/products/${teapot.id}/review-photos/${id('Pours like a dream')}`)).status,
    });
    expect(await pictures(), "only a published review's picture has an address").toEqual({ published: 200, pending: 404, hidden: 404, noPicture: 404 });
    const pic = await shopfront.get(`/products/${teapot.id}/review-photos/${id('Lovely glaze')}`);
    expect({ type: pic.type, cache: pic.cache }, 'a JPEG, asked again each time').toEqual({ type: 'image/jpeg', cache: expect.stringContaining('no-cache') as unknown });

    ok(await owner().call('payments.product-reviews.moderate', { ids: [id('Lovely glaze')], status: 'hidden' }), 'hiding the four-star review');
    const after = await shopfront.get(`/products/${teapot.id}`);
    expect({ card: /Rated [0-9.]+ out of 5 from \d+ reviews?/.exec((await shopfront.get('/')).body)?.[0], rating: productDataOf(after.body).aggregateRating?.['reviewCount'], words: after.body.includes('Lovely glaze'), picture: (await pictures()).published }).toEqual({
      card: 'Rated 5.0 out of 5 from 1 review',
      rating: 1,
      words: false,
      picture: 404,
    });

    const anonymous = h.anonymous(BRAND, 'Acme').driver('rest');
    for (const [tool, input] of [
      ['payments.product-reviews.photo', { id: id('HIDDEN-WORDS') }],
      ['payments.product-reviews.photo', { id: id('PENDING-WORDS'), publishedOnly: true }],
      ['payments.product-reviews.list', {}],
      ['payments.product-reviews.get', { id: id('HIDDEN-WORDS') }],
      ['payments.product-reviews.published', { productId: teapot.id }],
    ] as const) {
      const out = await anonymous.call(tool, input);
      expect({ tool, ok: out.ok }, `${tool} is no visitor's`).toEqual({ tool, ok: false });
    }
    await settings(s, { on: false });
    const off = await shopfront.get(`/products/${teapot.id}`);
    expect({ rating: productDataOf(off.body).aggregateRating ?? null, words: off.body.includes('Pours like a dream'), card: /Rated [0-9.]+ out of 5/.test((await shopfront.get('/')).body) }).toEqual({ rating: null, words: false, card: false });
    await settings(s, { on: true });
  });
});

describe("the page form's answer says nothing of the email", () => {
  it("a new email, a known Contact's and a repeat get the same answer, with no picture, a broken one and a good one; a broken picture makes no Contact and no review", async () => {
    await settings(s, { on: true, publish: 'manual', openReviews: true });
    const board = await product(s, 'Oak chopping board');
    await staffContact('Nadia', 'Karim', mail('nadia'));
    ok(await send(s, { productId: board.id, rating: 3, name: 'Rae Repeat', email: mail('repeat') }), 'the repeat email sends once first');
    const brandHost = h.world.brand(BRAND).host;
    const subAccountId = h.world.subAccount('Acme').id;

    const raw = async (input: Record<string, unknown>) => {
      const response = await h.visitor({ brand: BRAND, subAccount: 'Acme', address: newAddress() }).fetch(`https://${brandHost}/payments/product-reviews/submit`, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json', 'operation-id': randomUUID(), 'sub-account-id': subAccountId },
        body: JSON.stringify(input),
      });
      const text = await response.text();
      const masked = text
        .replace(/"editSecret":"[A-Za-z0-9_-]{32}"/g, '"editSecret":"<secret>"')
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>')
        .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '<time>');
      const headers = [...response.headers.keys()].filter((name) => name !== 'date').sort();
      return { status: response.status, headers, contentType: response.headers.get('content-type'), cache: response.headers.get('cache-control'), length: text.length, body: masked };
    };
    const pictures: Record<string, () => Record<string, unknown>> = {
      none: () => ({}),
      broken: () => ({ photo: { contentBase64: BROKEN_PNG() } }),
      good: () => ({ photo: { contentBase64: SMALL_PNG() } }),
    };
    let n = 0;
    for (const [kind, picture] of Object.entries(pictures)) {
      const fresh = mail(`new-${kind}-${++n}`);
      const answers = {
        new: await raw({ productId: board.id, rating: 4, title: 'Solid', body: 'Heavy and flat.', name: 'Sam Smith', email: fresh, ...picture() }),
        known: await raw({ productId: board.id, rating: 4, title: 'Solid', body: 'Heavy and flat.', name: 'Sam Smith', email: mail('nadia'), ...picture() }),
        repeat: await raw({ productId: board.id, rating: 4, title: 'Solid', body: 'Heavy and flat.', name: 'Sam Smith', email: mail('repeat'), ...picture() }),
      };
      expect(answers.known, `${kind} picture: a known Contact's answer is a new email's`).toEqual(answers.new);
      expect(answers.repeat, `${kind} picture: a repeat's answer is a new email's`).toEqual(answers.new);
      if (kind === 'broken') {
        const refused = JSON.parse(answers.new.body) as { error?: { fields?: { path: string }[] } };
        expect({ status: answers.new.status, body: refused.error?.fields?.[0]?.path }, 'a broken picture is refused').toEqual({ status: 400, body: 'photo.contentBase64' });
        expect(await contactsWith(s, fresh), 'a broken picture made no Contact').toEqual([]);
      } else {
        expect((JSON.parse(answers.new.body) as { data?: unknown }).data, `${kind} picture: answered as a first send`).toEqual({ status: 'pending', verified: false, editSecret: '<secret>' });
        expect(answers.new.body, 'with the operation named').toContain('"operation"');
      }
    }
    const rows = await rowsOf(s, board.id);
    expect(
      rows.map((r) => ({ photo: r.has_photo, via: r.via })),
      'the repeat send first, then three for no picture and three for a good one: none for a broken picture, each a row of its own',
    ).toEqual([{ photo: false, via: 'product-page' }, ...Array.from({ length: 3 }, () => ({ photo: false, via: 'product-page' })), ...Array.from({ length: 3 }, () => ({ photo: true, via: 'product-page' }))]);
  });
});

describe("a review's picture", () => {
  it('past 40 million pixels is refused before anything is made; at 40 million it is read down to 1600 pixels a side', async () => {
    await settings(s, { on: true, publish: 'manual', openReviews: true });
    const rack = await product(s, 'Drying rack');
    const big = png(8000, 5001);
    expect(big.length, 'a few KB of file').toBeLessThan(200_000);
    const refused = await send(s, { productId: rack.id, rating: 4, name: 'Big Picture', email: mail('big'), photo: { contentBase64: big.toString('base64') } });
    expect(errorOf(refused), '40,008,000 pixels').toEqual({ code: 'invalid_input', message: expect.stringContaining('40 million pixels') as unknown, fields: ['photo.contentBase64'] });
    expect({ contacts: await contactsWith(s, mail('big')), rows: (await rowsOf(s, rack.id)).length }, 'refused before any Contact or review').toEqual({ contacts: [], rows: 0 });

    const edge = await sent(s, { productId: rack.id, rating: 4, name: 'Edge Picture', email: mail('edge'), photo: { contentBase64: png(8000, 5000).toString('base64') } }, 'exactly 40 million pixels');
    expect(edge.status).toBe('pending');
    const review = (await reviewsOf(s, rack.id))[0];
    const stored = ok<{ contentType: string; width: number; height: number }>(await owner().call('payments.product-reviews.photo', { id: review?.id }), 'the picture kept');
    expect({ type: stored.contentType, width: stored.width, height: stored.height }).toEqual({ type: 'image/jpeg', width: 1600, height: 1000 });
  });

  it('an animated WebP keeps only its first frame: the JPEG kept is the one its first frame sent as a still makes', async () => {
    await settings(s, { on: true, publish: 'manual', openReviews: true });
    const cloth = await product(s, 'Linen tea towel');
    await sent(s, { productId: cloth.id, rating: 5, title: 'animated', name: 'Ana Animated', email: mail('animated'), photo: { contentBase64: ANIMATED_WEBP } }, 'an animated WebP of three frames');
    await sent(s, { productId: cloth.id, rating: 5, title: 'still', name: 'Stella Still', email: mail('still'), photo: { contentBase64: FIRST_FRAME_WEBP } }, 'its first frame as a still');
    const kept = async (title: string) => {
      const r = (await reviewsOf(s, cloth.id)).find((x) => x.title === title);
      return ok<{ contentBase64: string; width: number; height: number }>(await owner().call('payments.product-reviews.photo', { id: r?.id }), `the ${title} picture`);
    };
    const animated = await kept('animated');
    const still = await kept('still');
    expect({ width: animated.width, height: animated.height }, 'one frame of 24 by 16, never the three stacked (24 by 48)').toEqual({ width: 24, height: 16 });
    expect(animated.contentBase64 === still.contentBase64, 'the same JPEG as its first frame alone').toBe(true);
  });

  it('a picture of 8 MB is read; one past 8 MB is refused before anything is made', async () => {
    await settings(s, { on: true, publish: 'manual', openReviews: true });
    const apron = await product(s, 'Canvas apron');
    const under = png(1670, 1670, 'noise-rgb');
    const over = png(1675, 1675, 'noise-rgb');
    expect({ under: under.length < 8 * 1024 * 1024, over: over.length > 8 * 1024 * 1024 + 16 }, 'the files are either side of 8 MB').toEqual({ under: true, over: true });
    const read = await sent(s, { productId: apron.id, rating: 4, name: 'Under Eight', email: mail('under'), photo: { contentBase64: under.toString('base64') } }, `a picture of ${under.length} bytes`);
    expect(read.status).toBe('pending');
    const refused = await send(s, { productId: apron.id, rating: 4, name: 'Over Eight', email: mail('over'), photo: { contentBase64: over.toString('base64') } });
    expect(
      refused.ok ? 'ok' : { code: refused.error.code, fields: (refused.error.fields ?? []).map((f) => `${f.path}: ${f.message}`) },
      `a picture of ${over.length} bytes`,
    ).toEqual({ code: 'invalid_input', fields: ['photo.contentBase64: A picture may be at most 8 MB.'] });
    expect({ contacts: await contactsWith(s, mail('over')), rows: (await rowsOf(s, apron.id)).map((r) => r.author) }, 'refused before any Contact or review').toEqual({ contacts: [], rows: ['Under Eight'] });
    const stored = ok<{ width: number; height: number }>(await owner().call('payments.product-reviews.photo', { id: (await reviewsOf(s, apron.id))[0]?.id }), 'the picture kept');
    expect({ width: stored.width, height: stored.height }).toEqual({ width: 1600, height: 1600 });
  });
});

describe('Product review submitted (product-review.submitted)', () => {
  const key = (prefix: string) => `${prefix}-${randomUUID().slice(0, 8)}`;
  async function listening(options: Record<string, unknown>): Promise<string> {
    const step = { id: key('tag'), kind: 'tags', action: 'add', tags: [`reviewed ${TAG}`], next: null };
    const from = { format: 1, triggers: [{ id: key('t'), kind: 'product-review.submitted', options, filter: null, start: step.id }], steps: [step], settings: { reentry: true } };
    const made = ok<{ id: string }>(await owner().call('workflows.create', { name: `Review ${key('w')}`, type: 'marketing', from }), 'making a workflow');
    ok(await owner().call('workflows.publish', { id: made.id }), `publishing a workflow on ${JSON.stringify(options)}`);
    return made.id;
  }
  async function runs(workflowId: string, contactId: string, names: Map<string, string>): Promise<string[]> {
    const list = ok<{ enrollments: { id: string; test: boolean }[] }>(await owner().call('workflows.enrollments.list', { workflowId, recordId: contactId, limit: 100 }), 'listing the runs');
    const out: string[] = [];
    for (const e of list.enrollments.filter((x) => !x.test).reverse()) {
      const run = ok<{ log: { stepId: string | null; outcome: string; input: unknown }[] }>(await owner().call('workflows.enrollments.get', { id: e.id }), 'reading a run');
      const input = (run.log.find((l) => l.stepId === null && l.outcome === 'started')?.input ?? {}) as Record<string, unknown>;
      out.push(`${String(input['rating'])}* ${names.get(String(input['productId'])) ?? '?'}${input['verified'] === true ? ' verified' : ''}`);
    }
    return out;
  }

  it('starts on a Contact\'s first review of a product with its rating and product, by its filters: a rating or product outside them starts nothing, a repeat or a change starts nothing, an order-link first send always starts', async () => {
    await settings(s, { on: true, publish: 'manual', openReviews: true });
    const knife = await product(s, 'Chef knife');
    const block = await product(s, 'Knife block');
    const names = new Map([
      [knife.id, 'knife'],
      [block.id, 'block'],
    ]);
    const any = await listening({});
    const knifeHigh = await listening({ minRating: 4, productId: knife.id });
    const low = await listening({ maxRating: 2 });
    const verifiedOnly = await listening({ verifiedOnly: true });

    const five = await sent(s, { productId: knife.id, rating: 5, title: 'Sharp', name: 'Fay Five', email: mail('fay') }, 'five stars on the knife');
    await sent(s, { productId: knife.id, rating: 2, title: 'Dull', name: 'Tom Two', email: mail('tom') }, 'two stars on the knife');
    await sent(s, { productId: block.id, rating: 5, title: 'Holds all', name: 'Bea Block', email: mail('bea') }, 'five stars on the block');
    await sent(s, { productId: knife.id, rating: 1, title: 'Changed my mind', name: 'Fay Five', email: mail('fay') }, "Fay's second page review of the knife");
    await sent(s, { productId: knife.id, edit: five.editSecret, rating: 4, title: 'Sharp, mostly', name: 'Fay Five' }, "Fay's first review changed");
    const vic = await buy(s, [knife], { email: mail('vic'), firstName: 'Vic', lastName: 'Verified' });
    await sent(s, { link: vic.link, productId: knife.id, rating: 4, title: 'Bought it', name: 'Vic Verified' }, "Vic's review through his link");
    await sent(s, { link: vic.link, productId: knife.id, rating: 1, title: 'Bought it, regret it', name: 'Vic Verified' }, "Vic's review changed");
    const uma = await buy(s, [knife], { email: mail('uma'), firstName: 'Uma', lastName: 'Buyer' });
    await sent(s, { productId: knife.id, rating: 5, title: 'Not Uma', name: 'Uma Buyer', email: mail('uma') }, "a page send with Uma's email");
    await calm();
    await sent(s, { link: uma.link, productId: knife.id, rating: 5, title: 'Really Uma', name: 'Uma Buyer' }, "Uma's own review");
    await calm();

    const contact = async (email: string) => (await contactsWith(s, email))[0] ?? '';
    const people = { fay: await contact(mail('fay')), tom: await contact(mail('tom')), bea: await contact(mail('bea')), vic: vic.contactId, uma: uma.contactId };
    const table: Record<string, Record<string, string[]>> = {};
    for (const [name, id] of Object.entries(people)) {
      table[name] = { any: await runs(any, id, names), knifeHigh: await runs(knifeHigh, id, names), low: await runs(low, id, names), verifiedOnly: await runs(verifiedOnly, id, names) };
    }
    const raised: Record<string, number> = {};
    for (const [name, id] of Object.entries(people)) {
      const { rows } = await h.pools.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM outbox_events WHERE kind = 'business' AND event_type = 'payments.product-review.submitted' AND data->>'contactId' = $1", [id]);
      raised[name] = rows[0]?.n ?? -1;
    }
    expect(raised, "Fay's second page review and her change, and Vic's change, raise nothing; Uma's page send and her own first send each raise one").toEqual({ fay: 1, tom: 1, bea: 1, vic: 1, uma: 2 });
    expect(table).toEqual({
      fay: { any: ['5* knife'], knifeHigh: ['5* knife'], low: [], verifiedOnly: [] },
      tom: { any: ['2* knife'], knifeHigh: [], low: ['2* knife'], verifiedOnly: [] },
      bea: { any: ['5* block'], knifeHigh: [], low: [], verifiedOnly: [] },
      vic: { any: ['4* knife verified'], knifeHigh: ['4* knife verified'], low: [], verifiedOnly: ['4* knife verified'] },
      uma: { any: ['5* knife', '5* knife verified'], knifeHigh: ['5* knife', '5* knife verified'], low: [], verifiedOnly: ['5* knife verified'] },
    });
  });

  it('a rating filter outside 1 to 5, not whole, or a lowest above the highest stops the publish; 1 to 5 publishes', async () => {
    const publishes = async (options: Record<string, unknown>) => {
      const step = { id: key('tag'), kind: 'tags', action: 'add', tags: ['never'], next: null };
      const from = { format: 1, triggers: [{ id: key('t'), kind: 'product-review.submitted', options, filter: null, start: step.id }], steps: [step], settings: { reentry: true } };
      const made = await owner().call('workflows.create', { name: `Review filter ${key('w')}`, type: 'marketing', from });
      return (made.ok ? await owner().call('workflows.publish', { id: (made.data as { id: string }).id }) : made).ok;
    };
    expect(await publishes({ minRating: 1, maxRating: 5 }), 'the whole range publishes').toBe(true);
    for (const options of [{ minRating: 0 }, { maxRating: 6 }, { minRating: 3.5 }, { minRating: 4, maxRating: 2 }]) {
      expect({ options, published: await publishes(options) }, `${JSON.stringify(options)} never publishes`).toEqual({ options, published: false });
    }
  });
});

describe('Contacts merged and erased', () => {
  it("a merge keeps one order-link review per product (the kept Contact's), moves page reviews, opens the merged Contact's order link as the kept one's, and its undo puts both back", async () => {
    await settings(s, { on: true, publish: 'all', openReviews: true });
    const pot = await product(s, 'Dutch oven');
    const shopfront = await store(s, [pot]);
    const kay = await buy(s, [pot], { email: mail('kay'), firstName: 'Kay', lastName: 'Adams' });
    const dee = await buy(s, [pot], { email: mail('dee'), firstName: 'Dee', lastName: 'Adams' });
    await sent(s, { link: kay.link, productId: pot.id, rating: 5, title: 'Kept words', name: 'Kay Adams' }, "Kay's review");
    await sent(s, { link: dee.link, productId: pot.id, rating: 3, title: 'Merged words', name: 'Dee Adams' }, "Dee's review");
    await sent(s, { productId: pot.id, rating: 4, title: 'Page words', name: 'Dee A.', email: mail('dee') }, "Dee's page review");
    const card = async () => /Rated [0-9.]+ out of 5 from \d+ reviews?/.exec((await shopfront.get('/')).body)?.[0];
    expect(await card()).toBe('Rated 4.0 out of 5 from 3 reviews');

    const merge = async () => {
      await calm();
      const preview = ok<{ id: string }>(await owner().call('contacts.merge.preview', { keepId: kay.contactId, mergeId: dee.contactId }), 'previewing the merge');
      return ok<Record<string, unknown>>(await owner().call('contacts.merge.apply', { previewId: preview.id }), 'merging Dee into Kay');
    };
    const live = async () =>
      (await rowsOf(s, pot.id)).filter((r) => r.deleted_at === null).map((r) => `${r.title} ${r.via} ${r.contact_id === kay.contactId ? 'kay' : r.contact_id === dee.contactId ? 'dee' : '?'}`).sort();
    await merge();
    expect(await live(), "Kay keeps her order-link review; Dee's goes; Dee's page review is Kay's now").toEqual(['Kept words order-link kay', 'Page words product-page kay']);
    expect(await card(), 'the store counts what stands').toBe('Rated 4.5 out of 5 from 2 reviews');
    expect((await shopfront.get(`/products/${pot.id}`)).body.includes('Merged words')).toBe(false);

    const undone = await owner().call('activity-log.undo', { entryId: await entryOf(h, 'contacts.merge.apply', dee.contactId) });
    expect(errorOf(undone)).toMatchObject({ ok: expect.any(String) as unknown });
    expect(await live(), 'undone: each has their own again').toEqual(['Kept words order-link kay', 'Merged words order-link dee', 'Page words product-page dee']);
    expect(await card()).toBe('Rated 4.0 out of 5 from 3 reviews');

    await merge();
    const opened = ok<{ products: { id: string; review: { title: string } | null }[] }>(await form(s).call('payments.product-reviews.open', { link: dee.link }), "Dee's link after the merge");
    expect(opened.products.map((p) => p.review?.title), "Dee's order link opens as Kay's").toEqual(['Kept words']);
    await sent(s, { link: dee.link, productId: pot.id, rating: 2, title: "Through Dee's link", name: 'Kay Adams' }, "a send through Dee's old link");
    const links = (await rowsOf(s, pot.id)).filter((r) => r.deleted_at === null && r.via === 'order-link');
    expect(links.map((r) => ({ title: r.title, kay: r.contact_id === kay.contactId, order: r.order_id === dee.id })), "it changes Kay's one review, never a second").toEqual([{ title: "Through Dee's link", kay: true, order: true }]);
  });

  it("an erasure blanks the Contact's reviews and pictures, takes them off the store and closes their order link", async () => {
    await settings(s, { on: true, publish: 'all', openReviews: true });
    const jug = await product(s, 'Milk jug');
    const shopfront = await store(s, [jug]);
    const eve = await buy(s, [jug], { email: mail('eve'), firstName: 'Eve', lastName: 'Erased' });
    await sent(s, { link: eve.link, productId: jug.id, rating: 5, title: 'Eve words', body: 'Eve body', name: 'Eve Erased', photo: { contentBase64: SMALL_PNG() } }, "Eve's review with a picture");
    await sent(s, { productId: jug.id, rating: 4, title: 'Eve page words', name: 'Eve E.', email: mail('eve') }, "Eve's page review");
    await sent(s, { productId: jug.id, rating: 3, title: 'Other words', name: 'Olu Other', email: mail('olu') }, "someone else's review");
    const reviews = await reviewsOf(s, jug.id);
    const eveReview = reviews.find((r) => r.title === 'Eve words');
    ok(await owner().call('payments.product-reviews.moderate', { ids: [eveReview?.id], status: 'published' }), 'publishing her picture review');
    expect((await shopfront.get(`/products/${jug.id}/review-photos/${eveReview?.id}`)).status).toBe(200);

    ok(await owner().call('contacts.erase', { id: eve.contactId }), 'erasing Eve');
    await calm();
    const rows = (await rowsOf(s, jug.id)).filter((r) => r.contact_id === eve.contactId);
    expect(rows.map((r) => ({ title: r.title, body: r.body, author: r.author, photo: r.has_photo, status: r.status, gone: r.deleted_at !== null })), 'her reviews keep no words, name or picture').toEqual([
      { title: '', body: '', author: '', photo: false, status: 'hidden', gone: true },
      { title: '', body: '', author: '', photo: false, status: 'hidden', gone: true },
    ]);
    const { rows: photos } = await h.pools.admin.query<{ content: Buffer | null }>('SELECT content FROM payments.product_review_photos WHERE review_id = $1', [eveReview?.id]);
    expect(photos.map((p) => p.content), 'her picture is cleared').toEqual([null]);
    const page = await shopfront.get(`/products/${jug.id}`);
    expect({ words: ['Eve words', 'Eve page words', 'Eve Erased'].filter((w) => page.body.includes(w)), rating: productDataOf(page.body).aggregateRating?.['reviewCount'], picture: (await shopfront.get(`/products/${jug.id}/review-photos/${eveReview?.id}`)).status }).toEqual({
      words: [],
      rating: 1,
      picture: 404,
    });
    const opened = await form(s).call('payments.product-reviews.open', { link: eve.link });
    expect(errorOf(opened).code, 'her order link no longer opens').toBe('not_found');
  });

  it("regression: erasing the kept Contact after a merge blanks the merged Contact's removed order-link review like the kept Contact's own", async () => {
    await settings(s, { on: true, publish: 'all', openReviews: true });
    const pan = await product(s, 'Saucepan');
    const kim = await buy(s, [pan], { email: mail('kim'), firstName: 'Kim', lastName: 'Lee' });
    const kit = await buy(s, [pan], { email: mail('kit'), firstName: 'Dee', lastName: 'Adams' });
    await sent(s, { link: kim.link, productId: pan.id, rating: 5, title: 'Kept saucepan words', name: 'Kim Lee' }, "Kim's review");
    await sent(s, { link: kit.link, productId: pan.id, rating: 3, title: 'Merged words', name: 'Dee Adams' }, "the merged Contact's review");
    await calm();
    const preview = ok<{ id: string }>(await owner().call('contacts.merge.preview', { keepId: kim.contactId, mergeId: kit.contactId }), 'previewing the merge');
    ok(await owner().call('contacts.merge.apply', { previewId: preview.id }), 'merging');
    ok(await owner().call('contacts.erase', { id: kim.contactId }), 'erasing the kept Contact');
    await calm();
    const left = (await rowsOf(s, pan.id)).map((r) => ({ title: r.title, author: r.author }));
    expect(left).toEqual([
      { title: '', author: '' },
      { title: '', author: '' },
    ]);
  });

  it('after a chain of merges (Ann into Ben, then Ben into Cat), erasing Cat blanks every review of the three with its picture and closes every order link', async () => {
    await settings(s, { on: true, publish: 'all', openReviews: true });
    const bowl = await product(s, 'Mixing bowl');
    const shopfront = await store(s, [bowl]);
    const ann = await buy(s, [bowl], { email: mail('ann.chain'), firstName: 'Ann', lastName: 'Able' });
    const ben = await buy(s, [bowl], { email: mail('ben.chain'), firstName: 'Ben', lastName: 'Baker' });
    const cat = await buy(s, [bowl], { email: mail('cat.chain'), firstName: 'Cat', lastName: 'Cole' });
    for (const [who, order] of [['Ann', ann], ['Ben', ben], ['Cat', cat]] as const) {
      await sent(s, { link: order.link, productId: bowl.id, rating: 4, title: `${who} link words`, body: `${who} link body`, name: `${who} Chainer`, photo: { contentBase64: SMALL_PNG() } }, `${who}'s review with a picture`);
    }
    await sent(s, { productId: bowl.id, rating: 3, title: 'Ann page words', body: 'Ann page body', name: 'Ann Pager', email: mail('ann.chain'), photo: { contentBase64: SMALL_PNG() } }, "Ann's page review with a picture");
    const ids = (await rowsOf(s, bowl.id)).map((r) => r.id);
    expect(ids.length).toBe(4);
    ok(await owner().call('payments.product-reviews.moderate', { ids, status: 'published' }), 'publishing the four');
    const pictures = async () => Promise.all(ids.map(async (id) => (await shopfront.get(`/products/${bowl.id}/review-photos/${id}`)).status));
    expect(await pictures(), 'each picture shows').toEqual([200, 200, 200, 200]);
    const photos = async () =>
      (await h.pools.admin.query<{ id: string; kept: boolean }>('SELECT review_id::text AS id, content IS NOT NULL AS kept FROM payments.product_review_photos WHERE review_id = ANY ($1::uuid[]) ORDER BY array_position($1::uuid[], review_id)', [ids])).rows;
    expect(await photos()).toEqual(ids.map((id) => ({ id, kept: true })));

    await mergeInto(ben.contactId, ann.contactId, 'merging Ann into Ben');
    await mergeInto(cat.contactId, ben.contactId, 'merging Ben into Cat');
    const merged = (await rowsOf(s, bowl.id)).map((r) => ({ title: r.title, cat: r.contact_id === cat.contactId, live: r.deleted_at === null }));
    expect(merged, "every review is Cat's now; Cat's order-link review stands, Ann's and Ben's are off the store").toEqual([
      { title: 'Ann link words', cat: true, live: false },
      { title: 'Ben link words', cat: true, live: false },
      { title: 'Cat link words', cat: true, live: true },
      { title: 'Ann page words', cat: true, live: true },
    ]);

    ok(await owner().call('contacts.erase', { id: cat.contactId }), 'erasing Cat');
    await calm();
    const erased = await rowsOf(s, bowl.id);
    expect(erased.map((r) => r.id)).toEqual(ids);
    expect(
      erased.map((r) => ({ title: r.title, body: r.body, author: r.author, photo: r.has_photo, status: r.status, gone: r.deleted_at !== null })),
      'every review of Ann, Ben and Cat keeps no words, name or picture',
    ).toEqual(ids.map(() => ({ title: '', body: '', author: '', photo: false, status: 'hidden', gone: true })));
    expect(await photos(), 'every picture is cleared').toEqual(ids.map((id) => ({ id, kept: false })));
    expect(await pictures(), 'no picture shows').toEqual([404, 404, 404, 404]);
    const page = (await shopfront.get(`/products/${bowl.id}`)).body;
    expect(['Ann link', 'Ben link', 'Cat link', 'Ann page', 'Chainer', 'Pager'].filter((w) => page.includes(w)), 'the page shows none of it').toEqual([]);
    const opened = await Promise.all([ann, ben, cat].map(async (o) => errorOf(await form(s).call('payments.product-reviews.open', { link: o.link })).code));
    expect(opened, "Ann's, Ben's and Cat's order links no longer open").toEqual(['not_found', 'not_found', 'not_found']);
  });

  it('the erasure blanks a removed review holding only a staff answer, only a draft or only an edit secret', async () => {
    await settings(s, { on: true, publish: 'all', openReviews: true });
    const cup = await product(s, 'Tea cup');
    const saucer = await product(s, 'Saucer');
    const kai = await buy(s, [cup, saucer], { email: mail('kai.quiet'), firstName: 'Kai', lastName: 'Kept' });
    const quiet = await buy(s, [cup, saucer], { email: mail('quiet') });
    for (const p of [cup, saucer]) {
      await sent(s, { link: kai.link, productId: p.id, rating: 5, title: 'Kai words', name: 'Kai Kept' }, "Kai's review");
      await sent(s, { link: quiet.link, productId: p.id, rating: 2 }, 'a rating only, no name typed');
    }
    const quietOn = async (p: { id: string }) => (await rowsOf(s, p.id)).find((r) => r.contact_id === quiet.contactId)?.id ?? '';
    const answered = await quietOn(cup);
    const drafted = await quietOn(saucer);
    ok(await owner().call('payments.product-reviews.reply', { id: answered, body: 'Sorry the cup let you down; please call us.' }), 'staff answer the cup review');
    ok(await owner().call('payments.product-reviews.reply.suggest', { id: drafted }), 'Reviews AI drafts an answer to the saucer review');
    await mergeInto(kai.contactId, quiet.contactId, 'merging the quiet buyer into Kai');

    const page = await sent(s, { productId: cup.id, rating: 4, title: 'Secret words', name: 'Kai K.', email: mail('kai.quiet') }, "Kai's page review");
    expect(page.editSecret).toEqual(expect.any(String));
    const secretOnly = (await rowsOf(s, cup.id)).find((r) => r.title === 'Secret words')?.id ?? '';
    await h.pools.admin.query("UPDATE payments.product_reviews SET title = '', body = '', author = '', deleted_at = now() WHERE id = $1", [secretOnly]);

    const before = await heldOf([answered, drafted, secretOnly]);
    expect(
      before.map((r) => ({ words: r.words, photo: r.photo, gone: r.gone, reply: r.reply !== null, replyBy: r.replyBy !== null, draft: r.draft !== null, secret: r.secret !== null })),
      'each is removed, with no words, name or picture, holding only its answer, its draft or its secret',
    ).toEqual([
      { words: '', photo: false, gone: true, reply: true, replyBy: true, draft: false, secret: false },
      { words: '', photo: false, gone: true, reply: false, replyBy: false, draft: true, secret: false },
      { words: '', photo: false, gone: true, reply: false, replyBy: false, draft: false, secret: true },
    ]);
    const kaiRows = (await rowsOf(s, cup.id)).concat(await rowsOf(s, saucer.id)).filter((r) => [answered, drafted, secretOnly].includes(r.id));
    expect(kaiRows.every((r) => r.contact_id === kai.contactId), "all three are Kai's").toBe(true);

    ok(await owner().call('contacts.erase', { id: kai.contactId }), 'erasing Kai');
    await calm();
    expect(await heldOf([answered, drafted, secretOnly]), 'the answer, the draft and the secret are gone').toEqual(
      [answered, drafted, secretOnly].map((id) => ({ id, words: '', photo: false, status: 'hidden', gone: true, reply: null, replyBy: null, draft: null, secret: null })),
    );
  });
});

describe("a verified review's author name", () => {
  it("regression: a buyer sending through their order's link with no name is shown under the checkout's name ('Maya P.'), never the one a stranger planted on their Contact", async () => {
    await settings(s, { on: true, publish: 'all', openReviews: true });
    const vase = await product(s, 'Glass vase');
    const email = mail('maya.reply');
    await sent(s, { productId: vase.id, rating: 1, title: 'Planted', name: 'Mallory Mischief', email }, 'a stranger types her email with a made-up name');
    const maya = await buy(s, [vase], { email, firstName: 'Maya', lastName: 'Patel' });
    const own = await sent(s, { link: maya.link, productId: vase.id, rating: 5, title: 'Beautiful vase' }, 'her own review, no name typed');
    expect(own.verified).toBe(true);
    const mine = (await reviewsOf(s, vase.id)).find((r) => r.via === 'order-link');
    expect(mine?.author ?? '', 'never the planted name').not.toMatch(/Mallory|Mischief/);
    expect(mine?.author ?? '', "the checkout's name, as a first name and last initial").toBe('Maya P.');
  });

  it("an order with no billing name shows its link's review as 'A customer' on the store, never the name a stranger planted on the Contact", async () => {
    await settings(s, { on: true, publish: 'all', openReviews: true });
    const lamp = await product(s, 'Desk lamp');
    const shopfront = await store(s, [lamp]);
    const email = mail('nameless');
    await sent(s, { productId: lamp.id, rating: 1, title: 'Planted lamp words', name: 'Mallory Mischief', email }, 'a stranger types her email with a made-up name');
    const buyer = await buy(s, [lamp], { email });
    const contact = await contactOf(s, buyer.contactId);
    expect({ first: contact.firstName, last: contact.lastName }, 'the planted name is on her Contact; the checkout gave none').toEqual({ first: 'Mallory', last: 'Mischief' });
    const own = await sent(s, { link: buyer.link, productId: lamp.id, rating: 5, title: 'Nameless lamp words' }, 'her own review, no name typed');
    expect(own.verified).toBe(true);
    const mine = (await reviewsOf(s, lamp.id)).find((r) => r.via === 'order-link');
    expect({ author: mine?.author, verified: mine?.verified, status: mine?.status }, 'staff see no name on it').toEqual({ author: '', verified: true, status: 'published' });

    const page = (await shopfront.get(`/products/${lamp.id}`)).body;
    const item = page.split('<li class="ps-review">').slice(1).find((li) => li.includes('<h3>Nameless lamp words</h3>')) ?? '';
    expect(/<p class="ps-review-meta">(.*?)<\/p>/.exec(item)?.[1] ?? '', "the page shows it as 'A customer', a verified purchase").toMatch(/^A customer · <span class="ps-verified">Verified purchase<\/span> · /);
    const data = productDataOf(page).review?.find((r) => r.name === 'Nameless lamp words');
    expect(data?.author?.name, "its schema.org author is 'A customer'").toBe('A customer');
  });
});
