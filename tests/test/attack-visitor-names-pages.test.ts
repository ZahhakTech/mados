// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { ADMIN, OWNER, email, freshDay, instant, ok, rest, roomCalendar, said, visitor } from './attack-calendars.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const SLOW = 4 * 60_000;
const SAM = 'Sam';
const admin = () => rest(h, ADMIN);
let n = 0;
const tag = () => `${Date.now().toString(36)}${++n}`;
const person = (): Driver => h.visitor({ address: `198.51.100.${(++n % 250) + 1}`, country: 'US', brand: 'Harbor Digital', subAccount: 'Acme' }).driver;
const MP4 = Buffer.concat([Buffer.from('AAAAGGZ0eXBtcDQyAAAAAG1wNDJpc29t', 'base64'), Buffer.alloc(2_048, 7)]).toString('base64');

type Names = { firstName: string | null; lastName: string | null };
type Start = { firstName?: string; lastName?: string };
const ROSA: Names = { firstName: 'Rosa', lastName: 'Delgado' };
const CASES: readonly (readonly [string, Start, Names])[] = [
  ['named', { firstName: 'Rosie', lastName: 'Dee' }, { firstName: 'Rosie', lastName: 'Dee' }],
  ['blank', {}, { firstName: 'Rosa', lastName: 'Delgado' }],
  ['first only', { firstName: 'Rosie' }, { firstName: 'Rosie', lastName: 'Delgado' }],
];
const byCase = <T>(of: (start: Start, filled: Names) => T): Record<string, T> => Object.fromEntries(CASES.map(([label, start, filled]) => [label, of(start, filled)]));
const FILLED = byCase((_, filled) => ({ sameContact: true, names: filled }));
const TAKEN = byCase(() => ({ sameContact: true, names: ROSA }));

interface Held extends Names {
  city: string | null;
  tags: string[];
  version: number;
  emails: string[];
  phones: string[];
}

async function contactOf(id: string): Promise<Held> {
  const c = ok<{ firstName: string | null; lastName: string | null; city?: string | null; tags: { name: string }[]; version: number; emails?: { value: string }[]; phones?: { value: string }[] }>(
    await admin().call('contacts.get', { id }),
    'reading the Contact',
  );
  return {
    firstName: c.firstName,
    lastName: c.lastName,
    city: c.city ?? null,
    tags: c.tags.map((t) => t.name),
    version: c.version,
    emails: (c.emails ?? []).map((e) => e.value.toLowerCase()).sort(),
    phones: (c.phones ?? []).map((p) => p.value.replace(/\D/g, '')).sort(),
  };
}

const namesOf = (c: Names): Names => ({ firstName: c.firstName, lastName: c.lastName });
const codeOf = (o: Outcome) => (o.ok ? 'ok' : o.error.code);

async function threeWays(page: (address: string) => Promise<{ contactId: string | null; note?: unknown }>) {
  const outcome: Record<string, { sameContact: boolean; names: Names }> = {};
  const notes: Record<string, unknown> = {};
  const ids: Record<string, string> = {};
  const held: Record<string, { before: Held; after: Held }> = {};
  for (const [label, start] of CASES) {
    const address = email(`rosa-${label.replace(' ', '-')}`);
    const staff = ok<{ id: string }>(await admin().call('contacts.create', { email: address, ...start }), `staff adding the ${label} Contact`);
    const before = await contactOf(staff.id);
    const sent = await page(address);
    const after = await contactOf(staff.id);
    outcome[label] = { sameContact: sent.contactId === staff.id, names: namesOf(after) };
    notes[label] = sent.note;
    ids[label] = staff.id;
    held[label] = { before, after };
  }
  return { outcome, notes, ids, held };
}

async function staffUpserts(values: Record<string, unknown>): Promise<Record<string, Names>> {
  const out: Record<string, Names> = {};
  for (const [label, start] of CASES) {
    const address = email(`rosa-staff-${label.replace(' ', '-')}`);
    const staff = ok<{ id: string }>(await admin().call('contacts.create', { email: address, ...start }), `staff adding the ${label} Contact`);
    ok(await admin().call('contacts.upsert', { ...values, email: address }), `staff upserting onto the ${label} Contact`);
    out[label] = namesOf(await contactOf(staff.id));
  }
  return out;
}

const same = (note: unknown) => ({ named: note, blank: note, 'first only': note });
const outcomeNames = (outcome: Record<string, { names: Names }>) => Object.fromEntries(Object.entries(outcome).map(([label, o]) => [label, o.names]));

async function widget(): Promise<string> {
  const out = ok<{ connected: { address: string | null }[] }>(await rest(h, OWNER).call('channel-accounts.connect', { channel: 'live-chat', name: `Front desk chat ${tag()}`, credentials: {} }), 'connecting a chat widget');
  const key = out.connected[0]?.address;
  if (!key) throw new Error('no chat widget with a key');
  return key;
}
const chatVisitor = (): Driver => h.anonymous('Harbor Digital', null).driver('rest');

describe('pages on the list, which keep the Contact they match: a blank name is filled, a name staff gave is kept', () => {
  it("regression: a checkout: the buyer's typed name fills only what the Contact lacks, and the checkout keeps the name typed", async () => {
    const out = await threeWays(async (address) => {
      const paid = await attackCheck<{ contactId: string | null; paid: string; typed: unknown }>('visitor-names.ts', 'a checkout paid by a buyer who types their name', { h, expect: acceptanceExpect, given: { email: address } });
      return { contactId: paid.contactId, note: { paid: paid.paid, typed: paid.typed } };
    });
    expect({ outcome: out.outcome, notes: out.notes }).toEqual({ outcome: FILLED, notes: same({ paid: 'ok', typed: { firstName: 'Rosa', lastName: 'Delgado' } }) });
  }, SLOW);

  it("regression: the chat widget's form: the name typed (first word, then the rest) fills only what the Contact holding the email lacks, and the chat's visitor row keeps it whole", async () => {
    const key = await widget();
    const out = await threeWays(async (address) => {
      const opened = ok<{ visitorToken: string }>(await chatVisitor().call('live-chat.visitor.open', { widgetKey: key }), 'the visitor opening the widget');
      const sent = await chatVisitor().call('live-chat.visitor.details', { widgetKey: key, visitorToken: opened.visitorToken, name: 'Rosa Delgado', email: address });
      const { rows } = await h.pools.admin.query<{ name: string | null; c: string | null }>(
        `SELECT v.name, ch.contact_id::text AS c FROM live_chat_visitors v
           LEFT JOIN channel_handles ch ON ch.sub_account_id = v.sub_account_id AND ch.account_id = v.account_id AND ch.channel_account_id = v.channel_account_id AND ch.handle = v.handle
          WHERE lower(v.email) = $1 ORDER BY v.created_at DESC LIMIT 1`,
        [address.toLowerCase()],
      );
      return { contactId: rows[0]?.c ?? null, note: { sent: sent.ok ? 'ok' : said(sent), visitorRow: rows[0]?.name ?? null } };
    });
    expect({ outcome: out.outcome, notes: out.notes }).toEqual({ outcome: FILLED, notes: same({ sent: 'ok', visitorRow: 'Rosa Delgado' }) });
  }, SLOW);

  it("regression: the chat widget's form after the chat's first message: the Contact that message named by its handle (visitor-...) takes the name typed, as a Contact with no name would", async () => {
    const key = await widget();
    const opened = ok<{ visitorToken: string }>(await chatVisitor().call('live-chat.visitor.open', { widgetKey: key }), 'the visitor opening the widget');
    const body = `Is a hygienist free on Friday morning? (${tag()})`;
    ok(await chatVisitor().call('live-chat.visitor.write', { widgetKey: key, visitorToken: opened.visitorToken, body }), 'the first message');
    const on = (await h.pools.admin.query<{ c: string }>('SELECT c.contact_id::text AS c FROM messages m JOIN conversations c ON c.sub_account_id = m.sub_account_id AND c.id = m.conversation_id WHERE m.body = $1', [body])).rows[0]?.c ?? '';
    const before = await contactOf(on);
    ok(await chatVisitor().call('live-chat.visitor.details', { widgetKey: key, visitorToken: opened.visitorToken, name: 'Rosa Delgado', email: email('rosa-chat') }), 'the form after it');
    const after = await contactOf(on);
    expect({ madeByHandle: (before.firstName ?? '').startsWith('visitor-') || before.firstName === null, after: namesOf(after) }, `before: ${JSON.stringify(before)}`).toEqual({
      madeByHandle: true,
      after: ROSA,
    });
  }, SLOW);

  async function feedbackPage(): Promise<string> {
    ok(await admin().call('review-pages.update', { feedback: true }), 'the review page taking feedback');
    return ok<{ slug: string }>(await admin().call('review-pages.get', {}), 'reading the review page').slug;
  }

  async function feedback(slug: string, address: string, name: string): Promise<{ contactId: string | null; said: string }> {
    const body = `The wait in reception was long today (${tag()}).`;
    const sent = await person().call('review-pages.feedback', { page: slug, body, rating: 3, name, email: address });
    const { rows } = await h.pools.admin.query<{ c: string }>("SELECT contact_id::text AS c FROM review_feedback WHERE body_sha256 = encode(sha256(convert_to($1, 'UTF8')), 'hex')", [body]);
    return { contactId: rows[0]?.c ?? null, said: sent.ok ? 'ok' : said(sent) };
  }

  it("regression: the review page's feedback without a request's link: a Contact with no name takes the name typed, one staff named keeps hers", async () => {
    const slug = await feedbackPage();
    const out: Record<string, unknown> = {};
    for (const [label, start] of [['named', { firstName: 'Rosie', lastName: 'Dee' }], ['blank', {}]] as const) {
      const address = email(`rosa-review-${label}`);
      const staff = ok<{ id: string }>(await admin().call('contacts.create', { email: address, ...start }), `staff adding the ${label} Contact`);
      const sent = await feedback(slug, address, 'Rosa Delgado');
      const after = await contactOf(staff.id);
      out[label] = { said: sent.said, sameContact: sent.contactId === staff.id, shown: [after.firstName, after.lastName].filter((p) => p !== null && p !== '').join(' ') };
    }
    expect(out).toEqual({ named: { said: 'ok', sameContact: true, shown: 'Rosie Dee' }, blank: { said: 'ok', sameContact: true, shown: 'Rosa Delgado' } });
  }, SLOW);

  it("regression: the review page's feedback reads the name typed as a first and last name: a new Contact is Rosa / Delgado, and a Contact with only a first name takes the last name typed and keeps her first", async () => {
    const slug = await feedbackPage();
    const made = await feedback(slug, email('rosa-review-new'), 'Rosa Delgado');
    const rosie = email('rosa-review-first');
    const staff = ok<{ id: string }>(await admin().call('contacts.create', { email: rosie, firstName: 'Rosie' }), 'staff adding Rosie');
    await feedback(slug, rosie, 'Rosa Delgado');
    const created = made.contactId === null ? null : await contactOf(made.contactId);
    const firstOnly = await contactOf(staff.id);
    console.log(`VISITOR-NAMES review page split ${JSON.stringify({ made, created, firstOnly })}`);
    expect({ created: created && namesOf(created), firstOnly: namesOf(firstOnly) }).toEqual({
      created: { firstName: 'Rosa', lastName: 'Delgado' },
      firstOnly: { firstName: 'Rosie', lastName: 'Delgado' },
    });
  }, SLOW);
});

describe("a Video collector, which keeps the Contact it matches and fills only a blank name", () => {
  async function collector(): Promise<{ id: string; slug: string }> {
    const made = ok<{ id: string; url: string }>(await rest(h, SAM).call('testimonials.collectors.create', { name: `Patient stories ${tag()}` }), 'a Video collector');
    return { id: made.id, slug: decodeURIComponent(new URL(made.url).pathname.split('/').filter(Boolean).at(-1) ?? '') };
  }

  async function sendVideo(c: { id: string; slug: string }, address: string, name: string): Promise<{ contactId: string | null; note: { sent: string; author: string | null } }> {
    const phone = `+1202555${1000 + (++n % 9000)}`;
    const sent = await person().call('testimonials.collectors.submit', { collector: c.slug, name, email: address, phone, contentBase64: MP4, durationSeconds: 40 });
    const { rows } = await h.pools.admin.query<{ c: string; author: string }>('SELECT contact_id::text AS c, author FROM video_testimonials WHERE collector_id = $1 ORDER BY accepted_at DESC, id DESC LIMIT 1', [c.id]);
    return { contactId: rows[0]?.c ?? null, note: { sent: sent.ok ? 'ok' : said(sent), author: rows[0]?.author ?? null } };
  }

  const movedOf = (before: Held, after: Held) => ({
    emails: JSON.stringify(after.emails) === JSON.stringify(before.emails) ? 'kept' : after.emails,
    phones: JSON.stringify(after.phones) === JSON.stringify(before.phones) ? 'kept' : after.phones,
    versions: after.version - before.version,
  });

  it("regression: a Video collector: a Contact with no name becomes Rosa Delgado and one with only a first name takes the last name typed, each one version on; one staff named keeps hers and her version; emails and phones stay though the sender typed a phone; the video's author stays \"Rosa D.\"", async () => {
    const c = await collector();
    const out = await threeWays((address) => sendVideo(c, address, 'Rosa Delgado'));
    const moved = Object.fromEntries(Object.entries(out.held).map(([label, { before, after }]) => [label, movedOf(before, after)]));
    expect({ outcome: out.outcome, notes: out.notes, moved }).toEqual({
      outcome: FILLED,
      notes: same({ sent: 'ok', author: 'Rosa D.' }),
      moved: { named: { emails: 'kept', phones: 'kept', versions: 0 }, blank: { emails: 'kept', phones: 'kept', versions: 1 }, 'first only': { emails: 'kept', phones: 'kept', versions: 1 } },
    });
  }, SLOW);

  it('a Contact staff named Rosie Dee is never renamed by a video, whatever name is typed (one word, two, three, spaced and cased oddly), video after video: her names and version stay, each video lands on her with the author typed', async () => {
    const c = await collector();
    const address = email('rosie-named-video');
    const staff = ok<{ id: string }>(await admin().call('contacts.create', { email: address, firstName: 'Rosie', lastName: 'Dee' }), 'staff adding Rosie Dee');
    const before = await contactOf(staff.id);
    const sent: Record<string, unknown> = {};
    for (const typed of ['Rosa', 'Rosa Delgado', 'Rosa Maria Delgado', '  rosa   DELGADO-RUIZ  ']) {
      const video = await sendVideo(c, address, typed);
      sent[typed] = { onHer: video.contactId === staff.id, ...video.note };
    }
    const after = await contactOf(staff.id);
    expect({ sent, names: namesOf(after), moved: movedOf(before, after) }).toEqual({
      sent: {
        Rosa: { onHer: true, sent: 'ok', author: 'Rosa' },
        'Rosa Delgado': { onHer: true, sent: 'ok', author: 'Rosa D.' },
        'Rosa Maria Delgado': { onHer: true, sent: 'ok', author: 'Rosa M.' },
        '  rosa   DELGADO-RUIZ  ': { onHer: true, sent: 'ok', author: 'rosa D.' },
      },
      names: { firstName: 'Rosie', lastName: 'Dee' },
      moved: { emails: 'kept', phones: 'kept', versions: 0 },
    });
  }, SLOW);

  it('regression: a Contact staff gave only the last name Dee takes the first name typed and keeps her last name, one version on', async () => {
    const c = await collector();
    const address = email('dee-last-only-video');
    const staff = ok<{ id: string }>(await admin().call('contacts.create', { email: address, lastName: 'Dee' }), 'staff adding a Contact named only Dee');
    const before = await contactOf(staff.id);
    const video = await sendVideo(c, address, 'Rosa Delgado');
    const after = await contactOf(staff.id);
    expect({ onHer: video.contactId === staff.id, note: video.note, names: namesOf(after), moved: movedOf(before, after) }).toEqual({
      onHer: true,
      note: { sent: 'ok', author: 'Rosa D.' },
      names: { firstName: 'Rosa', lastName: 'Dee' },
      moved: { emails: 'kept', phones: 'kept', versions: 1 },
    });
  }, SLOW);
});

describe('pages that update the Contact they match, and an ad lead: the name given is taken, as a staff upsert takes it', () => {
  async function form(fields: { key: string; label: string; type: string; mapTo: string; required?: boolean }[]): Promise<string> {
    const made = ok<{ id: string }>(await rest(h, SAM).call('sites.forms.create', { name: `New patient form ${tag()}`, fields }), 'a form');
    ok(await rest(h, SAM).call('sites.forms.update', { id: made.id, publish: true }), 'publishing it');
    return made.id;
  }

  it('a Sites form with first and last name fields: a named, a blank and a first-only Contact each take the name given and the city typed, as staff upserting the same values leaves them, and the submission keeps every answer', async () => {
    const formId = await form([
      { key: 'first', label: 'First name', type: 'text', mapTo: 'contact.firstName' },
      { key: 'last', label: 'Last name', type: 'text', mapTo: 'contact.lastName' },
      { key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true },
      { key: 'city', label: 'City', type: 'text', mapTo: 'contact.city' },
    ]);
    const out = await threeWays(async (address) => {
      const sent = ok<{ submissionId: string }>(await visitor(h).call('sites.forms.submit', { formId, answers: { first: 'Rosa', last: 'Delgado', email: address, city: 'Leiden' } }), 'the visitor sending the form');
      const { rows } = await h.pools.admin.query<{ c: string | null; answers: Record<string, unknown> }>('SELECT contact_id::text AS c, answers FROM sites_submissions WHERE id = $1', [sent.submissionId]);
      return { contactId: rows[0]?.c ?? null, note: { first: rows[0]?.answers['first'], last: rows[0]?.answers['last'] } };
    });
    const cities = await Promise.all(Object.values(out.ids).map(async (id) => (await contactOf(id)).city));
    const staff = await staffUpserts({ firstName: 'Rosa', lastName: 'Delgado', city: 'Leiden' });
    expect({ outcome: out.outcome, notes: out.notes, cities, asStaff: outcomeNames(out.outcome), staff }).toEqual({
      outcome: TAKEN,
      notes: same({ first: 'Rosa', last: 'Delgado' }),
      cities: ['Leiden', 'Leiden', 'Leiden'],
      asStaff: staff,
      staff: same(ROSA),
    });
  }, SLOW);

  it('a Sites form with one name field ("Rosa Delgado"): split, then a named, a blank and a first-only Contact each take the name given, as staff upserting it leaves them', async () => {
    const formId = await form([
      { key: 'name', label: 'Your name', type: 'text', mapTo: 'contact.name' },
      { key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true },
    ]);
    const out = await threeWays(async (address) => {
      const sent = ok<{ submissionId: string }>(await visitor(h).call('sites.forms.submit', { formId, answers: { name: 'Rosa Delgado', email: address } }), 'the visitor sending the form');
      const { rows } = await h.pools.admin.query<{ c: string | null }>('SELECT contact_id::text AS c FROM sites_submissions WHERE id = $1', [sent.submissionId]);
      return { contactId: rows[0]?.c ?? null };
    });
    const staff = await staffUpserts({ firstName: 'Rosa', lastName: 'Delgado' });
    expect({ outcome: out.outcome, asStaff: outcomeNames(out.outcome) }).toEqual({ outcome: TAKEN, asStaff: staff });
  }, SLOW);

  it("an outside site's form the tracking script captures: a named, a blank and a first-only Contact each take the name given, as staff upserting it leaves them, and the submission keeps what was typed", async () => {
    const host = `bayside-${tag()}.outside-shop.example`;
    const installed = ok<{ siteKey: string }>(await rest(h, SAM).call('sites.tracking.install', { hosts: [host] }), 'listing the outside site');
    const pageUrl = `https://${host}/new-patients`;
    const formKey = `new-patient-${tag()}`;
    const fields = (address: string) => ({ 'your-first-name': 'Rosa', 'your-last-name': 'Delgado', 'your-email': address });
    await visitor(h).call('sites.tracking.capture', { siteKey: installed.siteKey, pageUrl, formKey, fields: fields(email('first-seen')) });
    ok(await rest(h, SAM).call('sites.tracking.forms.map', { formKey, mapping: { 'your-first-name': 'firstName', 'your-last-name': 'lastName', 'your-email': 'email' } }), 'mapping it');
    const out = await threeWays(async (address) => {
      const captured = ok<{ captured: boolean; submissionId: string | null }>(await visitor(h).call('sites.tracking.capture', { siteKey: installed.siteKey, pageUrl, formKey, fields: fields(address) }), 'the visitor sending the outside form');
      const { rows } = await h.pools.admin.query<{ c: string | null; answers: Record<string, unknown> }>('SELECT contact_id::text AS c, answers FROM sites_submissions WHERE id = $1', [captured.submissionId ?? '00000000-0000-0000-0000-000000000000']);
      return { contactId: rows[0]?.c ?? null, note: { captured: captured.captured, typed: Object.values(rows[0]?.answers ?? {}).filter((v) => v === 'Rosa' || v === 'Delgado').sort() } };
    });
    const staff = await staffUpserts({ firstName: 'Rosa', lastName: 'Delgado' });
    expect({ outcome: out.outcome, notes: out.notes, asStaff: outcomeNames(out.outcome) }).toEqual({ outcome: TAKEN, notes: same({ captured: true, typed: ['Delgado', 'Rosa'] }), asStaff: staff });
  }, SLOW);

  it("a webinar sign-up: a named, a blank and a first-only Contact each take the name given, and the webinar's tag is added", async () => {
    const hour = (days: number) => new Date(Math.ceil((h.clock.now() + days * 86_400_000) / 3_600_000) * 3_600_000).toISOString();
    const name = `Healthy gums evening ${tag()}`;
    const made = ok<{ webinarId: string; project: { id: string }; sessions: { id: string; startsAt: string | null }[] }>(
      await rest(h, SAM).call('sites.webinars.create', { name, sessions: [{ startsAt: hour(3), recurrence: null, mode: 'live' }] }),
      'a webinar',
    );
    ok(await rest(h, SAM).call('sites.projects.publish', { id: made.project.id }), 'publishing it');
    const session = made.sessions[0];
    if (!session) throw new Error('the webinar has no session');
    const out = await threeWays(async (address) => {
      const reg = ok<{ registrantId: string }>(
        await visitor(h).call('sites.webinars.register', { webinarId: made.webinarId, sessionId: session.id, startsAt: session.startsAt ?? hour(3), email: address, firstName: 'Rosa', lastName: 'Delgado' }),
        'the visitor signing up',
      );
      const { rows } = await h.pools.admin.query<{ c: string | null }>('SELECT contact_id::text AS c FROM sites_webinar_registrants WHERE id = $1', [reg.registrantId]);
      return { contactId: rows[0]?.c ?? null };
    });
    const tagged = await Promise.all(Object.values(out.ids).map(async (id) => (await contactOf(id)).tags.includes(`Webinar: ${name}`)));
    expect({ outcome: out.outcome, tagged }).toEqual({ outcome: TAKEN, tagged: [true, true, true] });
  }, SLOW);

  it("an ad network's lead form (unproven): a Contact staff named takes the answered name, and so do a blank one and one with only a first name", async () => {
    const ids: Record<string, string> = {};
    const emails: string[] = [];
    for (const [label, start] of CASES) {
      const address = email(`rosa-lead-${label.replace(' ', '-')}`);
      ids[label] = ok<{ id: string }>(await admin().call('contacts.create', { email: address, ...start }), `staff adding the ${label} Contact`).id;
      emails.push(address);
    }
    await attackCheck('visitor-names.ts', 'an ad lead form answered with a name, once for each email', { h, expect: acceptanceExpect, given: { emails: JSON.stringify(emails) } });
    const outcome: Record<string, unknown> = {};
    for (const [label] of CASES) outcome[label] = { sameContact: true, names: namesOf(await contactOf(ids[label] ?? '')) };
    const { rows } = await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM ad_leads WHERE contact_id = ANY ($1::uuid[])', [Object.values(ids)]);
    expect({ outcome, leadsOnTheirContacts: rows[0]?.n ?? 0 }).toEqual({ outcome: TAKEN, leadsOnTheirContacts: 3 });
  }, SLOW);
});

describe('fillBlankName from a caller not on the list gives no blank-fill: each call is exactly as without it', () => {
  type Left = { said: string; names: Names; city: string | null; versionStep: number };
  async function withAndWithout(d: Driver, extra: Record<string, unknown> = {}): Promise<Record<string, { with: Left; without: Left }>> {
    const out: Record<string, { with: Left; without: Left }> = {};
    for (const [label, start] of CASES) {
      const left: Partial<Record<'with' | 'without', Left>> = {};
      for (const flag of [true, false]) {
        const address = email(`rosa-${flag ? 'asks' : 'plain'}-${label.replace(' ', '-')}`);
        const staff = ok<{ id: string }>(await admin().call('contacts.create', { email: address, ...start }), `staff adding the ${label} Contact`);
        const before = await contactOf(staff.id);
        const sent = await d.call('contacts.upsert', { email: address, firstName: 'Rosa', lastName: 'Delgado', city: 'Leiden', ...extra, ...(flag ? { fillBlankName: true } : {}) });
        const after = await contactOf(staff.id);
        const answered = sent.ok ? (sent.data as { result: string; contact: { id: string } }) : null;
        left[flag ? 'with' : 'without'] = {
          said: answered === null ? said(sent) : `${answered.result}${answered.contact.id === staff.id ? '' : ' another Contact'}`,
          names: namesOf(after),
          city: after.city,
          versionStep: after.version - before.version,
        };
      }
      if (!left.with || !left.without) throw new Error('a call was not made');
      out[label] = { with: left.with, without: left.without };
    }
    return out;
  }
  const TAKES: Left = { said: 'updated', names: ROSA, city: 'Leiden', versionStep: 1 };
  const STAFF_TABLE = same({ with: TAKES, without: TAKES });

  it('a User over every surface, their Connected and in-app assistants, a Routine and an Acme key: fillBlankName changes nothing of what the upsert does; a named Contact takes the name given, as staff upserts always did', async () => {
    const key = ok<{ key: { id: string }; secret: string }>(
      await admin().call('keys.create', { name: `Bayside front desk key ${tag()}`, kind: 'scoped', rights: { contacts: ['view', 'create', 'edit'] } }),
      "Acme's Admin making a key with Contacts' rights",
    );
    const callers: (readonly [string, Driver])[] = [
      ...h.as(ADMIN, { subAccount: 'Acme' }).drivers.map((d) => [`Acme's Admin over ${d.surface}`, d] as const),
      ["Acme Admin's Connected assistant over MCP", h.assistant(ADMIN, { subAccount: 'Acme' }).driver('mcp')] as const,
      ...h.inAppAssistant(ADMIN, { subAccount: 'Acme' }).drivers.map((d) => [`Acme Admin's in-app assistant over ${d.surface}`, d] as const),
      ...h.routine(ADMIN, { subAccount: 'Acme' }).drivers.map((d) => [`a Routine for Acme's Admin over ${d.surface}`, d] as const),
      ["Acme's key over REST", h.app({ id: key.key.id, secret: key.secret }, { subAccount: 'Acme' }).driver('rest')] as const,
    ];
    const out: Record<string, unknown> = {};
    for (const [who, d] of callers) out[who] = await withAndWithout(d);
    console.log(`VISITOR-NAMES fillBlankName by caller ${JSON.stringify(out)}`);
    expect(out).toEqual(Object.fromEntries(callers.map(([who]) => [who, STAFF_TABLE])));
  }, 3 * SLOW);

  it('staff sending fillBlankName beside unproven (as an ad lead sync does) or beside updatesMatched (as a form does): the same as without it, the name given taken', async () => {
    const out = { unproven: await withAndWithout(admin(), { unproven: true }), updatesMatched: await withAndWithout(admin(), { updatesMatched: true }) };
    expect(out).toEqual({ unproven: STAFF_TABLE, updatesMatched: STAFF_TABLE });
  }, SLOW);

  it('a visitor calling contacts.upsert itself with fillBlankName, and a Live AI agent given contacts.upsert talking to the Contact, are refused, and the blank Contact keeps no name and its version', async () => {
    const address = email('rosa-direct');
    const blank = ok<{ id: string }>(await admin().call('contacts.create', { email: address }), 'staff adding a Contact with no name');
    const before = await contactOf(blank.id);
    const ask = { email: address, firstName: 'Rosa', lastName: 'Delgado', fillBlankName: true };
    const tries: Record<string, string> = {
      'a visitor with no session': codeOf(await visitor(h).call('contacts.upsert', ask)),
      'a visitor from an address of their own': codeOf(await person().call('contacts.upsert', ask)),
    };
    for (const d of h.liveAgent('Acme', { tools: ['contacts.upsert'], talkingTo: blank.id }).drivers) tries[`a Live AI agent over ${d.surface}`] = codeOf(await d.call('contacts.upsert', ask));
    const after = await contactOf(blank.id);
    console.log(`VISITOR-NAMES direct fillBlankName ${JSON.stringify(tries)}`);
    expect({ tries, names: namesOf(after), version: after.version }).toEqual({
      tries: { 'a visitor with no session': 'unauthenticated', 'a visitor from an address of their own': 'unauthenticated', 'a Live AI agent over internal': 'forbidden' },
      names: { firstName: null, lastName: null },
      version: before.version,
    });
  }, SLOW);

  it("staff calling a listed tool is no visitor's page: a staff booking for a typed person and a staff checkout for a typed buyer give the matched Contact the name typed as a staff upsert does (a named Contact renamed, as before), and the booking keeps the name typed", async () => {
    const { cal } = await roomCalendar(h, { name: 'Front desk booking' });
    const day = freshDay(1);
    let hour = 9;
    const booked = await threeWays(async (address) => {
      const made = ok<{ id: string; contactId: string }>(await admin().call('calendars.bookings.create', { calendarId: cal.id, start: instant(day, `${String(++hour).padStart(2, '0')}:00`, 'Europe/London'), person: { ...ROSA, email: address } }), 'staff booking a typed person');
      const read = ok<{ bookedAs?: unknown }>(await admin().call('calendars.bookings.get', { id: made.id }), 'reading the booking');
      return { contactId: made.contactId, note: { bookedAs: read.bookedAs ?? null } };
    });
    const sold = await threeWays(async (address) => {
      const paid = await attackCheck<{ contactId: string | null; paid: string; typed: unknown }>('visitor-names.ts', 'a checkout paid by a buyer who types their name', { h, expect: acceptanceExpect, given: { email: address, by: 'staff' } });
      return { contactId: paid.contactId, note: { paid: paid.paid } };
    });
    expect({ booking: booked.outcome, bookedAs: booked.notes, checkout: sold.outcome, paid: sold.notes }).toEqual({ booking: TAKEN, bookedAs: same({ bookedAs: ROSA }), checkout: TAKEN, paid: same({ paid: 'ok' }) });
  }, 2 * SLOW);
});
