// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { GoogleApp, MicrosoftApp } from '@mados/mail-sync';

export const MAIL_PUSH_PATH = '/mail-sync/push';
export const MAILBOX_CALLBACK_PATH = '/mailboxes/callback';

export interface MailApps {
  google?: GoogleApp & { push: { audience: string; serviceAccount: string } };
  microsoft?: MicrosoftApp;
}

export function mailAppsFromEnv(env: Readonly<Record<string, string | undefined>>, hookBase: string): MailApps {
  const base = hookBase.replace(/\/+$/, '');
  const push = `${base}${MAIL_PUSH_PATH}`;
  const set = (name: string): string | undefined => {
    const value = env[name]?.trim();
    return value === undefined || value === '' ? undefined : value;
  };
  const apps: MailApps = {};
  const google = { clientId: set('MADOS_GMAIL_CLIENT_ID'), clientSecret: set('MADOS_GMAIL_CLIENT_SECRET'), topic: set('MADOS_GMAIL_PUBSUB_TOPIC'), serviceAccount: set('MADOS_GMAIL_PUSH_SERVICE_ACCOUNT') };
  if (google.clientId && google.clientSecret && google.topic && google.serviceAccount) {
    const redirectUri = set('MADOS_GMAIL_REDIRECT_URI') ?? `${base}${MAILBOX_CALLBACK_PATH}/gmail`;
    apps.google = { clientId: google.clientId, clientSecret: google.clientSecret, topic: google.topic, push: { audience: `${push}/gmail`, serviceAccount: google.serviceAccount }, ...(redirectUri ? { redirectUri } : {}), ...(set('MADOS_GOOGLE_APP_NAME') ? { appName: set('MADOS_GOOGLE_APP_NAME') } : {}) };
  }
  const microsoft = { clientId: set('MADOS_OUTLOOK_CLIENT_ID'), clientSecret: set('MADOS_OUTLOOK_CLIENT_SECRET') };
  if (microsoft.clientId && microsoft.clientSecret) {
    const redirectUri = set('MADOS_OUTLOOK_REDIRECT_URI') ?? `${base}${MAILBOX_CALLBACK_PATH}/outlook`;
    apps.microsoft = { clientId: microsoft.clientId, clientSecret: microsoft.clientSecret, tenant: set('MADOS_OUTLOOK_TENANT') ?? 'common', notificationUrl: `${push}/graph`, lifecycleUrl: `${push}/graph/lifecycle`, ...(redirectUri ? { redirectUri } : {}) };
  }
  return apps;
}
