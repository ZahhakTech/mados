// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { MetaApp } from './graph.ts';

export interface MetaSettings {
  app: MetaApp;
  verifyToken: string;
  systemUserToken: string | null;
  configs: { whatsapp: string | null; pages: string | null };
}

const VERSION = /^v\d{1,3}\.\d{1,2}$/;

export function metaFromEnv(env: Readonly<Record<string, string | undefined>>): MetaSettings | null {
  const read = (name: string): string | undefined => {
    const value = env[name]?.trim();
    return value === undefined || value === '' ? undefined : value;
  };
  const own = { id: read('MADOS_META_APP_ID'), secret: read('MADOS_META_APP_SECRET') };
  const posting = { id: read('MADOS_FACEBOOK_APP_ID'), secret: read('MADOS_FACEBOOK_APP_SECRET') };
  const pair = own.id !== undefined ? own : posting;
  const verifyToken = read('MADOS_META_WEBHOOK_VERIFY_TOKEN');
  if (pair.id === undefined || pair.secret === undefined || verifyToken === undefined) return null;
  const previous = read('MADOS_META_APP_SECRET_PREVIOUS');
  const version = read('MADOS_META_GRAPH_VERSION');
  return {
    app: { appId: pair.id, appSecret: pair.secret, ...(previous === undefined ? {} : { previousSecrets: [previous] }), ...(version !== undefined && VERSION.test(version) ? { version } : {}) },
    verifyToken,
    systemUserToken: read('MADOS_META_SYSTEM_USER_TOKEN') ?? null,
    configs: { whatsapp: read('MADOS_WHATSAPP_CONFIG_ID') ?? null, pages: read('MADOS_META_LOGIN_CONFIG_ID') ?? null },
  };
}
