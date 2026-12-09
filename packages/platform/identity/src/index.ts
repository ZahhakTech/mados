// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export {
  CREDENTIAL_PREFIXES,
  FRONT_ACCESS_PREFIX,
  PORTAL_VISITOR_KINDS,
  SCOPED_PREFIX,
  SUB_ACCOUNT_HEADER,
  createAuthenticate,
  type AuthenticateOptions,
  type Credential,
  type CredentialEnded,
  type CredentialLookup,
  type FrontTokens,
  type Grant,
  type GrantLookup,
  type MemberLookup,
  type PortalMember,
  type RefusalReason,
  type ScopedCredential,
  type ScopedCredentialLookup,
} from './authenticate.ts';
export {
  createFakeOidcProvider,
  type FakeIssueOptions,
  type FakeOidcProvider,
  type FakeOidcProviderOptions,
  type FakeTokens,
} from './fake-provider.ts';
export { UNASSIGNED_STAFF_BRAND } from './unassigned-staff.ts';
export { lockSignIn } from './sign-in-lock.ts';
export { edgePlace, normalizeHost, requestOrigin, trustedPeer, type EdgePlace, type ProxyTrust, type RequestOrigin } from './forwarded.ts';
export { appHostsOf, portalHostsOf, provisionBrandHost, retireBrandHost, type BrandHost } from './hosts.ts';
export {
  PROTECTED_RESOURCE_PATHS,
  SignInRefusal,
  inEmailDomains,
  issuedTo,
  issuerForHost,
  normalEmailDomain,
  protectedResourceMetadata,
  signInEndpoints,
  type AppClient,
  type AppClientService,
  type OidcProvider,
  type PasswordService,
} from './provider.ts';
export { createAppClientSync, type AppClientRegistration, type AppClientSync } from './app-clients.ts';
export {
  CALLBACK_PATH,
  HANDLE_PREFIX,
  MCP_PATHS,
  SIGN_IN_PATHS,
  mcpServerMetadata,
  mcpFrontDoor,
  ZitadelError,
  instanceHost,
  refreshChains,
  signInPassThrough,
  zitadelKeys,
  zitadelSignIn,
  type AppAudit,
  type AppClientSecrets,
  type FrontBinding,
  type HostClients,
  type McpFrontDoor,
  type OutsideRead,
  type RefreshChain,
  type RefreshChains,
  type SignInHosts,
  type SignInPassThrough,
  type SocialClients,
  type ZitadelMemberPasswords,
  type ZitadelSignIn,
  type ZitadelSignInService,
} from './zitadel/index.ts';
