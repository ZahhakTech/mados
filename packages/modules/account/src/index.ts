// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Pool } from 'pg';
import { registerKindHooks, type RecordUndoTarget } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import { PLAN_KIND, SUBSCRIPTION_KIND, planUndoTarget } from './plan-store.ts';
import { ACCOUNT_KIND, CLIENT_KIND, clientUndoTarget } from './store.ts';
import { HANDOVER_KIND, accountTools, accountUndoTarget, handoverUndoTarget } from './tools/accounts.ts';
import { bulkTools } from './tools/bulk.ts';
import { CLIENT_EXPORT_KIND, clientExportLoggedAs, clientTools } from './tools/clients.ts';
import { creatingTools, type CreatingOptions } from './tools/creating.ts';
import { CHECKLIST_KIND, SKIP_KIND, checklistUndoTarget, homeTools, skipUndoTarget } from './tools/home.ts';
import { planEventTools } from './tools/plan-events.ts';
import { planSubscriptionUndoTarget, planTools } from './tools/plans.ts';
import { PROFILE_KIND, accountProfileUndoTarget, profileTools } from './tools/profile.ts';
import { publicProfileTools } from './tools/public-profile.ts';
import { REBILLING_KIND, ourPriceFrom, rebillingTools, rebillingUndoTarget, type RebillPricing } from './tools/rebilling.ts';
import { RESALE_KIND, RESALE_PRICE_KIND, resalePriceUndoTarget, resaleSubscriptionUndoTarget, resellingTools } from './tools/reselling.ts';

export const accountUndoTargets: Readonly<Record<string, RecordUndoTarget>> = {
  [CLIENT_KIND]: clientUndoTarget,
  [ACCOUNT_KIND]: accountUndoTarget,
  [PROFILE_KIND]: accountProfileUndoTarget,
  [PLAN_KIND]: planUndoTarget,
  [SUBSCRIPTION_KIND]: planSubscriptionUndoTarget,
  [REBILLING_KIND]: rebillingUndoTarget,
  [RESALE_PRICE_KIND]: resalePriceUndoTarget,
  [RESALE_KIND]: resaleSubscriptionUndoTarget,
  [CHECKLIST_KIND]: checklistUndoTarget,
  [SKIP_KIND]: skipUndoTarget,
  [HANDOVER_KIND]: handoverUndoTarget,
};

export interface AccountModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
}

export function createAccount(options: CreatingOptions & { restartQuotePool?: Pool; guidePrice?: () => ((item: string, units: number) => number) | null; rebillPricing?: RebillPricing } = {}): AccountModule {
  const tools = [...clientTools(), ...bulkTools(), ...homeTools(), ...rebillingTools(ourPriceFrom(options.guidePrice), options.rebillPricing), ...planTools(options.restartQuotePool), ...planEventTools(), ...resellingTools(), ...accountTools(), ...profileTools(), ...creatingTools(options), ...publicProfileTools()];
  registerKindHooks(CLIENT_EXPORT_KIND, { accountLoggedAs: clientExportLoggedAs });
  registerKindHooks(REBILLING_KIND, { readBy: 'rebilling.get' });
  registerKindHooks(SKIP_KIND, { private: true });
  return { tools, undoTargets: accountUndoTargets };
}

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);

export type { CreatingOptions } from './tools/creating.ts';
export { workspaceAddresses } from './workspace-address.ts';
export { firstRunAccount, signupMade, signupOwnerHost } from './tools/creating.ts';
export { createAiSwitches, createModuleSwitches, type AiSwitch, type AiSwitches } from './switches.ts';
export { createPlanPrincipals, planPrincipalId, startPlanSetup, type PlanSetup, type PlanSetupOptions } from './plan-setup.ts';
