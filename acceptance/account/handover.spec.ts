// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { A, SALE_TOOLS, accountId, actionEntries, handOver, harborPay, kestrelOwner, lastAction, listed, owner, subId, withRoom } from '../_support/account.ts';
import { KESTREL_OWNER, OWNER, accountScope } from '../_support/money.ts';
import { M, PASSWORD, member, portalDriver, portalOf, signInWith } from '../_support/memberships.ts';
import { agencyLedger, code, standIn } from '../_support/wallet.ts';
import * as W from '../contracts/wallet.ts';
import { ACCOUNT_TOOLS, READ_TOOLS, V, channelAccount, conversationsOf, entriesOf, fresh, freshPhone, numberOf, textIn } from '../_support/messaging.ts';
import { as, bearer, developerApp, install } from '../_support/platform.ts';
import { O, copyIn, item, salesItem } from '../_support/setup.ts';
import { C, MISSING, R, approvalOf, call, cast, done, mentions, poll, refused, rest, shaped, userId } from '../_support/steps.ts';
import * as P from '../contracts/platform.ts';
import type { Out } from '../contracts/shared.ts';

type Handover = Out<typeof A.HandoverGet>;

async function offerBirch(h: Harness, expect: Expect): Promise<Handover> {
  return done(expect, owner(h), A.HandoverStart, { subAccountId: subId(h, 'Birch'), toAccountId: accountId(h, 'Kestrel') }, 'Harbor offers Birch to Kestrel');
}

async function withdraw(h: Harness, expect: Expect, offer: Handover): Promise<void> {
  const now = await call(owner(h), A.HandoverGet, { id: offer.id });
  if (now.ok && (now.data as Handover).status === 'open') await done(expect, owner(h), A.HandoverCancel, { id: offer.id }, 'withdrawing the offer');
}

async function harborHasBirch(h: Harness, expect: Expect): Promise<boolean> {
  return (await listed(expect, owner(h))).names.includes('Birch');
}

const back = (h: Harness, expect: Expect) => handOver(h, expect, 'Birch', 'Kestrel', 'Harbor');

const leeReach = (h: Harness, expect: Expect) =>
  done(expect, accountScope(h, OWNER), P.UsersReachSet, { userId: userId(h, 'Lee'), reach: { subAccountIds: [subId(h, 'Birch'), subId(h, 'Cedar')] } }, "Lee's reach into Birch and Cedar");

const birchContacts = async (h: Harness, expect: Expect, who: string) => (await done(expect, rest(h, who, 'Birch'), C.ContactList, { limit: 1 }, `${who} counts Birch's Contacts`)).count;

export const uses: BindingFile['uses'] = {
  'account.handover.start.ac1': ['clients.list'],
  'account.handover.start.ac2': ['notifications.list'],
  'account.handover.start.ac6': ['approvals.get'],
  'account.handover.start.ac7': ['clients.list'],
  'account.handover.start.ac8': ['contacts.list'],
  'account.handover.complete.ac1': ['handovers.start', 'clients.list', 'contacts.list'],
  'account.handover.complete.ac2': ['handovers.start', 'contacts.list', 'users.reach.set', 'users.role.set'],
  'account.handover.complete.ac3': ['handovers.start', 'contacts.list', 'clients.list', 'users.reach.set'],
  'account.handover.complete.ac4': [
    'handovers.start', 'contacts.create', 'memberships.portal.get', 'memberships.portal.update', 'memberships.portal.publish', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.portal.home', 'memberships.links.send', 'conversations.send',
  ],
  'account.handover.complete.ac6': ['handovers.start', 'handovers.cancel', 'clients.list', 'rebilling.set', ...SALE_TOOLS],
  'account.handover.complete.ac7': ['handovers.start', 'handovers.cancel'],
  'account.handover.complete.ac9': ['handovers.start', 'activity-log.undo', 'clients.list'],
  'account.handover.start.ac3': ['data-exports.start'],
  'account.handover.complete.ac5': [
    'handovers.start', 'clients.list', 'shared-items.create', 'shared-items.link', 'shared-items.get', 'pipelines.get', 'developer-apps.create', 'apps.install', 'apps.get', 'apps.scopes.approve', 'contacts.list',
  ],
  'account.handover.complete.ac8': ['handovers.start', 'clients.list', 'contacts.create', 'conversations.send', ...ACCOUNT_TOOLS, ...READ_TOOLS],
};

export const pending: BindingFile['pending'] = {
  'account.handover.complete.ac4':
    "not offered: the Member's password still works after the handover, but nothing asks them to set up two-factor sign-in again, because Members have none yet (its binding waits in `failing` below)",
};

export default {
  'account.handover.start.ac1': async ({ h, expect }) => {
    const harborBefore = (await actionEntries(h, 'handovers.start', 'Harbor')).length;
    const kestrelBefore = (await actionEntries(h, 'handovers.start', 'Kestrel')).length;
    const offer = await offerBirch(h, expect);
    try {
      const seen = await done(expect, kestrelOwner(h), A.HandoverGet, { id: offer.id }, "Kestrel's Owner sees the offer");
      expect.ok(seen.status === 'open' && seen.preview.moves.length > 0 && seen.preview.stays.length > 0, 'with the preview of what moves and what stays');
      expect.ok(await harborHasBirch(h, expect), 'nothing has moved');
      expect.ok((await actionEntries(h, 'handovers.start', 'Harbor')).length > harborBefore, "Harbor's Activity log records the offer");
      expect.ok((await actionEntries(h, 'handovers.start', 'Kestrel')).length > kestrelBefore, "and so does Kestrel's");
    } finally {
      await withdraw(h, expect, offer);
    }
  },
  'account.handover.start.ac2': async ({ h, expect }) => {
    const request = await done(expect, rest(h, 'Birch Owner', 'Birch'), A.HandoverStart, { subAccountId: subId(h, 'Birch'), toAccountId: accountId(h, 'Kestrel') }, "Birch's Owner asks to move Birch");
    try {
      const seen = await done(expect, kestrelOwner(h), A.HandoverGet, { id: request.id }, "Kestrel's Owner sees the request");
      expect.equal(seen.kind, 'request', 'as a request from the Sub-account');
      const notes = await done(expect, accountScope(h, OWNER), R.NotificationList, {}, "the Owner of Harbor's Notifications");
      expect.ok(notes.notifications.some((n) => n.kind.includes('handover')), 'the Owner of Harbor gets a Notification');
    } finally {
      await withdraw(h, expect, request);
    }
  },
  'account.handover.start.ac3': async ({ h, expect }) => {
    await done(expect, accountScope(h, OWNER), A.HandoverLockSet, { locked: true }, 'Harbor locks handovers');
    try {
      const message = refused(
        expect,
        await call(rest(h, 'Birch Owner', 'Birch'), A.HandoverStart, { subAccountId: subId(h, 'Birch'), toAccountId: accountId(h, 'Kestrel') }),
        'forbidden',
        "Birch's Owner asks to move Birch to Kestrel",
      );
      mentions(expect, message, ['Harbor'], 'the error says Harbor manages handovers');
      expect.done(await call(rest(h, 'Birch Owner', 'Birch'), P.DataExportStart, {}), "Birch's data export is still offered");
    } finally {
      await done(expect, accountScope(h, OWNER), A.HandoverLockSet, { locked: false }, 'unlocking handovers for later steps');
    }
  },
  'account.handover.start.ac4': async ({ h, expect }) => {
    const message = refused(expect, await call(accountScope(h, 'Sam'), A.HandoverStart, { subAccountId: subId(h, 'Acme'), toAccountId: accountId(h, 'Kestrel') }), 'forbidden', 'Sam offers Acme to Kestrel');
    mentions(expect, message, ['Owner'], 'only the Owner can offer a Sub-account');
  },
  'account.handover.start.ac5': async ({ h, expect }) => {
    const message = refused(expect, await call(owner(h), A.HandoverStart, { subAccountId: subId(h, 'Birch'), toAccountId: MISSING }), 'invalid_input', 'an Account id that does not exist', 'toAccountId');
    mentions(expect, message, [MISSING], 'the error names the Account');
    expect.ok(await harborHasBirch(h, expect), 'nothing changes');
  },
  'account.handover.start.ac6': async ({ h, expect }) => {
    const assistant = h.assistant(OWNER, { subAccount: null }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, A.HandoverStart, { subAccountId: subId(h, 'Birch'), toAccountId: accountId(h, 'Kestrel') }), 'the assistant offers Birch');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'it waits in the Approvals list');
    expect.equal((await actionEntries(h, 'handovers.start', 'Kestrel')).filter((e) => e.principalKind === 'connected-assistant').length, 0, 'Kestrel sees nothing until then');
  },
  'account.handover.start.ac7': async ({ h, expect }) => {
    const offer = await offerBirch(h, expect);
    const withdrawn = await done(expect, owner(h), A.HandoverCancel, { id: offer.id }, 'withdrawing the offer');
    expect.equal(withdrawn.status, 'cancelled', 'the offer is withdrawn');
    refused(expect, await call(kestrelOwner(h), A.HandoverGet, { id: offer.id }), 'not_found', 'Kestrel no longer sees it');
    expect.ok(await harborHasBirch(h, expect), 'nothing moved');
  },
  'account.handover.start.ac8': async ({ h, expect }) => {
    const offer = await offerBirch(h, expect);
    try {
      refused(expect, await call(rest(h, KESTREL_OWNER, 'Birch'), C.ContactList, {}), 'not_found', "Kestrel's Owner reads Birch's Contacts before accepting");
    } finally {
      await withdraw(h, expect, offer);
    }
  },
  'account.handover.complete.ac1': async ({ h, expect }) => {
    const contacts = await birchContacts(h, expect, OWNER);
    const harborBefore = (await actionEntries(h, 'handovers.accept', 'Harbor')).length;
    const kestrelBefore = (await actionEntries(h, 'handovers.accept', 'Kestrel')).length;
    await handOver(h, expect, 'Birch', 'Harbor', 'Kestrel');
    try {
      expect.ok((await listed(expect, kestrelOwner(h))).names.includes('Birch'), "Birch is in Kestrel's client list");
      expect.equal(await birchContacts(h, expect, KESTREL_OWNER), contacts, 'with its Contacts');
      expect.ok(!(await harborHasBirch(h, expect)), "Birch leaves Harbor's client list and switcher");
      expect.ok((await actionEntries(h, 'handovers.accept', 'Harbor')).length > harborBefore, "Harbor's Activity log records the handover");
      expect.ok((await actionEntries(h, 'handovers.accept', 'Kestrel')).length > kestrelBefore, "and so does Kestrel's");
    } finally {
      await back(h, expect);
    }
  },
  'account.handover.complete.ac2': async ({ h, expect }) => {
    const reach = (subs: string[], why: string) =>
      done(expect, accountScope(h, OWNER), P.UsersReachSet, { userId: userId(h, 'Birch Admin'), reach: { subAccountIds: subs.map((s) => subId(h, s)) } }, why);
    await reach(['Birch', 'Cedar'], "Birch's Admin also works in Cedar");
    await done(expect, rest(h, OWNER, 'Cedar'), P.UsersRoleSet, { userId: userId(h, 'Birch Admin'), role: { builtIn: 'admin' } }, 'as an Admin there');
    await done(expect, rest(h, 'Birch Admin', 'Cedar'), C.ContactList, { limit: 1 }, "Birch's Admin works in Cedar");
    await handOver(h, expect, 'Birch', 'Harbor', 'Kestrel');
    try {
      const inJuniper = h.as('Birch Admin', { subAccount: 'Birch', brand: 'Kestrel' }).driver('rest');
      await done(expect, inJuniper, C.ContactList, { limit: 1 }, "Birch's Admin signs in to Kestrel for Birch");
      await done(expect, rest(h, 'Birch Admin', 'Cedar'), C.ContactList, { limit: 1 }, 'and still to Harbor for Cedar');
    } finally {
      await back(h, expect);
      await reach(['Birch'], "Birch's Admin back to Birch alone");
    }
  },
  'account.handover.complete.ac3': async ({ h, expect }) => {
    await leeReach(h, expect);
    await done(expect, rest(h, 'Lee', 'Birch'), C.ContactList, { limit: 1 }, 'Lee reaches Birch');
    await handOver(h, expect, 'Birch', 'Harbor', 'Kestrel');
    try {
      refused(expect, await call(rest(h, 'Lee', 'Birch'), C.ContactList, {}), 'not_found', 'Lee can no longer reach Birch');
      expect.ok(!(await listed(expect, accountScope(h, 'Lee'))).names.includes('Birch'), 'and Birch leaves the clients Lee reaches');
    } finally {
      await back(h, expect);
      await leeReach(h, expect);
    }
  },
  'account.handover.complete.ac5': async ({ h, expect }) => {
    const shared = await salesItem(h, expect, ['Birch'], ['New', 'Called back'], `Missed call text back ${Date.now()}`);
    const copy = copyIn(h, shared, 'Birch');
    expect.equal(copy.state, 'following', "Birch follows Harbor's Shared item");
    const dev = await developerApp(h, expect, 'Birch sync', ['contacts.view']);
    const { app, token } = await install(h, expect, as(h, 'Birch Admin', 'Birch'), dev.developerApp.id, {}, 'Birch');
    const contacts = (d: ReturnType<typeof bearer>) => call(d, C.ContactList, { limit: 1 });
    expect.done(await contacts(bearer(h, token, 'Birch')), 'the App works in Birch before the handover');
    await handOver(h, expect, 'Birch', 'Harbor', 'Kestrel');
    try {
      const kestrel = h.world.accounts.find((a) => a.name === 'Kestrel');
      const brand = h.world.brands.find((b) => b.accountId === kestrel?.id && b.isDefault)?.name;
      if (!brand) throw new Error("no default Brand of Kestrel's in the seed");
      const birchOwner = h.as(KESTREL_OWNER, { subAccount: 'Birch' }).driver('rest');
      const local = await done(expect, birchOwner, O.PipelineGet, { id: copy.objectId }, "Birch's copy under Kestrel");
      expect.equal(local.id, copy.objectId, 'Birch keeps a local copy');
      expect.ok(!(await item(h, expect, shared.id)).copies.some((c) => c.subAccountId === copy.subAccountId), 'which no longer follows Harbor');
      expect.ok(!(await contacts(bearer(h, token, 'Birch', brand))).ok, 'the App stops');
      await done(expect, birchOwner, P.ScopesApprove, { id: app.id }, "Kestrel's Owner approving the App again");
      expect.done(await contacts(bearer(h, token, 'Birch', brand)), 'the App works again once approved');
    } finally {
      await back(h, expect);
    }
  },
  'account.handover.complete.ac8': async ({ h, expect }) => {
    const z = await cast(h, expect, 'Zygmunt', { phone: freshPhone() });
    await channelAccount(h, expect, 'Birch main number');
    await textIn(h, expect, { from: z.phone ?? '', to: numberOf('Birch main number'), body: 'STOP' }, 'Zygmunt replies STOP to Birch');
    await poll(async () => {
      for (const c of await conversationsOf(h, expect, z.id, 'Birch Admin', 'Birch')) if ((await entriesOf(h, expect, c.id, 'Birch Admin', 'Birch')).some((m) => m.body === 'STOP')) return true;
      return null;
    }, "Zygmunt's STOP to arrive", 10_000);
    await handOver(h, expect, 'Birch', 'Harbor', 'Kestrel');
    try {
      const inJuniper = h.as('Birch Admin', { subAccount: 'Birch', brand: 'Kestrel' }).driver('rest');
      const number = await done(expect, inJuniper, V.ChannelAccountList, {}, "Birch's Channel accounts under Kestrel");
      const birchMain = number.channelAccounts.find((a) => a.name === 'Birch main number');
      expect.ok(birchMain, 'Birch keeps its number');
      const sent = await done(expect, inJuniper, V.Send, { contactId: z.id, channel: 'sms', channelAccountId: birchMain?.id ?? '', body: fresh('Spring offer') }, 'a User sends Zygmunt an SMS');
      expect.equal(sent.status, 'blocked', 'the SMS is blocked by the same opt-out');
    } finally {
      await back(h, expect);
    }
  },
  'account.handover.complete.ac6': async ({ h, expect }) => {
    const s = await standIn(h);
    await harborPay(h, expect);
    await done(expect, owner(h), A.RebillingSet, { target: { subAccountId: subId(h, 'Birch') }, item: 'texts', rebill: true, markupBps: 20_000, currency: 'USD' }, 'Harbor rebills Birch');
    await done(expect, owner(h), W.WalletGet, { subAccountId: subId(h, 'Birch') }, "Birch's Wallet");
    const cw = code.cw(s.accountId, s.sub('Birch'));
    await s.set(cw, 5_000_000n, agencyLedger(s.accountId, 'USD'));
    const offer = await offerBirch(h, expect);
    try {
      const message = refused(
        expect,
        await withRoom(h, 'Kestrel', () => call(kestrelOwner(h), A.HandoverAccept, { id: offer.id })),
        'invalid_input',
        'Kestrel, with room for Birch, accepts it with an unsettled Sub-account Wallet',
        'id',
      );
      mentions(expect, message, ['balance'], 'the error names the unsettled balance');
      expect.ok(await harborHasBirch(h, expect), 'nothing moves');
    } finally {
      await withdraw(h, expect, offer);
      if (!(await harborHasBirch(h, expect))) await back(h, expect);
      await s.set(cw, 0n, agencyLedger(s.accountId, 'USD'));
      await done(expect, owner(h), A.RebillingSet, { target: { subAccountId: subId(h, 'Birch') }, item: 'texts', rebill: false }, 'Birch not rebilled again');
      await s.close();
    }
  },
  'account.handover.complete.ac7': async ({ h, expect }) => {
    const offer = await offerBirch(h, expect);
    try {
      refused(expect, await call(accountScope(h, 'Kestrel Admin'), A.HandoverAccept, { id: offer.id }), 'forbidden', "Kestrel's Admin accepts the offer");
      expect.ok(await harborHasBirch(h, expect), 'nothing moves');
    } finally {
      await withdraw(h, expect, offer);
    }
  },
  'account.handover.complete.ac9': async ({ h, expect }) => {
    await handOver(h, expect, 'Birch', 'Harbor', 'Kestrel');
    try {
      const entry = await lastAction(h, 'handovers.accept', 'Harbor');
      const message = refused(expect, await call(owner(h), R.ActivityUndo, { entryId: entry.id }), 'invalid_input', "undoing the handover from Harbor's Activity log", 'entryId');
      mentions(expect, message, ['cannot be undone', 'offer'], 'a handover cannot be undone, and Kestrel can offer Birch back');
      expect.ok(!(await harborHasBirch(h, expect)), 'nothing changes');
    } finally {
      await back(h, expect);
    }
  },
} satisfies Bindings;

export const failing: Bindings = {
  'account.handover.complete.ac4': async ({ h, expect }) => {
    const z = await member(h, expect, 'Zygmunt');
    const email = z.contact.email ?? '';
    const before = await portalOf(h, expect, 'Birch');
    expect.done(await signInWith(h, before.slug, email, PASSWORD, 'Birch'), 'the Member signs in with his password before the handover');
    await handOver(h, expect, 'Birch', 'Harbor', 'Kestrel');
    try {
      const kestrel = h.world.accounts.find((a) => a.name === 'Kestrel');
      const brand = h.world.brands.find((b) => b.accountId === kestrel?.id && b.isDefault)?.name;
      if (!brand) throw new Error("no default Brand of Kestrel's in the seed");
      const after = await done(expect, h.as(KESTREL_OWNER, { subAccount: 'Birch' }).driver('rest'), M.PortalGet, {}, "Birch's Client portal under Kestrel");
      expect.ok(after.enabled && after.published, `Birch's Client portal is still open under Kestrel (${JSON.stringify({ enabled: after.enabled, published: after.published, url: after.url })})`);
      const visitor = h.anonymous(brand, 'Birch').driver('rest');
      const signed = shaped(expect, M.AuthSignIn, await call(visitor, M.AuthSignIn, { portal: after.slug, email, password: PASSWORD }), "the Member signs in after the handover: his password still works");
      expect.equal(signed.contactId, z.contact.id, 'as himself');
      refused(expect, await call(visitor, M.AuthSignIn, { portal: after.slug, email, password: `${PASSWORD} no` }), 'unauthenticated', 'and a wrong password still does not');
      const { d } = await portalDriver(h, signed.subject, brand);
      const home = await call(d, M.PortalHome, {});
      expect.ok(/two.?factor|second (step|factor)|2fa/i.test(JSON.stringify([signed, home])), `the Member is asked to set up two-factor sign-in again: his sign-in answered ${JSON.stringify(signed)}, and his portal home ${JSON.stringify(home).slice(0, 300)}`);
    } finally {
      await back(h, expect);
    }
  },
};
