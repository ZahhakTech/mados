// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { fake } from '../_support/fakes.ts';
import { withEmptyWallet } from '../_support/wallet.ts';
import { ACCOUNT_TOOLS, READ_TOOLS, USER, V, channelAccount, conversationsOf, numberOf, texted, without } from '../_support/messaging.ts';
import { ADDRESS, P, READ_MONEY, attention, bareNumber, brand, campaign, charged, fund, logCount, spareNumber, wallet } from '../_support/phone.ts';
import { ADMIN, BIRCH_ADMIN, OWNER, R, ada, approvalOf, approve, call, cast, done, entries, forbidden, loggedBy, mentions, poll, refused, rest, undoLast, withRole } from '../_support/steps.ts';
import { ASK_TOOLS, askFor, cardOf } from '../_support/ai-gateway.ts';
import * as PL from '../contracts/platform.ts';

const ACCOUNT_ADMIN = 'Admin of Harbor';
const NEW_ACCOUNT_CAP_WITHIN = 25;
const SALES = 'Acme sales number';

async function accounts(h: Harness, expect: Expect, subAccount = 'Acme', who = OWNER) {
  return (await done(expect, rest(h, who, subAccount), V.ChannelAccountList, { includeDisconnected: true }, `listing ${subAccount}'s Channel accounts`)).channelAccounts;
}

async function salesInCampaign(h: Harness, expect: Expect) {
  const sales = await channelAccount(h, expect, SALES);
  const registered = await campaign(h, expect);
  await done(expect, rest(h, 'Acme Admin', 'Acme'), P.LinkCampaign, { id: sales.id, campaignId: registered.id }, "putting Acme sales number in Acme's campaign");
  return { sales, registered: await campaign(h, expect) };
}

function ukNumber(h: Harness): string {
  const n = '+442079460001';
  fake(h, 'carrier').offer([{ number: n, country: 'GB', type: 'local', abilities: ['sms', 'voice'] }]);
  return n;
}

export const uses: BindingFile['uses'] = {
  'phone.number.buy.ac1': ['wallet.topups.create', ...READ_MONEY, 'channel-accounts.list'],
  'phone.number.buy.ac2': ['channel-accounts.list'],
  'phone.number.buy.ac3': ['wallet.topups.create', 'channel-accounts.list'],
  'phone.number.buy.ac5': ['wallet.topups.create', 'channel-accounts.list', 'phone-numbers.release'],
  'phone.number.buy.ac4': ['wallet.topups.create', 'channel-accounts.list'],
  'phone.number.buy.ac6': ['wallet.topups.create', 'approvals.get', 'approvals.decide', 'channel-accounts.list'],
  'phone.number.buy.ac7': [...ACCOUNT_TOOLS, 'phone-numbers.update'],
  'phone.number.release.ac1': [...ACCOUNT_TOOLS, ...READ_TOOLS, 'contacts.create'],
  'phone.number.release.ac2': [...ACCOUNT_TOOLS],
  'phone.number.release.ac3': [...ACCOUNT_TOOLS, 'wallet.topups.create'],
  'phone.number.release.ac4': [...ACCOUNT_TOOLS, ...READ_TOOLS, 'contacts.create'],
  'phone.number.release.ac5': [...ACCOUNT_TOOLS, 'ivr.create', 'ivr.publish'],
  'phone.number.release.ac6': [...ACCOUNT_TOOLS],
  'phone.number.move.ac1': [...ACCOUNT_TOOLS, ...READ_TOOLS, 'contacts.create'],
  'phone.number.move.ac2': [...ACCOUNT_TOOLS],
  'phone.number.move.ac3': [...ACCOUNT_TOOLS, 'a2p-brands.create', 'a2p-brands.get'],
  'phone.number.move.ac4': [
    ...ACCOUNT_TOOLS,
    'a2p-brands.create',
    'a2p-brands.get',
    'a2p-campaigns.create',
    'phone-numbers.link-campaign',
    'contacts.create',
    'conversations.send',
    'needs-attention.list',
  ],
  'phone.number.move.ac5': [
    ...ACCOUNT_TOOLS,
    'a2p-brands.create',
    'a2p-brands.get',
    'a2p-campaigns.create',
    'phone-numbers.link-campaign',
    'activity-log.undo',
    'phone-numbers.list',
    'contacts.create',
    'conversations.send',
    'needs-attention.list',
  ],
  'phone.number.buy.ac8': [...ASK_TOOLS, 'phone-numbers.search', 'channel-accounts.list'],
};


export default {
  'phone.number.buy.ac1': async ({ h, expect }) => {
    await fund(h, expect);
    const before = await wallet(h, expect);
    const admin = rest(h, ADMIN);
    const found = await done(expect, admin, P.NumberSearch, { country: 'US', areaCode: '202', abilities: ['sms', 'voice'] }, 'searching area code 202');
    expect.ok(found.numbers.some((n) => n.number === '+12025550123'), 'the search offers +12025550123');
    const bought = await done(expect, admin, P.NumberBuy, { number: '+12025550123', emergencyAddress: ADDRESS }, 'buying +12025550123');
    expect.ok(bought.abilities.includes('sms') && bought.abilities.includes('voice'), 'it has SMS and voice');
    const account = (await accounts(h, expect)).find((a) => a.id === bought.id);
    expect.ok(account && account.address === '+12025550123' && account.status === 'healthy', 'it shows as a healthy Channel account in Acme');
    await charged(h, expect, before, 'the Wallet charged for the first month');
    expect.equal((await entries(h, bought.id)).length, 1, 'one Activity log entry');
    await loggedBy(h, expect, bought.id, ADMIN, 'the purchase');
  },
  'phone.number.buy.ac3': async ({ h, expect }) => {
    await fund(h, expect);
    const n = spareNumber(h);
    await withEmptyWallet(h, async () => {
      const message = refused(expect, await call(rest(h, ADMIN), P.NumberBuy, { number: n, emergencyAddress: ADDRESS }), 'quota_exceeded', "buying a number Acme's Wallet cannot cover");
      mentions(expect, message, ['wallet', 'top up'], 'the error says the Wallet is short, with a way to fund it');
    });
    expect.ok(!(await accounts(h, expect)).some((a) => a.address === n), 'nothing is bought');
  },
  'phone.number.buy.ac5': async ({ h, expect }) => {
    await fund(h, expect);
    const admin = rest(h, ADMIN);
    const bought: string[] = [];
    try {
      let refusal: { number: string; message: string } | null = null;
      for (let i = 0; i < NEW_ACCOUNT_CAP_WITHIN && refusal === null; i++) {
        const n = spareNumber(h);
        const outcome = await call(admin, P.NumberBuy, { number: n, emergencyAddress: ADDRESS });
        if (outcome.ok) bought.push((outcome.data as { id: string }).id);
        else refusal = { number: n, message: refused(expect, outcome, 'quota_exceeded', 'one more number past the cap') };
      }
      if (!refusal) throw new Error(`Harbor, a new Account, bought ${NEW_ACCOUNT_CAP_WITHIN} numbers for Acme with no cap refusing one`);
      expect.ok(/\d/.test(refusal.message) && /cap|limit/i.test(refusal.message), `the error names the cap, got: ${refusal.message}`);
      expect.ok(/rise|raise|increase|grow|lift/i.test(refusal.message), `and how it rises, got: ${refusal.message}`);
      const refusedNumber = refusal.number;
      expect.ok(!(await accounts(h, expect)).some((a) => a.address === refusedNumber), 'nothing is bought');
    } finally {
      for (const id of bought) await call(admin, P.NumberRelease, { id });
    }
  },
  'phone.number.buy.ac2': async ({ h, expect }) => {
    const n = spareNumber(h);
    await withRole(h, USER, without('phone', []), async () => {
      forbidden(expect, await call(rest(h, USER), P.NumberBuy, { number: n }), 'buying without manage settings in the phone system');
    });
    expect.ok(!(await accounts(h, expect)).some((a) => a.address === n), 'nothing is bought');
  },
  'phone.number.buy.ac4': async ({ h, expect }) => {
    await fund(h, expect);
    const n = ukNumber(h);
    const message = refused(expect, await call(rest(h, ADMIN), P.NumberBuy, { number: n }), 'invalid_input', 'buying a UK number with no approved bundle', 'bundleId');
    mentions(expect, message, ['bundle'], 'the error says a UK bundle must be approved first');
    expect.ok(!(await accounts(h, expect)).some((a) => a.address === n), 'nothing is bought');
  },
  'phone.number.buy.ac6': async ({ h, expect }) => {
    await fund(h, expect);
    const n = spareNumber(h);
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme', spendingLeftMicros: 1 }).driver('mcp');
    const input = { number: n, emergencyAddress: ADDRESS };
    const approvalId = approvalOf(expect, await call(assistant, P.NumberBuy, input), 'the assistant buys above its cap');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling the approval')).status, 'waiting', 'it waits in the Approvals list');
    expect.ok(!(await accounts(h, expect)).some((a) => a.address === n), 'nothing is bought before approval');
    await approve(h, expect, approvalId, OWNER);
    const bought = expect.done<{ number: string }>(await call(assistant, P.NumberBuy, input, { approvalId }), 'the assistant buys again after approval');
    expect.equal(bought.number, n, 'the number is bought once someone approves');
  },
  'phone.number.buy.ac7': async ({ h, expect }) => {
    const main = await channelAccount(h, expect, 'Acme main number');
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), P.NumberUpdate, { id: main.id, name: 'probe' }), 'not_found', 'the Admin of Birch fetches Acme main number by id');
    expect.ok(!(await accounts(h, expect, 'Birch', BIRCH_ADMIN)).some((a) => a.id === main.id), "Acme main number is not among Birch's Channel accounts");
  },

  'phone.number.release.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const sales = await channelAccount(h, expect, SALES);
    const released = await done(expect, rest(h, ADMIN), P.NumberRelease, { id: sales.id }, 'releasing Acme sales number');
    expect.ok(released.status === 'released' && released.releasedAt !== null, 'it is in the trash with its release date');
    await loggedBy(h, expect, sales.id, ADMIN, 'the release');
    const ring = await fake(h, 'voice').ring({ from: a.phone ?? '', to: numberOf(SALES) });
    const heard = fake(h, 'voice').calls.find((c) => c.id === ring.externalId)?.heard ?? [];
    expect.ok(heard.includes('not-in-service'), `a call to it hears that the number is not in service (heard ${JSON.stringify(heard)})`);
    const before = (await conversationsOf(h, expect, a.id)).length;
    await fake(h, 'sms').receive({ from: a.phone ?? '', to: numberOf(SALES), body: 'are you there' });
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const after = await conversationsOf(h, expect, a.id);
    expect.ok(after.length === before && !after.some((c) => c.lastMessage?.body === 'are you there'), 'a text to it never reaches the inbox');
    await done(expect, rest(h, ADMIN), P.NumberRestore, { id: sales.id }, 'restoring the number afterwards');
  },
  'phone.number.release.ac2': async ({ h, expect }) => {
    const sales = await channelAccount(h, expect, SALES);
    const lines = await logCount(h, sales.id);
    await withRole(h, USER, without('phone', []), async () => {
      forbidden(expect, await call(rest(h, USER), P.NumberRelease, { id: sales.id }), 'releasing without manage settings');
    });
    expect.equal((await accounts(h, expect)).find((x) => x.id === sales.id)?.status, 'healthy', 'it keeps working');
    expect.equal(await logCount(h, sales.id), lines, 'nothing changes');
  },
  'phone.number.release.ac3': async ({ h, expect }) => {
    const spare = await bareNumber(h, expect, ['sms', 'voice']);
    await done(expect, rest(h, ADMIN), P.NumberRelease, { id: spare.id }, 'releasing the number');
    if (!h.engine) throw new Error('the harness has no clock to move');
    await h.engine.advance(31 * 86_400_000);
    const outcome = await call(rest(h, ADMIN), P.NumberRestore, { id: spare.id });
    expect.ok(!outcome.ok, `restoring it 31 days later is refused: ${JSON.stringify(outcome).slice(0, 300)}`);
    mentions(expect, outcome.ok ? '' : outcome.error.message, ['carrier'], 'the error says the number has gone back to the carrier');
    expect.ok(!(await accounts(h, expect)).some((x) => x.id === spare.id && x.status === 'healthy'), 'nothing changes');
  },
  'phone.number.release.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const sales = await channelAccount(h, expect, SALES);
    const before = await done(expect, rest(h, ADMIN), P.NumberRelease, { id: sales.id }, 'releasing Acme sales number');
    const back = await done(expect, rest(h, ADMIN), P.NumberRestore, { id: sales.id }, 'restoring it');
    expect.equal(back.status, 'active', 'it is active again');
    expect.equal({ routing: back.routing, campaignId: back.campaignId }, { routing: before.routing, campaignId: before.campaignId }, 'its routing and registrations are unchanged');
    await texted(h, expect, a, 'back again?', SALES);
    const ring = await fake(h, 'voice').ring({ from: a.phone ?? '', to: numberOf(SALES) });
    const heard = fake(h, 'voice').calls.find((c) => c.id === ring.externalId)?.heard ?? [];
    expect.ok(!heard.includes('not-in-service'), 'it takes calls again');
  },
  'phone.number.release.ac5': async ({ h, expect }) => {
    const main = await channelAccount(h, expect, 'Acme main number');
    const admin = rest(h, ADMIN);
    const ivr = await done(expect, admin, P.IvrCreate, { numberId: main.id, name: 'Main menu', menu: { greeting: { text: 'Hello' }, options: [] } }, 'adding a menu');
    await done(expect, admin, P.IvrPublish, { id: ivr.id }, 'publishing it');
    const released = await done(expect, admin, P.NumberRelease, { id: main.id }, 'releasing a number a menu uses');
    expect.ok(released.status === 'released' && released.usedBy.some((u) => u.name === 'Main menu'), 'it is released, naming the IVR that uses it');
    await done(expect, admin, P.NumberRestore, { id: main.id }, 'restoring it afterwards');
  },
  'phone.number.release.ac6': async ({ h, expect }) => {
    const sales = await channelAccount(h, expect, SALES);
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme' }).driver('mcp');
    const released = await done(expect, assistant, P.NumberRelease, { id: sales.id }, 'the assistant releases the number');
    expect.equal(released.status, 'released', 'released to the trash without approval');
    await done(expect, rest(h, ADMIN), P.NumberRestore, { id: sales.id }, 'restoring it afterwards');
  },

  'phone.number.move.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const sales = await channelAccount(h, expect, SALES);
    const { conversation } = await texted(h, expect, a, 'before the move', SALES);
    const moved = await done(expect, rest(h, ACCOUNT_ADMIN, null), P.NumberMove, { id: sales.id, toSubAccountId: h.world.subAccount('Birch').id }, 'moving Acme sales number to Birch');
    try {
      expect.ok((await accounts(h, expect, 'Birch')).some((x) => x.id === sales.id), 'it shows in Birch');
      expect.ok(!(await accounts(h, expect, 'Acme')).some((x) => x.id === sales.id && x.status !== 'disconnected'), 'it left Acme');
      expect.ok((await conversationsOf(h, expect, a.id)).some((c) => c.id === conversation.id), 'its old conversation stays in Acme');
      expect.equal((await entries(h, sales.id)).at(-1)?.principalId, h.world.user(ACCOUNT_ADMIN).id, 'the Activity log names the Admin');
    } finally {
      const back = await done(expect, rest(h, ACCOUNT_ADMIN, null), P.NumberMove, { id: sales.id, toSubAccountId: h.world.subAccount('Acme').id }, 'moving it back');
      expect.equal(back.routing, moved.routing, 'its routing is unchanged by the moves');
    }
  },
  'phone.number.move.ac2': async ({ h, expect }) => {
    const sales = await channelAccount(h, expect, SALES);
    await withRole(h, USER, without('phone', [], ['phone']), async () => {
      refused(expect, await call(rest(h, USER, null), P.NumberMove, { id: sales.id, toSubAccountId: h.world.subAccount('Birch').id }), 'not_found', 'Sam moves it to Birch, outside his reach');
    });
    expect.ok((await accounts(h, expect)).some((x) => x.id === sales.id && x.status === 'healthy'), 'nothing changes');
  },
  'phone.number.move.ac3': async ({ h, expect }) => {
    const sales = await channelAccount(h, expect, SALES);
    await brand(h, expect, 'Acme', 'standard');
    await brand(h, expect, 'Cedar', 'sole-proprietor');
    const message = refused(
      expect,
      await call(rest(h, ACCOUNT_ADMIN, null), P.NumberMove, { id: sales.id, toSubAccountId: h.world.subAccount('Cedar').id }),
      'invalid_input',
      'moving to a Sub-account of the other carrier group',
      'toSubAccountId',
    );
    mentions(expect, message, ['carrier', 'group'], 'the error says the carrier cannot move numbers between groups');
    expect.ok((await accounts(h, expect)).some((x) => x.id === sales.id && x.status === 'healthy'), 'nothing changes');
  },
  'phone.number.move.ac4': async ({ h, expect }) => {
    const { sales, registered } = await salesInCampaign(h, expect);
    expect.ok(registered.numberIds.includes(sales.id), "Acme sales number is in Acme's approved campaign");
    await done(expect, rest(h, ACCOUNT_ADMIN, null), P.NumberMove, { id: sales.id, toSubAccountId: h.world.subAccount('Birch').id }, 'moving it to Birch');
    try {
      const z = await cast(h, expect, 'Zygmunt', { phone: '+12025550162' });
      const mark = h.fakes.sms.sent.length;
      const sent = await done(expect, rest(h, 'Birch User', 'Birch'), V.Send, { contactId: z.id, channel: 'sms', channelAccountId: sales.id, body: 'Hello from Birch' }, 'a User in Birch texts a US number from it');
      expect.equal(sent.status, 'blocked', 'the text is stopped before the carrier');
      expect.equal(h.fakes.sms.sent.length, mark, 'nothing reaches the carrier');
      expect.ok((await attention(h, expect, 'Birch Admin', 'Birch')).includes('campaign'), 'Needs attention in Birch asks to add the number to a campaign');
    } finally {
      await done(expect, rest(h, ACCOUNT_ADMIN, null), P.NumberMove, { id: sales.id, toSubAccountId: h.world.subAccount('Acme').id }, 'moving it back');
    }
  },
  'phone.number.move.ac5': async ({ h, expect }) => {
    const { sales, registered } = await salesInCampaign(h, expect);
    expect.ok(registered.numberIds.includes(sales.id), "Acme sales number is in Acme's approved campaign");
    await done(expect, rest(h, ACCOUNT_ADMIN, null), P.NumberMove, { id: sales.id, toSubAccountId: h.world.subAccount('Birch').id }, 'moving it to Birch');
    await undoLast(h, expect, rest(h, ACCOUNT_ADMIN, null), sales.id, 'undoing the move');
    expect.ok((await accounts(h, expect, 'Acme')).some((x) => x.id === sales.id && x.status === 'healthy'), 'the number is back in Acme');
    const acme = rest(h, 'Acme Admin', 'Acme');
    const back = (await done(expect, acme, P.NumberList, {}, "listing Acme's numbers")).numbers.find((n) => n.id === sales.id);
    expect.equal(back?.campaignId ?? null, null, 'it is in no A2P campaign');
    expect.ok(!(await campaign(h, expect)).numberIds.includes(sales.id), "nor among Acme's campaign's numbers");
    const a = await ada(h, expect);
    const mark = h.fakes.sms.sent.length;
    const sent = await done(expect, rest(h, USER), V.Send, { contactId: a.id, channel: 'sms', channelAccountId: sales.id, body: 'Hello from Acme' }, 'Sam texts a US number from it');
    expect.equal(sent.status, 'blocked', 'the text is stopped before the carrier');
    expect.equal(h.fakes.sms.sent.length, mark, 'nothing reaches the carrier');
    const offer = await poll(
      async () => (await done(expect, acme, PL.NeedsAttentionList, {}, 'reading Needs attention')).items.find((i) => i.kind === 'number-not-in-campaign' && i.about?.id === sales.id) ?? null,
      'Needs attention to ask to add the number to a campaign',
      10_000,
    );
    expect.equal({ tool: offer.fix.tool, input: offer.fix.input }, { tool: P.LinkCampaign.name, input: { id: sales.id, campaignId: registered.id } }, "Needs attention offers to add it to Acme's campaign again");
    await done(expect, acme, P.LinkCampaign, { id: sales.id, campaignId: registered.id }, 'taking the offer');
    expect.ok((await campaign(h, expect)).numberIds.includes(sales.id), "it is in Acme's campaign again");
  },
  'phone.number.buy.ac8': async ({ h, expect }) => {
    await fund(h, expect);
    const offered = await done(expect, rest(h, ADMIN), P.NumberSearch, { country: 'US', areaCode: '312', abilities: ['sms', 'voice'] }, 'the local numbers in area code 312');
    const pick = offered.numbers.find((n) => !n.number.startsWith('+1202'));
    if (!pick) throw new Error('no number in area code 312 is offered');
    const asked = await askFor(h, expect, ADMIN, 'Get us a local number in area code 312', [
      { tool: 'phone-numbers.search', input: { country: 'US', areaCode: '312', abilities: ['sms', 'voice'] } },
      { tool: 'phone-numbers.buy', input: { number: pick.number, emergencyAddress: ADDRESS } },
    ]);
    const card = cardOf(expect, asked, 'phone-numbers.buy', 'buying the number');
    mentions(expect, `${card.summary} ${JSON.stringify(card.input)}`, [pick.number], 'the card shows the number');
    expect.equal(card.cost?.amountMicros, pick.monthlyPrice.amountMicros, `and its monthly cost: ${JSON.stringify(card.cost)}`);
    expect.ok(!(await accounts(h, expect)).some((a) => a.address === pick.number), 'nothing is bought until the Admin confirms');
  },
} satisfies Bindings;
