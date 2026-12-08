// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export {
  ADMINISTRATION_MODULES,
  BUILT_IN_USER_LACKS,
  BUILT_IN_ROLES,
  BUILT_IN_ROLE_NAMES,
  BUILT_IN_ROLE_VERSION,
  allows,
  builtInRole,
  isBuiltInRole,
  missingRights,
  normaliseRights,
  wideningReason,
  type BuiltInRole,
  type Rights,
  type Role,
  type RoleRef,
} from './rights.ts';
export {
  actingUserId,
  assignRole,
  createRole,
  createRoleStore,
  deleteRole,
  findRole,
  listRoles,
  permissionVersionOf,
  restoreRole,
  roleHolders,
  roleOfUser,
  unassignRole,
  updateRole,
  type RoleInput,
  type RolePatch,
  type RoleStore,
} from './store.ts';
export {
  IMPORT_ACTIONS,
  LIVE_AGENT_NEVER,
  MEMBER_ACTIONS,
  OPERATOR_ACTIONS,
  STALE_PERMISSIONS,
  VISITOR_ACTIONS,
  VISITOR_OWN_ACTIONS,
  VISITOR_PROVEN_ACTIONS,
  createPermissionCheck,
  idsIn,
  type PermissionCheckOptions,
} from './check.ts';
export type {
  AgentGrant,
  AppInstall,
  ApprovalSource,
  ApprovalStatus,
  GrantSource,
  GrantSpends,
  ImportJob,
  LiveAgent,
  MemberAccess,
  ModuleSwitches,
  OperatorAccess,
  PrincipalSources,
  SendLimitSource,
  Source,
  StepGrant,
  WorkflowAiStep,
  WorkflowIdentity,
} from './sources.ts';
export { laterSwitches } from './sources.ts';
export {
  canSeeRecord,
  visibilityFor,
  visibilityOf,
  withoutHiddenFields,
  type Assignment,
  type Visibility,
} from './visibility.ts';
export { OPERATOR_OWN_MODULES } from '@mados/tools';
