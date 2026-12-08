// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ClientBase } from 'pg';
import type { ActionClass, CostEstimate, RoleAction, SensitiveKind, Surface } from '../src/define-tool.ts';
import type { AccountStanding } from '../src/errors.ts';
import type { TenantContext } from '../src/shared-shapes.ts';
import type { RecordVisibility } from '../src/visibility.ts';

export interface PermissionRequest {
  tenant: TenantContext;
  surface: Surface;
  tool: {
    name: string;
    invokedName?: string;
    permission: { module: string; action: RoleAction };
    actionClass: ActionClass;
    ingress?: true;
    history?: true;
    purges?: true;
    settles?: true;
    appOwn?: true;
    callerOwn?: true;
    anyRole?: true;
    listsPlaces?: true;
    reportsOnPlaces?: true;
    forAgencies?: true;
    operatorOwn?: true;
    owner?: true;
    visitorOwnObject?: true;
    visitorProves?: true;
    partOf?: readonly string[];
  };
  switchesIn?: { subAccountId: string; module: string };
  input: unknown;
  sensitive: boolean;
  sensitiveKind?: SensitiveKind;
  count?: number;
  asked?: true;
  reason?: string;
  forApproval?: string;
  covers?: RequestCovers;
  takes?: readonly { module: string; action: RoleAction }[];
  costEstimate: CostEstimate | null;
  withinHold?: { grantId: string };
  approvalId: string | null;
  operationId: string | null;
  db: ClientBase | null;
  via?: readonly string[];
  visitorMayCall?: true;
  queued?: true;
  forAnother?: true;
  underGrant?: string;
  throughCode?: string;
  inCreatedAccount?: true;
}

export type PermissionDecision =
  | { outcome: 'allow'; visibility?: RecordVisibility; replayOnly?: boolean; grantId?: string; agentGrant?: { id: string; tools: 'all' | readonly string[] }; spends?: GrantSpend }
  | { outcome: 'deny'; reason: string; as?: 'forbidden' | 'not-found'; standing?: AccountStanding }
  | { outcome: 'approval-required'; approvalId: string; url?: string; reason: string };

export interface RequestCovers {
  tool: string;
  costEstimate: CostEstimate | null;
}

export interface GrantSpend {
  grantId: string;
  capMicros: number | null;
  approved?: true;
  approvedMicros?: number;
  forApproval?: string;
}

export interface GrantHolds {
  hold(hold: { tenant: TenantContext; spend: GrantSpend; key: string; cost: CostEstimate; tool: string }): Promise<{ held: true } | { held: false; leftMicros: number }>;
  release(hold: { tenant: TenantContext; grantId: string; key: string }): Promise<void>;
  settle?(hold: { tenant: TenantContext; grantId: string; key: string; amountMicros: number }): Promise<void>;
  holdUpTo?(hold: { tenant: TenantContext; spend: GrantSpend; key: string; toMicros: number; currency: string; tool: string; approvedWallet?: { approvalId: string; subAccountId: string | null } }): Promise<{ held: true; before: number | null } | { held: false; leftMicros: number }>;
  settleKey?(hold: { tenant: TenantContext; subAccountId?: string | null; key: string; amountMicros: number; currency?: string }): Promise<number>;
  settleRaise?(raise: { tenant: TenantContext; db: ClientBase; grantId: string; approvalId: string; countedMicros: number }): Promise<void>;
  settleRaiseEnded?(raise: { accountId: string; grantId: string; approvalId: string; countedMicros: number }): Promise<void>;
}

export interface PermissionCheck {
  check(request: PermissionRequest): Promise<PermissionDecision>;
  spends?: GrantHolds | undefined;
  checkAcross?(request: PermissionRequest, subAccountIds: readonly string[]): Promise<Map<string, PermissionDecision> | null>;
  checkMany?(request: Omit<PermissionRequest, 'tool'>, tools: readonly PermissionRequest['tool'][]): Promise<PermissionDecision[]>;
}
