// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { WalletIssuer, WalletPassContent, WalletPlatform } from '@mados/links';

export interface PassOnPhone {
  organization: string;
  logo: boolean;
  barcode: string;
  voided: boolean;
}

export interface FakeWallets extends WalletIssuer {
  add(url: string, platform: WalletPlatform): Promise<PassOnPhone>;
  current(url: string): Promise<PassOnPhone>;
  readonly issued: ReadonlyMap<string, WalletPassContent>;
  reset(): void;
}

const shown = (pass: WalletPassContent): PassOnPhone => ({ organization: pass.organization, logo: pass.logoUrl !== null || (pass.logoPng !== null && pass.logoPng.length > 0), barcode: pass.barcode, voided: pass.voided });

export function createFakeWallets(): FakeWallets {
  const passes = new Map<string, WalletPassContent>();
  const found = (url: string): WalletPassContent => {
    const pass = passes.get(url);
    if (!pass) throw new Error(`no wallet issued a pass at ${url}`);
    return pass;
  };
  return {
    issued: passes,
    issue(pass) {
      const url = pass.platform === 'ios' ? `https://wallet.apple.example/passes/${randomUUID()}.pkpass` : `https://pay.google.example/gp/v/save/${randomUUID()}`;
      passes.set(url, { ...pass });
      return Promise.resolve({ url });
    },
    update(url, pass) {
      found(url);
      passes.set(url, { ...pass });
      return Promise.resolve();
    },
    add(url, platform) {
      const pass = found(url);
      if (pass.platform !== platform) return Promise.reject(new Error(`the pass at ${url} is for ${pass.platform}, not ${platform}`));
      return Promise.resolve(shown(pass));
    },
    current(url) {
      return Promise.resolve(shown(found(url)));
    },
    reset() {
      passes.clear();
    },
  };
}
