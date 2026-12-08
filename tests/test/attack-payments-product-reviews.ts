// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { crc32, deflateSync } from 'node:zlib';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { BRAND, CARD, OWNER, ok, payAccount, rest } from './attack-payments.ts';

export { BRAND, OWNER, ok };

export const ANIMATED_WEBP =
  'UklGRroAAABXRUJQVlA4WAoAAAACAAAAFwAADwAAQU5JTQYAAAD/////AABBTk1GKgAAAAAAAAAAABcAAA8AAGQAAAJWUDhMEQAAAC8XwAMAB1CPItej/4GI6H8AAEFOTUYqAAAAAAAAAAAAFwAADwAAZAAAAFZQOEwRAAAALxfAAwAHUOR61KP/gYjofwAAQU5NRioAAAAAAAAAAAAXAAAPAABkAAAAVlA4TBEAAAAvF8ADAAdQj3oUuf+BiOh/AAA=';
export const FIRST_FRAME_WEBP = 'UklGRh4AAABXRUJQVlA4TBEAAAAvF8ADAAdQjyLXo/+BiOh/AAA=';

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([length, body, crc]);
}

export function png(width: number, height: number, kind: 'black-1bit' | 'noise-rgb' = 'black-1bit'): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  if (kind === 'black-1bit') ihdr.set([1, 0, 0, 0, 0], 8);
  else ihdr.set([8, 2, 0, 0, 0], 8);
  const rowBytes = kind === 'black-1bit' ? Math.ceil(width / 8) : width * 3;
  let raw: Buffer;
  if (kind === 'black-1bit') {
    raw = Buffer.alloc((rowBytes + 1) * height);
  } else {
    raw = randomBytes((rowBytes + 1) * height);
    for (let y = 0; y < height; y++) raw[y * (rowBytes + 1)] = 0;
  }
  const idat = deflateSync(raw, { level: kind === 'black-1bit' ? 9 : 0 });
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

export const SMALL_PNG = (): string => png(64, 48, 'noise-rgb').toString('base64');
export const BROKEN_PNG = (): string => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('not a picture at all, only words')]).toString('base64');

export interface Shop {
  h: Harness;
  owner: () => Driver;
}

export function shop(h: Harness): Shop {
  return { h, owner: () => rest(h, OWNER, 'Acme') };
}

export async function settings(s: Shop, change: Record<string, unknown>): Promise<Record<string, unknown>> {
  return ok<Record<string, unknown>>(await s.owner().call('payments.product-reviews.settings.update', change), `the review settings ${JSON.stringify(change)}`);
}

export interface Product {
  id: string;
  priceId: string;
  name: string;
}

let products = 0;
export async function product(s: Shop, name: string): Promise<Product> {
  const made = ok<{ id: string; name: string; prices: { id: string }[] }>(
    await s.owner().call('payments.products.create', { name: `${name} ${++products}`, prices: [{ amount: { amountMicros: 42_000_000, currency: 'USD' } }] }),
    `adding ${name}`,
  );
  const priceId = made.prices[0]?.id;
  if (priceId === undefined) throw new Error(`${name} has no price`);
  return { id: made.id, priceId, name: made.name };
}

export interface Order {
  id: string;
  contactId: string;
  paymentId: string;
  link: string;
}

export async function buy(s: Shop, items: readonly Product[], customer: { email: string; firstName?: string; lastName?: string }): Promise<Order> {
  await payAccount(s.h);
  const started = ok<{ id: string }>(
    await s.h.anonymous(BRAND, 'Acme').driver('rest').call('payments.checkouts.create', { items: items.map((p) => ({ priceId: p.priceId, quantity: 1 })), customer }),
    `${customer.email}'s checkout`,
  );
  const paid = ok<{ order: { id: string; contactId: string | null } | null; payment: { id: string } | null }>(
    await s.h.anonymous(BRAND, 'Acme').driver('rest').call('payments.checkouts.complete', { id: started.id, card: CARD }, { operationId: randomUUID() }),
    `${customer.email} paying`,
  );
  const orderId = paid.order?.id ?? (await s.h.pools.admin.query<{ order_id: string | null }>('SELECT order_id::text FROM payments.checkouts WHERE id = $1', [started.id])).rows[0]?.order_id ?? null;
  if (orderId === null || paid.payment === null) throw new Error(`${customer.email}'s checkout made no paid order`);
  const link = await orderLink(s, orderId);
  return { id: orderId, contactId: link.contactId, paymentId: paid.payment.id, link: link.token };
}

export interface LinkOut {
  url: string;
  token: string;
  contactId: string;
  products: { productId: string; name: string; reviewed: boolean }[];
  unreviewed: number;
}

export async function orderLink(s: Shop, orderId: string): Promise<LinkOut> {
  const out = ok<Omit<LinkOut, 'token'>>(await s.owner().call('payments.product-reviews.link', { orderId }), 'the order review link');
  return { ...out, token: new URL(out.url).pathname.split('/').filter(Boolean).at(-1) ?? '' };
}

let addresses = 0;
export function newAddress(): string {
  const n = ++addresses;
  if (n < 250) return `198.51.100.${n}`;
  if (n < 500) return `203.0.113.${n - 249}`;
  return `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;
}

export function form(s: Shop, address: string = newAddress()): Driver {
  return s.h.visitor({ brand: BRAND, subAccount: 'Acme', address }).driver;
}

export interface Sent {
  status: 'pending' | 'published' | 'hidden';
  verified: boolean;
  editSecret: string | null;
}

export const send = (s: Shop, input: Record<string, unknown>, address?: string): Promise<Outcome> => form(s, address).call('payments.product-reviews.submit', input);

export async function sent(s: Shop, input: Record<string, unknown>, what: string, address?: string): Promise<Sent> {
  return ok<Sent>(await send(s, input, address), what);
}

export interface StaffReview {
  id: string;
  productId: string;
  contactId: string | null;
  orderId: string | null;
  verified: boolean;
  via: 'order-link' | 'product-page';
  rating: number;
  title: string;
  body: string;
  author: string;
  photo: boolean;
  status: 'pending' | 'published' | 'hidden';
  submittedAt: string;
  editedAt: string | null;
}

export async function reviewsOf(s: Shop, productId: string): Promise<StaffReview[]> {
  return ok<{ reviews: StaffReview[] }>(await s.owner().call('payments.product-reviews.list', { productId, limit: 100 }), 'listing the reviews').reviews;
}

export interface ReviewRow {
  id: string;
  contact_id: string;
  order_id: string | null;
  via: string;
  verified: boolean;
  rating: number;
  title: string;
  body: string;
  author: string;
  has_photo: boolean;
  status: string;
  version: string;
  deleted_at: Date | null;
}

export async function rowsOf(s: Shop, productId: string): Promise<ReviewRow[]> {
  const { rows } = await s.h.pools.admin.query<ReviewRow>(
    'SELECT id::text, contact_id::text, order_id::text, via, verified, rating, title, body, author, has_photo, status, version::text, deleted_at FROM payments.product_reviews WHERE product_id = $1 ORDER BY submitted_at, id',
    [productId],
  );
  return rows;
}

export async function contactOf(s: Shop, id: string): Promise<{ id: string; version: number; firstName?: string | null; lastName?: string | null; email?: string | null; emails?: { value: string }[]; phone?: string | null; tags: unknown[] }> {
  return ok(await s.owner().call('contacts.get', { id }), 'reading the Contact');
}

export async function contactsWith(s: Shop, email: string): Promise<string[]> {
  const { rows } = await s.h.pools.admin.query<{ id: string }>("SELECT DISTINCT contact_id::text AS id FROM contact_values WHERE kind = 'email' AND lower(value) = lower($1)", [email]);
  return rows.map((r) => r.id);
}

export interface Store {
  url: string;
  get(path: string): Promise<{ status: number; type: string | null; cache: string | null; body: string }>;
}

export async function store(s: Shop, items: readonly Product[]): Promise<Store> {
  const made = ok<{ id: string }>(await s.owner().call('sites.projects.create', { type: 'store', name: `Harbor kitchen ${++products}` }), 'the store');
  ok(await s.owner().call('sites.store.update', { projectId: made.id, productIds: items.map((p) => p.id) }), "the store's products");
  const live = ok<{ projects: { id: string; live?: { url?: string } | null }[] }>(await s.owner().call('sites.projects.publish', { id: made.id }), 'publishing the store');
  const url = live.projects.find((p) => p.id === made.id)?.live?.url;
  if (typeof url !== 'string') throw new Error(`the store has no live address: ${JSON.stringify(live)}`);
  return {
    url,
    async get(path) {
      const response = await s.h.fetch(new URL(path.replace(/^\//, ''), url.endsWith('/') ? url : `${url}/`).href, { method: 'GET', headers: {} });
      return { status: response.status, type: response.headers.get('content-type'), cache: response.headers.get('cache-control'), body: await response.text() };
    },
  };
}

export function productData(html: string): { aggregateRating?: Record<string, unknown>; review?: { name?: string; reviewBody?: string; author?: { name?: string }; reviewRating?: { ratingValue?: number } }[] } | null {
  const found = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html)?.[1];
  return found === undefined ? null : (JSON.parse(found) as ReturnType<typeof productData>);
}

export function productDataOf(html: string): NonNullable<ReturnType<typeof productData>> {
  const data = productData(html);
  if (data === null) throw new Error('the product page has no schema.org data');
  return data;
}

export const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
