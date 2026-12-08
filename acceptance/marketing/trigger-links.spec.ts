// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as PL from '../contracts/platform.ts';
import * as R from '../contracts/records.ts';
import { SEND_TOOLS } from '../_support/messaging.ts';
import { open } from '../_support/sites.ts';
import { MENU, inAnSms, leadsTo, triggerLink } from './trigger-links-support.ts';
import { undoLast, withRole } from '../_support/steps.ts';
import { W, enrolled, enrollmentsOf, notEnrolled, trigger } from '../_support/workflows.ts';
import { LISTEN_TOOLS, listening } from '../workflows/helpers-triggers.ts';
import { BIRCH_ADMIN, DAY, M, SAM, ada, call, done, mentions, refused, rest } from './helpers.ts';

const SPRING = 'https://acme.example/spring-menu';
const FALLBACK = 'https://acme.example/offers-ended';
const PREVIEW = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_11_1) AppleWebKit/601.2.4 (KHTML, like Gecko) Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0';
const MISSING = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';
const TOOLS = ['links.create', 'links.get', 'links.stats'];
const ALL = ['view', 'create', 'edit', 'delete', 'export', 'send', 'publish', 'manage-settings'] as const;

async function clicksOf(h: Harness, expect: Expect, contactId: string, linkId: string) {
  const t = await done(expect, rest(h, SAM), R.TimelineList, { recordId: contactId, types: ['link-click'] }, "reading Ada's timeline");
  return t.entries.filter((e) => e.type === 'link-click' && e.refId === linkId);
}

const around = (h: Harness) => ({ from: new Date(h.clock.now() - DAY).toISOString(), to: new Date(h.clock.now() + DAY).toISOString() });

const IN_A_SEND = [...TOOLS, ...SEND_TOOLS, ...LISTEN_TOOLS, 'contacts.create', 'conversations.send', 'records.timeline.list'];

export const uses: BindingFile['uses'] = {
  'marketing.trigger-link.create.ac1': IN_A_SEND,
  'marketing.trigger-link.create.ac2': TOOLS,
  'marketing.trigger-link.create.ac3': TOOLS,
  'marketing.trigger-link.create.ac4': IN_A_SEND,
  'marketing.trigger-link.create.ac5': IN_A_SEND,
  'marketing.trigger-link.create.ac6': TOOLS,
  'marketing.trigger-link.create.ac7': [...TOOLS, 'links.update', 'activity-log.undo'],
  'marketing.trigger-link.create.ac8': TOOLS,
};

export default {
  'marketing.trigger-link.create.ac1': async ({ h, expect }) => {
    const link = await triggerLink(h, expect, 'menu');
    const wf = await listening(h, expect, `Menu clicked ${Date.now().toString(36)}`, trigger(W.TRIGGERS.linkClicked, { linkId: link.id }));
    const a = await ada(h, expect);
    const own = await inAnSms(h, expect, a, link);
    expect.equal(await leadsTo(h, own), MENU, 'Ada clicking it reaches the menu page');
    expect.equal((await clicksOf(h, expect, a.id, link.id)).length, 1, "Ada's timeline shows the click");
    await enrolled(h, expect, wf.id, a.id, "the workflow 'Menu clicked' starts for Ada");
    await h.engine?.settle();
    expect.equal((await enrollmentsOf(h, expect, wf.id, a.id)).length, 1, 'once');
  },

  'marketing.trigger-link.create.ac4': async ({ h, expect }) => {
    const link = await triggerLink(h, expect, 'menu');
    const wf = await listening(h, expect, `Menu clicked ${Date.now().toString(36)}`, trigger(W.TRIGGERS.linkClicked, { linkId: link.id }));
    const a = await ada(h, expect);
    const own = await inAnSms(h, expect, a, link);
    await open(h, own, { 'user-agent': PREVIEW });
    const stats = await done(expect, rest(h, SAM), PL.LinkStats, { id: link.id, ...around(h) }, "reading the link's figures");
    expect.equal([stats.clicks, stats.scanners], [0, 1], "her phone's link preview counts apart, as no click");
    expect.equal((await clicksOf(h, expect, a.id, link.id)).length, 0, "no click is recorded on Ada's timeline");
    await notEnrolled(h, expect, wf.id, a.id, 'after the link preview, no workflow starts');
  },

  'marketing.trigger-link.create.ac2': async ({ h, expect }) => {
    const rights: Record<string, readonly string[]> = { sites: ALL, marketing: ALL.filter((a) => a !== 'create'), contacts: ALL, workflows: ALL };
    await withRole(h, SAM, { rights }, async () => {
      refused(expect, await call(rest(h, SAM), M.TriggerLinkCreate, { kind: 'trigger', name: 'menu', destination: { url: MENU } }), 'forbidden', 'making a trigger link without create in Marketing');
    });
  },

  'marketing.trigger-link.create.ac3': async ({ h, expect }) => {
    const message = refused(expect, await call(rest(h, SAM), M.TriggerLinkCreate, { kind: 'trigger', name: 'menu', destination: { url: 'javascript:alert(1)' } }), 'invalid_input', "a trigger link to 'javascript:alert(1)'", 'destination.url');
    mentions(expect, message, ['http'], 'only http and https addresses are allowed');
  },

  'marketing.trigger-link.create.ac5': async ({ h, expect }) => {
    const link = await triggerLink(h, expect, 'menu', MENU, { expiresAt: new Date(h.clock.now() + DAY).toISOString(), fallbackUrl: FALLBACK });
    const wf = await listening(h, expect, `Menu clicked ${Date.now().toString(36)}`, trigger(W.TRIGGERS.linkClicked, { linkId: link.id }));
    const a = await ada(h, expect);
    const own = await inAnSms(h, expect, a, link);
    await h.clock.advance(2 * DAY);
    expect.equal(await leadsTo(h, link.shortUrl), FALLBACK, 'the day after it expired, someone opening it reaches the fallback page');
    expect.equal(await leadsTo(h, own), FALLBACK, 'and so does Ada through her own address');
    await notEnrolled(h, expect, wf.id, a.id, 'Ada opened the expired link: no workflow starts');
  },

  'marketing.trigger-link.create.ac8': async ({ h, expect }) => {
    const link = await triggerLink(h, expect, 'menu');
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const theirs = await call(birch, M.TriggerLinkGet, { id: link.id });
    refused(expect, theirs, 'not_found', "Birch's Admin taking Acme's trigger link by id");
    expect.equal(theirs, await call(birch, M.TriggerLinkGet, { id: MISSING }), 'exactly as for an id that never existed');
  },
  'marketing.trigger-link.create.ac6': async ({ h, expect }) => {
    const link = await triggerLink(h, expect, 'menu');
    const people = ['203.0.113.10', '198.51.100.24', '192.0.2.77'];
    for (const [i, address] of people.entries()) {
      expect.equal(await leadsTo(h, link.shortUrl, { address }), MENU, `visitor ${i + 1} reaches the menu page`);
      await h.clock.advance(5_000);
    }
    const stats = await done(expect, rest(h, SAM), PL.LinkStats, { id: link.id, ...around(h) }, "reading the link's figures");
    expect.equal(stats.clicks, 3, 'the figures show 3 clicks');
  },

  'marketing.trigger-link.create.ac7': async ({ h, expect }) => {
    const link = await triggerLink(h, expect, 'menu');
    await done(expect, rest(h, SAM), M.TriggerLinkUpdate, { id: link.id, destination: { url: SPRING } }, 'changing its address');
    expect.equal(await leadsTo(h, link.shortUrl), SPRING, 'clicks go to the new address');
    await h.clock.advance(60_000);
    await undoLast(h, expect, rest(h, SAM), link.id, 'undoing the change');
    expect.equal(await leadsTo(h, link.shortUrl), MENU, 'clicks go to the previous address again');
  },
} satisfies Bindings;

export const failing: Bindings = {};
