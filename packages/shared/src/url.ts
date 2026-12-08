// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export const WEB_SCHEMES: readonly string[] = ['http', 'https'];

export const LINK_SCHEMES: readonly string[] = ['http', 'https', 'mailto', 'tel'];

const STRIPPED_INSIDE = /[\t\n\r]/g;
// eslint-disable-next-line no-control-regex -- C0 controls are what a browser strips.
const STRIPPED_ENDS = /^[\u0000- ]+|[\u0000- ]+$/g;
const SCHEME = /^([a-z][a-z0-9+.-]*):/i;

export function safeUrl(raw: string, schemes: readonly string[] = WEB_SCHEMES): string | null {
  const value = raw.replace(STRIPPED_INSIDE, '').replace(STRIPPED_ENDS, '');
  const scheme = SCHEME.exec(value)?.[1]?.toLowerCase();
  if (scheme === undefined || !schemes.includes(scheme)) return null;
  if ((scheme === 'http' || scheme === 'https') && !/^https?:\/\/[^/?#\s]/i.test(value)) return null;
  return value;
}
