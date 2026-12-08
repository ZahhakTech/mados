// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export interface EventsConfig {
  url: string;
  project: string;
  secret: string;
}

export const sign = (secret: string, text: string): string => createHmac('sha256', secret).update(text, 'utf8').digest('hex');

export function signedBy(secret: string, text: string, signature: string): boolean {
  const want = Buffer.from(sign(secret, text), 'hex');
  const got = Buffer.from(signature, 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}

export class EventRefused extends Error {
  override readonly name = 'EventRefused';
  readonly status: number;
  readonly said: string;
  constructor(event: string, status: number, said: string) {
    super(`the API refused the ${event} event: ${status}`);
    this.status = status;
    this.said = said;
  }
}

export async function post(config: EventsConfig, data: Record<string, unknown>, send: typeof fetch = fetch): Promise<Record<string, unknown>> {
  const payload = JSON.stringify({ id: `EV${randomBytes(12).toString('hex')}`, type: 'room', data });
  const body = JSON.stringify({ provider: 'livekit', connection: config.project, payload, signature: sign(config.secret, payload) });
  const response = await send(config.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  if (!response.ok) throw new EventRefused(String(data['event']), response.status, (await response.text().catch(() => '')).slice(0, 300));
  const answer = (await response.json().catch(() => null)) as { data?: Record<string, unknown> } | null;
  return answer?.data ?? {};
}
