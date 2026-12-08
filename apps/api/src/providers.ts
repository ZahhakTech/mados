// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { PlatformPayments } from '@mados/wallet';
import type { Carrier } from '@mados/phone';
import { ProviderRefusal, type PaymentProvider } from '@mados/payments';

const PHONE_OFF = 'Phone numbers are not set up on this server yet.';
const PAYMENTS_OFF = 'Payments are not set up on this server yet.';

export function carrierNotSetUp(provider = 'twilio'): Carrier {
  const refused = () => Promise.resolve({ ok: false as const, reason: PHONE_OFF });
  const fail = (): Promise<never> => Promise.reject(new Error(PHONE_OFF));
  return {
    provider,
    openAccount: fail,
    search: () => Promise.resolve([]),
    offered: () => Promise.resolve(null),
    buy: refused,
    release: fail,
    restore: () => Promise.resolve(false),
    move: refused,
    emergencyAddress: refused,
    submit: fail,
    requirements: () => Promise.resolve(null),
    confirm: () => Promise.resolve(false),
    brand: refused,
    lookup: () => Promise.resolve({ lineType: 'unknown', carrier: null }),
    call: refused,
    whatsAppNumber: refused,
    whatsAppCallPermission: () => Promise.resolve(false),
    requestWhatsAppCallPermission: refused,
    control: refused,
    drop: refused,
    verificationCall: fail,
    portOutPin: fail,
  };
}

export function platformPaymentsNotSetUp(): PlatformPayments {
  return {
    charge: () => Promise.reject(new ProviderRefusal('provider_unavailable', PAYMENTS_OFF)),
    card: () => Promise.resolve({ onFile: false, changedAt: null }),
  };
}

export function paymentProviderNotSetUp(): PaymentProvider {
  return new Proxy({ id: 'none', title: 'Not set up' } as unknown as PaymentProvider, {
    get(target, property) {
      if (property in target) return (target as unknown as Record<PropertyKey, unknown>)[property];
      if (property === 'then') return undefined;
      return () => Promise.reject(new ProviderRefusal('provider_unavailable', PAYMENTS_OFF));
    },
  });
}
