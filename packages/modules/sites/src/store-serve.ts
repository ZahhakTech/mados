// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { StoreProduct, StoreReviews } from './tools/store.ts';

export const PRODUCT_PATH = /^\/products\/([0-9a-f-]{36})\/?$/;
export const REVIEW_PHOTO_PATH = /^\/products\/([0-9a-f-]{36})\/review-photos\/([0-9a-f-]{36})$/;

export type ReviewOrder = 'newest' | 'oldest' | 'highest' | 'lowest';
const ORDERS: readonly { order: ReviewOrder; words: string }[] = [
  { order: 'newest', words: 'Newest' },
  { order: 'highest', words: 'Highest rated' },
  { order: 'lowest', words: 'Lowest rated' },
  { order: 'oldest', words: 'Oldest' },
];

export function reviewQuery(params: URLSearchParams): { order: ReviewOrder; after: string | undefined } {
  const asked = params.get('reviews');
  const order = ORDERS.find((o) => o.order === asked)?.order ?? 'newest';
  const after = params.get('after');
  return { order, after: after !== null && /^[A-Za-z0-9_-]{1,500}$/.test(after) ? after : undefined };
}

const esc = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function priceText(price: StoreProduct['prices'][number]): string {
  let shown: string;
  try {
    shown = new Intl.NumberFormat('en', { style: 'currency', currency: price.amount.currency }).format(price.amount.amountMicros / 1e6);
  } catch {
    shown = `${(price.amount.amountMicros / 1e6).toFixed(2)} ${price.amount.currency}`;
  }
  const every = price.recurring === null ? '' : price.recurring.every === 1 ? ` / ${price.recurring.interval}` : ` every ${price.recurring.every} ${price.recurring.interval}s`;
  return `${shown}${every}`;
}

const oneplace = (average: number) => (Math.round(average * 10) / 10).toFixed(1);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function stars(rating: number, label: string): string {
  const full = Math.max(0, Math.min(5, Math.round(rating)));
  return `<span class="ps-stars" role="img" aria-label="${esc(label)}"><span aria-hidden="true">${'★'.repeat(full)}<span class="ps-stars-off">${'★'.repeat(5 - full)}</span></span></span>`;
}

function cardRating(product: StoreProduct): string {
  const r = product.reviews;
  if (!r || r.count === 0 || r.average === null) return '';
  return ` <span class="ps-rating">${stars(r.average, `Rated ${oneplace(r.average)} out of 5 from ${plural(r.count, 'review', 'reviews')}`)} <span aria-hidden="true">${oneplace(r.average)} (${r.count})</span></span>`;
}

function card(product: StoreProduct): string {
  const price = product.prices[0];
  return `<li class="ps-product"><a href="/products/${esc(product.id)}"><strong>${esc(product.name)}</strong></a>${price ? ` <span class="ps-price">${esc(priceText(price))}</span>` : ''}${cardRating(product)}${product.inStock ? '' : ' <em>Sold out</em>'}</li>`;
}

const REVIEW_CSS =
  '<style>.ps-stars{color:var(--colour-primary,#b45309);letter-spacing:1px;white-space:nowrap}.ps-stars-off{opacity:.25}.ps-rating{white-space:nowrap;font-size:.9em}' +
  '.ps-reviews{margin-top:48px;border-top:1px solid color-mix(in srgb,currentColor 15%,transparent);padding-top:32px}.ps-reviews h2{margin:0 0 12px}' +
  '.ps-reviews-summary{display:flex;flex-wrap:wrap;align-items:center;gap:8px 16px;margin-bottom:16px}.ps-reviews-summary strong{font-size:1.6em}' +
  '.ps-star-bars{list-style:none;padding:0;margin:0 0 16px;max-width:360px}.ps-star-bars li{display:grid;grid-template-columns:4.5em 1fr 2.5em;gap:8px;align-items:center;font-size:.9em}' +
  '.ps-bar{height:8px;border-radius:4px;background:color-mix(in srgb,currentColor 12%,transparent);overflow:hidden}.ps-bar span{display:block;height:100%;background:var(--colour-primary,#b45309)}' +
  '.ps-reviews-tools{display:flex;flex-wrap:wrap;gap:12px 24px;align-items:center;justify-content:space-between;margin:16px 0}.ps-reviews-order{display:flex;flex-wrap:wrap;gap:4px 16px}.ps-reviews-order a{white-space:nowrap}.ps-reviews a:not(.ps-button),.ps-reviews-link{color:inherit;text-underline-offset:3px}.ps-reviews-order a[aria-current]{font-weight:600;text-decoration:none}' +
  '.ps-review-list{list-style:none;padding:0;margin:0}.ps-review{padding:20px 0;border-bottom:1px solid color-mix(in srgb,currentColor 12%,transparent)}.ps-review h3{margin:6px 0 4px;font-size:1.05em}' +
  '.ps-review-meta{margin:0 0 8px;opacity:.7;font-size:.9em}.ps-verified{font-weight:600;opacity:1}.ps-review p{margin:0 0 8px;overflow-wrap:anywhere}.ps-review img{display:block;max-width:min(100%,320px);height:auto;border-radius:8px;margin:8px 0}' +
  '.ps-review-reply{margin:12px 0 0;padding:12px 16px;border-inline-start:3px solid var(--colour-primary,#b45309);background:color-mix(in srgb,currentColor 5%,transparent);border-radius:4px}.ps-review-reply p{margin:4px 0 0}' +
  '</style>';

export function productGrid(products: readonly StoreProduct[], limit = 100): string {
  const rated = products.some((p) => p.reviews && p.reviews.count > 0);
  return `${rated ? REVIEW_CSS : ''}<ul class="ps-products">${products.slice(0, limit).map(card).join('')}</ul>`;
}

const day = (at: string) => {
  try {
    return new Intl.DateTimeFormat('en', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(at));
  } catch {
    return at.slice(0, 10);
  }
};
const paragraphs = (text: string) =>
  text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p !== '')
    .map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`)
    .join('');

function reviewSection(product: StoreProduct, reviews: StoreReviews | null, asked: { order: ReviewOrder; after: string | undefined }): string {
  const summary = reviews?.summary ?? (product.reviews ? { count: product.reviews.count, average: product.reviews.average, stars: {} } : null);
  if (!summary || (reviews !== null && !reviews.on)) return '';
  const write = reviews?.writeUrl ? `<a class="ps-button" href="${esc(reviews.writeUrl)}" rel="nofollow">Write a review</a>` : '';
  const head = `<h2 id="ps-reviews-title">Reviews</h2>`;
  if (summary.count === 0 || summary.average === null) {
    return `<section id="reviews" class="ps-reviews" aria-labelledby="ps-reviews-title">${head}<p>No reviews yet.</p>${write}</section>`;
  }
  const bars = [5, 4, 3, 2, 1]
    .map((n) => {
      const count = Number(summary.stars[String(n)] ?? 0);
      const width = summary.count === 0 ? 0 : Math.round((count / summary.count) * 100);
      return `<li><span>${plural(n, 'star', 'stars')}</span><span class="ps-bar" role="img" aria-label="${esc(`${plural(count, 'review', 'reviews')} with ${plural(n, 'star', 'stars')}`)}"><span style="width:${width}%"></span></span><span>${count}</span></li>`;
    })
    .join('');
  const order = ORDERS.map((o) =>
    o.order === asked.order ? `<a aria-current="true">${o.words}</a>` : `<a href="?reviews=${o.order}#reviews" rel="nofollow">${o.words}</a>`,
  ).join('');
  const items = (reviews?.reviews ?? [])
    .map((r) => {
      const meta = [esc(r.author === '' ? 'A customer' : r.author), r.verified ? '<span class="ps-verified">Verified purchase</span>' : '', esc(day(r.submittedAt))].filter(Boolean).join(' · ');
      const photo = r.photo ? `<img src="/products/${esc(product.id)}/review-photos/${esc(r.id)}" alt="${esc(`Picture from ${r.author === '' ? 'a customer' : r.author}`)}" loading="lazy">` : '';
      const reply = r.reply ? `<div class="ps-review-reply"><strong>Reply from the store</strong>${paragraphs(r.reply.body)}</div>` : '';
      return `<li class="ps-review">${stars(r.rating, `${r.rating} out of 5 stars`)}${r.title ? `<h3>${esc(r.title)}</h3>` : ''}<p class="ps-review-meta">${meta}</p>${paragraphs(r.body)}${photo}${reply}</li>`;
    })
    .join('');
  const more = reviews?.cursor ? `<p><a href="?reviews=${asked.order}&amp;after=${esc(reviews.cursor)}#reviews" rel="nofollow">More reviews</a></p>` : '';
  return (
    `<section id="reviews" class="ps-reviews" aria-labelledby="ps-reviews-title">${head}` +
    `<div class="ps-reviews-summary">${stars(summary.average, `${oneplace(summary.average)} out of 5 stars`)}<span><strong>${oneplace(summary.average)}</strong> out of 5</span><span>${plural(summary.count, 'review', 'reviews')}</span></div>` +
    `<ol class="ps-star-bars">${bars}</ol>` +
    `<div class="ps-reviews-tools"><nav class="ps-reviews-order" aria-label="Sort reviews">${order}</nav>${write}</div>` +
    `<ul class="ps-review-list">${items}</ul>${more}</section>`
  );
}

export function fillProducts(html: string, products: readonly StoreProduct[], home: boolean): string {
  let placed = false;
  const filled = html.replace(/<!--ps-products:(\d+)-->/g, (_m, limit: string) => {
    placed = true;
    return productGrid(products, Number(limit));
  });
  if (placed || !home) return filled;
  return filled.includes('</main>') ? filled.replace('</main>', `${productGrid(products)}</main>`) : filled.replace('</body>', `${productGrid(products)}</body>`);
}

function productData(product: StoreProduct, url: string, reviews: StoreReviews | null): string {
  const offers = product.prices.map((p) => ({
    '@type': 'Offer',
    price: (p.amount.amountMicros / 1e6).toFixed(2),
    priceCurrency: p.amount.currency,
    availability: product.inStock ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
    url,
  }));
  const summary = reviews?.on ? reviews.summary : null;
  const rated = summary !== null && summary.count > 0 && summary.average !== null;
  const shown = rated && reviews ? reviews.reviews.slice(0, 5) : [];
  const data = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: product.name,
    ...(product.description ? { description: product.description } : {}),
    ...(offers.length > 0 ? { offers: offers.length === 1 ? offers[0] : offers } : {}),
    ...(rated ? { aggregateRating: { '@type': 'AggregateRating', ratingValue: summary.average, reviewCount: summary.count, bestRating: 5, worstRating: 1 } } : {}),
    ...(shown.length > 0
      ? {
          review: shown.map((r) => ({
            '@type': 'Review',
            reviewRating: { '@type': 'Rating', ratingValue: r.rating, bestRating: 5, worstRating: 1 },
            author: { '@type': 'Person', name: r.author === '' ? 'A customer' : r.author },
            datePublished: r.submittedAt.slice(0, 10),
            ...(r.title ? { name: r.title } : {}),
            ...(r.body ? { reviewBody: r.body } : {}),
          })),
        }
      : {}),
  };
  return `<script type="application/ld+json">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`;
}

export function productPage(product: StoreProduct, homeHtml: string | null, url = '', reviews: StoreReviews | null = null, asked: { order: ReviewOrder; after: string | undefined } = { order: 'newest', after: undefined }): string {
  const head = homeHtml === null ? null : /<head>([\s\S]*?)<\/head>/i.exec(homeHtml)?.[1] ?? null;
  const styles = head === null ? '' : [...head.matchAll(/<style[^>]*>[\s\S]*?<\/style>/gi)].map((m) => m[0]).join('');
  const prices = product.prices.map((p) => `<li><span class="ps-price">${esc(priceText(p))}</span> <button type="button" class="ps-button" data-price-id="${esc(p.id)}"${product.inStock ? '' : ' disabled'}>${product.inStock ? 'Add to cart' : 'Sold out'}</button></li>`).join('');
  const description = product.description ? `<meta name="description" content="${esc(product.description.slice(0, 300))}"><meta property="og:description" content="${esc(product.description.slice(0, 300))}">` : '';
  const meta = `<meta property="og:type" content="product"><meta property="og:title" content="${esc(product.name)}">${description}${productData(product, url, reviews)}`;
  const section = reviewSection(product, reviews, asked);
  const rating = cardRating(product);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(product.name)}</title>${meta}${styles}${section || rating ? REVIEW_CSS : ''}</head><body><main class="ps-section"><div class="ps-container"><p><a href="/">Back to the store</a></p><h1>${esc(product.name)}</h1>${rating ? `<p>${rating.trim()} <a class="ps-reviews-link" href="#reviews">Read the reviews</a></p>` : ''}${product.description ? `<p>${esc(product.description)}</p>` : ''}<ul class="ps-prices">${prices}</ul>${section}</div></main></body></html>`;
}
