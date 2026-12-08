// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, derivedId, mayDo } from '@mados/record-core';
import { wholeAnswerMatches } from '@mados/shared/form-fields';
import { ToolError, sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { numberTypeOf, type BundleRequirements, type CarrierGroup, type ReviewAnswer, type ReviewKind } from '../carrier.ts';
import { monthPrice, offered, offeredCountries } from '../prices.ts';
import { SETTINGS, accountWhere, charge, dbOf, event, guideFee, heldReservation, here, invalid, keptPrice, money, monthItem, notFound, nowIso, phoneTool, pricedBy, pricedFor, retryKey, shownTo, sendingBusinessOf, subAccountsRead, type Deps } from '../common.ts';
import { CONNECT_NUMBER, DEFAULT_RECORDING, EMERGENCY_ADDRESS_COUNTRIES, NUMBER, addNumber, defaultRouting, numberOf, numbersOf, type NumberData, type NumberObj } from '../numbers.ts';
import { CODE_HOURS, brandDetails, brandOut as brandRead, type BrandData } from '../brands.ts';
import { Brand, BrandContact, BrandEntityType, BrandIndustry, BrandStock, BrandType, Bundle, Campaign, Id, ListPage, Money, NumberType, CountryCode, PhoneNumber, Port, PostalAddress, Registration, TollFree, Upload } from '../schemas.ts';
import { CARRIER_AGAIN, byKey, insert, list, load, newestAcross, newestPage, same, save, settleAsk, type Obj, type Where } from '../store.ts';
import { askFree, markAsk } from './brands.ts';
import { campaignsOut, feeGuide, type CampaignData } from './campaigns.ts';
import { fromCarrierAccount } from './numbers.ts';
import type { ClientBase } from 'pg';

const PHONE_VIEW = { module: 'phone', action: 'view' } as const;
const SENDING_BUSINESSES = { module: 'conversations', action: 'manage-settings' } as const;

export const askId = (context: ToolContext): string => retryKey(context) ?? uuidv7();

export interface Reviewed {
  ref: string | null;
  rejectionReason: string | null;
  rejectedField: string | null;
}

export const reviewOf = (answer: ReviewAnswer): Reviewed => ({ ref: answer.ref, rejectionReason: answer.reason, rejectedField: answer.field });

async function sendingBusiness(context: ToolContext, where: Where): Promise<string> {
  if (where.subAccountId === null) throw new Error('a Sending business is found from a Sub-account');
  const found = await sendingBusinessOf(context, { accountId: where.accountId, subAccountId: where.subAccountId });
  return found?.id ?? derivedId('sending-business', where.accountId, where.subAccountId);
}

interface BundleData extends Reviewed {
  sendingBusinessId: string;
  country: string;
  numberType: 'local' | 'mobile' | 'toll-free';
  businessName: string;
  status: 'draft' | 'in-review' | 'approved' | 'rejected';
  address: z.output<typeof PostalAddress> | null;
  documents: { id: string; kind: string; fileName: string }[];
  details?: Record<string, string>;
}

const carrierRefOf = (ref: string | null): string | null => (ref === null || ref === '' || ref.startsWith('refused:') || ref.startsWith('unknown:') ? null : ref);

async function seesFilings(context: ToolContext, where: Where): Promise<boolean> {
  if (where.subAccountId === null) return false;
  return mayDo(context, { accountId: where.accountId, subAccountId: where.subAccountId }, 'phone', 'manage-settings');
}

const bundleWithheld = <T extends object>(out: T) => ({ ...out, address: null, documents: null, details: null });

const brandWithheld = <T extends object>(out: T) => ({ ...out, taxId: null, address: null, contact: null });

const brandHeldWithheld = (data: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = brandWithheld(data);
  const reached = (key: string, field: string) => {
    const value = data[key];
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) out[key] = { ...value, [field]: null };
  };
  reached('authentication', 'email');
  reached('code', 'phone');
  return out;
};

const filingsSeen = new WeakMap<ToolContext, Map<string, Promise<boolean>>>();

function seesFilingsOnce(context: ToolContext, where: Where): Promise<boolean> {
  let byPlace = filingsSeen.get(context);
  if (byPlace === undefined) {
    byPlace = new Map();
    filingsSeen.set(context, byPlace);
  }
  const key = `${where.accountId}:${where.subAccountId ?? ''}`;
  let answer = byPlace.get(key);
  if (answer === undefined) {
    answer = seesFilings(context, where);
    byPlace.set(key, answer);
  }
  return answer;
}

const filingAsSeen =
  (withheld: (data: Record<string, unknown>) => Record<string, unknown>) =>
  async (context: ToolContext, place: Where, snapshot: unknown): Promise<unknown> => {
    if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) return snapshot;
    const data: unknown = (snapshot as Record<string, unknown>)['data'];
    if (data === null || typeof data !== 'object' || Array.isArray(data) || (await seesFilingsOnce(context, place))) return snapshot;
    return { ...snapshot, data: withheld(data as Record<string, unknown>) };
  };

const portWithheld = <T extends object>(data: T) => ({ ...data, accountNumber: null, authorisedName: null, address: null, authorisation: null });

export const bundleLoggedAs = filingAsSeen(bundleWithheld);
export const portLoggedAs = filingAsSeen(portWithheld);
export const brandLoggedAs = filingAsSeen(brandHeldWithheld);

const bundleOut = (b: Obj<BundleData>) => ({
  id: b.id,
  sendingBusinessId: b.data.sendingBusinessId,
  country: b.data.country,
  numberType: b.data.numberType,
  businessName: b.data.businessName,
  status: b.data.status,
  rejectionReason: b.data.rejectionReason,
  rejectedField: b.data.rejectedField,
  address: b.data.address,
  documents: b.data.documents,
  details: b.data.details ?? {},
  carrierRef: carrierRefOf(b.data.ref),
});

const BundleDetails = z
  .record(z.string().min(1).max(100), z.string().max(1000))
  .describe("The business's details the carrier's rules ask (regulatory-bundles.requirements), by their key; the business's name is businessName.");

const detailsOf = (given: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(Object.entries(given).map(([key, value]) => [key, value.trim()] as const).filter(([, value]) => value !== ''));

const typeWords = (numberType: string) => (numberType === 'toll-free' ? 'toll-free' : numberType);

function formOf(pattern: string): string {
  if (pattern.includes('\\+[1-9]')) return 'a phone number in international form, such as +447700900123';
  if (pattern.includes('@')) return 'an email address, such as name@example.com';
  return 'the form the carrier takes';
}

interface BundleCheck {
  country: string;
  numberType: string;
  address: BundleData['address'];
  details: Readonly<Record<string, string>>;
  documents: readonly { kind: string }[];
  given: readonly { kind: string }[];
}

function bundleProblem(rules: BundleRequirements | null, b: BundleCheck): { field: string; message: string } | null {
  const what = `A ${b.country} ${typeWords(b.numberType)} bundle`;
  const where = rules === null ? b.country : rules.addressIn;
  if (!b.address) return { field: 'address', message: where === null ? `${what} needs the business address.` : `${what} needs an address in ${where}.` };
  if (where !== null && b.address.country !== where) return { field: 'address', message: `${what} needs an address in ${where}, not ${b.address.country}.` };
  const fields = (rules?.fields ?? []).filter((f) => f.key !== rules?.nameField);
  for (const key of Object.keys(b.details)) {
    if (!fields.some((f) => f.key === key)) return { field: `details.${key}`, message: `The carrier asks no detail named ${key} for this bundle.${fields.length ? ` It asks: ${fields.map((f) => f.key).join(', ')}.` : ''}` };
  }
  for (const f of fields) {
    const value = b.details[f.key];
    const field = `details.${f.key}`;
    if (value === undefined) {
      const help = f.choices === undefined || f.choices.length === 0 ? f.description.trim() : '';
      if (f.required) return { field, message: `${what} needs ${f.label}${help ? ` (${help})` : ''}.` };
      continue;
    }
    if (f.choices !== undefined && f.choices.length > 0 && !f.choices.includes(value)) return { field, message: `Pick ${f.label} from the answers the carrier lists for it; it does not take "${value}".` };
    if (f.pattern !== undefined && !wholeAnswerMatches(f.pattern, value)) return { field, message: `${f.label} must be ${formOf(f.pattern)}, not ${value}.` };
  }
  const documents = rules?.documents ?? [];
  for (const [i, g] of b.given.entries()) {
    const accepted = documents.flatMap((d) => d.accepted);
    const kind = accepted.find((a) => a.type === g.kind);
    if (kind === undefined) {
      const files = accepted.filter((a) => a.file).map((a) => a.type);
      return { field: `documents.${i}`, message: `The carrier takes no document of kind ${g.kind} in ${what.charAt(0).toLowerCase()}${what.slice(1)}.${files.length ? ` It takes: ${[...new Set(files)].join(', ')}.` : ' It needs no file.'}` };
    }
    if (!kind.file) return { field: `documents.${i}`, message: `${kind.label} is taken from the bundle's address: give no file for it.` };
  }
  for (const d of documents) {
    if (d.accepted.some((a) => !a.file)) continue;
    if (b.documents.some((g) => d.accepted.some((a) => a.type === g.kind))) continue;
    const kinds = d.accepted.map((a) => a.type);
    return { field: 'documents', message: `${what} needs ${d.label}${d.description ? ` (${d.description.trim()})` : ''}: a document of kind ${kinds.join(' or ')}, a PDF, PNG or JPEG.` };
  }
  return null;
}

function unanswered(rules: BundleRequirements | null, details: Readonly<Record<string, string>>): Record<string, string> {
  const answered = rules?.answered ?? {};
  return Object.fromEntries(Object.entries(details).filter(([key]) => answered[key] === undefined));
}

function fromAddress(rules: BundleRequirements | null, documents: readonly { kind: string }[]): string[] {
  return (rules?.documents ?? []).flatMap((d) => {
    if (documents.some((g) => d.accepted.some((a) => a.file && a.type === g.kind))) return [];
    const kind = d.accepted.find((a) => !a.file);
    return kind === undefined ? [] : [kind.type];
  });
}

const bundleStatus = (answer: ReviewAnswer): BundleData['status'] => (answer.status === 'approved' ? 'approved' : answer.status === 'rejected' ? 'rejected' : 'in-review');

const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;
const DOCUMENT_TYPES: readonly (readonly [string, readonly number[]])[] = [
  ['application/pdf', [0x25, 0x50, 0x44, 0x46, 0x2d]],
  ['image/png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  ['image/jpeg', [0xff, 0xd8, 0xff]],
];

type BundleUpload = z.output<typeof Upload> & { kind: string };

function takeDocuments(uploads: readonly BundleUpload[]): BundleUpload[] {
  return uploads.map((u, i) => {
    const bytes = Buffer.from(u.contentBase64, 'base64');
    if (bytes.length === 0) throw invalid(`documents.${i}`, `${u.fileName} is empty.`);
    if (bytes.length > MAX_DOCUMENT_BYTES) throw invalid(`documents.${i}`, `${u.fileName} is ${(bytes.length / 1024 / 1024).toFixed(1)} MB; the carrier takes at most 5 MB a document.`);
    const type = DOCUMENT_TYPES.find(([, head]) => head.every((b, at) => bytes[at] === b))?.[0];
    if (type === undefined) throw invalid(`documents.${i}`, `${u.fileName} is not a PDF, PNG or JPEG file; the carrier takes only those.`);
    return { ...u, contentType: type };
  });
}

const docsOf = (uploads: readonly BundleUpload[]) => uploads.map((u) => ({ id: uuidv7(), kind: u.kind, fileName: u.fileName }));

const bundleDetails = (data: Pick<BundleData, 'country' | 'numberType' | 'businessName' | 'address' | 'details' | 'documents'>, rules: BundleRequirements | null, uploads: readonly BundleUpload[] = []) => ({
  country: data.country,
  numberType: data.numberType,
  businessName: data.businessName,
  address: data.address,
  details: { ...(data.details ?? {}), ...(rules?.nameField ? { [rules.nameField]: data.businessName } : {}) },
  documents: uploads.map((u) => ({ kind: u.kind, fileName: u.fileName, contentType: u.contentType, contentBase64: u.contentBase64 })),
  fromAddress: fromAddress(rules, data.documents),
});

function addressFiled(address: { city: string; region: string | null; postalCode: string | null; country: string } | null | undefined, options: { region: boolean }, field = 'address'): void {
  if (!address) return;
  if (address.city.trim() === '') throw invalid(`${field}.city`, 'The address needs its city, as the carriers file it.');
  if ((address.postalCode ?? '').trim() === '') throw invalid(`${field}.postalCode`, 'The address needs its postal code, as the carriers file it.');
  if (options.region && (address.country === 'US' || address.country === 'CA') && (address.region ?? '').trim() === '') {
    throw invalid(`${field}.region`, `A ${address.country === 'US' ? 'US address needs its state' : 'Canadian address needs its province'}, as the carriers check it.`);
  }
}

const reviewStatus = (answer: ReviewAnswer): 'pending' | 'approved' | 'rejected' => answer.status;

const TollFreeBusiness = z.object({
  name: z.string().trim().min(1).optional(),
  website: z.string().trim().min(1).optional(),
  address: PostalAddress.optional(),
  contact: z.object({ name: z.string(), email: z.string(), phone: PhoneNumber }).optional(),
  type: z.enum(['corporation', 'llc', 'partnership', 'co-operative', 'non-profit', 'sole-proprietorship', 'government', 'public']).optional(),
  registrationNumber: z.string().trim().min(1).optional().describe('The tax or company registration number.'),
});

interface PortData extends Reviewed {
  numbers: string[];
  carrier: string;
  accountNumber: string;
  authorisedName: string;
  address: z.output<typeof PostalAddress>;
  authorisation: string;
  status: 'submitted' | 'in-progress' | 'completed' | 'rejected' | 'cancelled';
  channelAccountIds: string[];
  submittedAt: string;
}

const portOut = (p: Obj<PortData>) => ({
  id: p.id,
  numbers: p.data.numbers,
  status: p.data.status,
  rejectionReason: p.data.rejectionReason,
  rejectedField: p.data.rejectedField,
  channelAccountIds: p.data.channelAccountIds,
  submittedAt: p.data.submittedAt,
});

async function addPorted(context: ToolContext, where: Where, number: string, ref: string, deps: Deps): Promise<{ ok: true; id: string }> {
  const { db } = here(context);
  const existing = await byKey<NumberData>(db, where, NUMBER, number);
  if (existing?.data.status === 'active') return { ok: true, id: existing.id };
  const first = (await numbersOf(db, where)).length === 0;
  const country = number.startsWith('+1') ? 'US' : 'GB';
  const type = numberTypeOf(number);
  const data: NumberData = {
    number,
    name: number,
    country,
    type,
    abilities: ['sms', 'mms', 'voice'],
    source: 'ported',
    ownProviderId: null,
    status: 'active',
    releasedAt: null,
    monthlyPriceMicros: await keptPrice(deps, where.accountId, { type, country, monthlyPriceMicros: 1_150_000 }),
    emergencyAddress: null,
    routing: defaultRouting(null),
    forwarding: null,
    recording: DEFAULT_RECORDING,
    campaignId: null,
    displayName: null,
    userIds: [],
    default: first,
    region: null,
    bundleId: null,
    carrierRef: ref,
    tollFree: null,
    lastRang: null,
  };
  return { ok: true, id: (await addNumber(context, db, where, data, deps)).id };
}

export type PortedRefs = Readonly<Record<string, { ok: true; ref: string } | { ok: false; reason: string }>>;

/** @outside */
export async function takePorted(deps: Deps, account: string, numbers: readonly string[]): Promise<PortedRefs> {
  const out: Record<string, { ok: true; ref: string } | { ok: false; reason: string }> = {};
  for (const number of numbers) out[number] = await deps.carrier.buy(number, { account, bundleRef: null });
  return out;
}

export async function completePort<T extends { status: string; channelAccountIds: string[]; rejectionReason: string | null; rejectedField: string | null }>(
  context: ToolContext,
  where: Where,
  numbers: readonly string[],
  port: T,
  deps: Deps,
  refs: PortedRefs,
): Promise<T> {
  const ids: string[] = [];
  for (const [i, number] of numbers.entries()) {
    const taken = refs[number] ?? { ok: false as const, reason: 'The carrier did not say it holds it.' };
    if (!taken.ok) return { ...port, status: 'rejected', channelAccountIds: ids, rejectionReason: `The carrier could not port ${number} in: ${taken.reason}`, rejectedField: `numbers.${i}` };
    ids.push((await addPorted(context, where, number, taken.ref, deps)).id);
  }
  return { ...port, status: 'completed', channelAccountIds: ids };
}

export function registrationTools(deps: Deps): AnyTool[] {
  function submitReview(context: ToolContext, kind: ReviewKind, subject: string, details: Record<string, unknown>, options: { group?: CarrierGroup; keepFirst?: boolean } = {}): Promise<ReviewAnswer> {
    const id = askId(context);
    return fromCarrierAccount(context, deps, (account) => deps.carrier.submit(kind, subject, details, { account, id }), options);
  }

  async function submitBundle(context: ToolContext, data: BundleData, given: readonly BundleUpload[]): Promise<ReviewAnswer> {
    const id = askId(context);
    const asked = await fromCarrierAccount(context, deps, async (account): Promise<{ ok: true; answer: ReviewAnswer } | { ok: false; field: string; message: string }> => {
      const rules = await deps.carrier.requirements({ country: data.country, numberType: data.numberType });
      const details = unanswered(rules, data.details ?? {});
      const problem = bundleProblem(rules, { country: data.country, numberType: data.numberType, address: data.address, details, documents: data.documents, given });
      if (problem !== null) return { ok: false, ...problem };
      return { ok: true, answer: await deps.carrier.submit('regulatory-bundle', data.businessName, bundleDetails({ ...data, details }, rules, given), { account, id }) };
    });
    if (!asked.ok) throw invalid(asked.field, asked.message);
    return asked.answer;
  }

  async function again<T>(context: ToolContext, kind: string, id: string): Promise<{ db: ClientBase; obj: Obj<T> }> {
    const { db, where } = here(context);
    const obj = await load<T>(db, where, kind, id, { lock: true });
    if (!obj) throw notFound();
    return { db, obj };
  }

  const bundleCreate = phoneTool({
    name: 'regulatory-bundles.create',
    title: 'Submit a regulatory bundle',
    description:
      "What the carrier's rules for a country and number type ask before numbers there can be bought (regulatory-bundles.requirements): the Sending business's name and details, an address in the place they name, and the documents, each a PDF, PNG or JPEG of at most 5 MB (one the carrier takes from the address alone needs no file). One approved bundle serves every number of that type in that country for the Sending business.",
    input: z.object({
      country: CountryCode,
      numberType: NumberType,
      businessName: z.string().min(1),
      address: PostalAddress.optional(),
      details: BundleDetails.default({}),
      documents: z.array(Upload.extend({ kind: z.string().min(1).describe('The kind of document, as regulatory-bundles.requirements names it.') })).default([]),
    }),
    output: Bundle,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SETTINGS,
    examples: [
      {
        country: 'GB',
        numberType: 'local',
        businessName: 'Acme Ltd',
        address: { lines: ['1 High Street'], city: 'London', region: null, postalCode: 'EC1A 1AA', country: 'GB' },
        documents: [{ kind: 'proof-of-address', fileName: 'utility-bill.pdf', contentType: 'application/pdf', contentBase64: 'JVBERi0=' }],
      },
    ],
    handler: async (input, context) => {
      const { where } = here(context);
      addressFiled(input.address, { region: false });
      const uploads = takeDocuments(input.documents);
      const sendingBusinessId = await sendingBusiness(context, where);
      const data: BundleData = {
        sendingBusinessId,
        country: input.country,
        numberType: input.numberType,
        businessName: input.businessName,
        status: 'draft',
        address: input.address ?? null,
        documents: docsOf(uploads),
        details: detailsOf(input.details),
        ref: null,
        rejectionReason: null,
        rejectedField: null,
      };
      const answer = await submitBundle(context, data, uploads);
      const made = await insert<BundleData>(context, here(context).db, where, 'bundle', { ...data, status: bundleStatus(answer), ...reviewOf(answer) });
      return bundleOut(made);
    },
  });

  const bundleUpdate = phoneTool({
    name: 'regulatory-bundles.update',
    title: 'Correct a regulatory bundle',
    description:
      "Changes a bundle's business name, address or details (each detail given replaces its own, an empty one clears it) or replaces its documents (each a PDF, PNG or JPEG of at most 5 MB), and submits it again unless submit is false, checked against the carrier's rules as regulatory-bundles.create is.",
    input: z.object({
      id: Id,
      businessName: z.string().trim().min(1).optional().describe("The business's name, where the carrier found the one filed wrong."),
      address: PostalAddress.optional(),
      details: BundleDetails.optional(),
      documents: z.array(Upload.extend({ kind: z.string().min(1) })).optional(),
      submit: z.boolean().default(true),
    }),
    output: Bundle,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SETTINGS,
    examples: [{ id: EXAMPLE_ID, documents: [{ kind: 'proof-of-address', fileName: 'bank-statement.pdf', contentType: 'application/pdf', contentBase64: 'JVBERi0=' }] }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const bundle = await load<BundleData>(db, where, 'bundle', input.id, { lock: true });
      if (!bundle) throw notFound();
      const next: BundleData = { ...bundle.data };
      const uploads = input.documents === undefined ? undefined : takeDocuments(input.documents);
      if (input.businessName !== undefined) next.businessName = input.businessName;
      if (input.address !== undefined) next.address = input.address;
      if (input.address !== undefined) addressFiled(input.address, { region: false });
      if (input.details !== undefined) next.details = detailsOf({ ...(bundle.data.details ?? {}), ...input.details });
      if (uploads !== undefined) {
        const given = docsOf(uploads).map((g) => bundle.data.documents.find((d) => d.kind === g.kind && d.fileName === g.fileName) ?? g);
        next.documents = [...bundle.data.documents.filter((d) => !given.some((g) => g.kind === d.kind)), ...given];
      }
      const unchanged = sameValue(next, bundle.data) && (bundle.data.status === 'in-review' || bundle.data.status === 'approved');
      if (!input.submit || unchanged) {
        if (sameValue(next, bundle.data)) {
          context.activity.keep();
          return bundleOut(bundle);
        }
        return bundleOut(await save(context, db, bundle, next));
      }
      addressFiled(next.address, { region: false });
      const answer = await submitBundle(context, next, uploads ?? []);
      const now = await again<BundleData>(context, 'bundle', bundle.id);
      return bundleOut(await save(context, now.db, now.obj, { ...next, ...reviewOf(answer), status: bundleStatus(answer) }));
    },
  });

  const bundleGet = phoneTool({
    name: 'regulatory-bundles.get',
    title: 'Read a regulatory bundle',
    description: "A bundle's status, and the carrier's reason in plain words with the field at fault when it was rejected.",
    input: z.object({ id: Id }),
    output: Bundle,
    tables: [],
    actionClass: 'read',
    permission: PHONE_VIEW,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const bundle = await load<BundleData>(db, where, 'bundle', input.id);
      if (!bundle) throw notFound();
      return (await seesFilings(context, where)) ? bundleOut(bundle) : bundleWithheld(bundleOut(bundle));
    },
  });

  const bundleList = phoneTool({
    name: 'regulatory-bundles.list',
    title: 'List regulatory bundles',
    description: "The Sub-account's regulatory bundles, newest first, or one country's, each with its status and the carrier's reason when it was rejected. At most 100 a page.",
    input: z.object({ country: CountryCode.optional(), ...ListPage }),
    output: z.object({ bundles: z.array(Bundle), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: PHONE_VIEW,
    examples: [{}, { country: 'GB' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const page = await newestPage<BundleData>(db, where, 'bundle', input, input.country === undefined ? undefined : { field: 'country', value: input.country });
      const filed = await seesFilings(context, where);
      return { bundles: page.items.map((b) => (filed ? bundleOut(b) : bundleWithheld(bundleOut(b)))), cursor: page.cursor };
    },
  });

  const countries = phoneTool({
    name: 'phone-numbers.countries',
    title: 'Countries we sell numbers in',
    description:
      "The countries numbers can be bought in, each with the number types offered there, their monthly price (null to a Sub-account its Account rebills, but not numbers) and whether the carrier's rules ask a regulatory bundle before one can be bought (bundle), and the documents those bundles need by the carrier's names, or null where no number there needs a bundle; and whether a voice number there needs an emergency address with the carrier before it places calls (emergencyAddress: phone-numbers.buy takes it as emergencyAddress). regulatory-bundles.requirements says everything a bundle asks.",
    input: z.object({}),
    output: z.object({
      countries: z.array(
        z.object({
          country: CountryCode,
          types: z.array(z.object({ type: NumberType, monthlyPrice: Money.nullable(), bundle: z.boolean() })),
          bundleDocuments: z.array(z.string()).nullable(),
          emergencyAddress: z.boolean(),
        }),
      ),
    }),
    tables: [],
    actionClass: 'read',
    permission: PHONE_VIEW,
    examples: [{}],
    handler: async (_input, context) => {
      const pairs = offeredCountries().flatMap((country) => NumberType.options.filter((type) => offered(country, type)).map((type) => ({ country, type })));
      const rules = await context.outside(() => Promise.all(pairs.map((p) => deps.carrier.requirements({ country: p.country, numberType: p.type }))), CARRIER_AGAIN);
      const ruleOf = (country: string, type: string) => rules[pairs.findIndex((p) => p.country === country && p.type === type)] ?? null;
      const asks = pairs.map((p) => ({ item: monthItem(p.type, p.country, pricedBy(deps)), units: 1 }));
      const ours = await pricedFor(deps, context.tenant.accountId, asks);
      const months = await shownTo(deps, context.tenant, asks, pairs.map((p, i) => money(ours[i] ?? monthPrice(p.type))));
      const monthOf = (country: string, type: string) => months[pairs.findIndex((p) => p.country === country && p.type === type)] ?? null;
      return {
        countries: offeredCountries().map((country) => {
          const types = NumberType.options.filter((type) => offered(country, type)).map((type) => ({ type, monthlyPrice: monthOf(country, type), bundle: ruleOf(country, type) !== null }));
          const needing = types.filter((t) => t.bundle).map((t) => ruleOf(country, t.type));
          return {
            country,
            types,
            bundleDocuments: needing.length === 0 ? null : [...new Set(needing.flatMap((r) => (r?.documents ?? []).map((d) => d.key)))],
            emergencyAddress: EMERGENCY_ADDRESS_COUNTRIES.has(country),
          };
        }),
      };
    },
  });

  const requirements = phoneTool({
    name: 'regulatory-bundles.requirements',
    title: 'What a regulatory bundle asks',
    description:
      "What the carrier's rules ask of a business's regulatory bundle before numbers of this type in this country can be bought, read from the carrier: whether one is needed, each detail by its key with the carrier's own label and help (required or not, the only answers it takes, the form it must have), where the address must be, and each document with the kinds the carrier accepts for it (file false: the carrier takes it from the address, nothing to upload). The business's name is businessName, never a detail.",
    input: z.object({ country: CountryCode, numberType: NumberType }),
    output: z.object({
      needed: z.boolean(),
      fields: z.array(z.object({ key: z.string(), label: z.string(), description: z.string(), required: z.boolean(), choices: z.array(z.string()).nullable(), pattern: z.string().nullable() })),
      addressIn: CountryCode.nullable().describe('The country the address must be in, or null for anywhere.'),
      documents: z.array(z.object({ key: z.string(), label: z.string(), description: z.string(), accepted: z.array(z.object({ kind: z.string(), label: z.string(), file: z.boolean() })) })),
    }),
    tables: [],
    actionClass: 'read',
    permission: PHONE_VIEW,
    examples: [{ country: 'GB', numberType: 'mobile' }],
    handler: async (input, context) => {
      const rules = await context.outside(() => deps.carrier.requirements({ country: input.country, numberType: input.numberType }), CARRIER_AGAIN);
      if (rules === null) return { needed: false, fields: [], addressIn: null, documents: [] };
      return {
        needed: true,
        fields: rules.fields
          .filter((f) => f.key !== rules.nameField)
          .map((f) => ({ key: f.key, label: f.label, description: f.description, required: f.required, choices: f.choices ?? null, pattern: f.pattern ?? null })),
        addressIn: rules.addressIn,
        documents: rules.documents.map((d) => ({ key: d.key, label: d.label, description: d.description, accepted: d.accepted.map((a) => ({ kind: a.type, label: a.label, file: a.file })) })),
      };
    },
  });

  const confirmsBy = (): 'code' | 'reply' => deps.carrier.soleProprietorConfirms ?? 'code';
  const brandOut = (b: Obj<BrandData>) => brandRead(b, confirmsBy(), deps.now());
  const brandFee = (type: BrandType) => guideFee(deps, `a2p.brand.${type}`) ?? 0;
  const feeShown = async <B extends { type: BrandType; fee: z.output<typeof Money> | null }>(context: ToolContext, b: B): Promise<B> => ({ ...b, fee: (await shownTo(deps, context.tenant, [{ item: `a2p.brand.${b.type}`, units: 1 }], [b.fee]))[0] ?? null });

  function brandFiled(b: Pick<BrandData, 'type' | 'address' | 'taxId' | 'stock' | 'entityType'>): void {
    if (!b.address) throw invalid('address', 'An A2P brand needs the business address.');
    addressFiled(b.address, { region: true });
    if (b.type === 'sole-proprietor' && b.taxId !== null && b.taxId.trim() !== '') {
      throw invalid('taxId', 'A business with an EIN registers as standard or low-volume, even as a sole proprietorship: the carriers verify it by its tax id. A sole proprietor brand is for a person without one.');
    }
    if (b.type !== 'sole-proprietor' && !b.taxId) throw invalid('taxId', `A ${b.type === 'standard' ? 'standard' : 'low-volume standard'} brand needs the business tax id. A business without one registers as a sole proprietor.`);
    if (b.type !== 'sole-proprietor' && b.entityType === undefined) {
      throw invalid('entityType', "Give the business's legal form as its tax registration shows it: a sole proprietorship (with an EIN), an LLC (a single-member one too), a corporation, a partnership, a co-operative, a non-profit or a government body.");
    }
    if (b.type === 'sole-proprietor' && b.address.country !== 'US' && b.address.country !== 'CA') {
      throw invalid('address.country', 'A sole proprietor brand is only for a person in the US or Canada without a tax id. Register a business elsewhere as a low-volume standard or standard brand, with its registration number.');
    }
    if (b.type === 'sole-proprietor' && b.stock !== undefined) throw invalid('stock', 'A sole proprietor has no stock listing; a public company registers as a standard or low-volume standard brand.');
  }

  function waitingFor(d: BrandData): Pick<BrandData, 'code' | 'authentication'> {
    const now = deps.now();
    const textsNow = d.type === 'sole-proprietor' && confirmsBy() === 'code';
    return {
      code: textsNow ? { phone: d.contact.phone, sentAt: new Date(now).toISOString(), expiresAt: new Date(now + CODE_HOURS * 3_600_000).toISOString(), resends: 0 } : null,
      authentication: d.stock === undefined ? null : { status: 'pending', email: d.contact.email, retries: d.authentication?.retries ?? 0 },
    };
  }

  const brandCreate = phoneTool({
    name: 'a2p-brands.create',
    title: 'Register an A2P brand',
    description:
      "Registers the Sending business's A2P brand, needed before texting US numbers from local numbers: its type (a2p-brands.types says each one's fee and limits), legal name, tax id (not for a sole proprietor), address, website and contact, and a public company's stock listing. A sole proprietor confirms by the carrier's text to their mobile; a public company by Authentication+, an email to the contact. The carrier group is picked by brand type and never changes. The fee is held in the Wallet and charged once the brand reaches The Campaign Registry (given back if it never does).",
    input: z.object({
      type: BrandType.describe("standard: vetted, for more than about 6,000 texts a day; low-volume: a business with a tax id sending fewer, not vetted (the choice for most small businesses); sole-proprietor: a person trading without a tax id, in the US or Canada (an owner with an EIN registers a standard or low-volume brand, even as a sole proprietorship). a2p-brands.types says each one's fee and limits."),
      legalName: z.string().min(1),
      taxId: z.string().optional(),
      address: PostalAddress.optional(),
      website: z.string().optional(),
      contact: BrandContact,
      entityType: BrandEntityType.optional().describe("The business's legal form, as its tax registration shows it: needed for a standard or low-volume brand (a sole proprietorship with an EIN gives sole-proprietorship; a single-member LLC, llc)."),
      industry: BrandIndustry.optional(),
      stock: BrandStock.optional(),
      shareFrom: Id.optional(),
    }),
    output: Brand,
    tables: ['phone.objects'],
    actionClass: 'compensatable',
    permission: SETTINGS,
    spends: {
      estimate: (input) => ({ ...money(brandFee(input.type)), description: "The A2P brand registration fee: the carrier's current fee, settled at what it bills" }),
      reserve: (input) => (input.shareFrom !== undefined ? null : { item: `a2p.brand.${input.type}`, units: 1 }),
    },
    examples: [
      {
        type: 'low-volume',
        legalName: 'Acme LLC',
        taxId: '12-3456789',
        address: { lines: ['1 Main Street'], city: 'Washington', region: 'DC', postalCode: '20001', country: 'US' },
        contact: { name: 'Pat', email: 'pat@example.com', phone: '+12025550161' },
        entityType: 'llc',
      },
      {
        type: 'standard',
        legalName: 'Acme Corporation',
        taxId: '12-3456789',
        address: { lines: ['1 Main Street'], city: 'Washington', region: 'DC', postalCode: '20001', country: 'US' },
        contact: { name: 'Pat', email: 'pat@example.com', phone: '+12025550161' },
        entityType: 'corporation',
        stock: { exchange: 'NASDAQ', ticker: 'ACME' },
      },
    ],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const sendingBusinessId = await sendingBusiness(context, where);
      if (input.shareFrom !== undefined) {
        const shared = await load<BrandData>(db, where, 'brand', input.shareFrom);
        if (!shared || shared.data.sendingBusinessId !== sendingBusinessId) throw notFound();
        return brandOut(shared);
      }
      const data: BrandData = {
        sendingBusinessId,
        type: input.type,
        legalName: input.legalName,
        taxId: input.taxId ?? null,
        address: input.address ?? null,
        website: input.website ?? null,
        contact: input.contact,
        ...(input.entityType === undefined ? {} : { entityType: input.entityType }),
        ...(input.industry === undefined ? {} : { industry: input.industry }),
        ...(input.stock === undefined ? {} : { stock: input.stock }),
        status: 'draft',
        carrierGroup: input.type === 'sole-proprietor' ? 'light' : 'standard',
        feeMicros: brandFee(input.type),
        ref: null,
        rejectionReason: null,
        rejectedField: null,
        asks: { vettings: 0, authentications: 0, appeals: 0, resubmissions: 0 },
        filedAt: new Date(deps.now()).toISOString(),
      };
      brandFiled(data);
      const answer = await submitReview(context, 'a2p-brand', input.legalName, brandDetails(data), { group: data.carrierGroup, keepFirst: true });
      const filed = answer.status !== 'rejected';
      const id = uuidv7();
      const item = `a2p.brand.${input.type}`;
      const owed = !filed || answer.mock === true ? 0 : answer.status === 'approved' ? 1 : null;
      const hold = owed === null ? { reservationId: heldReservation(context)?.id ?? null, item, key: `a2p-brand:${id}` } : null;
      const made = await insert<BrandData>(context, here(context).db, where, 'brand', {
        ...data,
        status: input.type === 'sole-proprietor' && filed && confirmsBy() === 'code' ? 'awaiting-code' : reviewStatus(answer),
        ...reviewOf(answer),
        ...(filed ? waitingFor(data) : {}),
        feeHold: hold,
        feeCharged: filed && owed !== null,
      }, { id });
      if (owed !== null) charge(context, `a2p-brand:${made.id}`, { item, quantity: owed });
      event(context, 'phone.brand.registered', { brandId: made.id, type: input.type }, made.id);
      return brandOut(made);
    },
  });

  const brandUpdate = phoneTool({
    name: 'a2p-brands.update',
    title: 'Correct an A2P brand',
    description:
      "Corrects a brand's details (each given replaces its own), confirms a sole proprietor's one-time code where the carrier takes codes, or resubmits a brand the carriers rejected once its details are fixed (resubmit). The carrier reviews a resubmitted brand again on the same registration: Twilio takes three resubmissions and refuses a fourth, which its support takes. Resubmitting adds no fee of its own; a brand whose registration fee was not charged yet (its first filing never reached The Campaign Registry) has that fee held, and charged once it reaches the Registry. A resubmission or a code files the brand with the carrier again, which is not undone. A suspended brand is not resubmitted. Its type and carrier group never change here (a2p-brands.upgrade vets a low-volume brand).",
    input: z.object({
      id: Id,
      legalName: z.string().min(1).optional(),
      taxId: z.string().optional(),
      address: PostalAddress.optional(),
      website: z.string().optional(),
      contact: BrandContact.optional(),
      entityType: BrandEntityType.optional(),
      industry: BrandIndustry.optional(),
      stock: BrandStock.nullable().optional().describe('The stock listing, filed with a resubmission; null takes it off (a company that is not listed).'),
      code: z.string().optional(),
      resubmit: z.boolean().default(false),
    }),
    output: Brand,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SETTINGS,
    spends: {
      estimate: (input) => ({
        ...money(0),
        description: input.resubmit === true ? "Resubmitting adds no fee of its own; a brand whose registration fee was not charged yet (its first filing never reached The Campaign Registry) has that fee held (the carrier's current fee), and charged once it reaches the Registry" : 'Correcting a brand costs nothing',
      }),
    },
    examples: [{ id: EXAMPLE_ID, website: 'https://acme.example' }, { id: EXAMPLE_ID, taxId: '12-3456789', resubmit: true }, { id: EXAMPLE_ID, code: '123456' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const brand = await load<BrandData>(db, where, 'brand', input.id, { lock: true });
      if (!brand) throw notFound();
      if (input.code !== undefined || input.resubmit) askFree(context, deps, brand);
      let mark: string | null = null;
      const next: BrandData = { ...brand.data };
      if (input.legalName !== undefined) next.legalName = input.legalName;
      if (input.taxId !== undefined) next.taxId = input.taxId;
      if (input.address !== undefined) next.address = input.address;
      if (input.address !== undefined) addressFiled(input.address, { region: true });
      if (input.website !== undefined) next.website = input.website;
      if (input.contact !== undefined) next.contact = input.contact;
      if (input.entityType !== undefined) next.entityType = input.entityType;
      if (input.industry !== undefined) next.industry = input.industry;
      if (input.stock === null) delete next.stock;
      else if (input.stock !== undefined) next.stock = input.stock;
      if (input.stock !== undefined && !sameValue(next.stock ?? null, brand.data.stock ?? null) && !input.resubmit) throw invalid('stock', 'The stock listing is filed with the brand: change it when resubmitting a rejected brand.');
      if (input.code !== undefined) {
        if (brand.data.status !== 'awaiting-code') throw invalid('code', 'This brand is not waiting for a code.');
        if (confirmsBy() === 'reply') throw invalid('code', `The carrier confirms a sole proprietor by a reply to its text, not by a code: reply YES to the text sent to ${brand.data.contact.phone}, or send it again (a2p-brands.code.resend).`);
        const ref = brand.data.ref;
        if (ref === null) throw invalid('code', 'That code is wrong. Check the text the carrier sent and try again.');
        mark = await markAsk(context, deps, brand);
        const answer = await fromCarrierAccount(context, deps, async (account) => ((await deps.carrier.confirm('a2p-brand', ref, input.code ?? '')) ? deps.carrier.submit('a2p-brand', next.legalName, { ...brandDetails(next), confirmed: true }, { account, id: askId(context) }) : null));
        if (answer === null) throw invalid('code', 'That code is wrong. Check the text the carrier sent and try again.');
        Object.assign(next, reviewOf(answer));
        next.status = reviewStatus(answer);
        next.code = null;
      } else if (input.resubmit) {
        if (brand.data.status === 'suspended') throw invalid('resubmit', 'The carriers suspended this brand, so it cannot be resubmitted. Only the carrier’s support can lift a suspension: contact support.');
        if (brand.data.status !== 'rejected') throw invalid('resubmit', `The brand is ${brand.data.status}; only a brand the carriers rejected is resubmitted.`);
        brandFiled(next);
        const neverFiled = brand.data.ref === null || brand.data.ref.startsWith('refused:');
        const owes = (brand.data.feeHold ?? null) === null && (brand.data.feeCharged === false || (brand.data.feeCharged === undefined && neverFiled));
        const item = `a2p.brand.${brand.data.type}`;
        const held = owes ? await context.reserve({ item, units: 1 }) : null;
        if (held?.status === 'refused') throw new ToolError({ code: 'quota_exceeded', message: `The Wallet cannot cover the registration fee this filing owes. ${held.message}` });
        mark = await markAsk(context, deps, brand);
        const answer = await submitReview(context, 'a2p-brand', next.legalName, { ...brandDetails(next), resubmits: brand.data.ref }, { group: next.carrierGroup, keepFirst: true });
        if (answer.status === 'rejected') throw invalid('resubmit', `The carrier did not take the resubmitted brand: ${answer.reason ?? 'it gave no reason'}`);
        if (owes) {
          const key = `a2p-brand:${brand.id}:filing:${(brand.data.asks?.resubmissions ?? 0) + 1}`;
          const reservationId = held?.id ?? null;
          if (answer.mock === true || answer.status === 'approved') {
            charge(context, key, { item, quantity: answer.mock === true ? 0 : 1, ...(reservationId === null ? {} : { reservationId }) });
            next.feeCharged = true;
          } else next.feeHold = { reservationId, item, key };
        }
        Object.assign(next, reviewOf(answer), waitingFor(next));
        if (next.ref !== brand.data.ref) next.filedAt = new Date(deps.now()).toISOString();
        next.status = next.type === 'sole-proprietor' && confirmsBy() === 'code' ? 'awaiting-code' : 'pending';
        next.feedback = [];
        next.identity = null;
        const asks = { vettings: 0, authentications: 0, appeals: 0, resubmissions: 0, ...(brand.data.asks ?? {}) };
        next.asks = { ...asks, resubmissions: asks.resubmissions + 1 };
      }
      const asked = input.code !== undefined || input.resubmit;
      const { db: after, obj: now } = asked ? await again<BrandData>(context, 'brand', brand.id) : { db, obj: brand };
      if (same(next, now.data)) {
        context.activity.keep();
        return brandOut(now);
      }
      const saved = await save(context, after, now, next);
      if (mark !== null) await settleAsk(after, where, brand.id, mark);
      return brandOut(saved);
    },
  });

  const brandGet = phoneTool({
    name: 'a2p-brands.get',
    title: 'Read an A2P brand',
    description: "A brand's status, its carrier group, and the carrier's reason in plain words with the field to fix when it failed.",
    input: z.object({ id: Id }),
    output: Brand,
    tables: [],
    actionClass: 'read',
    permission: PHONE_VIEW,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const brand = await load<BrandData>(db, where, 'brand', input.id);
      if (!brand) throw notFound();
      return feeShown(context, (await seesFilings(context, where)) ? brandOut(brand) : brandWithheld(brandOut(brand)));
    },
  });

  async function businessFor(context: ToolContext, given: z.output<typeof TollFreeBusiness> | undefined) {
    const { db, where } = here(context);
    const brands = (await list<BrandData>(db, where, 'brand')).filter((b) => !['rejected', 'suspended', 'deleting', 'deleted'].includes(b.data.status));
    const brand = (brands.find((b) => b.data.status === 'approved') ?? brands.at(-1))?.data ?? null;
    const sending = where.subAccountId === null ? null : await sendingBusinessOf(context, { accountId: where.accountId, subAccountId: where.subAccountId });
    return {
      name: given?.name ?? brand?.legalName ?? sending?.name ?? null,
      website: given?.website ?? brand?.website ?? null,
      address: given?.address ?? brand?.address ?? sending?.postalAddress ?? null,
      contact: given?.contact ?? brand?.contact ?? null,
      type: given?.type ?? (brand?.type === 'sole-proprietor' ? 'sole-proprietorship' : (brand?.entityType ?? null)),
      registrationNumber: given?.registrationNumber ?? brand?.taxId ?? sending?.taxId ?? sending?.companyNumber ?? null,
      registrationCountry: given?.address?.country ?? brand?.address?.country ?? sending?.country ?? null,
    };
  }

  const tollFree = phoneTool({
    name: 'toll-free.verify',
    title: "Verify a toll-free number for texting",
    description:
      "Submits a toll-free number to the carrier's toll-free verification, with its use case, sample messages and how people opt in; free at the carrier. Texts from it go once it is verified. The business it names comes from the Sub-account's A2P brand or Sending business unless given, with its registration or tax number (every business but a sole proprietor). The carrier also asks for a link to a picture of how people opt in (optInProof) and links to the business's privacy policy and terms. Sent again for a rejected number, the corrected verification is filed again: edited where the carrier allows it, else filed anew.",
    input: z.object({
      id: Id,
      useCase: z.string().min(1),
      samples: z.array(z.string()).min(1),
      optIn: z.string().min(1),
      description: z.string().trim().min(1).optional().describe('What the texts are for, in a sentence or two (made from the use case and opt-in when not given).'),
      optInType: z.enum(['web-form', 'verbal', 'paper-form', 'text', 'qr-code', 'import']).optional().describe('How people opt in (worked out from optIn when not given).'),
      optInProof: z.array(z.url()).optional().describe('Links to pictures of how people opt in, such as the form they fill in.'),
      monthlyVolume: z.number().int().min(1).optional().describe('About how many texts a month (1,000 when not given).'),
      privacyPolicyUrl: z.url().optional().describe("A link to the business's privacy policy, which the carrier requires."),
      termsUrl: z.url().optional().describe("A link to the business's terms and conditions, which the carrier requires."),
      optInConfirmation: z.string().trim().min(1).max(320).optional().describe('The text someone gets when they opt in.'),
      helpReply: z.string().trim().min(1).max(320).optional().describe('The reply to someone who texts HELP.'),
      ageGated: z.boolean().optional().describe('Whether its texts are about age-gated content, such as alcohol or tobacco.'),
      business: TollFreeBusiness.optional(),
    }),
    output: TollFree,
    tables: ['phone.objects'],
    actionClass: 'compensatable',
    permission: SETTINGS,
    examples: [{ id: EXAMPLE_ID, useCase: 'customer-care', samples: ['Your order has shipped. Reply STOP to opt out.'], optIn: 'Customers text us first.' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const obj = await numberOf(db, where, input.id, true);
      if (obj.data.type !== 'toll-free') throw invalid('id', `${obj.data.name} is not a toll-free number.`);
      const business = await businessFor(context, input.business);
      if (business.type !== 'sole-proprietorship' && (business.registrationNumber ?? '').trim() === '') {
        throw invalid('business.registrationNumber', "The carriers need the business's registration or tax number (an EIN in the US) for toll-free verification; only a sole proprietor gives none.");
      }
      const answer = await submitReview(context, 'toll-free', obj.data.number, {
        useCase: input.useCase,
        samples: input.samples,
        optIn: input.optIn,
        numberRef: obj.data.carrierRef,
        business,
        ...(input.description === undefined ? {} : { description: input.description }),
        ...(input.optInType === undefined ? {} : { optInType: input.optInType }),
        ...(input.optInProof === undefined ? {} : { optInProof: input.optInProof }),
        ...(input.monthlyVolume === undefined ? {} : { monthlyVolume: input.monthlyVolume }),
        ...(input.privacyPolicyUrl === undefined ? {} : { privacyPolicyUrl: input.privacyPolicyUrl }),
        ...(input.termsUrl === undefined ? {} : { termsUrl: input.termsUrl }),
        ...(input.optInConfirmation === undefined ? {} : { optInConfirmation: input.optInConfirmation }),
        ...(input.helpReply === undefined ? {} : { helpReply: input.helpReply }),
        ...(input.ageGated === undefined ? {} : { ageGated: input.ageGated }),
      });
      const status: 'pending' | 'verified' | 'rejected' = answer.status === 'approved' ? 'verified' : answer.status;
      const after = here(context).db;
      const now = await numberOf(after, where, input.id, true);
      if (status === 'rejected' && now.data.tollFree?.status === 'verified') throw invalid(answer.field ?? 'id', answer.reason ?? 'The carrier refused the request; the number stays verified.');
      const saved = await save(context, after, now, { ...now.data, tollFree: { ref: answer.ref, status, rejectionReason: answer.reason, rejectedField: answer.field } });
      const t = saved.data.tollFree;
      return { id: saved.id, status, rejectionReason: t?.rejectionReason ?? null, rejectedField: t?.rejectedField ?? null };
    },
  });

  const portCreate = phoneTool({
    name: 'phone-ports.create',
    title: 'Port numbers in',
    description:
      "Asks the carrier to port numbers in from their current carrier, with that carrier's account details and a signed letter of authorisation. A number keeps working at the old carrier until the port completes, then becomes a Channel account. replaces corrects and resubmits a rejected request.",
    input: z.object({
      numbers: z.array(PhoneNumber).min(1),
      carrier: z.string().min(1),
      accountNumber: z.string().min(1),
      accountPin: z.string().optional(),
      authorisedName: z.string().min(1),
      address: PostalAddress,
      authorisation: Upload.optional(),
      bill: Upload.optional().describe("The latest bill from the current carrier, showing the account holder, the address and the numbers (the carrier asks for it)."),
      authorisedEmail: z.email().optional().describe('The account holder\'s email, where the carrier sends its letter of authorisation to sign.'),
      replaces: Id.optional(),
    }),
    output: Port,
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SETTINGS,
    includes: [CONNECT_NUMBER],
    examples: [
      {
        numbers: ['+12025550177'],
        carrier: 'Old Telco',
        accountNumber: '123456',
        authorisedName: 'Pat Doe',
        address: { lines: ['1 Main Street'], city: 'Washington', region: 'DC', postalCode: '20001', country: 'US' },
        authorisation: { fileName: 'loa.pdf', contentType: 'application/pdf', contentBase64: 'JVBERi0=' },
      },
    ],
    handler: async (input, context) => {
      const { db, where } = here(context);
      if (!input.authorisation) throw invalid('authorisation', 'A port needs the signed letter of authorisation from the number\'s owner.');
      for (const [i, number] of input.numbers.entries()) {
        if (await byKey(db, where, NUMBER, number)) throw invalid(`numbers.${i}`, `${number} is already one of this Sub-account's numbers.`);
      }
      if (input.replaces !== undefined) {
        const old = await load<PortData>(db, where, 'port', input.replaces);
        if (!old) throw notFound();
        if (old.data.status !== 'rejected') throw invalid('replaces', 'Only a rejected port request can be corrected and resubmitted.');
      }
      const data: PortData = {
        numbers: input.numbers,
        carrier: input.carrier,
        accountNumber: input.accountNumber,
        authorisedName: input.authorisedName,
        address: input.address,
        authorisation: input.authorisation.fileName,
        status: 'submitted',
        channelAccountIds: [],
        submittedAt: nowIso(deps),
        ref: null,
        rejectionReason: null,
        rejectedField: null,
      };
      const holder = where.subAccountId === null ? null : await sendingBusinessOf(context, { accountId: where.accountId, subAccountId: where.subAccountId });
      const details = {
        carrier: input.carrier,
        accountNumber: input.accountNumber,
        accountPin: input.accountPin ?? null,
        numbers: input.numbers,
        authorisedName: input.authorisedName,
        address: input.address,
        authorisation: input.authorisation,
        businessName: holder?.name ?? null,
        submittedAt: data.submittedAt,
        ...(input.bill === undefined ? {} : { bill: input.bill }),
        ...(input.authorisedEmail === undefined ? {} : { authorisedEmail: input.authorisedEmail }),
      };
      const id = askId(context);
      const { answer, refs } = await fromCarrierAccount(context, deps, async (account) => {
        const submitted = await deps.carrier.submit('port', input.numbers.join(','), details, { account, id });
        return { answer: submitted, refs: submitted.status === 'approved' ? await takePorted(deps, account, input.numbers) : {} };
      });
      const after = here(context).db;
      if (input.replaces !== undefined) {
        const old = await load<PortData>(after, where, 'port', input.replaces, { lock: true });
        if (old && old.data.status === 'rejected') await save(context, after, old, { ...old.data, status: 'cancelled' });
      }
      const submitted: PortData = { ...data, status: answer.status === 'rejected' ? 'rejected' : 'submitted', ...reviewOf(answer) };
      const done = answer.status === 'approved' ? await completePort(context, where, input.numbers, submitted, deps, refs) : submitted;
      return portOut(await insert<PortData>(context, after, where, 'port', done));
    },
  });

  const portGet = phoneTool({
    name: 'phone-ports.get',
    title: 'Read a port request',
    description: "A port-in request's status, the carrier's reason in plain words when rejected, and the Channel accounts its numbers became.",
    input: z.object({ id: Id }),
    output: Port,
    tables: [],
    actionClass: 'read',
    permission: PHONE_VIEW,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const port = await load<PortData>(db, where, 'port', input.id);
      if (!port) throw notFound();
      return portOut(port);
    },
  });

  const emergencyContacts = phoneTool({
    name: 'emergency-contacts.set',
    title: 'Choose who is emailed about 911 calls',
    description: "The Account's Users emailed with the number, the User, the time and the address of each 911 call.",
    input: z.object({ userIds: z.array(Id) }),
    output: z.object({ userIds: z.array(Id) }),
    scope: 'account',
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SETTINGS,
    examples: [{ userIds: [] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const where = accountWhere(context);
      const userIds = [...new Set(input.userIds)];
      if (userIds.length) {
        const { rows } = await db.query<{ id: string }>('SELECT id::text FROM users WHERE account_id = $1 AND id = ANY ($2::uuid[]) AND deactivated_at IS NULL', [where.accountId, userIds]);
        const known = new Set(rows.map((r) => r.id));
        userIds.forEach((id, i) => {
          if (!known.has(id)) throw invalid(`userIds.${i}`, `userIds.${i} is not an active User of this Account.`);
        });
      }
      const found = await byKey<{ userIds: string[] }>(db, where, 'emergency-contacts', 'account', { lock: true });
      if (found && same(found.data.userIds, userIds)) {
        context.activity.keep();
        return { userIds };
      }
      if (found) await save(context, db, found, { userIds });
      else await insert(context, db, where, 'emergency-contacts', { userIds }, { key: 'account' });
      return { userIds };
    },
  });

  const brandList = phoneTool({
    name: 'a2p-brands.list',
    title: 'List A2P brands',
    description: "The Sub-account's A2P brands, newest first, each with its status and the carrier's reason when it failed. At most 100 a page.",
    input: z.object(ListPage),
    output: z.object({ brands: z.array(Brand), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: PHONE_VIEW,
    examples: [{}],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const page = await newestPage<BrandData>(db, where, 'brand', input);
      const filed = await seesFilings(context, where);
      return { brands: await Promise.all(page.items.map((b) => feeShown(context, filed ? brandOut(b) : brandWithheld(brandOut(b))))), cursor: page.cursor };
    },
  });

  const registrationList = phoneTool({
    name: 'a2p-registrations.list',
    title: "List the Sub-accounts' A2P registrations",
    description:
      "From the Account, as an agency follows its clients' registrations: the A2P brands and campaigns of every Sub-account you reach and may manage Sending businesses in, newest first. Each names its Sub-account (id and name) and holds the brand or the campaign as its own read answers it, with its status and, when it failed, the carrier's reason and the field to fix. kind keeps only brands or only campaigns, and status only those in one status. At most 100 a page.",
    input: z.object({ kind: Registration.shape.kind.optional(), status: z.enum([...new Set([...Brand.shape.status.options, ...Campaign.shape.status.options])]).optional(), ...ListPage }),
    output: z.object({ registrations: z.array(Registration), cursor: z.string().nullable() }),
    scope: 'account',
    tables: [],
    actionClass: 'read',
    permission: SENDING_BUSINESSES,
    examples: [{}, { status: 'rejected' }, { kind: 'campaign', limit: 20 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const accountId = context.tenant.accountId;
      const names = await subAccountsRead(context);
      const page = await newestAcross<BrandData | CampaignData>(
        db,
        accountId,
        [...names.keys()],
        input.kind === undefined ? ['brand', 'campaign'] : [input.kind],
        input,
        input.status === undefined ? undefined : { field: 'status', value: input.status },
      );
      const numbers = new Map<string, NumberObj[]>();
      const registrations: z.output<typeof Registration>[] = [];
      for (const obj of page.items) {
        const name = obj.subAccountId === null ? undefined : names.get(obj.subAccountId);
        if (obj.subAccountId === null || name === undefined) continue;
        const subAccount = { id: obj.subAccountId, name };
        if (obj.kind === 'brand') {
          registrations.push({ kind: 'brand', subAccount, brand: brandOut(obj as Obj<BrandData>), campaign: null });
          continue;
        }
        const place = { accountId, subAccountId: obj.subAccountId };
        let theirs = numbers.get(obj.subAccountId);
        if (theirs === undefined) {
          theirs = await numbersOf(db, place);
          numbers.set(obj.subAccountId, theirs);
        }
        const [campaign] = await campaignsOut(db, place, feeGuide(deps), [obj as Obj<CampaignData>], theirs);
        if (campaign !== undefined) registrations.push({ kind: 'campaign', subAccount, brand: null, campaign });
      }
      return { registrations, cursor: page.cursor };
    },
  });

  const portList = phoneTool({
    name: 'phone-ports.list',
    title: 'List number ports',
    description: "The Sub-account's requests to bring numbers in from another carrier, newest first, each with its status and the carrier's reason when it was rejected. At most 100 a page.",
    input: z.object(ListPage),
    output: z.object({ ports: z.array(Port), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: PHONE_VIEW,
    examples: [{}],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const page = await newestPage<PortData>(db, where, 'port', input);
      return { ports: page.items.map(portOut), cursor: page.cursor };
    },
  });

  return [bundleCreate, bundleUpdate, bundleGet, bundleList, requirements, countries,brandCreate, brandUpdate, brandGet, brandList, registrationList, tollFree, portCreate, portGet, portList, emergencyContacts];
}
