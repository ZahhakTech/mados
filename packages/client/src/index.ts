// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export interface Client {
  readonly baseUrl: string;
  url(path: string): string;
}

export function createClient(options: { baseUrl: string }): Client {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  if (!/^https?:\/\/[^/]+/.test(baseUrl)) {
    throw new Error(`baseUrl must be an http or https URL, got "${options.baseUrl}"`);
  }
  return {
    baseUrl,
    url: (path) => `${baseUrl}/${path.replace(/^\/+/, '')}`,
  };
}
