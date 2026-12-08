// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { secrets } from '@mados/db';
import { EXAMPLE_ID, PRINCIPALS, addOwnedFile, contactDisplayName, phoneCountry, placeOf, requireRight, requireStaff } from '@mados/record-core';
import { SEND_LIMIT_CHECK, holdOutsideSendLimit } from '@mados/engine';
import { TEXT_ITEM, UNPRICED, textCountryOf, textItem, textSegments, walletNotSent } from '@mados/shared';
import { ToolError, defineAttemptLimit, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { DETECTION, UNPRICED_CALL, blockGuide, callOutItem, quote, settingsOf } from '../calls.ts';
import {
  askOf,
  ADDRESSES,
  callTool,
  phoneToReach,
  CONFIGURATION,
  CONVERSATIONS_EDIT,
  CONVERSATIONS_VIEW,
  GREETING_FILE,
  GREETING_AUDIO_TYPES,
  PRICES,
  pricedAt,
  pricedFor,
  SEND,
  SETTINGS,
  charge,
  HOLDERS,
  holdOutsideLeg,
  consentFor,
  contactOf,
  e164,
  event,
  given,
  here,
  invalid,
  money,
  notFound,
  nowIso,
  numberAt,
  phoneTool,
  retryKey,
  sendingBusinessOf,
  shownTo,
  LOOKUP_ASK,
  unanswered,
  userOf,
  pricedWith,
  walletBlock,
  type Deps,
} from '../common.ts';
import { NUMBER, callingNumber, canCall, isWhatsApp, numberOf, numbersOf, onOwnCarrier, type NumberData } from '../numbers.ts';
import { SENDER_NAME, ownCarrierSender, routeTo, sendStop, takesReplies, type Sender, type SenderNameData } from '../routes.ts';
import { countryName } from '../routes.ts';
import { CALLS_ADD, dropInConversation } from '../calls.ts';
import { CODE_MASK, forwardingUser, textMobile } from './forwarding.ts';
import { fromCarrierAccount } from './numbers.ts';
import { Block, CountryCode, Drop, DropRecording, Forwarding, Greeting, Id, ListPage, Lookup, PhoneSettings, PhoneNumber, Purpose, Upload, UserPhoneSettings, VerifiedNumber, type PhoneSettings as Settings } from '../schemas.ts';
import { CARRIER_AGAIN, answerKept, byKey, forgetAsk, insert, keepAnswer, list, load, markAsking, markedBy, newestPage, same, save, settleAsk, type Obj, type Where } from '../store.ts';

const PHONE_VIEW = { module: 'phone', action: 'view' } as const;
const PHONE_EDIT = { module: 'phone', action: 'edit' } as const;
const CONTACTS_EDIT = { module: 'contacts', action: 'edit' } as const;


async function senderOf(db: ClientBase, where: Where, id: string): Promise<Sender> {
  const number = await load<NumberData>(db, where, NUMBER, id);
  if (number !== null && !isWhatsApp(number.data)) return { kind: 'number', obj: number };
  const named = await load<SenderNameData>(db, where, SENDER_NAME, id);
  if (named !== null && named.data.status === 'active') return { kind: 'sender-name', obj: named };
  throw notFound();
}

const LOOKUP_DAYS = 30;

interface LookupData {
  phone: string;
  contactId: string;
  lineType: 'mobile' | 'landline' | 'voip' | 'unknown' | 'invalid';
  carrier: string | null;
  checkedAt: string;
  costMicros: number;
}

async function freshLookup(db: ClientBase, where: Where, phone: string, now: number): Promise<Obj<LookupData> | null> {
  const found = await byKey<LookupData>(db, where, 'lookup', phone);
  if (!found) return null;
  return now - Date.parse(found.data.checkedAt) <= LOOKUP_DAYS * 86_400_000 ? found : null;
}

const SAYS_HOW_TO_OPT_OUT = /\b(reply|text|send|respond)\s+(with\s+)?["'\u201c\u2018]?stop\b/i;

const OPT_OUT_LINE = 'Reply STOP to opt out.';
const oneWayLine = (business: string): string => `${business}: replies to this sender are not read. To stop these texts, contact ${business}.`;

async function businessName(context: ToolContext): Promise<string> {
  const { db, place } = here(context);
  const found = await sendingBusinessOf(context, place);
  if (found) return found.name;
  const { rows } = await db.query<{ name: string }>('SELECT name FROM sub_accounts WHERE account_id = $1 AND id = $2', [place.accountId, place.subAccountId]);
  return rows[0]?.name ?? 'this business';
}

export interface UserSettingsData {
  userId: string;
  forwardCalls: z.output<typeof Forwarding> | null;
  forwardTextsTo: string | null;
  verifiedMobile?: string | null;
  forwardTextsCode?: string | null;
  forwardTextsCodeAt?: string | null;
}

const CODE_MS = 10 * 60_000;
const NEW_CODE_MS = 60_000;

export const verified = (d: UserSettingsData) => d.forwardTextsTo !== null && d.verifiedMobile === d.forwardTextsTo;

const userOut = (d: UserSettingsData) => ({ userId: d.userId, forwardCalls: d.forwardCalls, forwardTextsTo: d.forwardTextsTo, forwardTextsVerified: verified(d) });

export async function mobileFree(db: ClientBase, where: Where, userId: string, mobile: string, field: string): Promise<void> {
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('phone.forwarding-mobile:' || $1 || ':' || $2, 0))`, [where.subAccountId, mobile]);
  const taken = (await list<UserSettingsData>(db, where, 'user-settings')).some((s) => s.data.userId !== userId && s.data.forwardTextsTo === mobile && verified(s.data));
  if (taken) throw invalid(field, `Another User here already gets texts forwarded to ${mobile}, so it cannot get yours too.`);
}

export interface VerifiedData {
  number: string;
  status: 'pending' | 'verified' | 'failed';
  ref: string;
  calls?: number;
  flow?: 'spoken' | 'keypad';
  reason?: string | null;
}

const callsOf = (d: VerifiedData) => d.calls ?? (d.ref === '' ? 0 : 1);

const afterCall = (d: VerifiedData, ref: string, flow: 'spoken' | 'keypad'): VerifiedData => ({
  number: d.number,
  status: 'pending',
  ref,
  calls: callsOf(d) + 1,
  ...(flow === 'keypad' ? { flow: 'keypad' as const, reason: null } : {}),
});

interface VerificationAsked {
  ref: string;
  flow: 'spoken' | 'keypad';
  codeId: string | null;
}

const KEYPAD_CODE = 'phone.keypad-code';

const NOT_CONFIRMED = "The carrier's answer to this verification call never reached us, so the number is not called again. Start again with verified-numbers.create for a new call.";

interface DropData {
  contactId: string;
  recordingId: string;
  channelAccountId: string | null;
  messageId: string | null;
  at: string;
  status: 'blocked' | 'queued' | 'delivered' | 'failed';
  statusDetail: string | null;
  blockedReason: string | null;
  carrierRef: string | null;
  from?: string;
  to?: string;
  placedBy?: string | null;
  reservationId?: string | null;
  item?: string;
  amdReservationId?: string | null;
  ownCarrier?: boolean;
}

const hash = (salt: string, code: string) => createHash('sha256').update(`${salt}:${code.trim()}`).digest('hex');
const TRIES = 3;
const NO_TRIES_LEFT = 'No tries are left for this code. Start again with verified-numbers.create for a new call and code.';

const VERIFY_CODES = defineAttemptLimit({
  name: 'verified-numbers.code',
  per: 'place',
  rule: { slowAfter: null, pauseAfter: TRIES, pauseMs: 30 * 86_400_000, quietMs: 30 * 86_400_000 },
  past: 'refuse',
  onPass: 'reset',
  message: NO_TRIES_LEFT,
});

export function settingsTools(deps: Deps): AnyTool[] {
  async function wrongSoFar(db: ClientBase, where: Where, id: string, ref: string): Promise<number> {
    const { rows } = await db.query<{ wrong: number }>(
      'SELECT wrong FROM phone.verification_attempts WHERE sub_account_id = $1 AND account_id = $2 AND verification_id = $3 AND ref = $4',
      [where.subAccountId, where.accountId, id, ref],
    );
    return rows[0]?.wrong ?? 0;
  }

  async function keepCode(db: ClientBase, where: Where, id: string, ref: string, code: string): Promise<void> {
    const salt = randomBytes(16).toString('hex');
    await db.query(
      `INSERT INTO phone.verification_attempts (sub_account_id, account_id, verification_id, ref, wrong, salt, code_hash) VALUES ($1, $2, $3, $4, 0, $5, $6)
       ON CONFLICT (sub_account_id, account_id, verification_id, ref) DO UPDATE SET wrong = 0, salt = EXCLUDED.salt, code_hash = EXCLUDED.code_hash, updated_at = now()`,
      [where.subAccountId, where.accountId, id, ref, salt, hash(salt, code)],
    );
  }

  async function codeMatches(db: ClientBase, where: Where, id: string, ref: string, code: string): Promise<boolean> {
    const { rows } = await db.query<{ salt: string | null; code_hash: string | null }>(
      'SELECT salt, code_hash FROM phone.verification_attempts WHERE sub_account_id = $1 AND account_id = $2 AND verification_id = $3 AND ref = $4',
      [where.subAccountId, where.accountId, id, ref],
    );
    const kept = rows[0];
    if (!kept?.salt || !kept.code_hash) return false;
    const given = Buffer.from(hash(kept.salt, code), 'hex');
    const expected = Buffer.from(kept.code_hash, 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  function showTries(context: ToolContext, where: Where, id: string, ref: string, tried: number): void {
    context.keep(async (db) => {
      await db.query(
        `INSERT INTO phone.verification_attempts (sub_account_id, account_id, verification_id, ref, wrong) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (sub_account_id, account_id, verification_id, ref) DO UPDATE SET wrong = greatest(phone.verification_attempts.wrong, EXCLUDED.wrong), updated_at = now()`,
        [where.subAccountId, where.accountId, id, ref, tried],
      );
    });
  }

  async function tryCode(context: ToolContext, db: ClientBase, where: Where, id: string, ref: string, code: string, field: string, again: string): Promise<void> {
    const key = `${id}:${ref}`;
    const counted = await context.attempts.count(VERIFY_CODES, key).catch((error: unknown) => {
      if (error instanceof ToolError && error.body.code === 'quota_exceeded') throw invalid(field, `No tries are left for this code. ${again}`);
      throw error;
    });
    const tried = 'n' in counted ? counted.n : TRIES;
    if (!(await codeMatches(db, where, id, ref, code))) {
      showTries(context, where, id, ref, tried);
      const left = TRIES - tried;
      throw invalid(field, left > 0 ? `That code is wrong; ${left} ${left === 1 ? 'try is' : 'tries are'} left.` : `That code is wrong, and no tries are left. ${again}`);
    }
    await context.attempts.passed(VERIFY_CODES, key);
  }

  const settingsUpdate = phoneTool({
    name: 'phone-settings.update',
    title: 'Change phone settings',
    description:
      "The Sub-account's phone settings: local presence (calls go from the number nearest the person called), what happens to calls the carrier marks likely spam, whether an outcome is required after outbound calls, automatic lookups before a first text, whether the first text to each Contact from a number ends with \"Reply STOP to opt out.\" (optOutFooter, on by default: US carriers expect opt-out wording in a first message; a sender nobody can reply to keeps its line saying to contact the business either way), high-risk destinations turned on, and how long recordings are kept.",
    input: PhoneSettings.omit({ callCountries: true }).partial(),
    output: PhoneSettings,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: CONFIGURATION,
    examples: [{ likelySpam: 'voicemail' }, { outcomeRequired: true }, { automaticLookups: false }, { optOutFooter: false }, { recordingRetentionDays: 30 }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const current = await settingsOf(db, where);
      const next: Settings = { ...current, ...given(input), ...(input.highRiskCountries ? { highRiskCountries: [...new Set(input.highRiskCountries)].sort() } : {}) };
      if (next.localPresence && !current.localPresence) {
        const voice = (await numbersOf(db, where)).filter((n) => n.data.status === 'active' && n.data.abilities.includes('voice'));
        if (voice.length < 2) throw invalid('localPresence', `Local presence picks between numbers, so it needs at least two voice numbers; this Sub-account has ${voice.length}.`);
      }
      const stored = await byKey<Settings>(db, where, 'settings', 'settings', { lock: true });
      if (same(next, current)) {
        context.activity.keep();
        return next;
      }
      if (stored) await save(context, db, stored, next);
      else await insert(context, db, where, 'settings', next, { key: 'settings' });
      return next;
    },
  });

  const callCountriesSet = phoneTool({
    name: 'phone-settings.call-countries.set',
    title: 'Switch countries on for calls',
    description:
      "The countries this Sub-account may call beyond the carrier's own list (two-letter codes, the whole list each time; empty goes back to the carrier's list). Adding a country answers a warning about toll fraud and switches it on at once.",
    input: z.object({ countries: z.array(z.string().trim().toUpperCase().pipe(CountryCode)).max(250) }),
    output: z.object({ callCountries: z.array(CountryCode), warning: z.string().nullable() }),
    tables: ['phone.objects'],
    actionClass: 'compensatable',
    permission: SETTINGS,
    examples: [{ countries: ['GE'] }, { countries: [] }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const current = await settingsOf(db, where);
      const countries = [...new Set(input.countries)].sort();
      if (same(countries, current.callCountries)) {
        context.activity.keep();
        return { callCountries: countries, warning: null };
      }
      const added = countries.filter((c) => !current.callCountries.includes(c));
      const carrier = deps.carrier;
      const done = carrier.callCountries === undefined ? { ok: true as const } : await fromCarrierAccount(context, deps, (account) => carrier.callCountries?.(account, countries) ?? Promise.resolve({ ok: true as const }));
      if (!done.ok) throw invalid('countries', `The carrier did not change the countries: ${done.reason}`);
      const after = here(context).db;
      const stored = await byKey<Settings>(after, where, 'settings', 'settings', { lock: true });
      const next: Settings = { ...(await settingsOf(after, where)), callCountries: countries };
      if (stored) await save(context, after, stored, next);
      else await insert(context, after, where, 'settings', next, { key: 'settings' });
      const names = added.map((c) => new Intl.DisplayNames(['en'], { type: 'region' }).of(c) ?? c);
      const warning =
        added.length === 0
          ? null
          : `Calls to ${names.join(', ')} are now on. International calls are where toll fraud happens: someone who gets into an account can run up large bills calling premium numbers there. Keep the Wallet's spending caps on, and switch a country off when it is no longer needed.`;
      return { callCountries: countries, warning };
    },
  });

  const userSettings = phoneTool({
    name: 'users.phone-settings.update',
    title: "Change a User's phone settings",
    description:
      "Where a User's calls forward, and the mobile their inbound texts are copied to (replies from it reach the Contact from the business number, through the same consent check). A mobile saved is texted a code, charged as a text, and nothing is copied there, nor replies from it taken, until the code is entered (forwardTextsCode), within 10 minutes and 3 tries; forwardTextsNewCode texts a new one, at most one a minute, and a changed mobile needs its own. Your own by default; another User's needs the right to manage phone settings.",
    input: z.object({ userId: Id.optional(), forwardCalls: Forwarding.partial({ afterSeconds: true }).nullable().optional(), forwardTextsTo: z.string().nullable().optional(), forwardTextsCode: z.string().meta({ writeOnly: true }).optional(), forwardTextsNewCode: z.boolean().optional() }),
    output: UserPhoneSettings,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: PHONE_VIEW,
    consent: true,
    includes: ['consent.check', SEND_LIMIT_CHECK],
    spends: { estimate: (input, price) => ({ ...money(input.forwardTextsCode === undefined && (typeof input.forwardTextsTo === 'string' || input.forwardTextsNewCode === true) ? (pricedAt(pricedWith(deps, price), textItem(input.forwardTextsTo), 1) ?? 0) : 0), description: 'One text with the code to the mobile' }) },
    attemptLimits: [VERIFY_CODES],
    examples: [{ forwardTextsTo: '+12025550188' }, { forwardTextsTo: null }, { forwardCalls: { to: '+12025550188', when: 'unanswered', afterSeconds: 20 } }],
    handler: async (input, context) => {
      const { db, place, where } = here(context);
      const me = userOf(context);
      const userId = input.userId ?? me;
      if (userId === null) throw invalid('userId', 'Say whose settings these are.');
      if (userId !== me) await requireRight(context, place, SETTINGS.module, SETTINGS.action, "changing another User's phone settings");
      if (me === null || userId !== me) await requireStaff(db, place, userId, 'userId');
      if (input.forwardTextsCode !== undefined && (input.forwardTextsTo !== undefined || input.forwardTextsNewCode === true)) throw invalid('forwardTextsCode', 'Enter the code on its own, once the mobile is saved.');
      const found = await byKey<UserSettingsData>(db, where, 'user-settings', userId, { lock: true });
      const current: UserSettingsData = found?.data ?? { userId, forwardCalls: null, forwardTextsTo: null };
      const next: UserSettingsData = { ...current };
      if (input.forwardTextsTo !== undefined) next.forwardTextsTo = input.forwardTextsTo === null ? null : await numberAt(db, placeOf(context.tenant), 'forwardTextsTo', input.forwardTextsTo);
      if (next.forwardTextsTo !== current.forwardTextsTo) {
        next.verifiedMobile = null;
        next.forwardTextsCode = null;
        next.forwardTextsCodeAt = null;
      }
      if (input.forwardCalls !== undefined) {
        if (input.forwardCalls === null) next.forwardCalls = null;
        else {
          const merged = { ...(current.forwardCalls ?? { when: 'unanswered' as const, afterSeconds: 20 }), ...input.forwardCalls };
          if (merged.to === undefined) throw invalid('forwardCalls.to', 'Say where calls forward to.');
          next.forwardCalls = { to: await numberAt(db, placeOf(context.tenant), 'forwardCalls.to', merged.to), when: merged.when ?? 'unanswered', afterSeconds: merged.afterSeconds ?? null };
        }
      }
      const mobile = next.forwardTextsTo;
      const now = context.now();
      const age = next.forwardTextsCodeAt ? now - Date.parse(next.forwardTextsCodeAt) : Infinity;
      if (input.forwardTextsCode !== undefined && !verified(current)) {
        const ref = current.forwardTextsCode;
        if (mobile === null || !found || !ref) throw invalid('forwardTextsCode', 'No code was texted for a forwarding mobile. Save the mobile to get one.');
        if (!(age <= CODE_MS)) throw invalid('forwardTextsCode', 'That code ran out after 10 minutes. Ask for a new code (forwardTextsNewCode).');
        await mobileFree(db, where, userId, mobile, 'forwardTextsCode');
        await tryCode(context, db, where, found.id, ref, input.forwardTextsCode, 'forwardTextsCode', 'Ask for a new code (forwardTextsNewCode).');
        next.verifiedMobile = mobile;
      }
      const asked = input.forwardTextsNewCode === true;
      if (asked && (mobile === null || verified(next))) throw invalid('forwardTextsNewCode', 'There is no forwarding mobile waiting for its code.');
      if (asked && age < NEW_CODE_MS) throw invalid('forwardTextsNewCode', 'A code was texted less than a minute ago. Wait a minute, then ask again.');
      const texting = mobile !== null && !verified(next) && (asked || (input.forwardTextsTo !== undefined && !(age <= CODE_MS)));
      if (texting) {
        await mobileFree(db, where, userId, mobile, 'forwardTextsTo');
        await holdOutsideSendLimit(context, { to: [mobile] });
        const consent = await callTool(context, 'consent.check', { destination: { phone: mobile }, channel: 'sms', purpose: 'informational:verification' });
        const decision = consent.ok ? (consent.data as { allowed?: boolean; message?: string }) : null;
        if (decision?.allowed !== true) throw invalid('forwardTextsTo', `No code can be texted to ${mobile}: ${decision?.message || 'the consent check could not run.'}`);
        next.forwardTextsCode = uuidv7();
        next.forwardTextsCodeAt = new Date(now).toISOString();
      }
      if (same(next, current)) {
        context.activity.keep();
        return userOut(next);
      }
      const saved = found ? await save(context, db, found, next) : await insert(context, db, where, 'user-settings', next, { key: userId });
      if (texting && mobile !== null && next.forwardTextsCode) {
        const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
        await keepCode(db, where, saved.id, next.forwardTextsCode, code);
        const texts = (await numbersOf(db, where)).filter((n) => n.data.status === 'active' && n.data.abilities.includes('sms'));
        const from = texts.find((n) => n.data.default) ?? texts[0];
        if (!from) throw invalid('forwardTextsTo', 'This Sub-account has no number that texts, so no code can be texted to the mobile.');
        const sent = await textMobile(context, db, where, from, { userId, to: mobile, contactId: null, body: `${CODE_MASK} is your code to get ${await businessName(context)}'s texts on this phone. Enter it in your phone settings. If you did not ask for it, ignore this text.` }, null, code);
        if (sent.data.status === 'blocked') throw invalid('forwardTextsTo', `No code can be texted to ${mobile}: ${sent.data.detail ?? 'the send check stopped it.'}`);
      }
      return userOut(saved.data);
    },
  });

  const greeting = phoneTool({
    name: 'voicemail.greeting.set',
    title: 'Set a voicemail greeting',
    description: "A number's voicemail greeting (numberId, which needs the right to manage phone settings) or your own: text read aloud, or an MP3 or WAV recording.",
    input: z.object({ numberId: Id.optional(), text: z.string().optional(), audio: Upload.optional() }),
    output: Greeting,
    tables: ['phone.objects', 'owned_files'],
    actionClass: 'reversible',
    permission: PHONE_VIEW,
    needs: [{ module: SETTINGS.module, action: SETTINGS.action, for: "changing a number's greeting", when: (input) => input.numberId !== undefined }],
    examples: [{ text: 'You have reached Sam. Leave a message.' }, { numberId: EXAMPLE_ID, text: 'You have reached Acme.' }],
    handler: async (input, context) => {
      const { db, place, where } = here(context);
      let owner: { kind: 'number' | 'user'; id: string };
      if (input.numberId !== undefined) {
        owner = { kind: 'number', id: (await numberOf(db, where, input.numberId)).id };
      } else {
        const me = userOf(context);
        if (me === null) throw invalid('numberId', 'Say which number the greeting is for.');
        owner = { kind: 'user', id: me };
      }
      if (input.audio !== undefined && !GREETING_AUDIO_TYPES.includes(input.audio.contentType.toLowerCase())) {
        throw invalid('audio.contentType', `A greeting recording must be MP3 or WAV, not ${input.audio.contentType}.`);
      }
      if (input.audio === undefined && (input.text === undefined || input.text.trim() === '')) throw invalid('text', 'Give the greeting as text or as a recording.');
      const data =
        input.audio !== undefined
          ? { owner, kind: 'recording' as const, text: input.text ?? null, contentType: input.audio.contentType, fileName: input.audio.fileName, contentBase64: input.audio.contentBase64 }
          : { owner, kind: 'text' as const, text: input.text ?? null, contentType: null, fileName: null, contentBase64: null };
      const key = `${owner.kind}:${owner.id}`;
      const found = await byKey<typeof data & { fileId?: string | null }>(db, where, 'greeting', key, { lock: true });
      const out = { owner, kind: data.kind, text: data.text, contentType: data.contentType };
      const had = found?.data.fileId ?? null;
      if (found && same({ ...found.data, fileId: null }, { ...data, fileId: null }) && (data.kind === 'text' || had !== null || deps.files === undefined)) {
        context.activity.keep();
        return out;
      }
      const audio = input.audio;
      const mp3 = audio !== undefined && ['audio/mpeg', 'audio/mp3'].includes(audio.contentType.toLowerCase());
      const file =
        audio !== undefined && deps.files !== undefined
          ? await addOwnedFile(db, place, deps.files, {
              ownerKind: GREETING_FILE,
              ownerId: owner.id,
              name: `greeting.${mp3 ? 'mp3' : 'wav'}`,
              contentType: mp3 ? 'audio/mpeg' : 'audio/wav',
              content: Buffer.from(audio.contentBase64, 'base64'),
              createdBy: { kind: context.tenant.principal.kind, id: context.tenant.principal.id },
            })
          : null;
      const kept = { ...data, fileId: file?.id ?? null };
      if (found) await save(context, db, found, kept);
      else await insert(context, db, where, 'greeting', kept, { key });
      return out;
    },
  });

  const dropRecording = phoneTool({
    name: 'voicemail-drops.recordings.create',
    title: 'Save a voicemail drop recording',
    description: "A recorded message to leave in voicemail boxes. Its script is what it says, and it must name the Sending business.",
    input: z.object({ name: z.string().trim().min(1), script: z.string().min(1), audio: Upload.optional() }),
    output: DropRecording,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: CONFIGURATION,
    examples: [{ name: 'Spring offer', script: 'Hi, this is Acme with our spring offer. Call us back to book.' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const business = await businessName(context);
      if (!input.script.toLowerCase().includes(business.toLowerCase())) {
        throw invalid('script', `A voicemail drop must name the Sending business, ${business}, so the person knows who called.`);
      }
      const made = await insert(context, db, where, 'drop-recording', { name: input.name, script: input.script, hasAudio: input.audio !== undefined });
      return { id: made.id, name: made.data.name, script: made.data.script };
    },
  });

  const dropRecordings = phoneTool({
    name: 'voicemail-drops.recordings.list',
    title: 'List voicemail drop recordings',
    description: 'The recorded messages to leave in voicemail boxes, newest first, each with its script. At most 100 a page.',
    input: z.object(ListPage),
    output: z.object({ recordings: z.array(DropRecording), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: PHONE_VIEW,
    examples: [{}],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const page = await newestPage<{ name: string; script: string }>(db, where, 'drop-recording', input);
      return { recordings: page.items.map((r) => ({ id: r.id, name: r.data.name, script: r.data.script })), cursor: page.cursor };
    },
  });

  const dropSend = phoneTool({
    name: 'voicemail-drops.send',
    title: "Leave a recording in a Contact's voicemail",
    description:
      'Leaves a saved recording in the Contact\'s voicemail without ringing, where the carrier supports it. The consent check runs first: a refused drop comes back blocked with the reason. A drop that cannot be delivered fails; it never rings instead.',
    input: z.object({ contactId: Id, recordingId: Id, channelAccountId: Id.optional(), purpose: Purpose.default('marketing') }),
    output: Drop,
    tables: ['phone.objects'],
    actionClass: 'irreversible',
    permission: SEND,
    needs: [{ module: 'phone', action: 'send', for: 'leaving a recording in a voicemail' }],
    consent: true,
    spends: { estimate: (_input, price) => ({ ...money(blockGuide(pricedWith(deps, price), 'voice.out') + quote(pricedWith(deps, price), DETECTION, 1, 0)), description: 'One voicemail drop: its first minutes, as a call out, and answering machine detection' }) },
    includes: [CALLS_ADD, 'consent.check', SEND_LIMIT_CHECK, ADDRESSES],
    examples: [{ contactId: EXAMPLE_ID, recordingId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const holds: { key: string; item: string; id: string }[] = [];
      const out = (made: Obj<DropData>) => {
        for (const hold of holds) charge(context, `drop:${made.id}${hold.key}`, { item: hold.item, quantity: 0, reservationId: hold.id });
        return dropOut(made);
      };
      const contact = await contactOf(context, input.contactId);
      const recording = await load<{ name: string; script: string }>(db, where, 'drop-recording', input.recordingId);
      if (!recording) throw notFound();
      const number =
        input.channelAccountId !== undefined ? await callingNumber(db, where, input.channelAccountId, deps) : ((await numbersOf(db, where)).find((n) => n.data.default && canCall(n.data, deps.now())) ?? (await numbersOf(db, where)).find((n) => canCall(n.data, deps.now())));
      const base0 = { contactId: contact.id, recordingId: recording.id, messageId: null, at: nowIso(deps), blockedReason: null, carrierRef: null };
      if (!number) {
        const made = await insert<DropData>(context, db, where, 'drop', { ...base0, channelAccountId: null, status: 'failed', statusDetail: 'This Sub-account has no number that can place calls. Buy a voice number.' });
        event(context, 'phone.drop.failed', { dropId: made.id, reason: 'no-number', fix: 'Buy a voice number.' }, made.id);
        return out(made);
      }
      const base = { contactId: contact.id, recordingId: recording.id, channelAccountId: number.id, messageId: null, at: nowIso(deps) };
      const to = await phoneToReach(context, contact.id);
      if (!to) {
        const made = await insert<DropData>(context, db, where, 'drop', { ...base, status: 'failed', statusDetail: 'This Contact has no phone number.', blockedReason: null, carrierRef: null });
        return out(made);
      }
      await holdOutsideSendLimit(context, { to: [to] });
      const item = callOutItem(deps, to, number.data.number);
      const own = onOwnCarrier(number.data);
      const minutes = own || item === UNPRICED_CALL ? null : await context.reserve({ item, units: PRICES.callBlockMinutes });
      if (minutes?.status === 'reserved') holds.push({ key: '', item, id: minutes.id });
      const detection = own || item === UNPRICED_CALL || minutes?.status === 'refused' ? null : await context.reserve({ item: DETECTION, units: 1 });
      if (detection?.status === 'reserved') holds.push({ key: ':amd', item: DETECTION, id: detection.id });
      const held = minutes?.status === 'refused' ? minutes : detection;
      if ((!own && item === UNPRICED_CALL) || (held?.status === 'refused' && held.reason === UNPRICED)) {
        const made = await insert<DropData>(context, db, where, 'drop', { ...base, status: 'blocked', statusDetail: 'Not left: drops to this phone have no price here yet, so none is left there.', blockedReason: 'unpriced', carrierRef: null });
        event(context, 'phone.drop.blocked', { dropId: made.id, contactId: contact.id, reason: 'unpriced' }, made.id);
        return out(made);
      }
      if (held?.status === 'refused') {
        const reason = walletBlock(held.reason);
        const made = await insert<DropData>(context, db, where, 'drop', { ...base, status: 'blocked', statusDetail: walletNotSent(held.reason), blockedReason: reason, carrierRef: null });
        event(context, 'phone.drop.blocked', { dropId: made.id, contactId: contact.id, reason }, made.id);
        return out(made);
      }
      const decision = await consentFor(context, { contactId: contact.id, phone: to, purpose: input.purpose });
      if (!decision.allowed) {
        const made = await insert<DropData>(context, db, where, 'drop', { ...base, status: 'blocked', statusDetail: decision.message || 'The consent check did not allow this drop.', blockedReason: decision.refusal ?? 'consent-unavailable', carrierRef: null });
        event(context, 'phone.drop.blocked', { dropId: made.id, contactId: contact.id, reason: made.data.blockedReason }, made.id);
        return out(made);
      }
      const key = retryKey(context);
      const earlier = key === null ? null : await byKey<DropData>(db, where, 'drop', key, { lock: true });
      const id = earlier?.id ?? uuidv7();
      const pending = { ...base, messageId: null, status: 'queued' as const, statusDetail: null, blockedReason: null, carrierRef: null, from: number.data.number, to, placedBy: userOf(context), reservationId: null };
      if (!earlier) await insert<DropData>(context, db, where, 'drop', pending, { id, key, log: false });
      const script = recording.data.script;
      const sent = earlier ? null : await context.outside(() => deps.carrier.drop({ from: number.data.number, to, script, ...askOf(context) }), CARRIER_AGAIN).catch(unanswered);
      const { db: after } = here(context);
      const kept = await load<DropData>(after, where, 'drop', id, { lock: true });
      if (!kept) throw new Error('a kept drop went missing while the carrier was asked');
      if (sent === null || !sent.ok && 'unknown' in sent) {
        const statusDetail = 'The carrier did not answer, so whether it was left is not known; it is not sent again.';
        const messageId = await dropInConversation(context, { id, contactId: contact.id, channelAccountId: number.id, from: number.data.number, to, at: base.at, status: 'queued', statusDetail, placedBy: userOf(context) });
        const made = await save<DropData>(context, after, kept, { ...pending, messageId, statusDetail }, { made: true });
        event(context, 'phone.drop.sent', { dropId: made.id, contactId: contact.id, status: made.data.status }, made.id);
        return out(made);
      }
      const status = sent.ok ? ('queued' as const) : ('failed' as const);
      const statusDetail = sent.ok ? 'Waiting for the carrier to confirm delivery.' : `The carrier could not leave it: ${sent.reason}`;
      const messageId = await dropInConversation(context, { id, contactId: contact.id, channelAccountId: number.id, from: number.data.number, to, at: base.at, status, statusDetail, placedBy: userOf(context) });
      const heldAs = (key: string) => (sent.ok ? (holds.find((h) => h.key === key)?.id ?? null) : null);
      const made = await save<DropData>(context, after, kept, { ...pending, messageId, status, statusDetail, carrierRef: sent.ok ? sent.ref : null, reservationId: heldAs(''), amdReservationId: heldAs(':amd'), item, ...(own ? { ownCarrier: true } : {}) }, { made: true });
      event(context, 'phone.drop.sent', { dropId: made.id, contactId: contact.id, status: made.data.status }, made.id);
      return sent.ok ? dropOut(made) : out(made);
    },
  });

  const blockCreate = phoneTool({
    name: 'phone-blocks.create',
    title: 'Block a number',
    description: 'Rejects calls from a number and keeps its texts out of the inbox, with no Notification, inbound event or AI reply. It is not a consent withdrawal, and it can be lifted.',
    input: z.object({ number: z.string() }),
    output: Block,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: CONVERSATIONS_EDIT,
    examples: [{ number: '+12025550166' }, { number: '+12025550167' }, { number: '+13125550168' }, { number: '+14155550169' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const number = await numberAt(db, placeOf(context.tenant), 'number', input.number);
      if (await byKey(db, where, NUMBER, number)) throw invalid('number', `${number} is one of this Sub-account's own numbers, and a Sub-account cannot block its own number.`);
      const found = await byKey<{ number: string }>(db, where, 'block', number);
      if (found) {
        context.activity.keep();
        return { id: found.id, number, createdAt: found.createdAt };
      }
      const made = await insert(context, db, where, 'block', { number }, { key: number });
      return { id: made.id, number, createdAt: made.createdAt };
    },
  });

  const blockDelete = phoneTool({
    name: 'phone-blocks.delete',
    title: 'Lift a block',
    description: "Lifts a number's block: its calls ring and its texts arrive again.",
    input: z.object({ id: Id }),
    output: Block,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: CONVERSATIONS_EDIT,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const found = await load<{ number: string }>(db, where, 'block', input.id, { lock: true });
      if (!found) throw notFound();
      await save(context, db, found, found.data, { deletedAt: nowIso(deps) });
      return { id: found.id, number: found.data.number, createdAt: found.createdAt };
    },
  });

  const lookup = phoneTool({
    name: 'phone-lookups.run',
    title: "Look up a Contact's phone",
    description: "Asks the carrier for a phone's line type (mobile, landline or internet), carrier and validity, charged to the Wallet. The result is kept for 30 days; texts to a landline or an invalid number are refused before sending.",
    input: z.object({ contactId: Id, phone: z.string().optional() }),
    output: Lookup,
    tables: ['phone.objects'],
    actionClass: 'irreversible',
    permission: CONTACTS_EDIT,
    spends: { estimate: (_input, price) => ({ ...money(quote(pricedWith(deps, price), 'lookup', 1, PRICES.lookup)), description: 'One carrier lookup' }), reserve: () => ({ item: 'lookup', units: 1 }) },
    examples: [{ contactId: EXAMPLE_ID }, { contactId: EXAMPLE_ID, phone: '+12025550199' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const contact = await contactOf(context, input.contactId);
      const raw = input.phone ?? contact.phone;
      if (!raw) throw invalid('phone', `${contactDisplayName(contact) || 'This Contact'} has no phone number to look up.`);
      const phone = e164(raw, await phoneCountry(db, placeOf(context.tenant)));
      if (phone === null) throw invalid('phone', `${raw} is not a phone number.`);
      const found = await context.outside(() => deps.carrier.lookup(phone), CARRIER_AGAIN);
      const after = here(context).db;
      const [cost = null] = await pricedFor(deps, context.tenant.accountId, [{ item: 'lookup', units: 1 }]);
      const data = { phone, contactId: contact.id, lineType: found.lineType, carrier: found.carrier, checkedAt: nowIso(deps), costMicros: cost ?? quote(deps, 'lookup', 1, PRICES.lookup) };
      const existing = await byKey<typeof data>(after, where, 'lookup', phone, { lock: true });
      if (existing) await save(context, after, existing, data);
      else await insert(context, after, where, 'lookup', data, { key: phone });
      charge(context, `lookup:${context.operationId ?? uuidv7()}`, { quantity: 1 });
      event(context, 'phone.lookup.run', { contactId: contact.id, phone, lineType: found.lineType }, contact.id);
      return { phone, lineType: found.lineType, carrier: found.carrier, checkedAt: data.checkedAt, cost: ((await context.shownPrices?.([LOOKUP_ASK], [money(data.costMicros)])) ?? [money(data.costMicros)])[0] ?? null };
    },
  });

  const verifiedOut = async (db: ClientBase, where: Where, id: string, d: VerifiedData, code: string | null = null) => ({
    id,
    number: d.number,
    status: d.status,
    attemptsLeft: d.status === 'pending' && d.flow !== 'keypad' ? Math.max(TRIES - (await wrongSoFar(db, where, id, d.ref)), 0) : 0,
    calls: callsOf(d),
    flow: d.flow ?? ('spoken' as const),
    code,
    reason: d.reason ?? null,
  });

  async function verificationRetried(context: ToolContext, db: ClientBase, where: Where, found: Obj<VerifiedData>) {
    const asked = answerKept<VerificationAsked>(found);
    const made = found.data.ref === '';
    await settleAsk(db, where, found.id, retryKey(context));
    if (asked === null) {
      const failed = await save(context, db, found, { ...found.data, status: 'failed', calls: callsOf(found.data) + 1, reason: NOT_CONFIRMED }, { made });
      return verifiedOut(db, where, failed.id, failed.data);
    }
    const saved = await save(context, db, found, afterCall(found.data, asked.ref, asked.flow), { made });
    let code: string | null = null;
    if (asked.codeId !== null) {
      code = await secrets.get(db, asked.codeId, KEYPAD_CODE);
      await secrets.delete(db, asked.codeId);
    }
    return verifiedOut(db, where, saved.id, saved.data, code);
  }

  const verifiedCreate = phoneTool({
    name: 'verified-numbers.create',
    title: 'Verify a number for caller ID',
    description: 'Starts verifying a number the business already has elsewhere, such as an office line: the carrier calls it and speaks a code. Once verified it can show on outbound calls, never on texts.',
    input: z.object({ number: PhoneNumber }),
    output: VerifiedNumber,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: PHONE_EDIT,
    consent: true,
    includes: ['consent.check', SEND_LIMIT_CHECK, HOLDERS],
    examples: [{ number: '+12025550155' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      if (await byKey(db, where, NUMBER, input.number)) throw invalid('number', `${input.number} is already one of our numbers, so it needs no verifying.`);
      await holdOutsideLeg(context, input.number);
      const key = retryKey(context);
      const found = await byKey<VerifiedData>(db, where, 'verified-number', input.number, { lock: true });
      if (found && markedBy(found, key)) return verificationRetried(context, db, where, found);
      const kept = found ?? (await insert<VerifiedData & { asking?: string }>(context, db, where, 'verified-number', { number: input.number, status: 'pending', ref: '', ...(key === null ? {} : { asking: key }) }, { key: input.number, log: false }));
      if (found) await markAsking(db, found, key);
      const call = await fromCarrierAccount(context, deps, (account) => deps.carrier.verificationCall(input.number, { account, ...askOf(context) })).catch((error: unknown) => {
        forgetAsk(context, where, kept.id, found ? { mark: key } : 'trash');
        throw error;
      });
      const keypad = call.flow === 'keypad';
      keepAnswer(context, where, kept.id, key, async (on): Promise<VerificationAsked> => {
        if (!keypad) await keepCode(on, where, kept.id, call.ref, call.code);
        return { ref: call.ref, flow: keypad ? 'keypad' : 'spoken', codeId: keypad ? await secrets.put(on, { purpose: KEYPAD_CODE, value: call.code }) : null };
      });
      const after = here(context).db;
      const now = await load<VerifiedData>(after, where, 'verified-number', kept.id, { lock: true });
      if (!now) throw new Error('a kept verified number went missing while the carrier was asked');
      await settleAsk(after, where, now.id, key);
      const saved = await save(context, after, now, afterCall(now.data, call.ref, keypad ? 'keypad' : 'spoken'), { made: found === null });
      if (!keypad) await keepCode(after, where, saved.id, call.ref, call.code);
      return verifiedOut(after, where, saved.id, saved.data, keypad ? call.code : null);
    },
  });

  const verifiedVerify = phoneTool({
    name: 'verified-numbers.verify',
    title: 'Enter the verification code',
    description: 'Enters the code the carrier spoke in its call. Three wrong codes need a new call (verified-numbers.create again).',
    input: z.object({ id: Id, code: z.string() }),
    output: VerifiedNumber,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: PHONE_EDIT,
    attemptLimits: [VERIFY_CODES],
    examples: [{ id: EXAMPLE_ID, code: '123456' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const found = await load<VerifiedData>(db, where, 'verified-number', input.id, { lock: true });
      if (!found) throw notFound();
      if (found.data.status === 'verified') {
        context.activity.keep();
        return verifiedOut(db, where, found.id, found.data);
      }
      if (found.data.flow === 'keypad') throw invalid('code', "This number is verified by typing the code on the phone's keypad when the carrier calls, not here. If the call was missed, start again with verified-numbers.create.");
      await tryCode(context, db, where, found.id, found.data.ref, input.code, 'code', 'Start again with verified-numbers.create for a new call and code.');
      const saved = await save(context, db, found, { ...found.data, status: 'verified' });
      return verifiedOut(db, where, saved.id, saved.data);
    },
  });

  const estimate = phoneTool({
    name: 'phone.sms.estimate',
    title: "Estimate a text's segments and cost",
    description:
      "How many segments a text needs and what it costs before sending, at the price of a segment to the Contact's phone (or to): a text to the UK, a country of the European Union or Georgia costs that country's price. Characters outside the GSM alphabet, such as emoji, shorten each segment. footer is the line the first text to a Contact from a number ends with (conversations.send adds it after the words and an empty line; segments and cost count the words alone): \"Reply STOP to opt out.\", or null when the text already says how to opt out or the Sub-account turned that line off (phone-settings.update's optOutFooter); from a sender the person cannot text back to (a sender name, or a number whose replies do not come back from their country), it names the Sending business and says to contact it instead, whatever the setting. stop says why a text from channelAccountId to the Contact's phone (or to) would stop before the carrier, such as a local number in no approved A2P campaign, a number of another country where the carriers take none, or a sender name waiting for its registration there, with the Needs attention item that offers the fix; conversations.send stops it so. replies: the text asks the person to reply (a double opt-in request, a code to answer), so it goes only from a sender they can text back to: from never names a sender name, and refuse says why channelAccountId cannot take their reply. mms: it goes as an MMS, priced as one (mms.out), so a country's text line without a price does not refuse it; nor does it refuse a text from a number on the Sub-account's own carrier account, whose bill has it.",
    input: z.object({ body: z.string(), contactId: Id.optional(), channelAccountId: Id.optional(), to: z.string().optional(), replies: z.boolean().optional(), mms: z.boolean().optional() }),
    output: z.object({
      segments: z.number().int().nonnegative(),
      encoding: z.enum(['gsm-7', 'ucs-2']),
      cost: z.object({ amountMicros: z.number().int(), currency: z.string() }).nullable().describe('As the caller reads prices: none in a Sub-account its Account rebills, but not texts.'),
      footer: z.string().nullable(),
      stop: z
        .object({
          reason: z.string(),
          attention: z.object({ kind: z.string(), title: z.string(), detail: z.string(), about: z.object({ kind: z.string(), id: z.string() }), fix: z.object({ label: z.string(), tool: z.string().nullable(), input: z.unknown(), url: z.string().nullable() }), right: z.object({ module: z.string(), action: z.string() }).optional() }),
        })
        .nullable(),
      from: z.object({ channelAccountId: Id, name: z.string(), number: z.string(), ownAccount: z.boolean() }).nullable(),
      lookup: z.enum(['needed']).nullable(),
      refuse: z.string().nullable(),
    }),
    tables: [],
    actionClass: 'read',
    permission: CONVERSATIONS_VIEW,
    examples: [{ body: 'Your appointment is tomorrow at 10:00.' }, { body: 'See you soon 😀' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      if (input.channelAccountId !== undefined && (await load(db, where, 'verified-number', input.channelAccountId)) !== null) {
        throw invalid('channelAccountId', 'That is a verified number, which shows on calls only and cannot send texts. Text from one of your numbers.');
      }
      const sender = input.channelAccountId === undefined ? null : await senderOf(db, where, input.channelAccountId);
      const contact = input.contactId === undefined ? null : await contactOf(context, input.contactId);
      const to = input.to ?? contact?.phone ?? null;
      const route = sender === null ? await routeTo(db, where, to, userOf(context), { replies: input.replies === true }) : null;
      const { segments, encoding } = textSegments(input.body, sender !== null ? (sender.kind === 'number' ? sender.obj.data.number : null) : (route?.number ?? null));
      const settings = await settingsOf(db, where);
      const oneWay = sender === null ? route !== null && !route.replies : to === null ? sender.kind === 'sender-name' : !takesReplies(sender, to);
      const footed = contact !== null && !SAYS_HOW_TO_OPT_OUT.test(input.body);
      const footer = !footed ? null : oneWay ? oneWayLine(await businessName(context)) : settings.optOutFooter ? OPT_OUT_LINE : null;
      const stop = sender === null || to === null ? null : await sendStop(db, where, sender, to);
      const number = sender;
      const looked = to === null ? null : await freshLookup(db, where, to, deps.now());
      const lookup = number !== null && to !== null && looked === null && settings.automaticLookups ? ('needed' as const) : null;
      const base = input.mms === true ? 'mms.out' : TEXT_ITEM;
      const item = textItem(to, base);
      const units = input.mms === true ? 1 : Math.max(segments, 1);
      const [priced = null] = await pricedFor(deps, context.tenant.accountId, [{ item, units }]);
      const charged = !(sender !== null && ownCarrierSender(sender));
      const unpriced = charged && item !== base && priced === null;
      const country = to === null ? null : textCountryOf(to);
      const noReply = input.replies === true && sender !== null && to !== null && !takesReplies(sender, to);
      const refuse =
        looked?.data.lineType === 'landline' ? `${to} is a landline, which cannot receive texts. Call it instead.`
        : looked?.data.lineType === 'invalid' ? `${to} is not a valid phone number, as the carrier's lookup found. Check the number.`
        : unpriced ? `Not sent: texts to ${country === null ? 'this country' : countryName(country)} have no price here yet, so they are not sent.`
        : noReply && sender?.kind === 'sender-name' ? `Not sent: this text asks for a reply, and nobody can reply to ${sender.obj.data.name}, a sender name. It needs a number people there can text back to.`
        : noReply ? `Not sent: this text asks for a reply, and carriers ${country === null ? 'there' : `in ${countryName(country)}`} bring no replies back to ${sender?.kind === 'number' ? sender.obj.data.number : 'this sender'}. It needs a number people there can text back to.`
        : null;
      const cost = segments === 0 && input.mms !== true ? 0 : (priced ?? 0);
      const from = route === null ? null : { channelAccountId: route.channelAccountId, name: route.name, number: route.number, ownAccount: ownCarrierSender(route.sender) };
      const ours = money(cost);
      const [shown = null] = (await context.shownPrices?.([{ item, units: priced === null || (segments === 0 && input.mms !== true) ? 0 : units }], [ours])) ?? [ours];
      return { segments, encoding, cost: shown, footer, stop, from, lookup, refuse };
    },
  });

  const lookups = phoneTool({
    name: 'phone-lookups.list',
    title: 'Read the lookups of phones',
    description: "The carrier's lookups of these phones from the last 30 days (line type, carrier, when), which a Contact's phones show: contacts.get reads them. A phone with none is not checked.",
    input: z.object({ phones: z.array(z.string()).max(20).default([]) }),
    output: z.object({ lookups: z.array(Lookup) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    principals: [...PRINCIPALS, 'provider'],
    examples: [{ phones: ['+12025550199'] }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const out: z.input<typeof Lookup>[] = [];
      for (const phone of new Set(input.phones)) {
        const found = await freshLookup(db, where, phone, deps.now());
        if (found) out.push({ phone, lineType: found.data.lineType, carrier: found.data.carrier, checkedAt: found.data.checkedAt, cost: money(found.data.costMicros) });
      }
      const costs = await shownTo(deps, context.tenant, out.map(() => LOOKUP_ASK), out.map((l) => l.cost));
      return { lookups: out.map((l, i) => ({ ...l, cost: costs[i] ?? null })) };
    },
  });

  const inbound = phoneTool({
    name: 'phone.sms.inbound',
    title: 'Screen a text that came to a number',
    description:
      "What becomes of a text someone sent to one of the Sub-account's numbers, which Conversations asks as the carrier's event brings it: blocked when its sender's number is blocked here (phone-blocks.create), so it is kept out of the inbox with no Notification, inbound event or AI reply; fromUser when it comes from the mobile a User forwards texts to and verified, so it is that User's reply (phone.texts.reply), not a Contact's text. A channelAccountId that is not one of our numbers blocks nothing.",
    input: z.object({ channelAccountId: Id, from: z.string().min(1) }),
    output: z.object({ blocked: z.boolean(), fromUser: Id.nullable() }),
    tables: [],
    actionClass: 'read',
    permission: CONVERSATIONS_VIEW,
    principals: [...PRINCIPALS, 'provider'],
    examples: [{ channelAccountId: EXAMPLE_ID, from: '+12025550166' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const number = await load<NumberData>(db, where, NUMBER, input.channelAccountId);
      if (!number) return { blocked: false, fromUser: null };
      const from = e164(input.from);
      if (from === null) return { blocked: false, fromUser: null };
      return { blocked: (await byKey(db, where, 'block', from)) !== null, fromUser: await forwardingUser(db, where, from) };
    },
  });

  const settingsGet = phoneTool({
    name: 'phone-settings.get',
    title: 'Read phone settings',
    description: "The Sub-account's phone settings as phone-settings.update sets them, your own voicemail greeting (null until you set one), and the mobile your texts are forwarded to with whether you verified it (users.phone-settings.update).",
    input: z.object({}),
    output: PhoneSettings.extend({ greeting: Greeting.nullable(), forwardTextsTo: PhoneNumber.nullable(), forwardTextsVerified: z.boolean() }),
    tables: [],
    actionClass: 'read',
    permission: PHONE_VIEW,
    examples: [{}],
    handler: async (_input, context) => {
      const { db, where } = here(context);
      const me = userOf(context);
      const own = me === null ? null : await byKey<{ owner: { kind: 'number' | 'user'; id: string }; kind: 'text' | 'recording'; text: string | null; contentType: string | null }>(db, where, 'greeting', `user:${me}`);
      const mine = me === null ? null : await byKey<UserSettingsData>(db, where, 'user-settings', me);
      return { ...(await settingsOf(db, where)), greeting: own ? { owner: own.data.owner, kind: own.data.kind, text: own.data.text, contentType: own.data.contentType } : null, forwardTextsTo: mine?.data.forwardTextsTo ?? null, forwardTextsVerified: mine ? verified(mine.data) : false };
    },
  });

  const blockList = phoneTool({
    name: 'phone-blocks.list',
    title: 'List blocked numbers',
    description: 'The numbers whose calls are rejected and whose texts are kept out of the inbox, newest first. At most 100 a page.',
    input: z.object(ListPage),
    output: z.object({ blocks: z.array(Block), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: PHONE_VIEW,
    examples: [{}],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const page = await newestPage<{ number: string }>(db, where, 'block', input);
      return { blocks: page.items.map((b) => ({ id: b.id, number: b.data.number, createdAt: b.createdAt })), cursor: page.cursor };
    },
  });

  const verifiedList = phoneTool({
    name: 'verified-numbers.list',
    title: 'List verified caller IDs',
    description: 'The numbers the business verified (or is verifying) to show on outbound calls, newest first, with tries left for one still pending. At most 100 a page.',
    input: z.object(ListPage),
    output: z.object({ verifiedNumbers: z.array(VerifiedNumber), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: PHONE_VIEW,
    examples: [{}],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const page = await newestPage<VerifiedData>(db, where, 'verified-number', input);
      const verifiedNumbers = [];
      for (const v of page.items) verifiedNumbers.push(await verifiedOut(db, where, v.id, v.data));
      return { verifiedNumbers, cursor: page.cursor };
    },
  });

  return [settingsUpdate, callCountriesSet, settingsGet, userSettings, greeting, dropRecording, dropRecordings, dropSend, blockCreate, blockDelete, blockList, lookup, verifiedCreate, verifiedVerify, verifiedList, estimate, lookups, inbound];
}

function dropOut(made: { id: string; data: DropData }) {
  return { id: made.id, contactId: made.data.contactId, recordingId: made.data.recordingId, status: made.data.status, statusDetail: made.data.statusDetail, blockedReason: made.data.blockedReason, messageId: made.data.messageId, awaitingReport: made.data.status === 'queued' && made.data.carrierRef !== null };
}
