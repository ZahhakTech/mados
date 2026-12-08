// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { handOver } from '../_support/account.ts';
import { without } from '../_support/messaging.ts';
import { ADMIN, OWNER, call, cast, done, forbidden, loggedBy, mentions, refused, rest, withRole } from '../_support/steps.ts';
import {
  ADDRESSES,
  BUSINESS,
  CHECK,
  CONTACT,
  K,
  LEGAL,
  SAM,
  UNDO,
  WITHDRAW,
  adminOf,
  blocked,
  check,
  nextTuesday,
  own,
  person,
  restore,
  subId,
  ready,
  us,
  withdraw,
  ZONES,
} from './support.ts';

const ACME = LEGAL.Acme;
const HANDOVER = ['handovers.start', 'handovers.accept', 'handovers.get'];

export const uses: BindingFile['uses'] = {
  'consent.sending-business.ac1': [...BUSINESS, ...UNDO, ...CONTACT, ...CHECK],
  'consent.sending-business.ac2': [...BUSINESS, ...UNDO],
  'consent.sending-business.ac3': [...BUSINESS],
  'consent.sending-business.ac4': [...BUSINESS, ...UNDO, ...CONTACT, ...WITHDRAW, ...CHECK],
  'consent.sending-business.ac5': [...BUSINESS, ...UNDO],
  'consent.sending-business.ac6': [...BUSINESS, ...HANDOVER, ...CONTACT, ...WITHDRAW, ...CHECK],
};

export default {
  'consent.sending-business.ac1': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const draft = await own(h, expect, 'Acme');
    expect.equal(draft.setUp, false, 'Acme has no Sending business set up yet');
    const made = await done(expect, admin, K.SendingBusinessCreate, ACME, "entering Acme's legal details");
    try {
      expect.equal(
        [made.setUp, made.name, made.companyNumber, made.country, made.postalAddress?.city],
        [true, 'Acme Ltd', ACME.companyNumber ?? null, 'US', 'Washington'],
        "Acme's Sending business holds what was entered",
      );
      expect.ok(made.subAccountIds.includes(subId(h, 'Acme')), 'Acme sends under it');
      expect.equal((await own(h, expect, 'Acme')).id, made.id, 'it is the one Acme reads back');
      await loggedBy(h, expect, made.id, ADMIN, 'setting up the Sending business');
      const a = await person(h, expect, { phone: us('202') });
      for (const channel of ['sms', 'call', 'email'] as const) {
        const decision = await check(h, expect, { contactId: a.id, channel, purpose: 'informational:appointments' }, `a planned ${channel} from Acme`);
        expect.equal(decision.sendingBusinessId, made.id, `a new ${channel} from Acme carries it`);
      }
    } finally {
      await restore(h, admin, made.id, K.SendingBusinessCreate.name);
    }
  },

  'consent.sending-business.ac2': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const made = await done(expect, admin, K.SendingBusinessCreate, ACME, "setting up Acme's Sending business");
    try {
      await withRole(h, SAM, without('conversations', []), async () => {
        forbidden(expect, await call(rest(h, SAM), K.SendingBusinessUpdate, { id: made.id, postalAddress: ADDRESSES.ohio }), 'changing the postal address without manage settings');
      });
      const now = await own(h, expect, 'Acme');
      expect.equal([now.postalAddress, now.version], [made.postalAddress, made.version], 'nothing changes');
    } finally {
      await restore(h, admin, made.id, K.SendingBusinessCreate.name);
    }
  },

  'consent.sending-business.ac3': async ({ h, expect }) => {
    const { companyNumber: _number, ...withoutNumber } = ACME;
    const message = refused(expect, await call(rest(h, ADMIN), K.SendingBusinessCreate, withoutNumber), 'invalid_input', 'saving with no company number or tax id', 'companyNumber');
    mentions(expect, message, ['company number', 'tax'], 'the error names the missing field');
    expect.equal((await own(h, expect, 'Acme')).setUp, false, 'nothing is saved');
  },

  'consent.sending-business.ac4': async ({ h, expect }) => {
    const acme = await done(expect, rest(h, ADMIN), K.SendingBusinessCreate, ACME, "setting up Acme's Sending business");
    const cedarAdmin = rest(h, adminOf('Cedar'), 'Cedar');
    const cedarOwn = await done(expect, cedarAdmin, K.SendingBusinessCreate, { ...ACME, name: 'Acme Ltd (Cedar brand)' }, "setting up Cedar's with Acme's company number");
    const owner = rest(h, OWNER, null);
    try {
      const shared = await done(expect, owner, K.SendingBusinessShare, { id: acme.id, subAccountId: subId(h, 'Cedar') }, "making Cedar use Acme's Sending business");
      expect.ok(shared.subAccountIds.includes(subId(h, 'Cedar')) && shared.subAccountIds.includes(subId(h, 'Acme')), 'Acme and Cedar both send under it');
      expect.equal((await own(h, expect, 'Cedar')).id, acme.id, 'Cedar reads it as its own');
      const phone = us('202');
      const inAcme = await person(h, expect, { phone });
      const inCedar = await person(h, expect, { phone, subAccount: 'Cedar' });
      const before = await check(h, expect, { contactId: inCedar.id, channel: 'sms', purpose: 'marketing', at: nextTuesday(ZONES.newYork) }, 'a planned marketing SMS from Cedar', adminOf('Cedar'), 'Cedar');
      expect.equal(before.sendingBusinessId, acme.id, "Cedar's messages carry Acme's Sending business");
      await withdraw(h, expect, { contactId: inAcme.id, channel: 'sms', method: 'keyword', words: 'STOP' }, 'the person replies STOP to Acme');
      const after = await check(h, expect, { contactId: inCedar.id, channel: 'sms', purpose: 'marketing', at: nextTuesday(ZONES.newYork) }, 'a marketing SMS from Cedar to the same number', adminOf('Cedar'), 'Cedar');
      blocked(expect, after, 'withdrawn', 'the two Sub-accounts share one suppression list');
    } finally {
      await restore(h, owner, acme.id, K.SendingBusinessShare.name);
      await restore(h, cedarAdmin, cedarOwn.id, K.SendingBusinessCreate.name);
      await restore(h, rest(h, ADMIN), acme.id, K.SendingBusinessCreate.name);
    }
  },

  'consent.sending-business.ac5': async ({ h, expect }) => {
    const acme = await done(expect, rest(h, ADMIN), K.SendingBusinessCreate, ACME, "setting up Acme's Sending business");
    const birchAdmin = rest(h, adminOf('Birch'), 'Birch');
    const birch = await done(expect, birchAdmin, K.SendingBusinessCreate, LEGAL.Birch, "setting up Birch's with its own company number");
    try {
      const outcome = await call(rest(h, OWNER, null), K.SendingBusinessShare, { id: acme.id, subAccountId: subId(h, 'Birch') });
      mentions(expect, refused(expect, outcome, 'invalid_input', "making Birch use Acme's Sending business", 'subAccountId'), ['legal entity'], 'only the same legal entity shares one');
      expect.equal((await own(h, expect, 'Birch')).id, birch.id, 'Birch keeps its own Sending business');
      expect.ok(!(await own(h, expect, 'Acme')).subAccountIds.includes(subId(h, 'Birch')), "and Acme's gains nobody");
    } finally {
      await restore(h, birchAdmin, birch.id, K.SendingBusinessCreate.name);
      await restore(h, rest(h, ADMIN), acme.id, K.SendingBusinessCreate.name);
    }
  },

  'consent.sending-business.ac6': async ({ h, expect }) => {
    const z = await cast(h, expect, 'Zygmunt', { phone: us('202') });
    const birch = await ready(h, expect, 'Birch');
    await withdraw(h, expect, { contactId: z.id, purpose: 'marketing', method: 'keyword', words: 'STOP' }, "Zygmunt opts out of Birch's marketing", adminOf('Birch'), 'Birch');
    await handOver(h, expect, 'Birch', 'Harbor', 'Kestrel');
    try {
      const decision = await check(h, expect, { contactId: z.id, channel: 'sms', purpose: 'marketing', at: nextTuesday(ZONES.newYork) }, 'Kestrel checks a marketing SMS to Zygmunt', 'Owner of Kestrel', 'Birch');
      expect.equal(decision.sendingBusinessId, birch.id, 'the Sending business came with Birch');
      blocked(expect, decision, 'withdrawn', 'the opt-out came with it, and the SMS is blocked');
    } finally {
      await handOver(h, expect, 'Birch', 'Kestrel', 'Harbor');
    }
  },
} satisfies Bindings;
