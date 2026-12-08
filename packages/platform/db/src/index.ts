// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export {
  CUSTOM_FIELD_INDEX_TYPES,
  accounts,
  brands,
  customFieldIndex,
  customFields,
  records,
  schema,
  subAccounts,
  userReach,
  users,
  type CustomFieldIndexType,
} from './schema.ts';
export {
  NESTED_ON_PURPOSE,
  NestedTransactionError,
  TenantAccessError,
  apart,
  nestedOnPurpose,
  type NestedOnPurpose,
  type TenantDatabaseOptions,
  createTenantDatabase,
  postgresError,
  type TenantDatabase,
  type TenantTransaction,
  type TransactionOptions,
} from './tenant.ts';
export {
  addProviderConnection,
  ensureProviderConnection,
  findProviderConnection,
  revokeProviderConnection,
  rotateProviderSecrets,
  secretsWith,
  type ConnectionGate,
  type ProviderConnection,
} from './provider-connections.ts';
export {
  SecretIntegrityError,
  cloudKmsMasterKey,
  configureSecrets,
  localMasterKey,
  metadataAccessToken,
  openSealedSecret,
  rewrapDataKeys,
  secrets,
  secretsConfigFromEnv,
  type CloudKmsOptions,
  type MasterKey,
  type SealedSecret,
  type SecretUse,
  type SecretsConfig,
} from './secrets.ts';
export { putOperatorAccess, type OperatorAccessDecision } from './operator-access.ts';
export { AppReachRefused, putAppReach, revokeAppReach, type AppReach } from './app-access.ts';
export { PUBLIC_TOKEN_KIND, addPublicToken, findVisitorScope, removePublicToken } from './public-tokens.ts';
export { databaseNow } from './clock.ts';
export { SubAccountMoveError, moveSubAccount, offerSubAccountMove, withdrawSubAccountMove } from './sub-account-moves.ts';
export { purgeClosedAccount, purgeDeletedSubAccounts, purgeTrash } from './purges.ts';
export { MIGRATIONS_FOLDER, ensureRoles, migrateDatabase, migrationSets, workspaceRoot, type MigrationSet } from './migrate.ts';
export { APP_ROLE, MIGRATOR_ROLE, databaseUrls, urlForRole, type DatabaseUrls } from './urls.ts';
