// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { workspaceRoot } from '@mados/db';
import { expect, it } from 'vitest';
import { boot } from '../src/index.ts';
import { acceptanceTemplate, loadFeatureLists, type BindingFile } from '../src/acceptance/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

const id = 'calendars.confirmation.send';
const feature = loadFeatureLists(join(workspaceRoot(), 'features')).flatMap(list => list.features).find(item => item.id === id);
it.each([
  { channel: 'sms', delayed: true, key: 'ac2' },
  { channel: 'email', delayed: true, key: 'ac1' },
  { channel: 'sms', delayed: false, key: 'ac2' },
] as const)('observes the booking confirmation over $channel with delayed delivery $delayed', async ({ channel, delayed, key }) => {
  const step = feature?.acceptance.find(item => item.id === key);
  if (!feature || !step || typeof step.test !== 'string') throw new Error('Missing the booking confirmation feature or step');
  const [file, name] = step.test.split('#');
  if (!file || !name) throw new Error('Invalid booking confirmation binding');
  const { default: bindings } = await import(pathToFileURL(join(workspaceRoot(), file)).href) as BindingFile;
  const confirmation = bindings[name];
  if (!confirmation) throw new Error('Missing the booking confirmation binding');
  const h = await boot({ template: await acceptanceTemplate(), engine: true, relay: { texts: true, phone: true } });
  try {
    const engine = h.engine;
    if (!engine) throw new Error('Missing booking worker');
    const held = Promise.withResolvers<void>();
    const stopHolding = engine.relay.hold(event => {
      if (!delayed || event.kind !== 'business' || event.type !== 'calendars.booking.created') return false;
      held.resolve();
      return true;
    });
    if (!delayed) h.fakes.sms.failNext({ code: '30006', message: 'This test number cannot receive a text.' });
    try {
      const result = confirmation({ h, feature, step, expect: acceptanceExpect });
      if (delayed) {
        await Promise.all([result, (async () => {
          await held.promise;
          await delay(4_000);
          stopHolding();
          expect(await engine.relay.release()).toBe(1);
        })()]);
        if (channel === 'email') {
          const received = h.fakes.email.sent.filter(message => message.subject === 'Your booking');
          expect(received).toHaveLength(1);
          expect(received[0]?.text ?? received[0]?.html).toContain('Tuesday 15 June 2027, 2:00 PM BST');
        }
      } else {
        await expect(result).rejects.toThrow(/timed out waiting for the booking confirmation reaches the SMS carrier/);
      }
      if (channel === 'sms') {
        expect(h.fakes.sms.sent.filter(message => message.body.startsWith('Booked:'))).toHaveLength(delayed ? 1 : 0);
        expect(h.fakes.relay.calls.some(request => request.seam === 'send.sms' && request.method === 'send' && request.ran)).toBe(true);
      }
    } finally {
      stopHolding();
    }
  } finally {
    await h.close();
  }
}, 120_000);
