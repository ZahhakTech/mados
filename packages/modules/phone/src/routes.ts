// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { fixPage } from '@mados/tools';
import { textCountryOf } from '@mados/shared';
import type { ClientBase } from 'pg';
import { SETTINGS } from './common.ts';
import { numbersOf, onOwnCarrier, textStop, type NumberObj, type TextStop } from './numbers.ts';
import { offered } from './prices.ts';
import { byKey, list, type Obj, type Where } from './store.ts';
import { textingCountry, type TextingCountry } from './texting-countries.ts';

export const SENDER_NAME = 'sender-name';
export const SENDER_NAME_KEY = 'sender-name';
export const REGISTRATION = 'sender-name-registration';

export interface SenderNameData {
  name: string;
  status: 'active' | 'removed';
  carrierRef: string | null;
}

export interface RegistrationData {
  name: string;
  country: string;
  status: 'pending' | 'approved' | 'rejected';
  reason: string | null;
  requestedAt: string;
  decidedAt: string | null;
}

export const SENDER_NAME_FORM = /^[0-9]*[A-Za-z][A-Za-z0-9]*$/;

export const GENERIC_NAMES: ReadonlySet<string> = new Set(['SMS', 'TEXT', 'INFO', 'VERIFY', 'NOTIFY', 'ALERT', 'ALERTS', 'OTP', 'BANK', 'HELP', 'SUPPORT', 'ASSISTANCE', 'NOREPLY', 'UNKNOWN']);

export const senderRef = (id: string): string => `sender-name:${id}`;

export async function senderNameOf(db: ClientBase, where: Where, options: { lock?: boolean } = {}): Promise<Obj<SenderNameData> | null> {
  const found = await byKey<SenderNameData>(db, where, SENDER_NAME, SENDER_NAME_KEY, options);
  return found?.data.status === 'active' ? found : null;
}

export async function registrationsOf(db: ClientBase, where: Where, name: string): Promise<Map<string, Obj<RegistrationData>>> {
  return new Map((await list<RegistrationData>(db, where, REGISTRATION)).filter((r) => r.data.name === name).map((r) => [r.data.country, r]));
}

const shownAsIs = (rules: TextingCountry, how: 'own' | 'abroad' | 'name'): boolean =>
  how === 'own' ? true : how === 'abroad' ? rules.fromAbroad === 'kept' : rules.senderName === 'free' || rules.senderName === 'registered';

export function senderNameBlocked(country: string | null, registration: Obj<RegistrationData> | undefined): 'north-america' | 'unlisted' | 'none' | 'unregistered' | 'pending' | 'rejected' | null {
  if (country === 'US' || country === 'CA') return 'north-america';
  const rules = textingCountry(country);
  if (rules === null) return 'unlisted';
  if (rules.senderName === 'none') return 'none';
  if (rules.senderName !== 'registered') return null;
  if (registration === undefined) return 'unregistered';
  return registration.data.status === 'approved' ? null : registration.data.status;
}

export function numberReaches(from: string, country: string | null): boolean {
  const rules = textingCountry(country);
  return rules === null || from === country || rules.fromAbroad !== 'none';
}

const NAMES: Readonly<Record<string, string>> = {
  AT: 'Austria', BE: 'Belgium', BG: 'Bulgaria', CY: 'Cyprus', CZ: 'the Czech Republic', DE: 'Germany', DK: 'Denmark', EE: 'Estonia', ES: 'Spain', FI: 'Finland',
  FR: 'France', GB: 'the UK', GE: 'Georgia', GR: 'Greece', HR: 'Croatia', HU: 'Hungary', IE: 'Ireland', IT: 'Italy', LT: 'Lithuania', LU: 'Luxembourg', LV: 'Latvia',
  MT: 'Malta', NL: 'the Netherlands', PL: 'Poland', PT: 'Portugal', RO: 'Romania', SE: 'Sweden', SI: 'Slovenia', SK: 'Slovakia',
};
export const countryName = (country: string): string => NAMES[country] ?? country;

export type Sender = { kind: 'number'; obj: NumberObj } | { kind: 'sender-name'; obj: Obj<SenderNameData> };

export const ownCarrierSender = (sender: Sender): boolean => sender.kind === 'number' && onOwnCarrier(sender.obj.data);

export interface Route {
  how: 'own-number' | 'sender-name' | 'number-abroad';
  channelAccountId: string;
  name: string;
  number: string;
  replies: boolean;
  shownAsIs: boolean;
  sender: Sender;
}

export async function textingNumbers(db: ClientBase, where: Where): Promise<NumberObj[]> {
  return (await numbersOf(db, where)).filter((n) => n.data.status === 'active' && n.data.abilities.includes('sms'));
}

function inOrder(numbers: readonly NumberObj[], me: string | null): NumberObj[] {
  const mine = numbers.filter((n) => me !== null && n.data.userIds.includes(me));
  const rest = numbers.filter((n) => !mine.includes(n));
  return [...mine, ...rest.filter((n) => n.data.default), ...rest.filter((n) => !n.data.default)];
}

const repliesReach = (rules: TextingCountry | null, how: 'own-number' | 'number-abroad'): boolean => rules === null || (how === 'own-number' ? rules.twoWay : rules.twoWay && rules.fromAbroad === 'kept');

const numberRoute = (n: NumberObj, how: 'own-number' | 'number-abroad', rules: TextingCountry | null): Route => ({
  how,
  channelAccountId: n.id,
  name: n.data.name,
  number: n.data.number,
  replies: repliesReach(rules, how),
  shownAsIs: rules === null || shownAsIs(rules, how === 'own-number' ? 'own' : 'abroad'),
  sender: { kind: 'number', obj: n },
});

export function takesReplies(sender: Sender, to: string): boolean {
  if (sender.kind === 'sender-name') return false;
  const country = textCountryOf(to);
  return repliesReach(textingCountry(country), sender.obj.data.country === country ? 'own-number' : 'number-abroad');
}

export async function routeTo(db: ClientBase, where: Where, to: string | null, me: string | null, options: { replies?: boolean } = {}): Promise<Route | null> {
  const routes = (await routesTo(db, where, to, me)).filter((r) => options.replies !== true || r.replies);
  if (to !== null) for (const route of routes) if ((await sendStop(db, where, route.sender, to)) === null) return route;
  return routes[0] ?? null;
}

async function routesTo(db: ClientBase, where: Where, to: string | null, me: string | null): Promise<Route[]> {
  const numbers = await textingNumbers(db, where);
  const country = to === null ? null : textCountryOf(to);
  const rules = textingCountry(country);
  if (rules === null || to === null) return inOrder(numbers, me).map((n) => numberRoute(n, 'own-number', null));
  const own = rules.ownNumbers ? inOrder(numbers.filter((n) => n.data.country === country), me).map((n) => numberRoute(n, 'own-number', rules)) : [];
  const named = await senderNameOf(db, where);
  const registration = named === null ? undefined : (await registrationsOf(db, where, named.data.name)).get(country ?? '');
  const name: Route[] =
    named !== null && senderNameBlocked(country, registration) === null
      ? [{ how: 'sender-name', channelAccountId: named.id, name: named.data.name, number: named.data.name, replies: false, shownAsIs: shownAsIs(rules, 'name'), sender: { kind: 'sender-name', obj: named } }]
      : [];
  const abroad = inOrder(numbers.filter((n) => n.data.country !== country && numberReaches(n.data.country, country)), me).map((n) => numberRoute(n, 'number-abroad', rules));
  return [...own, ...name, ...abroad];
}

export function fixFor(where: Where, country: string, named: Obj<SenderNameData> | null): TextStop['attention']['fix'] {
  const rules = textingCountry(country);
  const page = fixPage(where.subAccountId, 'settings/texting-countries');
  if (rules !== null && (rules.senderName === 'free' || rules.senderName === 'replaced') && named === null) {
    return { label: 'Set up a sender name', tool: 'sender-names.set', input: {}, url: page };
  }
  if (rules !== null && rules.senderName === 'registered') {
    return named === null ? { label: 'Set up a sender name', tool: 'sender-names.set', input: {}, url: page } : { label: `Register ${named.data.name} in ${countryName(country)}`, tool: 'sender-names.registrations.request', input: { country }, url: page };
  }
  if (rules !== null && rules.ownNumbers && (offered(country, 'mobile') || offered(country, 'local'))) {
    return { label: `Buy a number in ${countryName(country)}`, tool: null, input: null, url: fixPage(where.subAccountId, 'settings/phone-numbers') };
  }
  return { label: 'See where you can text', tool: null, input: null, url: page };
}

export async function textStopAbroad(db: ClientBase, where: Where, sender: Sender, to: string): Promise<TextStop | null> {
  const country = textCountryOf(to);
  if (sender.kind === 'sender-name') {
    const name = sender.obj.data.name;
    const about = { kind: 'sender-name', id: sender.obj.id };
    const registration = country === null ? undefined : (await registrationsOf(db, where, name)).get(country);
    const blocked = senderNameBlocked(country, registration);
    if (blocked === null) return null;
    const place = country === null ? 'there' : `in ${countryName(country)}`;
    const reason =
      blocked === 'north-america' ? `Not sent: ${name} is a sender name, which carriers in the US and Canada do not take. Text from a US or Canadian number.`
      : blocked === 'none' ? `Not sent: carriers ${place} do not take sender names such as ${name}. Text from a number instead.`
      : blocked === 'unlisted' ? `Not sent: sender names such as ${name} are not set up for texts to phones ${place} here. Text from a number instead.`
      : blocked === 'pending' ? `Not sent: ${name} is waiting for its registration ${place}, which carriers there ask before they deliver texts from a sender name. Send it again once it is registered.`
      : blocked === 'rejected' ? `Not sent: the registration of ${name} ${place} was refused${registration?.data.reason ? ` (${registration.data.reason})` : ''}. Ask for it again with what was missing.`
      : `Not sent: carriers ${place} deliver texts from a sender name only once it is registered there. Register ${name} ${place} first.`;
    const fix = blocked === 'north-america' || blocked === 'none' || blocked === 'unlisted' || country === null ? fixFor(where, country ?? '', sender.obj) : { label: blocked === 'pending' ? `See ${name}'s registrations` : `Register ${name} ${place}`, tool: blocked === 'pending' ? null : 'sender-names.registrations.request', input: blocked === 'pending' ? null : { country }, url: fixPage(where.subAccountId, 'settings/texting-countries') };
    return {
      reason,
      attention: {
        kind: blocked === 'pending' ? 'sender-name-pending' : 'sender-name-cannot-text',
        title: blocked === 'pending' ? `${name} is waiting for its registration ${place}` : `${name} cannot text ${place}`,
        detail: reason,
        about,
        fix,
        right: SETTINGS,
      },
    };
  }
  const number = sender.obj.data;
  const rules = textingCountry(country);
  if (number.source !== 'own-provider' && country !== null && rules !== null && number.country === country && !rules.ownNumbers) {
    const reason = `Not sent: carriers in ${countryName(country)} do not take business texts from a number of the country as it is, such as ${number.name}. Text from a sender name registered there.`;
    return { reason, attention: { kind: 'no-texting-route', title: `${number.name} cannot text ${countryName(country)}`, detail: reason, about: { kind: 'phone-number', id: sender.obj.id }, fix: fixFor(where, country, await senderNameOf(db, where)), right: SETTINGS } };
  }
  if (number.source === 'own-provider' || country === null || numberReaches(number.country, country)) return null;
  const named = await senderNameOf(db, where);
  const reason = `Not sent: carriers in ${countryName(country)} do not deliver texts from numbers of other countries, such as ${number.name}. ${country === 'GE' ? 'Only a sender name reaches Georgian phones.' : `Text from a sender name or a number in ${countryName(country)}.`}`;
  return {
    reason,
    attention: {
      kind: 'no-texting-route',
      title: `${number.name} cannot text ${countryName(country)}`,
      detail: reason,
      about: { kind: 'phone-number', id: sender.obj.id },
      fix: fixFor(where, country, named),
      right: SETTINGS,
    },
  };
}

export async function sendStop(db: ClientBase, where: Where, sender: Sender, to: string): Promise<TextStop | null> {
  return (sender.kind === 'number' ? await textStop(db, where, sender.obj, to) : null) ?? (await textStopAbroad(db, where, sender, to));
}
