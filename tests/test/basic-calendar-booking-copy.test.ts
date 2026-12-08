// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { OutsideProvider } from '@mados/calendars';
import { expect, it } from 'vitest';
import { createFakeCalendar } from '../src/fakes-calendars.ts';

it('reflects a rescheduled booking once in its chosen calendar and removes only that copy on cancellation', async () => {
  const calendar = createFakeCalendar();
  const api: Pick<Required<OutsideProvider>, 'push' | 'remove'> = calendar.provider;
  const signIn = (user: string) => calendar.signIn(user, [{ id: 'primary', name: 'Main' }, { id: 'team', name: 'Team' }]);
  const { account } = await calendar.provider.connect(signIn('owner').code, 'owner');
  const second = await calendar.provider.connect(signIn('manager').code, 'manager');
  const original = { ourId: 'consultation', title: 'Portrait', start: '2026-12-01T09:00:00Z', end: '2026-12-01T09:30:00Z' };
  const moved = { ...original, title: 'Portrait follow-up', start: '2026-12-01T11:00:00Z', end: '2026-12-01T11:30:00Z' };
  const { eventId } = await api.push(account, 'primary', original);
  const team = await api.push(account, 'team', original);
  const otherOwner = await api.push(second.account, 'primary', original);
  await api.push(account, 'primary', moved, { again: true });
  await api.push(account, 'primary', moved, { again: true });

  expect(calendar.events).toHaveLength(3);
  expect(calendar.events.find(event => event.id === eventId)).toMatchObject(moved);
  await api.remove(account, 'primary', original.ourId);
  await api.remove(account, 'primary', original.ourId);
  expect(calendar.events.map(event => event.id).sort()).toEqual([team.eventId, otherOwner.eventId].sort());
  expect(calendar.events.every(event => event.start === original.start)).toBe(true);
});
