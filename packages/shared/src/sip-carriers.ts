// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import list from './sip-carriers.json' with { type: 'json' };

export interface SipCarrier {
  id: string;
  name: string;
  auth: 'password' | 'addresses';
  signalling: readonly string[];
}

export const SIP_CARRIERS: readonly SipCarrier[] = list.carriers.map((c) => ({ id: c.id, name: c.name, auth: c.auth === 'password' ? 'password' : 'addresses', signalling: c.signalling }));
