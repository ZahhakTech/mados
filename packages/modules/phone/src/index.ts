// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import type { TenantDatabase } from '@mados/db';
import { dbOf, registerKindHooks, type FileOwner, type FilePut, type RecordUndoTarget } from '@mados/record-core';
import type { AnyTool, ToolContext } from '@mados/tools';
import type { Pool } from 'pg';
import type { Carrier } from './carrier.ts';
import { CALL, SOURCE, callBlocks, callFacts, callLoggedAs, callWaits, nativeDialEnded, sourceCallFacts, sourceFacts, transcriptReady } from './calls.ts';
import { CALL_CONTACT, callContactUndo, followCallMerge } from './merge.ts';
import { afterWrite, lineKind, load, objectUndoTarget } from './store.ts';
import { monthItem } from './prices.ts';
import type { NumberType } from './schemas.ts';
import { LOOKUP_ASK, RECORDING_FILE, money, pricedBy, seesCall, shownTo, type CallPrices, type Pricing } from './common.ts';
import type { CallData } from './calls.ts';
import { callTools } from './tools/calls.ts';
import { eventTools } from './tools/events.ts';
import { menuTools } from './tools/menus.ts';
import { numberTools } from './tools/numbers.ts';
import { ownCarrierTools } from './tools/own-carrier.ts';
import { forwardingTools } from './tools/forwarding.ts';
import { brandTools } from './tools/brands.ts';
import { campaignTools } from './tools/campaigns.ts';
import { brandLoggedAs, bundleLoggedAs, portLoggedAs, registrationTools } from './tools/registrations.ts';
import { mobileFree, settingsTools, verified, type UserSettingsData } from './tools/settings.ts';
import { softphoneTools } from './tools/softphone.ts';
import { whatsAppTools } from './tools/whatsapp.ts';
import { retentionTools } from './tools/retention.ts';
import { senderTools } from './tools/senders.ts';
import { boughtBackWith, campaignMonths, monthTools, numberMonths } from './months.ts';
import { NUMBER } from './numbers.ts';
import { CLIENT_DEFAULTS, EXPORT_KIND, WARNINGS, afterWarningsUndo, agencyPhoneTools, exportLoggedAs } from './tools/agency.ts';

export { POOL_SCRIPT } from './pool-script.ts';
export { monthItem, monthPrice, offered, offeredCountries } from './prices.ts';
export { TEXTING_COUNTRIES, textingCountry, type TextingCountry } from './texting-countries.ts';
export { AREA_CODES, TOLL_FREE_CODES, type AreaCode } from './area-codes.ts';
export { CALL_FALLBACK_ANSWER, CARRIER_SEAM, relayCarrier, simulatedCarrier, simulatedRequirements, countryOf, type BundleDocument, type BundleField, type BundleRequirements, type CampaignLimit, type Carrier, type RelayCarrierOptions, type OfferedNumber, type ReviewKind, type ReviewAnswer, type ReviewProblem, type SimulatedCarrierOptions, type BrandAnswer, type BrandAsk, type BrandFacts } from './carrier.ts';
export { CAMPAIGN_USE_CASES, CAMPAIGN_VETTING_ITEM, USE_CASES, campaignMonthItem, campaignMonthTier, numbersAllowed, type CampaignStatus, type CampaignUseCase, type MonthTier } from './campaigns.ts';
export { ARREARS_NOTICE_MS, ARREARS_TOOL, ARREARS_WARN_MS, FUND_AHEAD_MS, MONTHS_TOOL, fundAt, monthStart, nextMonth } from './months.ts';

export const OBJECT_KINDS = [
  'number',
  'carrier-account',
  'bundle',
  'brand',
  'campaign',
  'port',
  'call',
  'outcome',
  'settings',
  'user-settings',
  'greeting',
  'drop-recording',
  'drop',
  'block',
  'lookup',
  'verified-number',
  'ivr',
  'pool',
  'source',
  'emergency-contacts',
  'own-carrier',
  'text-forward',
  'text-reply',
  'sender-name',
  'sender-name-registration',
  'client-defaults',
  'warning-settings',
] as const;

export function phoneUndoTargets(carrier: Carrier, db?: PhoneOptions['db'], guidePrice?: PhoneOptions['guidePrice']): Readonly<Record<string, RecordUndoTarget>> {
  const base = objectUndoTarget(carrier, db === undefined ? undefined : boughtBackWith(db, pricedBy(guidePrice === undefined ? {} : { guidePrice })));
  const target: RecordUndoTarget = {
    ...base,
    async afterUndo(context, place, items) {
      const db = dbOf(context);
      const where = { accountId: place.accountId, subAccountId: place.subAccountId };
      for (const item of items) {
        const source = await load<object>(db, where, SOURCE, item.recordId, { trash: true });
        if (source) await sourceCallFacts(context, db, source);
        const settings = await load<UserSettingsData>(db, where, 'user-settings', item.recordId);
        if (settings?.data.forwardTextsTo && verified(settings.data)) await mobileFree(db, where, settings.data.userId, settings.data.forwardTextsTo, 'forwardTextsTo');
      }
    },
  };
  const accountRight = { module: 'phone', action: 'manage-settings' as const };
  const warnings: RecordUndoTarget = {
    ...base,
    account: accountRight,
    async afterUndo(context, place) {
      if (place.subAccountId === null) await afterWarningsUndo(context, dbOf(context), place.accountId);
    },
  };
  const ACCOUNT_KINDS: readonly string[] = ['emergency-contacts', CLIENT_DEFAULTS];
  return {
    ...Object.fromEntries(OBJECT_KINDS.map((kind) => [lineKind(kind), kind === WARNINGS ? warnings : ACCOUNT_KINDS.includes(kind) ? { ...target, account: accountRight } : target])),
    [CALL_CONTACT]: callContactUndo,
  };
}

export interface PhoneOptions {
  pools: { app: Pool };
  db: TenantDatabase;
  carrier: Carrier;
  now?: () => number;
  recordingOrigin?: string;
  scriptOrigin?: string;
  recordingSecret?: string;
  files?: FilePut & { get(place: { accountId: string; subAccountId: string }, key: string): Promise<Buffer | null> };
  links?: { publicUrl(place: { accountId: string; subAccountId: string }, fileId: string): string };
  guidePrice?: (item: string, units: number) => number;
  pricing?: Pricing;
  prices?: () => CallPrices | null;
}

export interface PhoneModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
  fileOwners: Readonly<Record<string, FileOwner>>;
}

const fileOwners: Readonly<Record<string, FileOwner>> = {
  [RECORDING_FILE]: {
    async canOpen(context, place, ownerId) {
      const call = await load<CallData>(dbOf(context), { accountId: place.accountId, subAccountId: place.subAccountId }, CALL, ownerId);
      return call !== null && (await seesCall(context, call.data));
    },
  },
};

export function createPhone(options: PhoneOptions): PhoneModule {
  const shownLine = (field: string, itemOf: (data: Record<string, unknown>) => string | null, kept: (data: Record<string, unknown>) => boolean = () => false) => async (context: ToolContext, _place: unknown, snapshot: unknown): Promise<unknown> => {
    const data = (snapshot as { data?: Record<string, unknown> } | null)?.data;
    const amount = data?.[field];
    if (data === undefined || typeof amount !== 'number' || kept(data)) return snapshot;
    const [ours, item] = [money(amount), itemOf(data)];
    const [shown] = await shownTo(options, context.tenant, item === null ? [] : [{ item, units: 1 }], [ours]);
    return shown === ours ? snapshot : { ...(snapshot as object), data: { ...data, [field]: shown?.amountMicros ?? null } };
  };
  registerKindHooks(lineKind(CALL), { loggedAs: callLoggedAs, merged: followCallMerge });
  registerKindHooks(EXPORT_KIND, { accountLoggedAs: exportLoggedAs });
  registerKindHooks(lineKind('bundle'), { loggedAs: bundleLoggedAs });
  registerKindHooks(lineKind('brand'), { loggedAs: async (context, place, snapshot) => shownLine('feeMicros', (d) => `a2p.brand.${String(d['type'])}`)(context, place, await brandLoggedAs(context, place, snapshot)) });
  registerKindHooks(lineKind('port'), { loggedAs: portLoggedAs });
  registerKindHooks(lineKind('user-settings'), { private: true });
  const month = (d: Record<string, unknown>) => (typeof d['type'] === 'string' ? monthItem(d['type'] as NumberType, typeof d['country'] === 'string' ? d['country'] : null, pricedBy(options)) : null);
  registerKindHooks(lineKind(NUMBER), { loggedAs: shownLine('monthlyPriceMicros', month, (d) => (d['source'] !== 'bought' && d['source'] !== 'ported') || d['channel'] === 'whatsapp') });
  registerKindHooks(lineKind('lookup'), { loggedAs: shownLine('costMicros', () => LOOKUP_ASK.item) });
  const deps = {
    carrier: options.carrier,
    now: options.now ?? Date.now,
    db: options.db,
    ...(options.files ? { files: options.files } : {}),
    ...(options.links ? { links: options.links } : {}),
    ...(options.guidePrice ? { guidePrice: options.guidePrice } : {}),
    ...(options.pricing ? { pricing: options.pricing } : {}),
    ...(options.prices ? { prices: options.prices } : {}),
  };
  const tools = [
    ...numberTools(deps),
    ...registrationTools(deps),
    ...brandTools(deps),
    ...campaignTools(deps),
    ...callTools(deps, { recordingOrigin: options.recordingOrigin ?? 'https://files.localhost', recordingSecret: options.recordingSecret ?? randomBytes(32).toString('hex') }),
    ...settingsTools(deps),
    ...menuTools(deps, { scriptOrigin: options.scriptOrigin ?? 'https://files.localhost' }),
    ...eventTools(deps, options.pools),
    ...whatsAppTools(deps),
    ...ownCarrierTools(deps),
    ...softphoneTools(deps),
    ...forwardingTools(),
    ...retentionTools(),
    ...agencyPhoneTools(deps),
    ...senderTools(deps),
    ...monthTools(deps),
  ];
  afterWrite(CALL, async (context, db, before, after) => {
    await callFacts(context, db, before, after);
    transcriptReady(context, before, after);
    nativeDialEnded(context, before, after);
    await callBlocks(context, db, before, after);
    await callWaits(context, db, before, after);
  });
  afterWrite(SOURCE, sourceFacts);
  afterWrite(NUMBER, numberMonths);
  afterWrite('campaign', campaignMonths);
  return { tools, undoTargets: phoneUndoTargets(options.carrier, options.db, options.guidePrice), fileOwners };
}

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);
