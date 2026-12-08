// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export { Trouble, Unreached, callerFor, cut, fetchOnce, kindOfStatus, num, obj, pause, retryAfter, str, type Answer, type Call, type Caller, type TroubleKind } from './http.ts';
export {
  GRAPH_HOST,
  GRAPH_VERSION,
  appSecretProof,
  exchangeCode,
  graphError,
  graphOf,
  graphTrouble,
  grantedScopes,
  handshake,
  hubSignature,
  hubSignatureMatches,
  isRateLimit,
  isRevoked,
  longLived,
  said,
  type Graph,
  type GraphCall,
  type GraphError,
  type MetaApp,
} from './meta/graph.ts';
export { META_CHANNELS, META_PAGE_FIELDS, META_PAGE_LEAD_FIELDS, META_SEND_TIMEOUT_MS, metaMessaging, type MediaSource, type MetaAccount, type MetaChannel, type MetaConnectResult, type MetaConnector, type MetaMessaging, type MetaMessagingOptions, type MetaProfile, type MetaTemplate, type TemplateAnswer } from './meta/messaging.ts';
export { META_PROVIDER, META_WEBHOOK_PATH, metaWebhook, metaWebhookRoute, type MetaLeadNotice, type MetaWebhookOptions } from './meta/inbound.ts';
export { metaCalls, type MetaCalls } from './meta/calls.ts';
export type { MetaPost } from './meta/posts.ts';
export { META_CONNECT_PATH, metaConnect, type MetaChannelSignIn, type MetaConnect, type MetaConnectOptions } from './meta/connect.ts';
export { metaFromEnv, type MetaSettings } from './meta/settings.ts';
export { GITHUB_WEBHOOK_PATH, githubFromEnv, githubProvider, githubWebhook, type GitHubAppSettings, type GitHubProvider } from './github.ts';
export { createSignIn, escapeHtml, relayAuthorize, scriptValue, signInPage, type RelaySignInAsks, type SignIn, type SignInConfirmation, type SignInOptions, type SignInPageOptions, type SignInPlace, type SignInState } from './sign-in.ts';
export { LOOKUP_WAIT_SECONDS, type NumberStore, type SendStore, type WhatsAppNumber } from './meta/store.ts';
