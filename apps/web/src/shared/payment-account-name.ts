// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export interface NamedPaymentAccount {
  id: string;
  name: string | null;
  provider: string;
  providerAccountId: string;
}

export function paymentAccountNames(accounts: readonly NamedPaymentAccount[], providerTitle: (provider: string) => string = (provider) => provider): (account: NamedPaymentAccount) => string {
  return (a) => {
    if (a.name === null) return `${providerTitle(a.provider)} · ${a.providerAccountId}`;
    const shared = accounts.some((o) => o.id !== a.id && o.name === a.name);
    return shared ? `${a.name} (${providerTitle(a.provider)} ···${a.providerAccountId.slice(-4)})` : a.name;
  };
}
