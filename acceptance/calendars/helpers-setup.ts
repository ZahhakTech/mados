// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { type As, type Slot, K, book, instant, lastEntry, local, many, userId } from '../_support/calendars.ts';
import type { In, Out } from '../contracts/shared.ts';

export type Booked = Out<typeof K.BookingCreate>;

export async function bookAt(
  h: Harness,
  expect: Expect,
  calendarId: string,
  who: { contactId: string } | { person: In<typeof K.BookingCreate>['person'] },
  date: string,
  time: string,
  timeZone: string,
  as: As = {},
  extra: Partial<In<typeof K.BookingCreate>> = {},
): Promise<Booked> {
  const input: In<typeof K.BookingCreate> = { calendarId, local: { date, time }, timeZone, ...who, ...extra } as In<typeof K.BookingCreate>;
  return book(h, expect, input, `booking ${date} ${time} ${timeZone}`, as);
}

export function requestAt(d: Driver, calendarId: string, who: { contactId: string } | { person: { firstName: string; email?: string } }, date: string, time: string, timeZone: string, extra: Record<string, unknown> = {}) {
  return d.call(K.BookingCreate.name, { calendarId, local: { date, time }, timeZone, ...who, ...extra });
}

export async function fill(h: Harness, expect: Expect, calendarId: string, start: string, n: number, subAccount = 'Acme'): Promise<Booked[]> {
  const ids = await many(h, expect, n, () => ({}), subAccount);
  const out: Booked[] = [];
  const as: As = { who: subAccount === 'Acme' ? 'Acme Admin' : `${subAccount} Admin`, subAccount };
  for (const contactId of ids) out.push(await book(h, expect, { calendarId, contactId, start }, 'filling a seat', as));
  return out;
}

export function times(slots: readonly Slot[], timeZone: string): string[] {
  return slots.map((slot) => local(slot.start, timeZone).time);
}

export async function byAssistant(h: Harness, expect: Expect, recordId: string, grantId: string, who: string, what: string): Promise<void> {
  const last = await lastEntry(h, recordId);
  expect.equal(
    { kind: last.principalKind, id: last.principalId, onBehalfOf: last.onBehalfOf },
    { kind: 'connected-assistant', id: grantId, onBehalfOf: userId(h, who) },
    `${what}: the Activity log names the assistant and the User who gave the Grant`,
  );
}

export const at = instant;
