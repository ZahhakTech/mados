// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { PrincipalKind, TenantContext } from '@mados/shared';
import type { GrantHolds, PermissionRequest } from '@mados/tools';
import type { ClientBase } from 'pg';
import type { RoleRef, Rights } from './rights.ts';

export interface AgentGrant {
  id: string;
  sponsorId: string;
  subAccounts: 'all' | readonly string[];
  tools: 'all' | readonly string[];
  expiresAt: Date | null;
  revoked: boolean;
  spendingLeftMicros: number | null;
}

export interface GrantSpends extends GrantHolds {
  spent(tenant: TenantContext, grantId: string, forApproval?: string): Promise<number>;
  raise(raise: { tenant: TenantContext; db: ClientBase | null; grantId: string; approvalId: string }): Promise<void>;
}

export interface GrantSource extends Source<AgentGrant> {
  spends?: GrantSpends;
}

export interface AppInstall {
  id: string;
  installerRole: RoleRef;
  placeRole?: RoleRef;
  scopes: Rights;
  sensitiveTools: readonly string[];
  sensitiveKinds?: readonly string[];
  subAccounts: 'all' | readonly string[];
  expiresAt: Date | null;
  revoked: boolean;
}

export interface WorkflowIdentity {
  publisherRole: RoleRef;
  subAccountId: string | null;
  publisherUserId?: string | null;
  grant?: { kind: PrincipalKind; id: string; sponsorId: string | null };
}

export interface WorkflowAiStep {
  workflow: WorkflowIdentity;
  grant: StepGrant;
}

export type StepGrant = Omit<AgentGrant, 'sponsorId'>;

export interface LiveAgent {
  id: string;
  subAccountId: string;
  tools: readonly string[];
  permissionVersion: number;
}

export interface OperatorAccess {
  subAccountIds: readonly string[];
  coversAccount?: boolean;
  mode: 'read' | 'change';
  expiresAt: Date;
  revoked: boolean;
  permissionVersion: number;
}

export interface ImportJob {
  subAccountId: string;
  running: boolean;
  permissionVersion: number;
}

export interface MemberAccess {
  subAccountId: string;
  active: boolean;
  permissionVersion: number;
}

export type ApprovalStatus = 'approved' | 'used-by-this-operation' | 'pending' | 'declined' | 'expired' | 'outgrown' | 'unknown';

export interface ApprovalSource {
  request(request: PermissionRequest, reason: string): Promise<{ approvalId: string; url?: string }>;
  status(approvalId: string, request: PermissionRequest): Promise<ApprovalStatus>;
  approvedMicros?(approvalId: string, request: PermissionRequest): Promise<number | null>;
  decision?(approvalId: string, request: PermissionRequest): Promise<{ decidedBy: string | null; reason: string | null } | null>;
}

export interface Source<T> {
  find(tenant: TenantContext): Promise<T | null>;
}

export interface ModuleSwitches {
  off(tenant: TenantContext): Promise<readonly string[]>;
  offAcross?(accountId: string, subAccountIds: readonly string[]): Promise<Map<string, readonly string[]>>;
}

export function laterSwitches(source: () => ModuleSwitches | undefined): Required<ModuleSwitches> {
  return {
    off: (tenant) => source()?.off(tenant) ?? Promise.resolve([]),
    offAcross: (accountId, subAccountIds) => {
      const now = source();
      if (!now) return Promise.resolve(new Map(subAccountIds.map((id): [string, readonly string[]] => [id, []])));
      return now.offAcross ? now.offAcross(accountId, subAccountIds) : Promise.resolve(new Map());
    },
  };
}

export interface SendLimitSource {
  on(tenant: TenantContext, grantId?: string): Promise<boolean>;
}

export interface PrincipalSources {
  switches?: ModuleSwitches;
  writeHolds?: { held(): Promise<boolean> };
  sendLimits?: SendLimitSource;
  grants?: GrantSource;
  apps?: Source<AppInstall>;
  workflows?: Source<WorkflowIdentity>;
  workflowAiSteps?: Source<WorkflowAiStep>;
  liveAgents?: Source<LiveAgent>;
  operators?: Source<OperatorAccess> & { installOwn?(accountId: string): Promise<boolean> };
  imports?: Source<ImportJob>;
  members?: Source<MemberAccess>;
  approvals?: ApprovalSource;
}
