// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { closeDuty, openDuty } from '@mados/engine';
import { EXAMPLE_ID, PRINCIPALS, forbidden } from '@mados/record-core';
import { operatorOnDuty } from '@mados/shared';
import { ToolError, kept, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { AUTHENTICATION_DAYS, CODE_HOURS, IDENTITY_APPEAL_DAYS, SCORE_APPEAL_DAYS, appealWaiting, appealable, applyFacts, brandOut as brandRead, filedOf, identityAppealClosed, limitsOf, type BrandData } from '../brands.ts';
import type { BrandAnswer, BrandAsk } from '../carrier.ts';
import { campaignStatus, type CampaignStanding } from '../campaigns.ts';
import { SETTINGS, charge, guideFee, event, heldReservation, here, invalid, money, notFound, phoneTool, releaseHeld, retryKey, shownTo, type Deps } from '../common.ts';
import { Brand, BrandAppealCategory, BrandType, Id, Money } from '../schemas.ts';
import { forgetAsk, list, load, markAsking, save, settleAsk, type Obj } from '../store.ts';
import { fromCarrierAccount } from './numbers.ts';

const PHONE_VIEW = { module: 'phone', action: 'view' } as const;

type Counted = 'vettings' | 'authentications' | 'appeals';
const NO_ASKS = { vettings: 0, authentications: 0, appeals: 0, resubmissions: 0 };

export const DECIDE = 'a2p-brands.requests.decide';

const ASKING_MS = 10 * 60_000;

function askingOf(brand: Obj<BrandData>): { by: string; at: number } | null {
  const mark = (brand.data as { asking?: unknown }).asking;
  if (typeof mark !== 'string') return null;
  const cut = mark.lastIndexOf('@');
  return { by: mark.slice(0, cut), at: Number(mark.slice(cut + 1)) };
}

export function askFree(context: ToolContext, deps: Deps, brand: Obj<BrandData>): void {
  const asking = askingOf(brand);
  const mine = retryKey(context);
  if (asking === null || (mine !== null && asking.by === mine) || !(deps.now() - asking.at < ASKING_MS)) return;
  throw new ToolError({ code: 'operation_in_progress', message: 'Another change to this brand is with the carrier now. Try again once it is done.', retryAfterSeconds: 5 });
}

export async function markAsk(context: ToolContext, deps: Deps, brand: Obj<BrandData>): Promise<string> {
  const { db, where } = here(context);
  const mark = `${retryKey(context) ?? uuidv7()}@${deps.now()}`;
  await markAsking(db, brand, mark);
  forgetAsk(context, where, brand.id, { mark });
  return mark;
}

export function brandTools(deps: Deps): AnyTool[] {
  const confirmsBy = (): 'code' | 'reply' => deps.carrier.soleProprietorConfirms ?? 'code';
  const brandOut = (b: Obj<BrandData>) => brandRead(b, confirmsBy(), deps.now());
  const nowIso = () => new Date(deps.now()).toISOString();
  const fee = (item: string) => {
    const micros = guideFee(deps, item);
    return micros === null ? null : money(micros);
  };
  const estimateOf = (item: string, description: string) => ({ ...money(guideFee(deps, item) ?? 0), description: `${description}: the carrier's current fee, settled at what it bills` });

  async function brandOf(context: ToolContext, id: string): Promise<Obj<BrandData>> {
    const { db, where } = here(context);
    const brand = await load<BrandData>(db, where, 'brand', id, { lock: true });
    if (!brand) throw notFound();
    return brand;
  }

  async function ask(context: ToolContext, brand: Obj<BrandData>, what: BrandAsk, attempt?: string): Promise<BrandAnswer> {
    const ref = brand.data.ref;
    if (ref === null || ref.startsWith('refused:')) throw invalid('id', 'The carriers never registered this brand, so there is nothing to ask of them about it.');
    const key = attempt ?? retryKey(context);
    return fromCarrierAccount(context, deps, async (account): Promise<BrandAnswer> => {
      try {
        return await deps.carrier.brand(ref, what, { account, ...(key === null ? {} : { ask: key }) });
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error), unknown: true };
      }
    });
  }

  async function again(context: ToolContext, id: string): Promise<Obj<BrandData>> {
    return brandOf(context, id);
  }

  async function saveAsked(context: ToolContext, now: Obj<BrandData>, next: BrandData, mark: string): Promise<Obj<BrandData>> {
    const { db, where } = here(context);
    const saved = await save(context, db, now, next);
    await settleAsk(db, where, now.id, mark);
    return saved;
  }

  const countedNow = (now: Obj<BrandData>, what: Counted, asks: NonNullable<BrandData['asks']>): NonNullable<BrandData['asks']> => ({ ...NO_ASKS, ...(now.data.asks ?? {}), [what]: asks[what] });

  function alreadyAsked(context: ToolContext, brand: Obj<BrandData>, key: string) {
    const held = heldReservation(context);
    releaseHeld(context, `${key}:${context.operationId ?? uuidv7()}`);
    return held === null ? kept(context, brandOut(brand)) : brandOut(brand);
  }

  function recorded(now: Obj<BrandData>, what: Counted, asks: NonNullable<BrandData['asks']>): boolean {
    return { ...NO_ASKS, ...(now.data.asks ?? {}) }[what] >= asks[what];
  }

  function counted(brand: Obj<BrandData>, what: Counted): { asks: NonNullable<BrandData['asks']>; key: string } {
    const asks = { ...NO_ASKS, ...(brand.data.asks ?? {}) };
    asks[what] += 1;
    return { asks, key: `a2p-brand:${brand.id}:${what.replace(/s$/, '')}:${asks[what]}` };
  }

  function refused(answer: BrandAnswer, field: string): void {
    if (!answer.ok && answer.unknown !== true) throw invalid(field, `The carrier did not take it: ${answer.reason}`);
  }

  function givenBack(context: ToolContext, next: BrandData): BrandData {
    const hold = next.feeHold ?? null;
    if (next.status !== 'deleted' || hold === null) return next;
    if (hold.reservationId !== null) charge(context, hold.key, { item: hold.item, quantity: 0, reservationId: hold.reservationId });
    return { ...next, feeHold: null, feeCharged: false };
  }

  function oneAtATime(brand: Obj<BrandData>): void {
    const open = brand.data.request;
    if (open?.status === 'with-support') {
      const what = { vet: 'its upgrade', appeal: 'its appeal', delete: 'its deletion' }[open.kind];
      throw invalid('id', `The carrier's support has ${what} for this brand; ask again once they answered.`);
    }
  }

  async function withSupport(context: ToolContext, brand: Obj<BrandData>, next: BrandData, kind: 'vet' | 'appeal' | 'delete', answer: BrandAnswer): Promise<BrandData> {
    if (!answer.ok || answer.byHand !== true) return next;
    const named = `brand ${brand.data.ref ?? brand.id} (${brand.data.legalName})`;
    const said = (text: string, room: number) => (text.length <= room ? text : `${text.slice(0, Math.max(0, room - 1))}…`);
    const appealTitle = (): string => {
      const a = next.appeal;
      const head = a?.revet === true ? `Ask Twilio's support for a new vetting of ${named} (its score is over ${SCORE_APPEAL_DAYS} days old)` : `Appeal ${named} with Twilio's support (${a?.category ?? 'other'})`;
      const tail = a?.revet === true ? ', then do this duty once it is vetted' : ', then do this duty once Twilio accepts it';
      return a === undefined || a === null ? `${head}${tail}` : `${head}: “${said(a.explanation, 300 - head.length - tail.length - 4)}”${tail}`;
    };
    const title = {
      vet: `Ask Twilio's support to run secondary vetting on ${named}, then do this duty once it is vetted`,
      appeal: appealTitle(),
      delete: `Ask Twilio's support to delete ${named}, then do this duty once it is deleted`,
    }[kind];
    await openDuty(here(context).db, { tool: DECIDE, objectId: brand.id, input: { id: brand.id, outcome: 'done' }, title: title.slice(0, 300), opensAt: new Date(deps.now()) });
    return { ...next, request: { kind, status: 'with-support', reason: null, requestedAt: nowIso(), decidedAt: null } };
  }

  const types = phoneTool({
    name: 'a2p-brands.types',
    title: 'Kinds of A2P brand',
    description:
      "The three kinds of A2P brand a business can register, each with its fee (the carrier's current fee, as the Wallet's price book has it), who it suits, its daily limit to T-Mobile customers and the campaigns it is eligible for: low-volume standard (suggested for most small businesses: a tax id, under about 6,000 texts a day, no vetting), standard (vetted; its score sets its limits, up to 200,000 a day to T-Mobile) and sole proprietor (a person in the US or Canada without a tax id: one campaign, one number). Also the later fees: a secondary vetting (a low-volume brand upgraded, or a score appealed after 45 days), an appeal, and Authentication+ sent again. Resubmitting a rejected brand adds no fee of its own; a brand whose registration fee was not charged yet (its first filing never reached The Campaign Registry) has that fee held, and charged once it reaches the Registry.",
    input: z.object({}),
    output: z.object({
      types: z.array(
        z.object({
          type: BrandType,
          suggested: z.boolean(),
          fee: Money.nullable().describe("The carrier's current fee, as the Wallet's price book has it (an estimate, settled at what the carrier bills); null where there is no Wallet, or to a Sub-account its Account rebills, but not numbers."),
          suits: z.string(),
          taxId: z.boolean().describe('Whether it needs a tax id.'),
          countries: z.string().nullable().describe('Where the business must be, or null for anywhere.'),
          vetted: z.boolean().describe('Whether the carriers vet it, which sets its limits by score.'),
          perDay: z.number().int().nullable().describe('About how many segments a day it may send to T-Mobile customers; for a standard brand, the most its best score allows.'),
          campaigns: z.string(),
        }),
      ),
      later: z.object({ vetting: Money.nullable(), appeal: Money.nullable(), authenticationRetry: Money.nullable(), resubmission: Money }).describe("The later fees, each the carrier's current fee as the Wallet's price book has it."),
    }),
    tables: [],
    actionClass: 'read',
    permission: PHONE_VIEW,
    examples: [{}],
    handler: async (_input, context) => {
      const items = ['a2p.brand.low-volume', 'a2p.brand.standard', 'a2p.brand.sole-proprietor', 'a2p.brand.vetting', 'a2p.brand.appeal', 'a2p.brand.authentication-retry'];
      const shown = await shownTo(deps, context.tenant, items.map((item) => ({ item, units: 1 })), items.map(fee));
      const feeOf = (item: string) => shown[items.indexOf(item)] ?? null;
      return {
        types: [
          { type: 'low-volume' as const, suggested: true, fee: feeOf('a2p.brand.low-volume'), suits: 'Most small businesses with a tax id, texting fewer than about 6,000 messages a day.', taxId: true, countries: null, vetted: false, perDay: limitsOf('low-volume', null).perDay, campaigns: limitsOf('low-volume', null).campaigns },
          { type: 'standard' as const, suggested: false, fee: feeOf('a2p.brand.standard'), suits: 'Businesses texting more than about 6,000 messages a day, or needing campaigns of several kinds.', taxId: true, countries: null, vetted: true, perDay: limitsOf('standard', 100).perDay, campaigns: limitsOf('standard', 100).campaigns },
          { type: 'sole-proprietor' as const, suggested: false, fee: feeOf('a2p.brand.sole-proprietor'), suits: 'A person trading on their own in the US or Canada, with no tax id; an owner with an EIN registers a standard or low-volume brand, even as a sole proprietorship.', taxId: false, countries: 'US and Canada', vetted: false, perDay: limitsOf('sole-proprietor', null).perDay, campaigns: limitsOf('sole-proprietor', null).campaigns },
        ],
        later: { vetting: feeOf('a2p.brand.vetting'), appeal: feeOf('a2p.brand.appeal'), authenticationRetry: feeOf('a2p.brand.authentication-retry'), resubmission: money(0) },
      };
    },
  });

  const upgrade = phoneTool({
    name: 'a2p-brands.upgrade',
    title: 'Upgrade a low-volume brand to standard',
    description:
      "Asks the carriers to vet an approved low-volume standard brand (secondary vetting), which makes it a standard brand: its score then sets its daily limits (up to 200,000 texts a day to T-Mobile customers), and the carriers' list of use cases for it says which campaigns it may then register. Its campaigns stay as they are, each with its own limits: to send more, register a campaign of a use case the carriers list for it. Its carrier group stays as it is. Twilio vets a brand again only through its support team, so it can take some days; the brand's status says when it is done. Charged the carrier's current vetting fee once asked.",
    input: z.object({ id: Id }),
    output: Brand,
    tables: ['phone.objects', 'operator_duties'],
    actionClass: 'compensatable',
    permission: SETTINGS,
    spends: {
      estimate: () => estimateOf('a2p.brand.vetting', 'The secondary vetting fee'),
      reserve: () => ({ item: 'a2p.brand.vetting', units: 1 }),
    },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const brand = await brandOf(context, input.id);
      askFree(context, deps, brand);
      if (brand.data.vetting?.status === 'pending' || (brand.data.type === 'standard' && brand.data.vetting?.status === 'vetted')) {
        return alreadyAsked(context, brand, `a2p-brand:${brand.id}:vetting:kept`);
      }
      if (brand.data.type !== 'low-volume') throw invalid('id', `This is a ${brand.data.type === 'standard' ? 'standard brand, vetted already' : 'sole proprietor brand, which cannot be vetted: a business with a tax id registers a new standard brand'}.`);
      if (brand.data.status !== 'approved') throw invalid('id', `The brand is ${brand.data.status}; only an approved low-volume brand is upgraded.`);
      oneAtATime(brand);
      const { asks, key } = counted(brand, 'vettings');
      const mark = await markAsk(context, deps, brand);
      const answer = await ask(context, brand, { kind: 'vet' }, key);
      refused(answer, 'id');
      const now = await again(context, brand.id);
      if (recorded(now, 'vettings', asks)) return alreadyAsked(context, now, `${key}:kept`);
      let next: BrandData = await withSupport(context, now, { ...now.data, asks: countedNow(now, 'vettings', asks), vetting: { status: 'pending', requestedAt: nowIso() } }, 'vet', answer);
      if (answer.ok && answer.facts !== null) next = applyFacts(next, answer.facts, nowIso(), confirmsBy());
      charge(context, key, { item: 'a2p.brand.vetting', quantity: 1 });
      event(context, 'phone.brand.upgrade-requested', { brandId: brand.id, byHand: answer.ok && answer.byHand === true }, brand.id);
      return brandOut(await saveAsked(context, now, next, mark));
    },
  });

  const resendCode = phoneTool({
    name: 'a2p-brands.code.resend',
    title: "Text a sole proprietor's confirmation again",
    description: `Has the carrier text a sole proprietor's brand confirmation to their mobile again, as when the first expired (it is valid for ${CODE_HOURS} hours, and the brand must be confirmed within 30 days of registering). With Twilio the person replies YES to the text; elsewhere they enter its code (a2p-brands.update with code). Costs nothing.`,
    input: z.object({ id: Id }),
    output: Brand,
    tables: ['phone.objects'],
    actionClass: 'irreversible',
    undo: { none: 'A text the carrier sent cannot be taken back.' },
    permission: SETTINGS,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const brand = await brandOf(context, input.id);
      askFree(context, deps, brand);
      if (brand.data.type !== 'sole-proprietor') throw invalid('id', 'Only a sole proprietor brand is confirmed by a text to their mobile.');
      if (brand.data.status !== 'awaiting-code') throw invalid('id', `The brand is ${brand.data.status}, not waiting for its confirmation.`);
      const mark = await markAsk(context, deps, brand);
      const answer = await ask(context, brand, { kind: 'resend-code' });
      refused(answer, 'id');
      const now = await again(context, brand.id);
      const at = deps.now();
      const code = { phone: now.data.contact.phone, sentAt: new Date(at).toISOString(), expiresAt: new Date(at + CODE_HOURS * 3_600_000).toISOString(), resends: (now.data.code?.resends ?? 0) + 1 };
      event(context, 'phone.brand.code-sent', { brandId: brand.id }, brand.id);
      return brandOut(await saveAsked(context, now, { ...now.data, code }, mark));
    },
  });

  const retryAuthentication = phoneTool({
    name: 'a2p-brands.authentication.retry',
    title: 'Send Authentication+ again',
    description: `Has the carriers email a public company's contact again to confirm the business (Authentication+), when the last email expired unanswered (it is valid for ${AUTHENTICATION_DAYS} days) or the check failed. Correct the contact's email first with a2p-brands.update where it was wrong: the retry gives the carrier the email the brand has now. Charged the carriers' fee for each retry.`,
    input: z.object({ id: Id }),
    output: Brand,
    tables: ['phone.objects'],
    actionClass: 'compensatable',
    permission: SETTINGS,
    spends: {
      estimate: () => estimateOf('a2p.brand.authentication-retry', 'The Authentication+ retry fee'),
      reserve: () => ({ item: 'a2p.brand.authentication-retry', units: 1 }),
    },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const brand = await brandOf(context, input.id);
      askFree(context, deps, brand);
      if (brand.data.stock === undefined) throw invalid('id', 'Authentication+ is for a public company, a brand registered with its stock listing.');
      if (brand.data.authentication?.status === 'pending' || brand.data.authentication?.status === 'verified') {
        return alreadyAsked(context, brand, `a2p-brand:${brand.id}:authentication:kept`);
      }
      const { asks, key } = counted(brand, 'authentications');
      const mark = await markAsk(context, deps, brand);
      const answer = await ask(context, brand, { kind: 'retry-authentication', email: brand.data.contact.email }, key);
      refused(answer, 'id');
      const now = await again(context, brand.id);
      if (recorded(now, 'authentications', asks)) return alreadyAsked(context, now, `${key}:kept`);
      const retries = (now.data.authentication?.retries ?? 0) + 1;
      let next: BrandData = { ...now.data, asks: countedNow(now, 'authentications', asks), authentication: { status: 'pending', email: now.data.contact.email, retries } };
      if (answer.ok && answer.facts !== null) next = applyFacts(next, answer.facts, nowIso(), confirmsBy());
      charge(context, key, { item: 'a2p.brand.authentication-retry', quantity: 1 });
      event(context, 'phone.brand.authentication-sent', { brandId: brand.id }, brand.id);
      return brandOut(await saveAsked(context, now, next, mark));
    },
  });

  const appeal = phoneTool({
    name: 'a2p-brands.appeal',
    title: 'Appeal an A2P brand',
    description: `Appeals what the carriers found: the identity check of a brand they could not verify (rejected, or unverified; within ${IDENTITY_APPEAL_DAYS} days of the brand's creation, as The Campaign Registry takes it), or a standard brand's vetting score. Say what to look at (category) and why it is wrong (explanation); the carrier's team may ask for documents, such as the tax authority's letter. Twilio takes appeals only through its support team, usually in 5 to 7 business days; an accepted appeal shows as the brand verified or scored again, a declined one leaves it as it was; another is filed only once the first is answered. Charged the appeal fee, or a new vetting's for a score older than ${SCORE_APPEAL_DAYS} days.`,
    input: z.object({
      id: Id,
      category: BrandAppealCategory.describe('What to look at again: the tax id, the stock listing, the non-profit or government status, the vetting score, or something else.'),
      explanation: z.string().trim().min(20).max(2000).describe('Why the finding is wrong, in a few sentences, as the carrier’s team will read it.'),
    }),
    output: Brand,
    tables: ['phone.objects', 'operator_duties'],
    actionClass: 'compensatable',
    permission: SETTINGS,
    spends: {
      estimate: () => estimateOf('a2p.brand.appeal', 'The appeal fee (a score older than 45 days is vetted again, at the vetting fee)'),
    },
    examples: [{ id: EXAMPLE_ID, category: 'tax-id', explanation: 'The legal name and EIN match the IRS CP575 letter exactly; please verify them again.' }],
    handler: async (input, context) => {
      const brand = await brandOf(context, input.id);
      askFree(context, deps, brand);
      if (appealWaiting(brand.data)) return kept(context, brandOut(brand));
      const asFiled = filedOf(brand);
      if (input.category !== 'score' && identityAppealClosed(asFiled, deps.now())) {
        const on = new Date(Date.parse(asFiled.filedAt ?? '')).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
        throw invalid('category', `The Campaign Registry takes an appeal of a brand's identity only within ${IDENTITY_APPEAL_DAYS} days of the brand's creation, and this one was registered on ${on}, so it can no longer be appealed.${brand.data.status === 'rejected' ? ' Correct its details and resubmit it instead.' : ''}`);
      }
      const what = appealable(asFiled, deps.now());
      if (what === null) throw invalid('id', 'There is nothing to appeal: a brand is appealed when the carriers could not verify the business, or for a standard brand’s vetting score.');
      if (!what.categories.includes(input.category)) throw invalid('category', `This brand's appeal can ask the carriers to look again at: ${what.categories.join(', ')}.`);
      const revet = input.category === 'score' && what.revet;
      oneAtATime(brand);
      const item = revet ? 'a2p.brand.vetting' : 'a2p.brand.appeal';
      const { asks, key } = counted(brand, 'appeals');
      const held = await context.reserve({ item, units: 1 });
      if (held?.status === 'refused') throw new ToolError({ code: 'quota_exceeded', message: `The Wallet cannot cover the ${revet ? 'new vetting of the score' : 'appeal'}. ${held.message}` });
      const reservationId = held?.id;
      const mark = await markAsk(context, deps, brand);
      const answer = await ask(context, brand, { kind: 'appeal', category: input.category, explanation: input.explanation }, key);
      refused(answer, 'id');
      const now = await again(context, brand.id);
      if (recorded(now, 'appeals', asks)) {
        if (reservationId !== undefined) charge(context, `${key}:kept:${context.operationId ?? uuidv7()}`, { item, quantity: 0, reservationId });
        return brandOut(now);
      }
      const filed = { status: 'requested' as const, category: input.category, filedAt: nowIso(), explanation: input.explanation, ...(revet ? { revet: true as const } : {}) };
      const next: BrandData = await withSupport(context, now, { ...now.data, asks: countedNow(now, 'appeals', asks), appeal: filed }, 'appeal', answer);
      charge(context, key, { item, quantity: 1, ...(reservationId === undefined ? {} : { reservationId }) });
      event(context, 'phone.brand.appealed', { brandId: brand.id, category: input.category, byHand: answer.ok && answer.byHand === true }, brand.id);
      return brandOut(await saveAsked(context, now, next, mark));
    },
  });

  const remove = phoneTool({
    name: 'a2p-brands.delete',
    title: 'Delete an A2P brand',
    description:
      "Takes the brand off the carriers' registry, once it has no campaign under review or approved (the carriers delete those first). Its fee is not refunded, and a business that texts US numbers again registers a new brand. Twilio deletes a brand only through its support team, so it shows as deleting until it is done; a suspended brand that still has campaigns is deleted only after its suspension ends.",
    input: z.object({ id: Id }),
    output: Brand,
    tables: ['phone.objects', 'operator_duties'],
    actionClass: 'irreversible',
    undo: { none: 'The carriers keep no deleted brand: register a new one.' },
    permission: SETTINGS,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const brand = await brandOf(context, input.id);
      askFree(context, deps, brand);
      if (brand.data.status === 'deleting' || brand.data.status === 'deleted') return kept(context, brandOut(brand));
      const { db, where } = here(context);
      const held = (ref: string | null | undefined) => typeof ref === 'string' && ref !== '' && !ref.startsWith('refused:');
      const live = (await list<CampaignStanding & { brandId: string; ref?: string | null }>(db, where, 'campaign')).filter((c) => c.data.brandId === brand.id && campaignStatus(c.data) !== 'expired' && held(c.data.ref));
      if (live.length > 0) throw invalid('id', `The carriers delete a brand only once its campaigns are gone: ${live.length === 1 ? 'one campaign is' : `${live.length} campaigns are`} still filed under it.`);
      oneAtATime(brand);
      const filed = brand.data.ref !== null && !brand.data.ref.startsWith('refused:');
      const mark = await markAsk(context, deps, brand);
      const answer: BrandAnswer = filed ? await ask(context, brand, { kind: 'delete' }) : { ok: true, facts: { status: 'deleted' } };
      refused(answer, 'id');
      const now = await again(context, brand.id);
      let next: BrandData = await withSupport(context, now, { ...now.data, before: now.data.status, status: 'deleting' }, 'delete', answer);
      if (answer.ok && answer.facts !== null) next = applyFacts(next, answer.facts, nowIso(), confirmsBy());
      next = givenBack(context, next);
      event(context, 'phone.brand.deletion-requested', { brandId: brand.id, byHand: answer.ok && answer.byHand === true }, brand.id);
      return brandOut(await saveAsked(context, now, next, mark));
    },
  });

  const decide = phoneTool({
    name: DECIDE,
    title: "Record how a brand's ask to the carrier's support ended",
    description:
      "Our Operators only, once Twilio's support answered what they filed by hand for a brand (a vetting, an appeal, a deletion): done, and the brand moves on (vetted and standard, its appeal accepted, deleted); declined, with the support team's reason, which the business sees, and the brand stays as it was, free to ask again. Done as a duty of our operations queue (operations.duties.do) it is done; a decline is said here by an Operator the business let in. Nothing is refunded here. Decided already the same way, nothing changes.",
    input: z.object({ id: Id, outcome: z.enum(['done', 'declined']), reason: z.string().trim().min(1).max(500).optional().describe("Why Twilio's support declined it, as they said: the business reads it.") }),
    output: Brand,
    tables: ['phone.objects', 'operator_duties'],
    actionClass: 'compensatable',
    undo: { none: "Twilio's support answer stands; a declined ask is made again." },
    permission: { module: 'phone', action: 'edit' },
    principals: [...PRINCIPALS, 'operator'],
    limitedObject: (input) => input.id,
    examples: [{ id: EXAMPLE_ID, outcome: 'done' }, { id: EXAMPLE_ID, outcome: 'declined', reason: 'The brand is not eligible for secondary vetting until its identity is verified.' }],
    handler: async (input, context) => {
      const operator = context.tenant.principal.kind === 'operator' || operatorOnDuty(context.tenant.principal) !== null;
      if (!operator) throw forbidden("Only our Operators say how an ask to the carrier's support ended: Twilio's support answers them, never the business.");
      const brand = await brandOf(context, input.id);
      const open = brand.data.request ?? null;
      const reason = input.outcome === 'declined' ? (input.reason ?? null) : null;
      if (open !== null && open.status === (input.outcome === 'done' ? 'done' : 'declined') && open.reason === reason) return kept(context, brandOut(brand));
      if (open === null || open.status !== 'with-support') throw invalid('id', "This brand has no ask with the carrier's support.");
      if (input.outcome === 'declined' && reason === null) throw invalid('reason', "Say why Twilio's support declined it, as they said: the business reads it.");
      const d = brand.data;
      const next: BrandData = { ...d, request: { ...open, status: input.outcome === 'done' ? 'done' : 'declined', reason, decidedAt: nowIso() } };
      if (open.kind === 'vet') {
        next.vetting = { requestedAt: d.vetting?.requestedAt ?? open.requestedAt, status: input.outcome === 'done' ? (d.vetting?.status === 'failed' ? 'failed' : 'vetted') : 'declined' };
        if (input.outcome === 'done' && next.vetting.status === 'vetted' && d.type === 'low-volume') next.type = 'standard';
        if (input.outcome === 'done' && next.vetting.status === 'vetted' && d.vetting?.status !== 'vetted') next.scoredAt = nowIso();
      }
      if (open.kind === 'appeal' && d.appeal) next.appeal = { ...d.appeal, status: input.outcome === 'done' ? 'accepted' : 'declined' };
      if (open.kind === 'appeal' && d.appeal?.revet === true && input.outcome === 'done') next.scoredAt = nowIso();
      if (open.kind === 'delete') {
        next.status = input.outcome === 'done' ? 'deleted' : (d.before ?? 'approved');
        next.before = null;
      }
      const { db } = here(context);
      await closeDuty(db, { tool: DECIDE, objectId: brand.id });
      event(context, 'phone.brand.request-decided', { brandId: brand.id, kind: open.kind, outcome: input.outcome }, brand.id);
      return brandOut(await save(context, db, brand, givenBack(context, next)));
    },
  });

  return [types, upgrade, resendCode, retryAuthentication, appeal, remove, decide];
}
