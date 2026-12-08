// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { restDriver } from '../../tests/src/drivers.ts';
import * as BR from '../contracts/brands.ts';
import * as S from '../contracts/sites.ts';
import * as R from '../contracts/records.ts';
import { acmeHome, firstPage, heading, open, ownHost, savePage, section, web } from '../_support/sites.ts';
import { draft, send } from '../_support/payments.ts';
import { CAST_SENDER, SENDER_TOOLS, sender } from '../_support/email.ts';
import * as H from '../contracts/helpdesk.ts';
import * as V from '../contracts/conversations.ts';
import {
  ADMIN, ASSIGNED, BIRCH_ADMIN, DAY, HOUR, KIM, LEE, M, MISSING, OWNER, USER, ada, approvalOf, asKim, asMissing, assistant, call, community, course, done, entries, entryCount, forbidden, gold, grant,
  home, lastEntry, lessonsOf, loggedBy, loggedByAssistant, member, mentions, named, nowIso, offer, openPortal, portalHost, portalOf, refused, rest, undo, userId, viewsLogged, without,
} from '../_support/memberships.ts';

const SETTINGS = ['memberships.portal.get', 'memberships.portal.update', 'memberships.portal.publish'];
const MEMBER = [...SETTINGS, 'contacts.create', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.portal.home'];

export const uses: BindingFile['uses'] = {
  'memberships.portal.setup.ac1': [...MEMBER, 'brands.theme.get'],
  'memberships.portal.setup.ac2': MEMBER,
  'memberships.portal.setup.ac3': [...SETTINGS, 'sites.domains.add'],
  'memberships.portal.setup.ac4': [...MEMBER, 'sites.projects.create', 'sites.pages.update', 'memberships.pages.create', 'memberships.pages.publish'],
  'memberships.portal.setup.ac6': [...SETTINGS, 'grants.create'],
  'memberships.portal.setup.ac7': [...MEMBER, 'activity-log.undo'],
  'memberships.portal.home.ac1': [...MEMBER, 'memberships.courses.create', 'memberships.courses.publish', 'memberships.offers.create', 'memberships.offers.publish', 'memberships.communities.create', 'memberships.entitlements.grant'],
  'memberships.portal.home.ac2': [...MEMBER, 'records.files.upload', 'memberships.portal.files.share', 'memberships.portal.files.list', 'memberships.portal.files.link', 'memberships.portal.invoices.list', 'payments.invoices.create', 'payments.invoices.send'],
  'memberships.portal.home.ac3': [...MEMBER, 'memberships.courses.create', 'memberships.offers.create', 'memberships.entitlements.grant', 'memberships.entitlements.list', 'memberships.lessons.get'],
  'memberships.portal.home.ac4': [...MEMBER, 'memberships.courses.create', 'memberships.offers.create', 'memberships.entitlements.grant', 'memberships.lessons.get'],
  'memberships.portal.home.ac5': [...MEMBER, ...SENDER_TOOLS, 'conversations.send', 'tickets.create', 'portal-tickets.list', 'portal-tickets.reply', 'conversations.messages.list'],
  'memberships.portal.home.ac6': [...MEMBER, 'memberships.portal.invoices.list'],
  'memberships.portal.view-as.ac1': [...MEMBER, 'memberships.courses.create', 'memberships.offers.create', 'memberships.entitlements.grant'],
  'memberships.portal.view-as.ac3': [...MEMBER, 'memberships.courses.create', 'memberships.offers.create', 'memberships.entitlements.grant', 'memberships.progress.update', 'memberships.progress.get'],
  'memberships.portal.view-as.ac4': [...MEMBER, 'records.owner.set'],
};

export const pending: BindingFile['pending'] = {
  'memberships.portal.home.ac7': 'needs the member app on a phone (memberships.app.neutral), and the harness drives no mobile app',
};

const ONLY = (shown: readonly (typeof M.PARTS)[number][]) => Object.fromEntries(M.PARTS.map((p) => [p, shown.includes(p)])) as Record<(typeof M.PARTS)[number], boolean>;

export default {
  'memberships.portal.setup.ac1': async ({ h, expect }) => {
    const before = await portalOf(h, expect);
    expect.equal([before.enabled, before.published], [false, false], 'a new portal starts off and unpublished');
    const admin = rest(h, ADMIN);
    const mark = await entryCount(h, before.portalId);
    await done(expect, admin, M.PortalUpdate, { enabled: true, parts: { ...ONLY(['courses', 'communities', 'invoices', 'files']) } }, 'turning the portal on with four parts');
    const published = await done(expect, admin, M.PortalPublish, {}, 'publishing it');
    const hosts = expect.done<{ portalHost?: string; appHost?: string }>(await call(rest(h, ADMIN), BR.ThemeGet, {}), "reading Acme's Brand");
    const host = hosts.portalHost || hosts.appHost;
    expect.ok(published.published && published.url !== null && new URL(published.url).host === host, `it answers on the Brand's portal domain (${host}), got ${published.url}`);
    const ada = await member(h, expect, 'Ada Lovelace', { open: false });
    expect.equal((await home(expect, ada)).parts, ['courses', 'communities', 'invoices', 'files'], 'Members see those four parts and no bookings tab');
    const logged = (await entries(h, before.portalId)).slice(mark);
    expect.equal(logged.map((e) => [e.principalKind, e.principalId]), [['user', userId(h, ADMIN)], ['user', userId(h, ADMIN)]], 'one Activity log entry per change, each naming the Admin');
  },
  'memberships.portal.setup.ac2': async ({ h, expect }) => {
    await openPortal(h, expect, { invoices: true });
    const ada = await member(h, expect, 'Ada Lovelace', { open: false });
    await asKim(h, without('manage-settings'), async (kim) => forbidden(expect, await call(kim, M.PortalUpdate, { parts: { invoices: false } }), 'hiding the invoices part'));
    expect.ok((await home(expect, ada)).parts.includes('invoices'), 'Members still see invoices');
  },
  'memberships.portal.setup.ac3': async ({ h, expect }) => {
    const portal = await openPortal(h, expect);
    const domain = ownHost(h, 'members.acmehome.example');
    await done(expect, rest(h, ADMIN), S.DomainAdd, { purpose: 'portal', host: domain }, `connecting ${domain} as the portal's domain without proving it`);
    const message = refused(expect, await call(rest(h, ADMIN), M.PortalUpdate, { domain }), 'invalid_input', 'moving the portal to the unverified domain', 'domain');
    mentions(expect, message, ['verified'], 'the refusal');
    const after = await portalOf(h, expect);
    expect.equal([after.domain, after.url], [portal.domain, portal.url], "the portal keeps answering on the Brand's domain");
  },
  'memberships.portal.setup.ac5': async ({ h, expect }) => {
    const acme = await openPortal(h, expect);
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const theirs = await birch.call(M.PortalGet.name, { portalId: acme.portalId });
    const missing = await birch.call(M.PortalGet.name, { portalId: MISSING });
    expect.equal(theirs, missing, "Birch's Admin naming Acme's portal gets exactly what an id that never existed gets");
    expect.ok(!JSON.stringify(theirs).includes(acme.portalId) && !JSON.stringify(theirs).includes(acme.slug), "nothing of Acme's portal reaches Birch");
    const crossed = await h.as(BIRCH_ADMIN, { subAccount: 'Acme' }).driver('rest').call(M.PortalGet.name, {});
    expect.ok(!crossed.ok, "Birch's Admin cannot read Acme's portal settings in Acme either");
  },
  'memberships.portal.setup.ac4': async ({ h, expect }) => {
    await openPortal(h, expect);
    const a = await member(h, expect, 'Ada Lovelace');
    const site = await acmeHome(h, expect, { who: ADMIN });
    const page = firstPage(site);
    const say = (words: string) => web([section(heading('Welcome to the Studio'), heading(words))]);
    await savePage(h, expect, site, page.id, { document: say('Spring timetable') }, ADMIN);
    const made = await done(expect, rest(h, ADMIN), M.PagesCreate, { name: named('Studio home'), projectId: site.id, pageId: page.id }, 'the home page as a member page');
    await done(expect, rest(h, ADMIN), M.PagesPublish, { id: made.id }, 'publishing it');
    await done(expect, rest(h, ADMIN), M.PortalUpdate, { homePageId: made.id }, "making it the portal's home page");
    const shown = async (what: string) => {
      const homePage = (await home(expect, a, what)).homePage;
      expect.ok(homePage !== null && homePage.id === made.id, `${what}: her portal home has its home page`);
      return (await open(h, homePage?.url ?? '')).body;
    };
    expect.ok((await shown('Ada opening her portal')).includes('Spring timetable'), 'Ada sees the published home page');
    await savePage(h, expect, site, page.id, { document: say('Summer timetable') }, ADMIN);
    const before = await shown('Ada opening her portal after the Admin saved a change');
    expect.ok(before.includes('Spring timetable') && !before.includes('Summer timetable'), 'Members keep seeing the published home page while the change is only saved');
    await done(expect, rest(h, ADMIN), M.PagesPublish, { id: made.id }, 'the Admin publishing the change');
    const after = await shown('Ada opening her portal after it is published');
    expect.ok(after.includes('Summer timetable') && !after.includes('Spring timetable'), 'once published, Members see the change');
  },
  'memberships.portal.setup.ac6': async ({ h, expect }) => {
    await openPortal(h, expect);
    await done(expect, rest(h, ADMIN), M.PortalPublish, { published: false }, 'unpublishing the portal');
    const { grant: g, driver } = await assistant(h, expect, {}, ADMIN);
    const body = 'Hello {{ contact.first_name }}, your studio is open: {{ link }}';
    await done(expect, driver, M.PortalUpdate, { emails: { invite: { subject: 'Welcome to the studio', body } } }, 'the assistant rewriting the invite email');
    const published = await done(expect, driver, M.PortalPublish, {}, 'the assistant publishing the portal');
    expect.equal([published.published, published.emails.invite.subject, published.emails.invite.body], [true, 'Welcome to the studio', body], 'both changes apply');
    await loggedByAssistant(h, expect, published.portalId, g.id, ADMIN, 'publishing');
    const both = (await entries(h, published.portalId)).slice(-2);
    expect.ok(both.every((e) => e.principalKind === 'connected-assistant' && e.principalId === g.id && e.onBehalfOf === userId(h, ADMIN)), 'both entries name the assistant and the Admin who gave the Grant');
  },
  'memberships.portal.setup.ac7': async ({ h, expect }) => {
    const portal = await openPortal(h, expect, { files: true });
    const ada = await member(h, expect, 'Ada Lovelace', { open: false });
    await done(expect, rest(h, ADMIN), M.PortalUpdate, { parts: { files: false } }, 'hiding the files part');
    expect.ok(!(await home(expect, ada)).parts.includes('files'), 'the files tab is gone');
    await undo(h, expect, portal.portalId, ADMIN);
    expect.ok((await home(expect, ada)).parts.includes('files'), 'Members see files again');
  },

  'memberships.portal.home.ac1': async ({ h, expect }) => {
    const studio = await community(h, expect, 'Studio');
    const { offer: g, course: yoga } = await gold(h, expect, [{ kind: 'community', id: studio.id }]);
    const pilates = await course(h, expect, 'Pilates');
    const other = await community(h, expect, 'Back room');
    const a = await ada(h, expect, [g.id]);
    const seen = await home(expect, a, 'Ada opening her portal home');
    const mine = seen.courses.find((c) => c.id === yoga.id);
    expect.ok(mine !== undefined && mine.lessons === lessonsOf(yoga).length && mine.completed === 0, "she sees 'Yoga basics' with her progress");
    expect.ok(seen.communities.some((c) => c.id === studio.id), "she sees 'Studio'");
    expect.ok(!seen.courses.some((c) => c.id === pilates.id) && !seen.communities.some((c) => c.id === other.id), "and nothing that 'Gold' does not open");
    expect.equal(seen.offers.map((o) => o.id), [g.id], "the Offer she holds is 'Gold'");
  },
  'memberships.portal.home.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const b = await member(h, expect, 'Bob', { open: false });
    const bill = await draft(h, expect, b.contact.id);
    await send(h, expect, bill.id);
    const file = await done(expect, rest(h, USER), R.FileUpload, { recordId: b.contact.id, name: 'Lease.pdf', contentType: 'application/pdf', contentBase64: 'JVBERi0xLjQK' }, "Bob's lease on his Contact");
    await done(expect, rest(h, USER), M.PortalFilesShare, { fileId: file.id }, "sharing it with Bob's portal");
    const his = await done(expect, b.d, M.PortalFilesList, {}, 'Bob listing his shared files');
    const shared = his.files.find((f) => f.sourceFileId === file.id);
    expect.ok(shared !== undefined, 'Bob has the file in his portal');
    expect.equal((await done(expect, b.d, M.PortalInvoicesList, { invoiceId: bill.id }, 'Bob opening his invoice')).invoices.map((i) => i.id), [bill.id], 'Bob has the invoice in his portal');
    asMissing(expect, await call(a.d, M.PortalInvoicesList, { invoiceId: bill.id }), await call(a.d, M.PortalInvoicesList, { invoiceId: MISSING }), "Ada requesting Bob's invoice by its id");
    for (const id of [shared?.id ?? MISSING, file.id]) {
      asMissing(expect, await call(a.d, M.PortalFilesLink, { fileId: id }), await call(a.d, M.PortalFilesLink, { fileId: MISSING }), "Ada requesting Bob's file by its id");
    }
  },
  'memberships.portal.home.ac3': async ({ h, expect }) => {
    const { offer: g, course: yoga } = await gold(h, expect);
    const a = await ada(h, expect);
    await grant(h, expect, g.id, [a.contact.id], { endsAt: nowIso(h, HOUR) });
    await h.clock.advance(DAY + HOUR);
    const lesson = lessonsOf(yoga)[0]?.id ?? MISSING;
    const opened = await call(a.d, M.LessonsGet, { id: lesson });
    const never = await call(a.d, M.LessonsGet, { id: MISSING });
    asMissing(expect, opened, never, "Ada opening a lesson of 'Yoga basics' from a saved link");
    expect.ok(!(await home(expect, a)).courses.some((c) => c.id === yoga.id), 'the course does not open from her home');
    const held = (await done(expect, a.d, M.EntitlementsList, { includeEnded: true }, 'Ada reading her own access')).entitlements.find((e) => e.offerId === g.id);
    expect.ok(held !== undefined && held.status === 'expired' && held.endsAt !== null, "her page can say her access ended: her 'Gold' shows expired");
    expect.ok(!JSON.stringify(opened).includes(lessonsOf(yoga)[0]?.body ?? '?'), 'and nothing of the lessons');
  },
  'memberships.portal.home.ac4': async ({ h, expect }) => {
    const { offer: g, course: yoga } = await gold(h, expect);
    const a = await ada(h, expect, [g.id]);
    const z = await member(h, expect, 'Zygmunt');
    const portal = await portalHost(h);
    const acme = h.world.subAccount('Acme').id;
    const intoAcme = restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: portal.host, subAccountId: acme, token: z.token });
    const crossed = await intoAcme.call(M.PortalHome.name, {});
    expect.ok(!crossed.ok || ((crossed.data as { member?: { contactId?: string } }).member?.contactId === z.contact.id && !JSON.stringify(crossed.data).includes(yoga.id)), "naming Acme answers no Acme home: he would have to sign in to Acme's portal");
    asMissing(expect, await call(z.d, M.LessonsGet, { id: lessonsOf(yoga)[0]?.id ?? MISSING }), await call(z.d, M.LessonsGet, { id: MISSING }), "Zygmunt opening Acme's lesson");
    asMissing(expect, await call(z.d, M.CommunitiesOpen, { id: g.items[0]?.id ?? MISSING }), await call(z.d, M.CommunitiesOpen, { id: MISSING }), "Zygmunt opening an Acme address");
    const birch = JSON.stringify(await home(expect, z, "Zygmunt's Birch home"));
    expect.ok(![yoga.id, g.id, a.contact.id].some((id) => birch.includes(id)), "Birch's home lists nothing of Acme's");
  },
  'memberships.portal.home.ac5': async ({ h, expect }) => {
    await openPortal(h, expect, { tickets: true });
    const a = await member(h, expect, 'Ada Lovelace');
    await sender(h, expect);
    const first = await done(expect, rest(h, USER), V.Send, { contactId: a.contact.id, channel: 'email', from: CAST_SENDER, subject: named('Your order'), body: 'Your order has shipped.' }, 'Sam emailing Ada');
    const opened = await done(expect, rest(h, USER), V.TicketCreate, { conversationId: first.conversationId }, 'Sam opening a Ticket from the email conversation');
    const answer = named('We are looking into it');
    await done(expect, rest(h, USER), V.Send, { conversationId: first.conversationId, channel: 'email', from: CAST_SENDER, subject: 'Re: your order', body: answer }, 'Sam replying on the Ticket');
    expect.ok((await home(expect, a)).parts.includes('tickets'), 'her portal shows Tickets');
    const mine = (await done(expect, a.d, H.PortalTicketList, {}, 'Ada opening her Tickets')).tickets.find((t) => t.id === opened.id);
    expect.equal(mine?.status, opened.status, 'she sees the Ticket with its status');
    expect.ok(mine?.messages.some((m) => m.direction === 'outbound' && m.body.includes(answer)), "and Sam's reply");
    const body = named('It still has not arrived');
    const replied = await done(expect, a.d, H.PortalTicketReply, { id: opened.id, body }, 'Ada replying to it');
    expect.ok(replied.messages.some((m) => m.direction === 'inbound' && m.body.includes(body)), 'the Ticket shows her reply');
    const thread = await done(expect, rest(h, USER), V.MessageList, { conversationId: first.conversationId }, 'Sam reading the conversation');
    expect.ok(thread.messages.some((m) => m.direction === 'inbound' && m.contactId === a.contact.id && m.body.includes(body)), 'her reply joins the same conversation');
  },
  'memberships.portal.home.ac6': async ({ h, expect }) => {
    await openPortal(h, expect, { invoices: true });
    const a = await member(h, expect, 'Ada Lovelace', { open: false });
    expect.ok((await home(expect, a)).parts.includes('invoices'), 'she sees invoices before');
    await done(expect, rest(h, ADMIN), M.PortalUpdate, { parts: { invoices: false } }, 'the Admin hiding invoices');
    expect.ok(!(await home(expect, a, 'Ada reloading')).parts.includes('invoices'), 'the invoices tab is gone');
    refused(expect, await call(a.d, M.PortalInvoicesList, {}), 'not_found', 'its address');
  },

  'memberships.portal.view-as.ac1': async ({ h, expect }) => {
    const { offer: g, course: yoga } = await gold(h, expect);
    const a = await ada(h, expect, [g.id]);
    const hers = await home(expect, a);
    const before = (await viewsLogged(h, a.contact.id)).length;
    const view = await done(expect, rest(h, USER), M.PortalViewAs, { contactId: a.contact.id }, 'Sam viewing the portal as Ada');
    expect.equal(view.readOnly, true, 'under a read-only banner');
    expect.equal({ ...view, readOnly: false }, { ...hers, readOnly: false }, "Sam sees Ada's home exactly as she does");
    expect.ok(view.courses.some((c) => c.id === yoga.id), "with 'Gold' content");
    const logged = (await viewsLogged(h, a.contact.id)).slice(before);
    expect.equal(logged, [{ principalKind: 'user', principalId: userId(h, USER) }], 'the Activity log records the view, naming Sam');
  },
  'memberships.portal.view-as.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await asKim(h, without('view'), async (kim) => forbidden(expect, await call(kim, M.PortalViewAs, { contactId: a.contact.id }), 'viewing the portal as Ada'));
  },
  'memberships.portal.view-as.ac3': async ({ h, expect }) => {
    const { offer: g, course: yoga } = await gold(h, expect);
    const a = await ada(h, expect, [g.id]);
    await done(expect, rest(h, USER), M.PortalViewAs, { contactId: a.contact.id }, 'Sam viewing as Ada');
    const lesson = lessonsOf(yoga)[0]?.id ?? MISSING;
    const marked = await call(rest(h, USER), M.ProgressUpdate, { lessonId: lesson, completed: true });
    expect.ok(!marked.ok, 'marking a lesson complete is refused: the view is read-only');
    const progress = await done(expect, rest(h, USER), M.ProgressGet, { contactId: a.contact.id, courseId: yoga.id }, "reading Ada's progress");
    expect.equal(progress.courses.find((c) => c.id === yoga.id)?.completed, 0, "Ada's progress is unchanged");
  },
  'memberships.portal.view-as.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await done(expect, rest(h, OWNER), R.OwnerSet, { recordId: a.contact.id, ownerId: userId(h, USER) }, 'Ada owned by Sam');
    await asKim(h, ASSIGNED, async (kim) => {
      asMissing(expect, await call(kim, M.PortalViewAs, { contactId: a.contact.id }), await call(kim, M.PortalViewAs, { contactId: MISSING }), 'viewing the portal as Ada');
    });
  },
  'memberships.portal.view-as.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const lee = rest(h, LEE, 'Birch');
    asMissing(expect, await call(lee, M.PortalViewAs, { contactId: a.contact.id }), await call(lee, M.PortalViewAs, { contactId: MISSING }), 'Lee viewing the portal as Ada through REST');
  },
} satisfies Bindings;

void [KIM, approvalOf, done, lastEntry, loggedBy, named, offer];
