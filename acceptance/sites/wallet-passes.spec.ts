// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { PL, USER, addressOf, asKim, call, done, forbiddenEach, open, publish, rest, siteFake, siteWith, without } from './helpers.ts';

const BASE = ['sites.projects.create', 'sites.projects.get', 'sites.pages.create', 'sites.projects.publish', 'links.create', 'links.update', 'links.wallet-passes.get'];

export const uses: BindingFile['uses'] = {
  'sites.link.wallet-pass.ac1': BASE,
  'sites.link.wallet-pass.ac2': BASE,
  'sites.link.wallet-pass.ac3': BASE,
  'sites.link.wallet-pass.ac4': BASE,
};

async function menu(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0]) {
  const site = await publish(h, expect, await siteWith(h, expect, 'Acme home', ['/', '/menu', '/spring-menu']));
  const made = await done(expect, rest(h, USER), PL.LinkCreate, { kind: 'qr', name: 'Menu code', destination: { url: addressOf(site, '/menu') }, fallbackUrl: addressOf(site, '/') }, 'the QR code for /menu');
  if (!made.link) throw new Error('no link');
  return { site, link: made.link };
}

const leadsTo = async (h: Parameters<typeof rest>[0], url: string) => (await open(h, url)).response.headers.get('location');

export default {
  'sites.link.wallet-pass.ac1': async ({ h, expect }) => {
    const { site, link } = await menu(h, expect);
    const pass = await done(expect, rest(h, USER), PL.WalletPassCreate, { linkId: link.id, platform: 'ios' }, 'offering it as a wallet pass');
    const onPhone = await siteFake(h, 'wallets').add(pass.url, 'ios');
    expect.ok(/acme/i.test(onPhone.organization) && onPhone.logo, "the pass shows Acme's name and logo");
    expect.equal(await leadsTo(h, onPhone.barcode), addressOf(site, '/menu'), 'and scanning its code opens /menu');
  },
  'sites.link.wallet-pass.ac2': async ({ h, expect }) => {
    const { site, link } = await menu(h, expect);
    const pass = await done(expect, rest(h, USER), PL.WalletPassCreate, { linkId: link.id, platform: 'ios' }, 'the pass');
    await siteFake(h, 'wallets').add(pass.url, 'ios');
    await done(expect, rest(h, USER), PL.LinkUpdate, { id: link.id, destination: { url: addressOf(site, '/spring-menu') } }, 'changing the destination');
    expect.equal(await leadsTo(h, (await siteFake(h, 'wallets').current(pass.url)).barcode), addressOf(site, '/spring-menu'), "the pass's code opens /spring-menu");
  },
  'sites.link.wallet-pass.ac3': async ({ h, expect }) => {
    const { link } = await menu(h, expect);
    await asKim(h, without('create'), async (kim) => forbiddenEach(expect, await call(kim, PL.WalletPassCreate, { linkId: link.id, platform: 'ios' }), 'offering it as a wallet pass'));
  },
  'sites.link.wallet-pass.ac4': async ({ h, expect }) => {
    const { site, link } = await menu(h, expect);
    const pass = await done(expect, rest(h, USER), PL.WalletPassCreate, { linkId: link.id, platform: 'ios' }, 'the pass');
    await siteFake(h, 'wallets').add(pass.url, 'ios');
    await done(expect, rest(h, USER), PL.LinkUpdate, { id: link.id, delete: true }, 'deleting the link');
    await h.engine?.settle();
    const now = await siteFake(h, 'wallets').current(pass.url);
    expect.equal(now.voided, true, 'the pass shows as void');
    expect.equal(await leadsTo(h, now.barcode), addressOf(site, '/'), 'its code opens the fallback page');
    expect.equal((await done(expect, rest(h, USER), PL.WalletPassGet, { id: pass.id }, 'reading the pass')).voided, true, 'and reads as void');
  },
} satisfies Bindings;
