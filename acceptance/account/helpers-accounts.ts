// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import { restDriver, type Driver, type Outcome } from '../../tests/src/drivers.ts';
import { NEUTRAL_HOST } from '../../tests/src/seed.ts';
import { signUpWithCard, type SignUpInput, type SignedUp } from '../../tests/src/sign-up.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as A from '../contracts/account.ts';
import * as BL from '../contracts/billing.ts';
import * as PH from '../contracts/phone.ts';
import * as WL from '../contracts/wallet.ts';
import { ADDRESS as PHONE_ADDRESS } from '../_support/phone.ts';
import { call, done } from '../_support/steps.ts';

export { A, NEUTRAL_HOST };

export function staffOperator(h: Harness): Driver {
  return h.staffOperator().driver('internal');
}

export async function signedInAs(h: Harness, email: string, subAccountId: string | null = null): Promise<Driver> {
  const session = await h.signedIn(email);
  return restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: session.host, subAccountId, token: () => session.token('rest') });
}

export function visitorOn(h: Harness, host: string, address?: string): Driver {
  const fetch: Harness['fetch'] = (url, init) => h.fetch(url, address === undefined ? init : { ...init, headers: { ...init.headers, 'x-forwarded-for': address } });
  return restDriver({ registry: h.registry, client: h.client, fetch, host, subAccountId: null, token: () => Promise.resolve(null) });
}

export const neutral = (h: Harness, address?: string): Driver => visitorOn(h, NEUTRAL_HOST, address);

export async function mailTo(h: Harness, mark: number, address: string, least = 1): Promise<Harness['fakes']['email']['sent']> {
  const seen = () => h.fakes.email.sent.slice(mark).filter((m) => m.to.some((to) => to.toLowerCase() === address.toLowerCase()));
  for (let waited = 0; seen().length < least && waited < 15_000; waited += 250) await new Promise((resolve) => setTimeout(resolve, 250));
  return seen();
}

export function linkIn(mail: { text?: string; html?: string } | undefined): { url: string; token: string } | null {
  const text = `${mail?.text ?? ''} ${mail?.html ?? ''}`;
  for (const [url] of text.matchAll(/https?:\/\/[^\s"'<>]+/g)) {
    const token = URL.canParse(url) ? new URL(url.replace(/&amp;/g, '&')).searchParams.get('token') : null;
    if (token) return { url, token };
  }
  return null;
}

export interface MadeAccount {
  id: string;
  name: string;
  brand: { id: string; name: string; isDefault: boolean } | null;
  hosts: string[];
  clients: number;
  users: { id: string; email: string; reach: string }[];
  wallet: { available: string; reserved: string } | null;
}

export async function accountsNamed(h: Harness, name: string): Promise<MadeAccount[]> {
  const { rows } = await h.pools.admin.query<{ id: string; name: string }>('SELECT id, name FROM accounts WHERE name = $1 ORDER BY created_at', [name]);
  const out: MadeAccount[] = [];
  for (const a of rows) {
    const brand = (await h.pools.admin.query<{ id: string; name: string; is_default: boolean }>('SELECT id, name, is_default FROM brands WHERE account_id = $1 AND is_default', [a.id])).rows[0];
    const hosts = (await h.pools.admin.query<{ host: string }>("SELECT host FROM identity.hosts WHERE account_id = $1 AND kind = 'app' AND removed_at IS NULL", [a.id])).rows.map((r) => r.host);
    const clients = (await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM identity.clients WHERE account_id = $1', [a.id])).rows[0]?.n ?? 0;
    const users = (await h.pools.admin.query<{ id: string; email: string; reach: string }>('SELECT id, email, reach FROM users WHERE account_id = $1 AND deactivated_at IS NULL', [a.id])).rows;
    const wallet = (await h.pools.admin.query<{ available: string; reserved: string }>("SELECT available::text, reserved::text FROM wallet.balance_row WHERE account_id = $1 AND kind = 'account'", [a.id])).rows[0] ?? null;
    out.push({ id: a.id, name: a.name, brand: brand ? { id: brand.id, name: brand.name, isDefault: brand.is_default } : null, hosts, clients, users, wallet });
  }
  return out;
}

export async function accountsOf(h: Harness, email: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ account_id: string }>('SELECT account_id FROM users WHERE email = $1', [email.toLowerCase()]);
  return rows.map((r) => r.account_id);
}

export function whole(expect: Expect, made: MadeAccount | undefined, name: string, what: string): void {
  expect.ok(made !== undefined, `${what}: the Account '${name}' exists`);
  expect.equal([made?.brand?.name, made?.brand?.isDefault], [name, true], `${what}: its default Brand is under its name`);
  expect.ok((made?.hosts.length ?? 0) > 0 && (made?.clients ?? 0) > 0, `${what}: the Brand answers on an app host with its sign-in clients (${JSON.stringify(made?.hosts)})`);
  expect.ok(made?.wallet === null || (made?.wallet?.available === '0' && made.wallet.reserved === '0'), `${what}: its Wallet holds nothing (${JSON.stringify(made?.wallet)})`);
}

export const PASSWORD = 'correct horse battery staple 2026';

export function asMissing(outcome: { ok: boolean; error?: { code: string; message: string } }, name: string): { code: string; message: string } | 'ok' {
  if (outcome.ok || outcome.error === undefined) return 'ok';
  return { code: outcome.error.code, message: outcome.error.message.split(name).join('<name>').replace(/\s*Closest:.*$/s, '') };
}

export function signedUp(h: Harness, input: SignUpInput, address?: string): Promise<SignedUp> {
  return signUpWithCard(h, neutral(h, address), input);
}

export async function fundThroughBilling(expect: Expect, owner: Driver, units = 60): Promise<void> {
  await done(expect, owner, BL.PaymentMethodsSet, { token: 'fake_pm_visa_4242' }, 'the Owner putting a card on file');
  await done(expect, owner, WL.TopUpCreate, { amount: { amountMicros: units * 1_000_000, currency: 'USD' } }, `the Owner topping the Wallet up by ${units} USD`);
}

export async function firstClient(h: Harness, expect: Expect, owner: Driver, accountId: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id::text FROM sub_accounts WHERE account_id = $1 AND deleted_at IS NULL ORDER BY created_at LIMIT 1', [accountId]);
  if (rows[0]) return rows[0].id;
  return (await done(expect, owner, A.ClientsCreate, { name: 'First client', timeZone: 'America/New_York' }, 'the Owner adding a first client')).id;
}

export async function offeredNumbers(expect: Expect, inClient: Driver, count: number): Promise<string[]> {
  const found = new Set<string>();
  for (const areaCode of ['202', '312', '415', '212', '305', '617', '503', '206', '512', '720', '404', '602']) {
    if (found.size >= count) break;
    const offered = await done(expect, inClient, PH.NumberSearch, { country: 'US', areaCode, abilities: ['sms', 'voice'] }, `the numbers offered in area code ${areaCode}`);
    for (const n of offered.numbers) found.add(n.number);
  }
  if (found.size < count) throw new Error(`the fake carrier offered ${found.size} numbers, and ${count} are needed`);
  return [...found].slice(0, count);
}

export async function eleventhNumber(h: Harness, expect: Expect, inClient: Driver, accountId: string): Promise<{ outcome: Outcome; held: number }> {
  const numbers = await offeredNumbers(expect, inClient, 11);
  for (const [i, number] of numbers.slice(0, 10).entries()) {
    await done(expect, inClient, PH.NumberBuy, { number, name: `Line ${i + 1}`, emergencyAddress: PHONE_ADDRESS }, `buying number ${i + 1} of 10`);
  }
  const outcome = await call(inClient, PH.NumberBuy, { number: numbers[10] ?? '', name: 'Line 11', emergencyAddress: PHONE_ADDRESS });
  const { rows } = await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM channel_accounts WHERE account_id = $1 AND deleted_at IS NULL', [accountId]);
  return { outcome, held: rows[0]?.n ?? 0 };
}

export async function textingNumber(h: Harness, expect: Expect, inClient: Driver, legalName: string): Promise<string> {
  const [number] = await offeredNumbers(expect, inClient, 1);
  const contact = { name: 'Pat Doe', email: 'pat@northwind.example', phone: '+12025550161' };
  const brand = expect.done<{ id: string; status: string }>(await inClient.call('a2p-brands.create', { type: 'standard', entityType: 'llc', legalName, taxId: '12-3456789', address: PHONE_ADDRESS, contact }), 'registering the A2P brand');
  if (brand.status !== 'approved') await h.fakes.carrier.decide('a2p-brand', 'approved', { subject: legalName });
  const bought = await done(expect, inClient, PH.NumberBuy, { number: number ?? '', name: 'Main number', emergencyAddress: PHONE_ADDRESS }, 'buying a number');
  const campaign = expect.done<{ id: string; status: string }>(await inClient.call('a2p-campaigns.create', { brandId: brand.id, starter: 'appointment-reminders', privacyPolicyUrl: 'https://example.com/privacy', termsUrl: 'https://example.com/terms' }), 'registering the campaign');
  if (campaign.status !== 'approved') await h.fakes.carrier.decide('a2p-campaign', 'approved');
  expect.done(await inClient.call('phone-numbers.link-campaign', { id: bought.id, campaignId: campaign.id }), 'adding the number to the campaign');
  return bought.id;
}
