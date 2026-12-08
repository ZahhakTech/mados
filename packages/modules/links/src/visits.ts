// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createIsbotFromList, list } from 'isbot';

const MAIL_SCANNERS = ['safelinks', 'barracuda', 'mimecast', 'proofpoint', 'urldefense', 'trendmicro', 'symantec', 'messagelabs', 'forcepoint', 'fireeye', 'appriver', 'sophos'];

const isScanner = createIsbotFromList([...list, ...MAIL_SCANNERS]);

export type Device = 'mobile' | 'tablet' | 'desktop' | 'other';

export interface Opener {
  scanner: boolean;
  device: Device;
}

export function openerOf(userAgent: string | null): Opener {
  const ua = userAgent ?? '';
  if (isScanner(ua)) return { scanner: true, device: 'other' };
  if (/ipad|tablet|kindle|silk|playbook|(android(?!.*mobile))/i.test(ua)) return { scanner: false, device: 'tablet' };
  if (/mobi|iphone|ipod|android|windows phone|blackberry|opera mini/i.test(ua)) return { scanner: false, device: 'mobile' };
  if (/windows|macintosh|mac os x|x11|linux|cros/i.test(ua)) return { scanner: false, device: 'desktop' };
  return { scanner: false, device: 'other' };
}

export interface VisitorPlace {
  address: string | null;
  country: string | null;
  region: string | null;
  city: string | null;
}

export const NOWHERE: VisitorPlace = { address: null, country: null, region: null, city: null };
