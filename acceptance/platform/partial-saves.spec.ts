// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ADMIN, P, USER, as } from '../_support/platform.ts';
import { call, done } from '../_support/steps.ts';

export const uses: BindingFile['uses'] = {
  'platform.notification.preferences.ac7': ['notifications.preferences.get'],
};

export default {
  'platform.notification.preferences.ac7': async ({ h, expect }) => {
    const sam = as(h, USER);
    const admin = as(h, ADMIN);
    const mention = async (what: string) => (await done(expect, sam, P.PreferencesNotifyGet, {}, what)).choices.find((c) => c.kind === 'mention');
    const before = await mention("Sam's choices before");
    expect.ok(before !== undefined && !before.own && before.push, `Sam never chose for mentions and follows Acme's default, push on: ${JSON.stringify(before)}`);
    try {
      await done(expect, sam, P.PreferencesNotify, { choices: [{ kind: 'mention', email: false }] }, 'Sam turning email off for mentions, naming email alone');
      await done(expect, admin, P.DefaultsNotify, { choices: [{ kind: 'mention', push: false }] }, "Acme's Admin making push off by default for mentions");
      const after = await mention("Sam's choices once Acme's default changed");
      expect.equal(after?.email, false, "email for mentions stays off, Sam's own choice");
      expect.equal(after?.push, false, `push for mentions, which Sam never chose, follows Acme's default and is off: ${JSON.stringify(after)}`);
    } finally {
      await call(admin, P.DefaultsNotify, { choices: [{ kind: 'mention', push: true }] });
      await call(sam, P.PreferencesNotify, { choices: [{ kind: 'mention', email: true }] });
    }
  },
} satisfies Bindings;
