// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { routable } from './domain-name.ts';

export interface LinkPlace {
  accountId: string;
  subAccountId: string | null;
  brandId?: string | undefined;
}

export type LinkHost = (place: LinkPlace) => Promise<string | null>;

export async function linkOrigin(linkHost: LinkHost | null | undefined, place: LinkPlace, fallback: string): Promise<string> {
  const host = linkHost ? await linkHost(place) : null;
  return host === null || !routable(host) ? fallback.replace(/\/$/, '') : `https://${host}`;
}

export function neutralPortalHost(neutralHost: string): string {
  const dot = neutralHost.indexOf('.');
  return dot === -1 ? `${neutralHost}-portal` : `${neutralHost.slice(0, dot)}-portal${neutralHost.slice(dot)}`;
}

export const SIGNED_OUT = 'You are not signed in, or your session ended. Sign in again.';

export const LINK_GONE = 'The address may be incomplete, or the link was replaced. Ask whoever sent it for a new one.';
