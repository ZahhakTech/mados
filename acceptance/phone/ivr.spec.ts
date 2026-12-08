// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as PL from '../contracts/platform.ts';
import { fake } from '../_support/fakes.ts';
import { ACCOUNT_TOOLS, KIM, USER, channelAccount, without } from '../_support/messaging.ts';
import { ADDRESS, CALL_TOOLS, P, carried, rang, ringIn, spareNumber, fund } from '../_support/phone.ts';
import { ADMIN, OWNER, ada, call, done, entries, forbidden, mentions, refused, rest, userId, withRole } from '../_support/steps.ts';

const MAIN = 'Acme main number';
const menus = new WeakMap<Harness, string>();

function options(h: Harness, one: string, two: string) {
  return [
    { key: '1', target: { kind: 'user' as const, userId: userId(h, one) } },
    { key: '2', target: { kind: 'user' as const, userId: userId(h, two) } },
  ];
}

async function menu(h: Harness, expect: Expect) {
  const main = await channelAccount(h, expect, MAIN);
  const known = menus.get(h);
  if (known) return { main, id: known };
  const made = await done(
    expect,
    rest(h, ADMIN),
    P.IvrCreate,
    { numberId: main.id, name: 'Main menu', menu: { greeting: { text: 'Press 1 for Sam, 2 for Kim.' }, options: options(h, USER, KIM), holdMusic: true, retries: 1, noInput: { kind: 'voicemail' } } },
    'building the menu',
  );
  await done(expect, rest(h, ADMIN), P.IvrPublish, { id: made.id }, 'publishing the menu');
  menus.set(h, made.id);
  return { main, id: made.id };
}

const TOOLS = [...ACCOUNT_TOOLS, ...CALL_TOOLS, 'contacts.create', 'calls.answer'];

export const uses: BindingFile['uses'] = {
  'phone.ivr.ac1': TOOLS,
  'phone.ivr.ac2': TOOLS,
  'phone.ivr.ac3': [...TOOLS, 'users.remove', 'users.restore'],
  'phone.ivr.ac4': TOOLS,
  'phone.ivr.ac5': TOOLS,
  'phone.ivr.ac6': ['wallet.topups.create', 'phone-numbers.buy'],
};

export default {
  'phone.ivr.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await menu(h, expect);
    const { carrierId, callId } = await ringIn(h, expect, a, MAIN);
    await fake(h, 'voice').press(carrierId, '2');
    expect.ok(carried(h, carrierId).heard.includes('hold-music'), 'Ada hears hold music');
    expect.equal(rang(h, carrierId), [userId(h, KIM)], "Kim's softphone rings");
    const answered = await done(expect, rest(h, KIM), P.CallAnswer, { id: callId }, 'Kim answers');
    expect.equal({ by: answered.answeredBy, option: answered.menuOption }, { by: userId(h, KIM), option: '2' }, 'the call is answered by Kim through option 2');
    await fake(h, 'voice').hangup(carrierId);
  },
  'phone.ivr.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await menu(h, expect);
    const { carrierId } = await ringIn(h, expect, a, MAIN);
    await fake(h, 'voice').press(carrierId, '7');
    await fake(h, 'voice').press(carrierId, '7');
    await fake(h, 'voice').press(carrierId, '');
    const heard = carried(h, carrierId).heard;
    expect.ok(heard.includes('retry-prompt'), 'she hears the retry prompt');
    expect.ok(heard.indexOf('voicemail-greeting') > heard.indexOf('retry-prompt'), 'then reaches voicemail, as set for no input');
  },
  'phone.ivr.ac3': async ({ h, expect }) => {
    const { id } = await menu(h, expect);
    const leaver = userId(h, 'Acme User');
    const live = (await done(expect, rest(h, ADMIN), P.IvrUpdate, { id, menu: { options: [...options(h, USER, KIM), { key: '3', target: { kind: 'user', userId: leaver } }] } }, 'adding option 3 for Acme User')).liveVersion;
    await done(expect, rest(h, OWNER, null), PL.UsersRemove, { userId: leaver }, 'Acme User leaves');
    try {
      const message = refused(expect, await call(rest(h, ADMIN), P.IvrPublish, { id }), 'invalid_input', 'publishing a menu whose option 3 points to a User who has left', 'menu.options');
      mentions(expect, message, ['3'], 'the error names option 3');
      const after = await done(expect, rest(h, ADMIN), P.IvrUpdate, { id, menu: { options: options(h, USER, KIM) } }, 'taking option 3 out of the draft');
      expect.equal(after.liveVersion, live, 'the previous version stays live');
    } finally {
      await done(expect, rest(h, OWNER, null), PL.UsersRestore, { userId: leaver }, 'Acme User comes back');
    }
  },
  'phone.ivr.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const { id } = await menu(h, expect);
    const lines = (await entries(h, id)).length;
    await withRole(h, USER, without('phone', []), async () => {
      forbidden(expect, await call(rest(h, USER), P.IvrPublish, { id }), 'publishing without manage settings');
    });
    expect.equal((await entries(h, id)).length, lines, 'nothing is published');
    const { carrierId } = await ringIn(h, expect, a, MAIN);
    await fake(h, 'voice').press(carrierId, '1');
    expect.equal(rang(h, carrierId), [userId(h, USER)], 'the live menu is unchanged: 1 still rings Sam');
    await fake(h, 'voice').hangup(carrierId);
  },
  'phone.ivr.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const { id } = await menu(h, expect);
    const before = await done(expect, rest(h, ADMIN), P.IvrUpdate, { id, menu: { options: options(h, KIM, USER) } }, 'swapping 1 and 2 in the draft');
    const previous = before.liveVersion;
    if (previous === null) throw new Error('the menu has no live version');
    await done(expect, rest(h, ADMIN), P.IvrPublish, { id }, 'publishing the new menu');
    await done(expect, rest(h, ADMIN), P.IvrRestore, { id, version: previous }, 'restoring the previous version');
    const { carrierId } = await ringIn(h, expect, a, MAIN);
    await fake(h, 'voice').press(carrierId, '2');
    expect.equal(rang(h, carrierId), [userId(h, KIM)], 'calls follow the previous menu at once: 2 rings Kim');
    await fake(h, 'voice').hangup(carrierId);
  },
  'phone.ivr.ac6': async ({ h, expect }) => {
    await fund(h, expect);
    const n = spareNumber(h, ['voice']);
    const bare = await done(expect, rest(h, OWNER), P.NumberBuy, { number: n, emergencyAddress: ADDRESS }, 'buying a number with no menu');
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme' });
    const d = assistant.driver('mcp');
    const draft = await done(
      expect,
      d,
      P.IvrCreate,
      { numberId: bare.id, name: 'Front desk', menu: { greeting: { text: 'Press 1 for sales.' }, options: [{ key: '1', target: { kind: 'user', userId: userId(h, USER) } }], noInput: { kind: 'voicemail' } } },
      'the assistant drafts a menu from a description',
    );
    const live = await done(expect, d, P.IvrPublish, { id: draft.id }, 'the assistant publishes it');
    expect.ok(live.liveVersion !== null, 'the menu is live');
    const last = (await entries(h, draft.id)).at(-1);
    expect.equal({ kind: last?.principalKind, onBehalfOf: last?.onBehalfOf }, { kind: 'connected-assistant', onBehalfOf: userId(h, ADMIN) }, 'the Activity log names the assistant and the User who gave the Grant');
  },
} satisfies Bindings;
