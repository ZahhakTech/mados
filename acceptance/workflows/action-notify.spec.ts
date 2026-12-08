// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { fake } from '../_support/fakes.ts';
import * as PL from '../contracts/platform.ts';
import { AWAY_TOOLS, ada, away, bob, call, cast, done, enrol, key, live, manual, notified, rest, rests, run, settle, skipped, stepLog, userId, withRole, type Step } from '../_support/workflows.ts';
import { CORE, REFUSED, addRefused } from './helpers-actions-a.ts';

const KIM = 'Kim';
const SAM = 'Sam';

const notify = (to: Extract<Step, { kind: 'notify' }>['to']): Step => ({ id: key('notify'), kind: 'notify', to, title: 'New enquiry from {{record.firstName}}' });
const TOOLS = [...CORE, 'notifications.list'];

export const uses: BindingFile['uses'] = {
  'workflows.action.notify.ac1': TOOLS,
  'workflows.action.notify.ac2': REFUSED,
  'workflows.action.notify.ac3': [...TOOLS, ...AWAY_TOOLS],
  'workflows.action.notify.ac4': TOOLS,
  'workflows.action.notify.ac5': [...TOOLS, 'notifications.preferences.set'],
  'workflows.action.notify.ac6': TOOLS,
};

export default {
  'workflows.action.notify.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect, { ownerId: userId(h, KIM) });
    const w = await live(h, expect, 'New enquiry', manual([notify(['owner'])]));
    await run(h, expect, w.id, a.id);
    expect.equal(await notified(h, expect, KIM, a.id), 1, 'Kim gets a Notification that links to Ada');
  },

  'workflows.action.notify.ac2': async ({ h, expect }) => {
    await addRefused(h, expect, 'New enquiry', notify(['owner']));
  },

  'workflows.action.notify.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const step = notify([{ userId: userId(h, SAM) }, { userId: userId(h, KIM) }]);
    const w = await live(h, expect, 'New enquiry', manual([step]), { who: KIM });
    await away(h, SAM, async () => {
      const started = await enrol(h, expect, w.id, a.id, { who: KIM });
      const e = await settle(h, expect, started.id, rests, 'the Enrollment to rest', KIM);
      expect.equal(await notified(h, expect, KIM, a.id), 1, 'Kim is notified');
      const entry = JSON.stringify(stepLog(expect, e, step.id, 'the notify step')).toLowerCase();
      expect.ok(entry.includes('sam') && entry.includes('no longer'), `the log says Sam was skipped as no longer a User of Acme: ${entry}`);
    });
  },

  'workflows.action.notify.ac4': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const w = await live(h, expect, 'New enquiry', manual([notify([{ userId: userId(h, KIM) }, { userId: userId(h, SAM) }])]));
    await withRole(h, KIM, 'assigned', async () => {
      await run(h, expect, w.id, b.id);
      expect.equal(await notified(h, expect, SAM, b.id), 1, 'Sam is notified');
      expect.equal(await notified(h, expect, KIM, b.id), 0, 'Kim, who cannot see Bob, gets nothing about him');
    });
  },

  'workflows.action.notify.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await done(expect, rest(h, KIM), PL.PreferencesNotify, { choices: [{ kind: 'workflow', email: false }] }, "Kim turns off email for workflows' Notifications");
    try {
      const w = await live(h, expect, 'New enquiry', manual([notify([{ userId: userId(h, KIM) }])]));
      const mark = fake(h, 'email').sent.length;
      await run(h, expect, w.id, a.id);
      expect.equal(await notified(h, expect, KIM, a.id), 1, 'Kim gets it in the app');
      const kimEmail = h.world.user(KIM).email.toLowerCase();
      expect.equal(fake(h, 'email').sent.slice(mark).filter((m) => m.to.some((to) => to.toLowerCase() === kimEmail)).length, 0, 'and no email');
    } finally {
      await call(rest(h, KIM), PL.PreferencesNotify, { choices: [{ kind: 'workflow', email: true }] });
    }
  },

  'workflows.action.notify.ac6': async ({ h, expect }) => {
    const cy = await cast(h, expect, 'Cy');
    const step = notify(['owner']);
    const w = await live(h, expect, 'New enquiry', manual([step]));
    const e = await run(h, expect, w.id, cy.id);
    skipped(expect, e, step.id, ['no owner'], 'notifying the owner of Cy, who has none');
  },
} satisfies Bindings;
