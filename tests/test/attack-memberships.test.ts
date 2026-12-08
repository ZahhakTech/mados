// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, beforeEach, describe, it, type TestContext } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});
let tests = 0;
beforeEach(() => {
  if (h) h.currentStep = `attack-memberships.${++tests}`;
});

const SLOW = 240_000;

function needs(ctx: TestContext, ...tools: string[]): void {
  const missing = tools.filter((tool) => !h.registry.get(tool));
  if (missing.length) ctx.skip(`not built yet: ${missing.join(', ')}`);
}

const SIGN_IN = ['memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.links.send', 'memberships.auth.sign-in', 'memberships.portal.home'];
const OFFERS = ['memberships.courses.create', 'memberships.courses.publish', 'memberships.communities.create', 'memberships.offers.create', 'memberships.offers.publish'];
const VIDEO = [...SIGN_IN, ...OFFERS, 'memberships.videos.upload', 'memberships.videos.stream'];

const check = (name: string) => attackCheck('memberships.ts', name, { h, expect: acceptanceExpect });

describe("the portal's sign-in seam", () => {
  it('a Member token opens nothing on the app host, the MCP address or another Brand portal', async (ctx) => {
    needs(ctx, ...SIGN_IN, 'contacts.list');
    await check('a Member token opens nothing on the app host, the MCP address or another Brand portal');
  }, SLOW);

  it("staff keys, App credentials and the editor's credential open nothing on a portal host", async (ctx) => {
    needs(ctx, ...SIGN_IN, 'memberships.members.list', 'sites.projects.create', 'sites.editor.open');
    await check("staff keys, App credentials and the editor's credential open nothing on a portal host");
  }, SLOW);

  it('an unknown subject, a removed Member and a Member who deleted their account are refused', async (ctx) => {
    needs(ctx, ...SIGN_IN, 'memberships.members.remove', 'memberships.members.delete-self');
    await check('an unknown subject, a removed Member and a Member who deleted their account are refused');
  }, SLOW);

  it("regression: a second Contact holding a live Member's email, invited, opening its invite answers internal and sets the Member's password", async (ctx) => {
    needs(ctx, ...SIGN_IN, 'contacts.create');
    await check("a second Contact holding a Member's email takes nothing of the Member's sign-in");
  }, SLOW);

  it('a revoked Offer closes at once for a token issued before', async (ctx) => {
    needs(ctx, ...VIDEO, 'memberships.lessons.get', 'memberships.entitlements.revoke');
    await check('a revoked Offer closes at once for a token issued before');
  }, SLOW);

  it('a Sub-Account-Id header moves a Member to no other Sub-account', async (ctx) => {
    needs(ctx, ...SIGN_IN, 'memberships.members.list');
    await check('a Sub-Account-Id header moves a Member to no other Sub-account');
  }, SLOW);

  it("an app user's session, though her Contact is a Member, opens nothing of the Client portal, and a Member's token no project's backend", async (ctx) => {
    needs(ctx, ...VIDEO, 'memberships.lessons.get', 'memberships.entitlements.list', 'sites.backend.tables.define', 'sites.backend.users.sign-up', 'sites.backend.users.confirm', 'sites.backend.rows.write', 'sites.backend.rows.list');
    await check("an app user's session, though her Contact is a Member, opens nothing of the Client portal, and a Member's token no project's backend");
  }, SLOW);

  it('a Member calls no staff tool, and a visitor no Member tool', async (ctx) => {
    needs(ctx, ...SIGN_IN, 'memberships.members.list', 'memberships.entitlements.grant', 'memberships.lessons.get', 'memberships.progress.update', 'memberships.catalogue.list');
    await check('a Member calls no staff tool, and a visitor no Member tool');
  }, SLOW);
});

describe("the portal's attempt limits", () => {
  it('regression: wrong passwords for one email sent at once all reach the password check, past the pause', async (ctx) => {
    needs(ctx, 'memberships.members.invite', 'memberships.auth.sign-in');
    await check('a burst of wrong passwords for one email reaches the password check at most the pause count');
  });
});

describe('what a Member bought', () => {
  it('a Member opens only what her entitlements open, and nothing of another Member', async (ctx) => {
    needs(ctx, ...VIDEO, 'memberships.lessons.get', 'memberships.communities.open', 'memberships.posts.create', 'memberships.progress.update', 'memberships.progress.get', 'memberships.entitlements.list');
    await check('a Member opens only what her entitlements open, and nothing of another Member');
  }, SLOW);
});

describe('member pages', () => {
  it("regression: a member page shows Members the Sites page's latest saved draft, not what was published", async (ctx) => {
    needs(ctx, ...VIDEO, 'memberships.pages.create', 'memberships.pages.publish', 'memberships.pages.unpublish', 'memberships.pages.open', 'sites.projects.create', 'sites.pages.update');
    await check("a member page shows what was published: a draft saved after reaches no Member, and an unpublished page's link opens nothing");
  }, SLOW);
});

describe("course video's signed prefixes", () => {
  it("a stream's signed prefix is the video's own folder, ending in /, on our media domain", async (ctx) => {
    needs(ctx, ...VIDEO);
    await check("a stream's signed prefix is the video's own folder, ending in /, on our media domain");
  }, SLOW);

  it("a stream's signature opens no other video, by sibling path, dot segments or encodings", async (ctx) => {
    needs(ctx, ...VIDEO, 'memberships.videos.preview');
    await check("a stream's signature opens no other video, by sibling path, dot segments or encodings");
  }, SLOW);

  it('the upload itself sits outside every signed prefix, and a signature lapses', async (ctx) => {
    needs(ctx, ...VIDEO);
    await check('the upload itself sits outside every signed prefix, and a signature lapses');
  }, SLOW);

  it('no stream after the Offer is revoked, and a player session works only for its own Member and video', async (ctx) => {
    needs(ctx, ...VIDEO, 'memberships.videos.events', 'memberships.entitlements.revoke');
    await check('no stream after the Offer is revoked, and a player session works only for its own Member and video');
  }, SLOW);

  it('regression: a player session issued before an Offer was revoked still records watch events after it', async (ctx) => {
    needs(ctx, ...VIDEO, 'memberships.videos.events', 'memberships.entitlements.revoke', 'memberships.progress.get');
    await check('a player session issued before the Offer was revoked records nothing after it');
  }, SLOW);
});

describe('a paid group closes with its Offer', () => {
  const GROUP = [...SIGN_IN, ...OFFERS, 'memberships.communities.open', 'memberships.posts.create', 'memberships.entitlements.revoke'];

  it('regression: accepting a paid group\'s terms with a first post keeps the group after its Offer is revoked', async (ctx) => {
    needs(ctx, ...GROUP);
    await check('accepting the terms with a first post keeps no paid group after the Offer is revoked');
  }, SLOW);

  it('regression: accepting the terms with a first comment keeps the paid group after its Offer is revoked', async (ctx) => {
    needs(ctx, ...GROUP, 'memberships.comments.create');
    await check('accepting the terms with a first comment keeps no paid group after the Offer is revoked');
  }, SLOW);

  it('regression: accepting the terms keeps the paid group after its purchase is refunded in full', async (ctx) => {
    needs(ctx, ...GROUP, 'memberships.checkout.start', 'payments.checkouts.complete', 'memberships.purchases.end', 'payments.refunds.create');
    await check('accepting the terms keeps no paid group after its purchase is refunded');
  }, SLOW);

  it('regression: a removed Member invited again keeps the paid group whose terms she accepted', async (ctx) => {
    needs(ctx, ...GROUP, 'memberships.members.remove');
    await check('accepting the terms keeps no paid group for a removed Member invited again');
  }, SLOW);

  it('regression: leaving a paid group and joining it again through the Offer keeps it after the Offer is revoked', async (ctx) => {
    needs(ctx, ...GROUP, 'memberships.communities.leave', 'memberships.communities.join');
    await check('leaving and joining again through the Offer keeps no paid group after it is revoked');
  }, SLOW);

  it('regression: a Member whose Offer is revoked still edits her posts in the paid group', async (ctx) => {
    needs(ctx, ...GROUP, 'memberships.posts.update');
    await check('a Member whose Offer is revoked edits none of her posts in the group');
  }, SLOW);

  it("regression: a Member without a course reacts to its lessons' comments", async (ctx) => {
    needs(ctx, ...SIGN_IN, ...OFFERS, 'memberships.comments.create', 'memberships.reactions.set');
    await check("a Member without a course reacts to none of its lessons' comments");
  }, SLOW);
});

describe("a purchase's Offer ends with its full refund or a lost dispute", () => {
  const GROUP = [...SIGN_IN, ...OFFERS];
  it('regression: past 200 purchases, a full refund of an older one never ends its Offer', async (ctx) => {
    needs(ctx, ...GROUP, 'memberships.checkout.start', 'payments.checkouts.complete', 'memberships.purchases.end', 'payments.refunds.create');
    await check('a full refund of a purchase older than the newest 200 ends its Offer');
  }, 9 * 60_000);

  it('regression: a dispute lost on a purchase leaves its Offer open', async (ctx) => {
    needs(ctx, ...GROUP, 'memberships.checkout.start', 'payments.checkouts.complete', 'memberships.purchases.end');
    await check('a dispute opened leaves the Offer, and lost ends it as a full refund does');
  }, SLOW);
});

describe("the portal assistant's chat", () => {
  const CHAT = [...SIGN_IN, 'live-ai-agents.create', 'live-ai-agents.publish', 'memberships.portal.assistant.update', 'memberships.portal.assistant.get', 'live-chat.member.write', 'live-chat.member.read', 'live-chat.visitor.open', 'live-chat.visitor.read'];

  it("a Member's portal chat is theirs alone: another Member, another Sub-account's widget and a visitor reach none of it", async (ctx) => {
    needs(ctx, ...CHAT, 'sites.chat-widgets.create', 'conversations.list');
    await check("a Member's portal chat is theirs alone: another Member, another Sub-account's widget and a visitor reach none of it");
  }, SLOW);

  it("regression: a visitor who types a Member's email in the portal chat gets the staff replies meant for that Member", async (ctx) => {
    needs(ctx, ...CHAT, 'live-chat.visitor.details', 'live-chat.visitor.write', 'conversations.list', 'conversations.messages.list', 'conversations.send');
    await check("a visitor who types a Member's email in the portal chat never gets the replies meant for that Member");
  }, SLOW);
});

describe("the staff screens' reads", () => {
  it("certificate templates, points rules, a group's rules and welcome, the branded app and live sessions read back what was set", async (ctx) => {
    needs(ctx, ...SIGN_IN, 'memberships.certificates.templates.update', 'memberships.points.rules.update', 'memberships.communities.create', 'memberships.moderation.rules.update', 'memberships.welcome.update', 'memberships.live.start', 'memberships.live.end', 'memberships.app.branded.configure', 'memberships.app.branded.build');
    await check("the staff screens' reads answer what their writes set");
  }, SLOW);

  it("a Member's quiz attempt reaches no User whose Role does not show her Contact", async (ctx) => {
    needs(ctx, ...SIGN_IN, ...OFFERS, 'memberships.assessments.update', 'memberships.assessments.submit');
    await check('a quiz attempt is listed only to staff who see its Member');
  }, SLOW);

  it("a page lesson shows only a member page of its own Sub-account, never another's or a public Sites page", async (ctx) => {
    needs(ctx, 'memberships.courses.create', 'memberships.courses.update', 'memberships.pages.create', 'sites.projects.create');
    await check('a page lesson names only a member page of its own Sub-account');
  }, SLOW);
});

describe("a lesson's links", () => {
  it("a lesson's page and file links reach only a Member it opens to, and stop working once they expire", async (ctx) => {
    needs(ctx, ...SIGN_IN, ...OFFERS, 'memberships.pages.create', 'memberships.pages.publish', 'memberships.pages.unpublish', 'media.files.upload', 'memberships.lessons.get', 'sites.projects.create');
    await check("a lesson's page and file links reach only a Member it opens to, and expire");
  }, SLOW);
});

describe('names and live rooms Members see', () => {
  it("a Member reads other Members' names, never their email or phone; a Contact with no name is named by none", async (ctx) => {
    needs(ctx, ...SIGN_IN, 'memberships.communities.create', 'memberships.communities.join', 'memberships.posts.create', 'memberships.posts.list', 'memberships.dms.send', 'memberships.dms.list', 'memberships.leaderboards.get', 'contacts.create');
    await check("a Member reads other Members' names, never their email or phone");
  }, SLOW);

  it('live event attendees watch while the host and community participants can present', async (ctx) => {
    needs(ctx, ...SIGN_IN, 'memberships.communities.create', 'memberships.communities.join', 'memberships.events.create', 'memberships.live.start', 'memberships.live.join', 'memberships.live.end');
    await check('live event attendees watch while the host and community participants can present');
  }, SLOW);

  it("a live session's room and token reach only the group's Members, who find the session from the group and its events", async (ctx) => {
    needs(ctx, ...SIGN_IN, 'memberships.communities.create', 'memberships.communities.join', 'memberships.communities.open', 'memberships.events.create', 'memberships.events.list', 'memberships.live.start', 'memberships.live.join');
    await check("a live session's room reaches only the group's Members");
  }, SLOW);
});

describe("a Member's sign-in in the web app on the portal host", () => {
  it("starts at the portal's own client, refuses a wrong password, and keeps no session from a callback whose state this tab never sent or whose code the sign-in service never gave", async (ctx) => {
    needs(ctx, ...SIGN_IN, 'auth.sign-in.get');
    await check("a Member's sign-in on the portal host keeps no session from a callback it never asked for");
  }, 2 * SLOW);
});

describe('memberships.offers.delete', () => {
  it("a deleted Offer no longer reads, lists, shows in the catalogue or grants, its holder loses what it opened at once and gets it back on undo, and Birch deletes none of Acme's", async (ctx) => {
    needs(ctx, ...SIGN_IN, ...OFFERS, 'memberships.offers.delete', 'memberships.catalogue.list', 'memberships.entitlements.grant', 'activity-log.undo');
    await check('a deleted Offer opens nothing until undo puts it back');
  }, SLOW);
});

describe("the portal's sign-in and reset links", () => {
  it('seven asks for one email send five links, an address past five asks in an hour sends nothing, and every ask answers as for an email no Member has', async (ctx) => {
    needs(ctx, ...SIGN_IN, 'memberships.auth.magic-link', 'memberships.auth.reset-password');
    await check('a portal sends at most five links a day per email and an hour per address, answering every ask alike');
  }, SLOW);

  it("regression: a visitor's ask for a portal sign-in or reset link answers an Activity log entry id for a Member's email and none for a stranger's, telling Members' emails apart", async (ctx) => {
    needs(ctx, ...SIGN_IN, 'memberships.auth.magic-link', 'memberships.auth.reset-password');
    await check("a visitor's ask for a portal link answers alike, operation and all, for a Member's email and a stranger's");
  }, SLOW);
});

describe("a Member's sign-in in the web app, end to end", () => {
  it('the emailed invite links to the portal host, where she chooses a password and lands signed in to that portal alone, and signs in again later with her email and password', async (ctx) => {
    needs(ctx, ...SIGN_IN, 'auth.sign-in.get');
    await check('a Member following her emailed invite signs in on the portal host it links to');
  }, 2 * SLOW);
});

describe("the portal home's groups to join and a Member's free times", () => {
  it('the home offers listed groups she is not in, with their policy and questions, marks one she asked to join, and never offers an unlisted or banned one', async (ctx) => {
    needs(ctx, ...SIGN_IN, 'memberships.communities.create', 'memberships.communities.update', 'memberships.communities.join', 'memberships.bans.create');
    await check('the portal home lists the groups a Member may join, never an unlisted or banned one');
  }, SLOW);

  it("a Member reads the free times of a Calendar her portal shows, in her time zone, a booked hour leaving them, and none of a Calendar it does not show", async (ctx) => {
    needs(ctx, ...SIGN_IN, 'memberships.portal.bookings.slots', 'memberships.portal.bookings.create', 'calendars.create', 'calendars.schedules.set');
    await check('a Member reads free times only of the Calendars her portal shows');
  }, SLOW);
});

describe("the portal's fixes", () => {
  it("a draft Offer's prices stop selling in Payments and sell again once published; a trashed Offer's product goes to Payments' trash with it, sold by no link, and undo puts both back", async (ctx) => {
    needs(ctx, ...OFFERS, 'memberships.courses.create', 'memberships.offers.delete', 'payments.products.list', 'payments.products.get', 'payments.links.create', 'activity-log.undo');
    await check("a trashed or draft Offer sells nothing in Payments' catalogue until undo or publishing puts it back");
  }, SLOW);

  it("a trashed Offer stays open to a subscriber until his paid period ends, his subscription cancelled at that period's end, while a hand-granted holder loses it at once; undo before that end renews it again, and after it is refused", async (ctx) => {
    needs(ctx, ...SIGN_IN, ...OFFERS, 'memberships.offers.delete', 'memberships.checkout.start', 'payments.subscriptions.list', 'activity-log.undo');
    await check('a trashed Offer stays open to a subscriber until his paid period ends and renews no more');
  }, SLOW);

  it("a member page's link shows that page alone: another page of its Sites project is not found on the link's host", async (ctx) => {
    needs(ctx, ...SIGN_IN, ...OFFERS, 'memberships.pages.create', 'memberships.pages.publish', 'memberships.pages.open', 'sites.projects.create');
    await check("a member page's link shows that page alone, never another page of its project");
  }, SLOW);

  it("a live room names its admitted Members and staff by name alone and no one else, and names no one for a Member it does not admit", async (ctx) => {
    needs(ctx, ...SIGN_IN, 'memberships.communities.create', 'memberships.communities.join', 'memberships.live.start', 'memberships.live.names');
    await check('a live room names only the people its session admits, by name alone');
  }, SLOW);
});
