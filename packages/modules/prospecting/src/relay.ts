// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { RelayRefusal, RelayUncertain, defineSeam, type RelayConnector, type Seam } from '@mados/relay';
import type { ProspectData } from './provider.ts';

type ProspectCalls = Pick<ProspectData, 'search' | 'audit'>;

export const prospectSeam = (vendor: string): Seam<ProspectCalls> => defineSeam<ProspectCalls>(`prospecting.data.${vendor}`, ['search', 'audit']);

export function relayProspectData(connector: RelayConnector, vendor: () => string | null): ProspectData {
  const asked = (now: string) => connector.seam(prospectSeam(now));
  const said = (error: unknown): { ok: false; reason: string } => {
    if (error instanceof RelayRefusal) return { ok: false, reason: `The relay did not look it up: ${error.message}` };
    if (error instanceof RelayUncertain) return { ok: false, reason: 'The relay did not answer, so nothing was looked up or charged here; try again in a moment.' };
    throw error;
  };
  const none = { ok: false as const, reason: 'No business data provider is set up: this install has none of its own, and its relay offers none.' };
  return {
    get available() {
      return vendor() !== null;
    },
    get name() {
      return `relay:${vendor() ?? 'none'}`;
    },
    search(query) {
      const now = vendor();
      return now === null ? Promise.resolve(none) : asked(now).search(query).catch(said);
    },
    audit(business) {
      const now = vendor();
      return now === null ? Promise.resolve(none) : asked(now).audit(business).catch(said);
    },
  };
}
