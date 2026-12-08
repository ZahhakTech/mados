// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { defineSeam } from './protocol.ts';

export interface RelayStanding {
  installId: string;
  level: string;
  hipaa: boolean;
  suspended: string | null;
  balanceMicros: number;
  currency: string;
  dailySendLimit: number | null;
  hookBase: string | null;
  seams: string[];
  hipaaSeams: string[];
  email?: { neutralDomain: string; spfInclude: string; dkimZone: string } | null;
  payments?: { cardFields: string } | null;
  edge?: { target: string } | null;
  prospecting?: { vendor: string } | null;
  rooms?: { sipDomain: string } | null;
}

export interface RelayRate {
  item: string;
  amount: string;
  per?: number;
  kind: 'usage' | 'fees';
  unit: string;
  currency: string;
  label: string;
  scope: string;
  route?: { service: string; destinationPrefixes: string[]; originationPrefixes: string[] };
}

export interface RelayRates {
  provider: string;
  readAt: string;
  rates: RelayRate[];
  complete: string[];
}

export interface RelayInstallPort {
  hooks(input: { base: string }): Promise<{ base: string }>;
  status(): Promise<RelayStanding>;
  rates(): Promise<{ providers: RelayRates[] }>;
}

export const INSTALL_SEAM = defineSeam<RelayInstallPort>('relay.install', ['hooks', 'status', 'rates']);
