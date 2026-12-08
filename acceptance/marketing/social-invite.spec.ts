// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { waits } from '../_support/platform.ts';
import {
  ADMIN,
  BIRCH_ADMIN,
  DAY,
  M,
  SAM,
  SEND_LIMIT_TOOLS,
  asLacking,
  assistantOf,
  call,
  done,
  entries,
  fakeNetwork,
  ident,
  lacking,
  noOtherAccounts,
  notifiedAbout,
  pass,
  refused,
  rest,
  tokenOf,
  visitor,
  withRole,
  withSendLimit,
  words,
  mentions,
} from './helpers.ts';

const BASE = ['email.send', 'social-accounts.invites.open', 'social-accounts.invites.connect', 'social-accounts.invites.list', 'social-accounts.list'];

export const uses: BindingFile['uses'] = {
  'marketing.social.invite.ac1': [...BASE, 'notifications.list'],
  'marketing.social.invite.ac2': BASE,
  'marketing.social.invite.ac3': [...BASE, 'social-accounts.disconnect'],
  'marketing.social.invite.ac4': BASE,
  'marketing.social.invite.ac5': BASE,
  'marketing.social.invite.ac6': [...BASE, ...SEND_LIMIT_TOOLS],
};

const accounts = async (h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], subAccount = 'Acme') =>
  (await done(expect, rest(h, subAccount === 'Acme' ? ADMIN : BIRCH_ADMIN, subAccount), M.AccountList, {}, `listing ${subAccount}'s social accounts`)).accounts;

async function invite(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], who = ADMIN) {
  return done(expect, rest(h, who), M.InviteCreate, { email: ident(h, 'owner@acme.example') }, 'sending an invite to owner@acme.example');
}

export default {
  'marketing.social.invite.ac1': async ({ h, expect }) => {
    await withRole(h, SAM, lacking('marketing', []), async () => {
      const sent = await invite(h, expect, SAM);
      const token = tokenOf(sent.url);
      const opened = await done(expect, visitor(h), M.InviteOpen, { invite: token }, 'the client opening the invite');
      expect.ok(opened.networks.some((n) => n.name === 'fake-social'), 'it offers the networks to connect');
      const fake = fakeNetwork(h);
      const made = fake.account({ name: 'Client page' });
      const connected = await done(expect, visitor(h), M.InviteConnect, { invite: token, network: 'fake-social', code: made.code }, 'the client connecting a page through it');
      const account = connected.accounts[0];
      expect.ok(account !== undefined && (await accounts(h, expect)).some((a) => a.id === account.id && a.status === 'connected'), 'the page appears in Acme');
      expect.ok((await notifiedAbout(h, expect, SAM, account?.id ?? '')) > 0, 'the User gets a Notification');
      expect.ok(JSON.stringify(await entries(h, account?.id ?? '')).includes(sent.invite.id), 'the Activity log names the invite');
    });
  },

  'marketing.social.invite.ac2': async ({ h, expect }) => {
    const before = (await done(expect, rest(h, ADMIN), M.InviteList, {}, 'listing invites')).invites.length;
    await asLacking(h, 'marketing', ['manage-settings'], async (d) => refused(expect, await call(d, M.InviteCreate, { email: ident(h, 'owner@acme.example') }), 'forbidden', 'sending an invite'));
    expect.equal((await done(expect, rest(h, ADMIN), M.InviteList, {}, 'listing invites again')).invites.length, before, 'nothing is sent');
  },

  'marketing.social.invite.ac3': async ({ h, expect }) => {
    const sent = await invite(h, expect);
    await noOtherAccounts(h, expect);
    await pass(h, 8 * DAY);
    const before = (await accounts(h, expect)).length;
    const outcome = await call(visitor(h), M.InviteOpen, { invite: tokenOf(sent.url) });
    refused(expect, outcome, 'forbidden', 'opening the invite 8 days later');
    mentions(expect, words(outcome), ['expired'], 'refused as expired');
    expect.ok(!(await call(visitor(h), M.InviteConnect, { invite: tokenOf(sent.url), network: 'fake-social', code: fakeNetwork(h).account().code })).ok, 'connecting through it is refused too');
    expect.equal((await accounts(h, expect)).length, before, 'nothing is connected');
  },

  'marketing.social.invite.ac4': async ({ h, expect }) => {
    const sent = await invite(h, expect);
    await done(expect, rest(h, ADMIN), M.InviteRevoke, { id: sent.invite.id }, 'the requester revoking it');
    const before = (await accounts(h, expect)).length;
    expect.ok(!(await call(visitor(h), M.InviteOpen, { invite: tokenOf(sent.url) })).ok, 'opening it is refused');
    expect.ok(!(await call(visitor(h), M.InviteConnect, { invite: tokenOf(sent.url), network: 'fake-social', code: fakeNetwork(h).account().code })).ok, 'connecting through it is refused');
    expect.equal((await accounts(h, expect)).length, before, 'nothing is connected');
  },

  'marketing.social.invite.ac5': async ({ h, expect }) => {
    const sent = await invite(h, expect);
    const birchBefore = (await accounts(h, expect, 'Birch')).length;
    const acmeBefore = (await accounts(h, expect)).length;
    const outcome = await call(visitor(h, 'Birch'), M.InviteConnect, { invite: tokenOf(sent.url), network: 'fake-social', code: fakeNetwork(h).account().code });
    expect.equal((await accounts(h, expect, 'Birch')).length, birchBefore, 'Birch gains no account');
    const acmeAfter = (await accounts(h, expect)).length;
    expect.ok(outcome.ok ? acmeAfter === acmeBefore + 1 : acmeAfter === acmeBefore, `refused, or connected only to the invite's own Sub-account (${JSON.stringify(outcome).slice(0, 300)})`);
  },

  'marketing.social.invite.ac6': async ({ h, expect }) => {
    await withSendLimit(h, expect, async () => {
      const before = (await done(expect, rest(h, ADMIN), M.InviteList, {}, 'listing invites')).invites.length;
      const { driver } = assistantOf(h, ADMIN);
      waits(expect, await call(driver, M.InviteCreate, { email: ident(h, 'owner@acme.example') }), 'the assistant sending an invite under the Send limit');
      expect.equal((await done(expect, rest(h, ADMIN), M.InviteList, {}, 'listing invites again')).invites.length, before, 'the invite waits for a person');
    });
  },
} satisfies Bindings;
