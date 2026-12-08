// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { lacking } from '../_support/platform.ts';
import {
  BIRCH_ADMIN, MISSING, call, entries, forbidden, fresh, loggedBy, loggedByAssistant, mentions, refused, rest, sameRefusal, shaped, undoLast, withRole,
} from '../_support/crm.ts';
import { B, bodyOf, c, doc, edit, getProject, headingOf, invoiceBody, named, problemPaths, sameBody, welcome, welcomeBody } from './helpers.ts';

export const uses: BindingFile['uses'] = {
  'builder.project.write.ac7': ['activity-log.undo'],
};

const startsWithAny = (paths: readonly string[], prefix: string): boolean => paths.some((p) => p === prefix || p.startsWith(`${prefix}.`));

export default {
  'builder.project.write.ac1': async ({ h, expect }) => {
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const name = fresh('Welcome');
      const body = welcomeBody();
      const made = shaped(expect, B.ProjectCreate, await call(d, B.ProjectCreate, { name, kind: 'email', pages: [{ path: 'index', document: doc('email', body) }] }), `saving 'Welcome' over ${d.surface}`);
      expect.equal([made.kind, made.version, made.live], ['email', 1, null], 'an email at version 1, not live');
      const listed = await named(h, expect, name);
      expect.equal(listed.map((p) => p.id), [made.id], "'Welcome' is listed once");
      sameBody(expect, bodyOf(await getProject(h, expect, made.id)), body, 'its page as saved');
      expect.equal((await entries(h, made.id)).length, 1, 'one Activity log entry');
      await loggedBy(h, expect, made.id, 'Sam', 'the save');
    }
  },
  'builder.project.write.ac2': async ({ h, expect }) => {
    const name = fresh('Welcome');
    await withRole(h, 'Kim', lacking('builder', ['create']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, B.ProjectCreate, { name, kind: 'email', pages: [{ path: 'index', document: doc('email', welcomeBody()) }] }), `saving 'Welcome' over ${d.surface}`);
      }
    });
    expect.equal((await named(h, expect, name)).length, 0, 'nothing is saved');
  },
  'builder.project.write.ac3': async ({ h, expect }) => {
    const name = fresh('Broken');
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const body = [c('button', { text: 'Go' }), c('carousel', { slides: 3 })];
      const outcome = await call(d, B.ProjectCreate, { name, kind: 'email', pages: [{ path: 'index', document: doc('email', body) }] });
      refused(expect, outcome, 'invalid_input', `saving an email with two faults over ${d.surface}`);
      const paths = problemPaths(outcome);
      expect.ok(startsWithAny(paths, 'pages.0.document.body.0'), `the button with no link is named by its path, got ${JSON.stringify(paths)}`);
      expect.ok(startsWithAny(paths, 'pages.0.document.body.1'), `the unknown component is named by its path, got ${JSON.stringify(paths)}`);
    }
    expect.equal((await named(h, expect, name)).length, 0, 'nothing is saved');
  },
  'builder.project.write.ac4': async ({ h, expect }) => {
    const name = fresh('Signed email');
    const outcome = await call(rest(h, 'Sam'), B.ProjectCreate, {
      name, kind: 'email', pages: [{ path: 'index', document: doc('email', [c('text', { text: 'Sign below' }), c('signature', { signer: 'Ada' })]) }],
    });
    const message = refused(expect, outcome, 'invalid_input', 'saving an email holding a signature field', 'pages.0.document.body.1');
    mentions(expect, message, ['email-safe'], 'it says the signature field is not email-safe');
    expect.equal((await named(h, expect, name)).length, 0, 'nothing is saved');
  },
  'builder.project.write.ac5': async ({ h, expect }) => {
    const name = fresh('Future');
    const outcome = await call(rest(h, 'Sam'), B.ProjectCreate, { name, kind: 'email', pages: [{ path: 'index', document: doc('email', welcomeBody(), 99) }] });
    const message = refused(expect, outcome, 'invalid_input', 'saving a document in page format version 99', 'pages.0.document.format');
    mentions(expect, message, [String(B.FORMAT_VERSION)], 'the refusal names the versions there are');
    expect.equal((await named(h, expect, name)).length, 0, 'nothing is saved');
  },
  'builder.project.write.ac6': async ({ h, expect }) => {
    const made = await welcome(h, expect, 'Hello');
    const sams = await edit(h, expect, made, welcomeBody("Sam's heading"), 'Sam', 1);
    expect.equal(sams.version, 2, "Sam's save is version 2");
    const kims = await call(rest(h, 'Kim'), B.ProjectUpdate, { id: made.id, pages: [{ path: 'index', document: doc('email', welcomeBody("Kim's heading")) }], expectedVersion: 1 });
    const message = refused(expect, kims, 'invalid_input', "Kim saving from version 1", 'expectedVersion');
    mentions(expect, message, ['2'], 'the refusal names version 2');
    const now = await getProject(h, expect, made.id);
    expect.equal([now.version, headingOf(now)], [2, "Sam's heading"], "Sam's heading stays");
  },
  'builder.project.write.ac7': async ({ h, expect }) => {
    const made = await welcome(h, expect, 'Hello');
    await edit(h, expect, made, welcomeBody('Hi there'));
    expect.equal(headingOf(await getProject(h, expect, made.id)), 'Hi there', 'the new heading is saved');
    await undoLast(h, expect, rest(h, 'Sam'), made.id, 'undoing the save');
    expect.equal(headingOf(await getProject(h, expect, made.id)), 'Hello', "the heading is 'Hello' again");
  },
  'builder.project.write.ac8': async ({ h, expect }) => {
    const made = await welcome(h, expect, 'Hello');
    await withRole(h, 'Kim', lacking('builder', ['edit']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, B.ProjectUpdate, { id: made.id, pages: [{ path: 'index', document: doc('email', welcomeBody('Changed')) }] }), `saving a new heading over ${d.surface}`);
      }
    });
    const now = await getProject(h, expect, made.id);
    expect.equal([now.version, headingOf(now)], [1, 'Hello'], 'the email is unchanged');
  },
  'builder.project.write.ac9': async ({ h, expect }) => {
    const assistant = h.assistant('Sam', { subAccount: 'Acme' });
    const name = fresh('Assistant invoice');
    const outcome = await call(
      assistant.driver('mcp'),
      B.ProjectCreate,
      { name, kind: 'print', pages: [{ path: 'index', document: doc('print', invoiceBody()) }] },
      { operationId: randomUUID() },
    );
    const made = shaped(expect, B.ProjectCreate, outcome, 'the assistant saving a print document');
    expect.equal(made.kind, 'print', 'a print project');
    expect.equal((await named(h, expect, name)).map((p) => [p.id, p.kind]), [[made.id, 'print']], 'listed as a print project');
    await loggedByAssistant(h, expect, made.id, assistant.grant.id, 'Sam', 'the save');
  },
  'builder.project.write.ac10': async ({ h, expect }) => {
    const made = await welcome(h, expect, 'Hello');
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    sameRefusal(expect, await call(birch, B.ProjectGet, { id: made.id }), await call(birch, B.ProjectGet, { id: MISSING }), "the Admin of Birch reading Acme's 'Welcome'");
    const change = (id: string) => call(birch, B.ProjectUpdate, { id, pages: [{ path: 'index', document: doc('email', welcomeBody('Birch was here')) }] });
    sameRefusal(expect, await change(made.id), await change(MISSING), "the Admin of Birch saving a change to Acme's 'Welcome'");
    expect.equal(headingOf(await getProject(h, expect, made.id)), 'Hello', "Acme's email is unchanged");
  },
} satisfies Bindings;
