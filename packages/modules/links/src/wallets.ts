// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export const WALLET_PLATFORMS = ['ios', 'android'] as const;
export type WalletPlatform = (typeof WALLET_PLATFORMS)[number];

export interface WalletPassContent {
  serial: string;
  platform: WalletPlatform;
  organization: string;
  description: string;
  logoUrl: string | null;
  logoPng: Buffer | null;
  barcode: string;
  voided: boolean;
}

export interface WalletIssuer {
  issue(pass: WalletPassContent): Promise<{ url: string }>;
  update(url: string, pass: WalletPassContent): Promise<void>;
}
