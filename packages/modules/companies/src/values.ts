// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { invalid } from '@mados/record-core';
import { DEFAULT_PHONE_COUNTRY, examplePhone, normalisePhone } from '@mados/shared/phone';

export interface CompanyAddress {
  lines: string[];
  region: string | null;
  postalCode: string | null;
  country: string | null;
}

export function normaliseDomain(raw: string): string | null {
  let text = raw.trim().toLowerCase();
  if (text === '') return null;
  text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  text = text.replace(/^[^@/]*@/, '');
  text = text.split(/[/?#]/)[0] ?? '';
  text = text.replace(/:\d+$/, '').replace(/\.$/, '');
  if (text.startsWith('www.')) text = text.slice(4);
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(text) && text.length <= 253 ? text : null;
}

const WEBMAIL_PROVIDERS: Readonly<Record<string, readonly string[]>> = {
  yahoo: ['com', 'co.uk', 'co.in', 'co.jp', 'co.id', 'co.nz', 'co.za', 'com.au', 'com.br', 'com.ar', 'com.mx', 'com.sg', 'com.ph', 'com.tw', 'com.hk', 'com.vn', 'ca', 'fr', 'de', 'es', 'it', 'ie', 'in', 'gr', 'se', 'no', 'dk', 'fi', 'nl', 'be', 'at', 'ch', 'pl', 'ro', 'cz'],
  hotmail: ['com', 'co.uk', 'co.jp', 'co.th', 'co.za', 'com.au', 'com.br', 'com.ar', 'com.mx', 'com.tr', 'ca', 'fr', 'de', 'es', 'it', 'nl', 'be', 'se', 'no', 'dk', 'fi', 'gr', 'ch', 'at', 'cl', 'ie', 'my', 'sg', 'ph'],
  outlook: ['com', 'co.uk', 'co.id', 'co.th', 'com.au', 'com.br', 'com.ar', 'com.tr', 'com.vn', 'fr', 'de', 'es', 'it', 'nl', 'be', 'jp', 'kr', 'ie', 'in', 'sa', 'sg', 'ph', 'my', 'pt', 'cl', 'cz', 'dk', 'at', 'hu', 'lv', 'sk'],
  live: ['com', 'co.uk', 'co.za', 'com.au', 'com.ar', 'com.mx', 'com.pt', 'ca', 'fr', 'de', 'it', 'nl', 'be', 'se', 'no', 'dk', 'fi', 'ie', 'in', 'jp', 'cl', 'at', 'ch', 'ru'],
  msn: ['com'],
  windowslive: ['com'],
  gmx: ['com', 'net', 'de', 'at', 'ch', 'fr', 'co.uk', 'es', 'us'],
  yandex: ['com', 'ru', 'ua', 'by', 'kz', 'com.tr'],
  aol: ['com', 'co.uk', 'fr', 'de', 'it', 'nl'],
  rocketmail: ['com'],
  ymail: ['com'],
};

export const WEBMAIL: readonly string[] = [
  ...Object.entries(WEBMAIL_PROVIDERS).flatMap(([name, tlds]) => tlds.map((tld) => `${name}.${tld}`)),
  'gmail.com', 'googlemail.com', 'icloud.com', 'me.com', 'mac.com', 'proton.me', 'protonmail.com', 'protonmail.ch', 'pm.me', 'tutanota.com', 'tutanota.de', 'tuta.io',
  'fastmail.com', 'fastmail.fm', 'hey.com', 'zoho.com', 'zohomail.com', 'mail.com', 'email.com', 'usa.com', 'inbox.com', 'hushmail.com', 'aim.com', 'verizon.net', 'att.net',
  'sbcglobal.net', 'comcast.net', 'bellsouth.net', 'cox.net', 'charter.net', 'earthlink.net', 'juno.com', 'web.de', 't-online.de', 'freenet.de', 'arcor.de', 'posteo.de',
  'mailbox.org', 'orange.fr', 'wanadoo.fr', 'free.fr', 'laposte.net', 'sfr.fr', 'neuf.fr', 'libero.it', 'virgilio.it', 'tiscali.it', 'alice.it', 'tim.it', 'btinternet.com',
  'virginmedia.com', 'sky.com', 'talktalk.net', 'ntlworld.com', 'blueyonder.co.uk', 'mail.ru', 'inbox.ru', 'list.ru', 'bk.ru', 'rambler.ru', 'ya.ru', 'ukr.net', 'qq.com',
  '163.com', '126.com', 'yeah.net', 'sina.com', 'sohu.com', 'aliyun.com', 'naver.com', 'daum.net', 'hanmail.net', 'nate.com', 'rediffmail.com', 'seznam.cz', 'centrum.cz',
  'wp.pl', 'o2.pl', 'onet.pl', 'interia.pl', 'bol.com.br', 'uol.com.br', 'terra.com.br', 'shaw.ca', 'rogers.com', 'sympatico.ca', 'bigpond.com', 'optusnet.com.au',
  'xtra.co.nz', 'gmx.ch', 'bluewin.ch', 'telenet.be', 'skynet.be', 'ziggo.nl', 'kpnmail.nl', 'planet.nl', 'home.nl',
];


export function businessDomain(email: string | null | undefined): string | null {
  const at = email?.lastIndexOf('@') ?? -1;
  if (email === null || email === undefined || at < 1) return null;
  const domain = normaliseDomain(email.slice(at + 1));
  return domain === null || WEBMAIL.includes(domain) ? null : domain;
}

export function checkedDomain(raw: string, path = 'domain'): string {
  const domain = normaliseDomain(raw);
  if (domain === null) throw invalid(path, `"${raw}" is not a website or domain, such as northwind.example.`);
  return domain;
}

export function checkedPhone(raw: string, path = 'phone', country: string = DEFAULT_PHONE_COUNTRY): string {
  const phone = normalisePhone(raw, country);
  if (phone === null) throw invalid(path, `"${raw}" is not a phone number; give it with its country code, such as ${examplePhone(country)}.`);
  return phone;
}

const EMAIL = /^[^@\s]+@[^@\s.]+(\.[^@\s.]+)+$/;

export function checkedEmail(raw: string, path = 'email'): string {
  const value = raw.trim().toLowerCase();
  if (value.length > 320 || !EMAIL.test(value)) throw invalid(path, `"${raw}" is not an email address.`);
  return value;
}

export function text(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const t = value.trim();
  return t === '' ? null : t;
}

export function checkedAddress(
  given: { lines?: string[] | undefined; region?: string | null | undefined; postalCode?: string | null | undefined; country?: string | null | undefined },
  stored: CompanyAddress | null,
  path = 'address',
): CompanyAddress | null {
  const country = given.country === undefined ? (stored?.country ?? null) : text(given.country)?.toUpperCase() ?? null;
  if (country !== null && !/^[A-Z]{2}$/.test(country)) throw invalid(`${path}.country`, `"${given.country}" is not a two-letter country code, such as FR.`);
  const next: CompanyAddress = {
    lines: given.lines === undefined ? (stored?.lines ?? []) : given.lines.map((l) => l.trim()).filter((l) => l !== ''),
    region: given.region === undefined ? (stored?.region ?? null) : text(given.region),
    postalCode: given.postalCode === undefined ? (stored?.postalCode ?? null) : text(given.postalCode),
    country,
  };
  if (next.lines.length > 5) throw invalid(`${path}.lines`, 'An address has at most 5 lines.');
  return next.lines.length === 0 && next.region === null && next.postalCode === null && next.country === null ? null : next;
}
