// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { TwilioError, type TwilioClient } from './client.ts';
import { carrierWords } from './errors.ts';
import { NotWritten } from './http.ts';
import { numberHooks } from './paths.ts';
import type { Store } from './store.ts';

type Ability = 'sms' | 'mms' | 'voice';
type NumberType = 'local' | 'mobile' | 'toll-free';

export interface OfferedNumber {
  number: string;
  country: string;
  type: NumberType;
  abilities: Ability[];
  region: string | null;
  locality: string | null;
  monthlyPriceMicros: number;
}

export type CarrierResult = { ok: true; ref: string } | { ok: false; reason: string };

export interface PostalAddressLike {
  lines: string[];
  city: string;
  region: string | null;
  postalCode: string | null;
  country: string;
}

export interface NumbersOptions {
  client: TwilioClient;
  store: Store;
  hookBase: string;
  monthlyPrice: (type: NumberType, country: string) => number;
  priceNow?: (type: NumberType, country: string) => Promise<number | null>;
  emergencyName?: string;
  makeKey: (account: string) => Promise<{ id: string; secret: string }>;
  lightParent?: string | null;
  parentOf?: (account: string) => Promise<string>;
  onError?: (error: unknown) => void;
  token?: (account: string) => Promise<string | null>;
}

const SUBACCOUNT_NAME = 'mados ';

export type CarrierGroup = 'standard' | 'light';

const RESOURCE: Record<NumberType, string> = { local: 'Local', mobile: 'Mobile', 'toll-free': 'TollFree' };
const TOLL_FREE = /^\+18(00|33|44|55|66|77|88)/;

interface AvailableJson {
  phone_number?: unknown;
  region?: unknown;
  locality?: unknown;
  iso_country?: unknown;
  capabilities?: { voice?: unknown; SMS?: unknown; MMS?: unknown; sms?: unknown; mms?: unknown };
}

const HOOK_FIELDS = [
  ['sms_url', 'SmsUrl', 'SmsMethod'],
  ['voice_url', 'VoiceUrl', 'VoiceMethod'],
  ['status_callback', 'StatusCallback', 'StatusCallbackMethod'],
] as const;

export function countryOf(number: string): string | null {
  return parsePhoneNumberFromString(number)?.country ?? null;
}

const reasonOf = (error: unknown): string => carrierWords(error);

async function unwrittenAgain<T>(ask: () => Promise<T>): Promise<T> {
  for (const wait of [2_000, 5_000]) {
    try {
      return await ask();
    } catch (error) {
      if (!(error instanceof NotWritten)) throw error;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
  return ask();
}

export function numbersPart(options: NumbersOptions) {
  const { client, store } = options;
  const parent = client.accountSid;
  const parentOf = async (account: string): Promise<string> => (client.parents.includes(account) ? account : options.parentOf ? await options.parentOf(account) : parent);
  const hooks = numberHooks(options.hookBase);

  const offer = (found: AvailableJson, type: NumberType): OfferedNumber | null => {
    if (typeof found.phone_number !== 'string') return null;
    const caps = found.capabilities ?? {};
    const abilities: Ability[] = [];
    if (caps.SMS === true || caps.sms === true) abilities.push('sms');
    if (caps.MMS === true || caps.mms === true) abilities.push('mms');
    if (caps.voice === true) abilities.push('voice');
    const country = typeof found.iso_country === 'string' ? found.iso_country : (countryOf(found.phone_number) ?? '');
    const text = (value: unknown) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
    return { number: found.phone_number, country, type, abilities, region: text(found.region), locality: text(found.locality), monthlyPriceMicros: options.monthlyPrice(type, country) };
  };

  async function priced(offers: OfferedNumber[]): Promise<OfferedNumber[]> {
    const priceNow = options.priceNow;
    if (priceNow === undefined) return offers;
    const out: OfferedNumber[] = [];
    for (const o of offers) out.push({ ...o, monthlyPriceMicros: (await priceNow(o.type, o.country)) ?? o.monthlyPriceMicros });
    return out;
  }

  async function available(country: string, type: NumberType, query: Record<string, string | number | boolean | undefined>): Promise<OfferedNumber[]> {
    try {
      const page = (await client.call({ method: 'GET', path: `/2010-04-01/Accounts/${parent}/AvailablePhoneNumbers/${country}/${RESOURCE[type]}.json`, query })) as { available_phone_numbers?: AvailableJson[] } | null;
      return await priced((page?.available_phone_numbers ?? []).flatMap((n) => offer(n, type) ?? []));
    } catch (error) {
      if (error instanceof TwilioError && error.status === 404) return [];
      throw error;
    }
  }

  async function purchase(number: string, account: string, bundleRef: string | null): Promise<{ sid: string; bought: boolean }> {
    const held = (await client.call({ method: 'GET', path: `/2010-04-01/Accounts/${account}/IncomingPhoneNumbers.json`, query: { PhoneNumber: number } })) as { incoming_phone_numbers?: { sid?: unknown; phone_number?: unknown }[] } | null;
    const mine = (held?.incoming_phone_numbers ?? []).find((n) => n.phone_number === number && typeof n.sid === 'string');
    if (mine && typeof mine.sid === 'string') {
      await client.call({ method: 'POST', path: `/2010-04-01/Accounts/${account}/IncomingPhoneNumbers/${mine.sid}.json`, form: hooks });
      return { sid: mine.sid, bought: false };
    }
    const bundle = bundleRef === null ? null : await store.review(bundleRef);
    const made = (await client.call({ method: 'POST', path: `/2010-04-01/Accounts/${account}/IncomingPhoneNumbers.json`, form: { PhoneNumber: number, ...hooks, ...(bundleRef === null ? {} : { BundleSid: bundleRef, AddressSid: bundle?.resources['address'] }) } })) as { sid?: unknown } | null;
    if (typeof made?.sid !== 'string') throw new TwilioError(502, 'The carrier did not say which number it sold.', null);
    return { sid: made.sid, bought: true };
  }

  async function inheritDialing(account: string, token: string): Promise<void> {
    await unwrittenAgain(() => client.call({ host: 'voice', method: 'POST', path: '/v1/Settings', form: { DialingPermissionsInheritance: true }, auth: { username: account, password: token } }));
  }

  async function rehook(account: string, under: string): Promise<void> {
    const ours = options.hookBase.replace(/\/+$/, '');
    let path: string | null = `/2010-04-01/Accounts/${account}/IncomingPhoneNumbers.json?PageSize=1000`;
    while (path !== null) {
      const at: string = path;
      const page = (await unwrittenAgain(() => client.call({ method: 'GET', path: at, parent: under }))) as { incoming_phone_numbers?: { sid?: unknown; sms_url?: unknown; voice_url?: unknown; status_callback?: unknown }[]; next_page_uri?: unknown } | null;
      for (const n of page?.incoming_phone_numbers ?? []) {
        if (typeof n.sid !== 'string') continue;
        const form: Record<string, string> = {};
        for (const [field, url, method] of HOOK_FIELDS) {
          const now = n[field];
          const want = hooks[url];
          if (typeof now !== 'string' || !now.startsWith(`${ours}/`) || want === undefined || now === want) continue;
          form[url] = want;
          form[method] = hooks[method] ?? 'POST';
        }
        if (Object.keys(form).length > 0) await client.call({ method: 'POST', path: `/2010-04-01/Accounts/${account}/IncomingPhoneNumbers/${n.sid}.json`, form, parent: under });
      }
      path = typeof page?.next_page_uri === 'string' ? page.next_page_uri : null;
    }
  }

  return {
    async inheritDialingAll(): Promise<void> {
      const own = await store.ownCountries();
      for (const p of client.parents) {
        let path: string | null = '/2010-04-01/Accounts.json?Status=active&PageSize=1000';
        while (path !== null) {
          const at: string = path;
          const page = (await unwrittenAgain(() => client.call({ method: 'GET', path: at, parent: p }))) as { accounts?: { sid?: unknown; friendly_name?: unknown; auth_token?: unknown }[]; next_page_uri?: unknown } | null;
          for (const a of page?.accounts ?? []) {
            if (typeof a.sid !== 'string' || a.sid === p || typeof a.friendly_name !== 'string' || !a.friendly_name.startsWith(SUBACCOUNT_NAME) || typeof a.auth_token !== 'string' || a.auth_token === '') continue;
            if ((await store.parentOf(a.sid)) !== p) continue;
            if (!own.has(a.sid)) await inheritDialing(a.sid, a.auth_token).catch((error: unknown) => options.onError?.(error));
            await rehook(a.sid, p).catch((error: unknown) => options.onError?.(error));
          }
          path = typeof page?.next_page_uri === 'string' ? page.next_page_uri : null;
        }
      }
    },

    async callCountries(account: string, countries: readonly string[]): Promise<{ ok: true } | { ok: false; reason: string }> {
      const token = options.token ? await options.token(account) : null;
      if (token === null) return { ok: false, reason: 'The carrier account has no credentials to sign in with.' };
      const auth = { username: account, password: token };
      const under = await parentOf(account);
      try {
        if (countries.length === 0) {
          await inheritDialing(account, token);
          await store.keepOwnCountries(account, under, false);
          return { ok: true };
        }
        type Country = { iso_code?: unknown; low_risk_numbers_enabled?: unknown };
        const listed: string[] = [];
        const on = new Set(countries);
        let path: string | null = '/v1/DialingPermissions/Countries?PageSize=1000';
        while (path !== null) {
          const page = (await client.call({ host: 'voice', method: 'GET', path, parent: under })) as { content?: Country[]; meta?: { next_page_url?: unknown } } | null;
          for (const c of page?.content ?? []) {
            if (typeof c.iso_code !== 'string') continue;
            listed.push(c.iso_code);
            if (c.low_risk_numbers_enabled === true) on.add(c.iso_code);
          }
          const next = page?.meta?.next_page_url;
          path = typeof next === 'string' && next !== '' ? `${new URL(next).pathname}${new URL(next).search}` : null;
        }
        const unknown = countries.filter((c) => !listed.includes(c));
        if (unknown.length > 0) return { ok: false, reason: `The carrier calls no country ${unknown.join(', ')}.` };
        await client.call({ host: 'voice', method: 'POST', path: '/v1/Settings', form: { DialingPermissionsInheritance: false }, auth });
        await store.keepOwnCountries(account, under, true);
        for (let i = 0; i < listed.length; i += 50) {
          const batch = listed.slice(i, i + 50).map((iso) => ({ iso_code: iso, low_risk_numbers_enabled: on.has(iso) ? 'true' : 'false', high_risk_special_numbers_enabled: 'false', high_risk_tollfraud_numbers_enabled: 'false' }));
          await client.call({ host: 'voice', method: 'POST', path: '/v1/DialingPermissions/BulkCountryUpdates', form: { UpdateRequest: JSON.stringify(batch) }, auth });
        }
        return { ok: true };
      } catch (error) {
        if (error instanceof TwilioError && error.status < 500) return { ok: false, reason: error.message };
        throw error;
      }
    },

    async openAccount(subAccountId: string, opts: { group?: CarrierGroup; beside?: string } = {}): Promise<{ account: string; secret: string; softphoneKey: { id: string; secret: string } }> {
      const name = `${SUBACCOUNT_NAME}${subAccountId}`;
      type Listed = { sid?: unknown; auth_token?: unknown };
      let open: { sid: string; auth_token: string; parent: string } | null = null;
      for (const p of client.parents) {
        const found = (await client.call({ method: 'GET', path: '/2010-04-01/Accounts.json', query: { FriendlyName: name, Status: 'active' }, parent: p })) as { accounts?: Listed[] } | null;
        const a = (found?.accounts ?? []).find((x) => typeof x.sid === 'string' && typeof x.auth_token === 'string' && x.sid !== p);
        if (a && typeof a.sid === 'string' && typeof a.auth_token === 'string') {
          open = { sid: a.sid, auth_token: a.auth_token, parent: p };
          break;
        }
      }
      const under = open?.parent ?? (opts.beside !== undefined ? await parentOf(opts.beside) : opts.group === 'light' && options.lightParent ? options.lightParent : parent);
      const account: Listed | null = open ?? ((await client.call({ method: 'POST', path: '/2010-04-01/Accounts.json', form: { FriendlyName: name }, parent: under })) as Listed | null);
      if (typeof account?.sid !== 'string' || typeof account.auth_token !== 'string') throw new Error('The carrier did not open an account.');
      if (account.auth_token === '') throw new Error(`Twilio withheld the auth token of subaccount ${account.sid}: sign in with the parent account's auth token (TWILIO_AUTH_TOKEN), not an API key.`);
      await store.keepAccount(account.sid, under);
      await inheritDialing(account.sid, account.auth_token).catch((error: unknown) => options.onError?.(error));
      return { account: account.sid, secret: account.auth_token, softphoneKey: await options.makeKey(account.sid) };
    },

    async search(query: { country: string; areaCode?: string; locality?: string; contains?: string; type?: NumberType; abilities?: Ability[]; limit: number }): Promise<OfferedNumber[] | { ok: false; reason: string }> {
      const type = query.type ?? 'local';
      const wants = new Set(query.abilities ?? []);
      try {
        return await available(query.country, type, {
          AreaCode: query.areaCode,
          InLocality: query.locality,
          Contains: query.contains,
          SmsEnabled: wants.has('sms') ? true : undefined,
          MmsEnabled: wants.has('mms') ? true : undefined,
          VoiceEnabled: wants.has('voice') ? true : undefined,
          PageSize: Math.min(Math.max(query.limit, 1), 1000),
        });
      } catch (error) {
        if (error instanceof TwilioError && error.status === 400) return { ok: false, reason: error.message };
        throw error;
      }
    },

    async offered(number: string): Promise<OfferedNumber | null> {
      const parsed = parsePhoneNumberFromString(number);
      const country = parsed?.country;
      if (!parsed || country === undefined || parsed.number !== number) return null;
      const types: NumberType[] = TOLL_FREE.test(number) ? ['toll-free'] : country === 'US' || country === 'CA' ? ['local'] : ['local', 'mobile'];
      for (const type of types) {
        const found = await available(country, type, { Contains: String(parsed.nationalNumber), PageSize: 20 });
        const exact = found.find((n) => n.number === number);
        if (exact) return exact;
      }
      const held = await store.number(number);
      if (held === null || held.numberSid === null) return null;
      try {
        const mine = (await client.call({ method: 'GET', path: `/2010-04-01/Accounts/${held.accountSid}/IncomingPhoneNumbers/${held.numberSid}.json` })) as AvailableJson & { capabilities?: AvailableJson['capabilities'] } | null;
        const own = mine === null ? null : offer({ ...mine, phone_number: number, iso_country: country }, types[0] ?? 'local');
        return own === null ? null : ((await priced([own]))[0] ?? own);
      } catch (error) {
        if (error instanceof TwilioError && error.status === 404) return null;
        throw error;
      }
    },

    async buy(number: string, opts: { account: string; bundleRef: string | null }): Promise<CarrierResult> {
      let got: { sid: string; bought: boolean };
      try {
        got = await purchase(number, opts.account, opts.bundleRef);
      } catch (error) {
        return { ok: false, reason: reasonOf(error) };
      }
      const known = await store.number(number);
      const ref = known !== null && known.accountSid === opts.account && known.numberSid === got.sid ? known.ref : got.sid;
      await store.keepNumber({ number, ref, numberSid: got.sid, accountSid: opts.account, bought: got.bought });
      return { ok: true, ref };
    },

    async release(ref: string): Promise<void> {
      const held = await store.numberByRef(ref);
      if (held === null || held.numberSid === null) return;
      const path = `/2010-04-01/Accounts/${held.accountSid}/IncomingPhoneNumbers/${held.numberSid}.json`;
      try {
        const mine = (await client.call({ method: 'GET', path })) as { emergency_address_sid?: unknown } | null;
        if (typeof mine?.emergency_address_sid === 'string' && mine.emergency_address_sid !== '') await client.call({ method: 'POST', path, form: { EmergencyAddressSid: '' } });
        await client.call({ method: 'DELETE', path });
      } catch (error) {
        if (!(error instanceof TwilioError && error.status === 404)) throw error;
      }
      await store.keepNumber({ ...held, numberSid: null });
    },

    async restore(ref: string, opts: { bundleRef: string | null } = { bundleRef: null }): Promise<boolean> {
      const held = await store.numberByRef(ref);
      if (held === null) return false;
      if (held.numberSid !== null) return true;
      let sid: string;
      try {
        sid = (await purchase(held.number, held.accountSid, opts.bundleRef)).sid;
      } catch (error) {
        if (error instanceof TwilioError && error.status < 500) return false;
        throw error;
      }
      await store.keepNumber({ ...held, numberSid: sid });
      return true;
    },

    async move(ref: string, account: string): Promise<CarrierResult> {
      const held = await store.numberByRef(ref);
      if (held === null || held.numberSid === null) return { ok: false, reason: 'The carrier does not hold this number for us.' };
      if (held.accountSid === account) return { ok: true, ref };
      if ((await parentOf(held.accountSid)) !== (await parentOf(account))) return { ok: false, reason: "The number is under another of our carrier parent accounts than that Sub-account's, and the carrier moves numbers only within one." };
      try {
        await client.call({ method: 'POST', path: `/2010-04-01/Accounts/${held.accountSid}/IncomingPhoneNumbers/${held.numberSid}.json`, form: { AccountSid: account } });
      } catch (error) {
        return { ok: false, reason: reasonOf(error) };
      }
      await store.keepNumber({ ...held, accountSid: account });
      return { ok: true, ref };
    },

    async emergencyAddress(ref: string, address: unknown): Promise<{ ok: true } | { ok: false; reason: string }> {
      const held = await store.numberByRef(ref);
      if (held === null || held.numberSid === null) return { ok: false, reason: 'The carrier does not hold this number for us.' };
      const a = address as PostalAddressLike & { name?: unknown };
      if (!Array.isArray(a.lines) || typeof a.city !== 'string' || typeof a.country !== 'string') return { ok: false, reason: 'The address needs its street, city and country.' };
      try {
        const saved = (await client.call({
          method: 'POST',
          path: `/2010-04-01/Accounts/${held.accountSid}/Addresses.json`,
          form: {
            CustomerName: typeof a.name === 'string' && a.name !== '' ? a.name : (options.emergencyName ?? 'Business location'),
            Street: a.lines[0] ?? '',
            StreetSecondary: a.lines.slice(1).join(', ') || undefined,
            City: a.city,
            Region: a.region ?? '',
            PostalCode: a.postalCode ?? '',
            IsoCountry: a.country,
            EmergencyEnabled: true,
            AutoCorrectAddress: false,
          },
        })) as { sid?: unknown } | null;
        if (typeof saved?.sid !== 'string') return { ok: false, reason: 'The carrier did not keep the address.' };
        await client.call({ method: 'POST', path: `/2010-04-01/Accounts/${held.accountSid}/IncomingPhoneNumbers/${held.numberSid}.json`, form: { EmergencyAddressSid: saved.sid } });
        return { ok: true };
      } catch (error) {
        return { ok: false, reason: reasonOf(error) };
      }
    },

    async lookup(phone: string): Promise<{ lineType: 'mobile' | 'landline' | 'voip' | 'unknown' | 'invalid'; carrier: string | null }> {
      if (!/^\+[1-9]\d{6,14}$/.test(phone)) return { lineType: 'invalid', carrier: null };
      const found = (await client.call({ host: 'lookups', method: 'GET', path: `/v2/PhoneNumbers/${encodeURIComponent(phone)}`, query: { Fields: 'line_type_intelligence' } })) as {
        valid?: unknown;
        line_type_intelligence?: { type?: unknown; carrier_name?: unknown } | null;
      } | null;
      if (found?.valid === false) return { lineType: 'invalid', carrier: null };
      const intel = found?.line_type_intelligence ?? null;
      const type = typeof intel?.type === 'string' ? intel.type : '';
      const lineType = type === 'mobile' ? 'mobile' : type === 'landline' ? 'landline' : type === 'fixedVoip' || type === 'nonFixedVoip' ? 'voip' : 'unknown';
      return { lineType, carrier: typeof intel?.carrier_name === 'string' ? intel.carrier_name : null };
    },
  };
}
