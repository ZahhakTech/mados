// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { lacking } from '../_support/platform.ts';
import { BIRCH_ADMIN, MISSING, call, done, forbidden, refused, rest, sameRefusal, undoLast, userId, withRole } from '../_support/crm.ts';
import { B, bodyOf, edit, getProject, headingOf, renderEmail, sameBody, welcome, welcomeBody } from './helpers.ts';

export const uses: BindingFile['uses'] = {
  'builder.project.versions.ac4': ['activity-log.undo'],
  'builder.project.versions.ac5': ['builder.emails.render'],
};

export default {
  'builder.project.versions.ac1': async ({ h, expect }) => {
    const made = await welcome(h, expect, 'Hello');
    await edit(h, expect, made, welcomeBody('From Kim'), 'Kim');
    await edit(h, expect, made, welcomeBody('From Sam'), 'Sam');
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const { versions } = await done(expect, d, B.VersionsList, { projectId: made.id }, `listing the versions over ${d.surface}`);
      expect.equal(versions.map((v) => v.version), [3, 2, 1], 'versions 3, 2 and 1, newest first');
      expect.equal(
        versions.map((v) => [v.savedBy.kind, v.savedBy.id]),
        [['user', userId(h, 'Sam')], ['user', userId(h, 'Kim')], ['user', userId(h, 'Sam')]],
        'each names who saved it',
      );
    }
    const restored = await done(expect, rest(h, 'Sam'), B.VersionRestore, { projectId: made.id, version: 1 }, 'restoring version 1');
    expect.equal(restored.version, 4, 'the restore is version 4');
    sameBody(expect, bodyOf(restored), welcomeBody('Hello'), "with version 1's page");
    expect.equal(headingOf(await getProject(h, expect, made.id)), 'Hello', "the draft shows version 1's heading");
  },
  'builder.project.versions.ac2': async ({ h, expect }) => {
    const made = await welcome(h, expect, 'Hello');
    await edit(h, expect, made, welcomeBody('Hi there'));
    await withRole(h, 'Kim', lacking('builder', ['edit']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) {
        const { versions } = await done(expect, d, B.VersionsList, { projectId: made.id }, `listing the versions over ${d.surface}`);
        expect.equal(versions.map((v) => v.version), [2, 1], 'the versions are listed');
        forbidden(expect, await call(d, B.VersionRestore, { projectId: made.id, version: 1 }), `restoring version 1 over ${d.surface}`);
      }
    });
    const now = await getProject(h, expect, made.id);
    expect.equal([now.version, headingOf(now)], [2, 'Hi there'], 'the email is unchanged');
  },
  'builder.project.versions.ac3': async ({ h, expect }) => {
    const made = await welcome(h, expect, 'Hello');
    await edit(h, expect, made, welcomeBody('Hi there'));
    refused(expect, await call(rest(h, 'Sam'), B.VersionRestore, { projectId: made.id, version: 9 }), 'invalid_input', 'restoring version 9', 'version');
    const now = await getProject(h, expect, made.id);
    expect.equal([now.version, headingOf(now)], [2, 'Hi there'], 'the email is unchanged');
  },
  'builder.project.versions.ac4': async ({ h, expect }) => {
    const made = await welcome(h, expect, 'Hello');
    await edit(h, expect, made, welcomeBody('Hi there'));
    await done(expect, rest(h, 'Sam'), B.VersionRestore, { projectId: made.id, version: 1 }, 'restoring version 1');
    expect.equal(headingOf(await getProject(h, expect, made.id)), 'Hello', 'version 1 is restored');
    await undoLast(h, expect, rest(h, 'Sam'), made.id, 'undoing the restore');
    sameBody(expect, bodyOf(await getProject(h, expect, made.id)), welcomeBody('Hi there'), "the email shows version 2's page again");
  },
  'builder.project.versions.ac5': async ({ h, expect }) => {
    const made = await welcome(h, expect, 'Hello');
    await edit(h, expect, made, welcomeBody('Hi there'));
    const old = await renderEmail(h, expect, made, { version: 1 });
    expect.ok(old.html.includes('Hello') && !old.html.includes('Hi there'), "version 1 shows 'Hello'");
    const draft = await renderEmail(h, expect, made);
    expect.ok(draft.html.includes('Hi there') && !draft.html.includes('Hello'), "the draft still shows 'Hi there'");
  },
  'builder.project.versions.ac6': async ({ h, expect }) => {
    const made = await welcome(h, expect, 'Hello');
    await edit(h, expect, made, welcomeBody('Hi there'));
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    sameRefusal(expect, await call(birch, B.VersionsList, { projectId: made.id }), await call(birch, B.VersionsList, { projectId: MISSING }), "the Admin of Birch listing the versions of Acme's 'Welcome'");
    sameRefusal(
      expect,
      await call(birch, B.VersionRestore, { projectId: made.id, version: 1 }),
      await call(birch, B.VersionRestore, { projectId: MISSING, version: 1 }),
      "the Admin of Birch restoring version 1 of Acme's 'Welcome'",
    );
    expect.equal(headingOf(await getProject(h, expect, made.id)), 'Hi there', "Acme's email is unchanged");
  },
} satisfies Bindings;
