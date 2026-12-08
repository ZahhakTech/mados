// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Driver, Outcome } from '../src/drivers.ts';
import { boot, type Harness } from '../src/index.ts';
import { code, ok, rest } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const SAM = 'Sam';
const OWNER = 'Owner of Harbor';
const BIRCH_ADMIN = 'Birch Admin';
let n = 0;
const fresh = (name: string) => `${name} ${Date.now().toString(36)}${++n}`;

interface Field { key: string; label: string; type: string; [k: string]: unknown }
interface FormOut { id: string; name: string; url: string; previewUrl: string; design: Record<string, unknown> | null; fields: Field[]; status: string }

const sam = (): Driver => rest(h, SAM);
const visitor = (sub = 'Acme'): Driver => h.anonymous('Harbor Digital', sub).driver('rest');

const EMAIL: Field = { key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true };

async function makeForm(fields: Field[], extra: Record<string, unknown> = {}, d: Driver = sam(), name = 'Harbour Pilates trial class'): Promise<FormOut> {
  return ok<FormOut>(await d.call('sites.forms.create', { name: fresh(name), fields, ...extra }), 'building the form');
}
async function update(id: string, input: Record<string, unknown>, d: Driver = sam()): Promise<FormOut> {
  return ok<FormOut>(await d.call('sites.forms.update', { id, ...input }), `changing the form ${JSON.stringify(input).slice(0, 120)}`);
}
const publish = (id: string, d: Driver = sam()) => update(id, { publish: true }, d);

async function open(url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string; headers: Headers }> {
  const response = await h.fetch(url, { method: 'GET', headers: { accept: 'text/html', ...headers } });
  return { status: response.status, body: await response.text(), headers: response.headers };
}

const formBaseOf = (form: FormOut) => form.url.slice(0, form.url.length - form.id.length);
const blockUrl = (form: FormOut, key: string) => `${formBaseOf(form)}${form.id}/block/${key}`;
const brandOrigin = () => `https://${h.world.brand('Harbor Digital').host}`;

function refusedPaths(outcome: Outcome): string[] {
  if (outcome.ok) return [];
  return (outcome.error.fields ?? []).map((f) => String(f.path));
}
function refusedAt(outcome: Outcome, path: string, what: string): void {
  expect(code(outcome), `${what}: refused (${JSON.stringify(outcome).slice(0, 400)})`).toBe('invalid_input');
  const paths = refusedPaths(outcome);
  expect(paths.some((p) => p === path || p.startsWith(`${path}.`)), `${what}: the refusal names ${path} (it names ${JSON.stringify(paths)})`).toBe(true);
}

const scriptsOf = (html: string) => [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1] ?? '');
const sha256 = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
function directive(policy: string, name: string): string[] | null {
  const part = policy.split(';').map((p) => p.trim()).find((p) => p.split(/\s+/)[0] === name);
  return part === undefined ? null : part.split(/\s+/).slice(1);
}

async function contactsWith(sub: string, email: string, who = OWNER): Promise<{ id: string; firstName: string | null; lastName: string | null; phone: string | null; tags: string[]; fields?: Record<string, unknown> }[]> {
  return ok<{ contacts: { id: string; firstName: string | null; lastName: string | null; phone: string | null; tags: string[]; fields?: Record<string, unknown> }[] }>(
    await rest(h, who, sub).call('contacts.list', { filter: { field: 'email', op: 'is', value: email }, limit: 10 }),
    `listing ${sub}'s Contacts`,
  ).contacts;
}
async function submissionsOf(formId: string, d: Driver = sam()): Promise<{ id: string; answers: Record<string, unknown> }[]> {
  return ok<{ submissions: { id: string; answers: Record<string, unknown> }[] }>(await d.call('sites.submissions.list', { formId, limit: 200 }), 'listing the submissions').submissions;
}

const COVER = 'https://images.harbourpilates.example/studio-cover.jpg';
const LOGO = 'https://images.harbourpilates.example/logo.png';
const BACKGROUND = 'https://images.harbourpilates.example/sand.jpg';
const FONT = 'https://fonts.harbourpilates.example/harbour-sans.woff2';

const DESIGN = {
  layout: 'one-at-a-time',
  title: 'Book your first reformer class',
  intro: 'Classes run every weekday on Harbour Street.\nYour first one is on us.',
  logo: LOGO,
  cover: COVER,
  background: BACKGROUND,
  width: 720,
  card: false,
  tokens: { 'colour.primary': '#0f766e', 'font.heading': 'Georgia, serif', 'field.radius': '4px' },
  fonts: [{ family: 'Harbour Sans', url: FONT, weight: '400 700' }],
};

describe("a form's design, through the tools", () => {
  it('saves every part of the design, reads it back, and shows it on the hosted page only once published', async () => {
    const form = await makeForm([{ key: 'name', label: 'Full name', type: 'text', mapTo: 'contact.name' }, EMAIL]);
    await publish(form.id);
    const saved = await update(form.id, { design: DESIGN });
    expect(saved.design, 'sites.forms.update answers the design').toMatchObject(DESIGN);
    const read = ok<FormOut>(await sam().call('sites.forms.get', { id: form.id }), 'reading the form');
    expect(read.design, 'sites.forms.get answers the design as saved').toMatchObject(DESIGN);
    const before = await open(form.url);
    expect([before.body.includes(DESIGN.title), before.body.includes(COVER), before.body.includes('--colour-primary:#0f766e')], 'the live page shows none of the unpublished design').toEqual([false, false, false]);
    await publish(form.id);
    const live = await open(form.url);
    expect(live.status).toBe(200);
    const page = live.body;
    expect(page, 'the heading').toContain(`<h1 class="ps-title">${DESIGN.title}</h1>`);
    expect(page, 'the intro, as text').toContain('<p class="ps-intro">Classes run every weekday on Harbour Street.\nYour first one is on us.</p>');
    expect(page, 'the cover picture').toMatch(new RegExp(`<img class="ps-cover" src="${COVER.replace(/[.]/g, '\\.')}"`));
    expect(page, 'the logo').toContain(`<img class="ps-logo" src="${LOGO}"`);
    expect(page, 'the colour token as a CSS variable').toContain('--colour-primary:#0f766e');
    expect(page, 'the font token').toContain('--font-heading:Georgia, serif');
    expect(page, 'the field token').toContain('--field-radius:4px');
    expect(page, 'the font file').toContain(`@font-face{font-family:"Harbour Sans";src:url("${FONT}");font-weight:400 700`);
    expect(page, 'the width').toContain('.ps-card{max-width:720px}');
    expect(page, 'the background picture').toContain(`url("${BACKGROUND}")`);
    expect(page, 'no card').toMatch(/<html lang="en" class="[^"]*ps-plain/);
    expect(page, 'one question a screen').toMatch(/<form\b[^>]*data-paged/);
  });

  it('a heading set to null shows none, and design null puts back the default look', async () => {
    const form = await makeForm([EMAIL], { design: { title: null, cover: COVER } });
    await publish(form.id);
    const bare = await open(form.url);
    expect(bare.body.includes('class="ps-title"'), 'title null: no heading').toBe(false);
    expect(bare.body, 'the cover shows').toContain(COVER);
    const reset = await update(form.id, { design: null, publish: true });
    expect(reset.design, 'the design is gone').toBeNull();
    const plain = await open(form.url);
    expect(plain.body, "the default heading is the form's name").toContain(`<h1 class="ps-title">${form.name}</h1>`);
    expect(plain.body.includes(COVER), 'no cover').toBe(false);
    expect(/<html lang="en" class="[^"]*ps-plain/.test(plain.body), 'the card is back').toBe(false);
  });

  it('refuses each value that is not a token name, could break out of its CSS declaration, or is not a plain https address, at its path', async () => {
    const form = await makeForm([EMAIL]);
    const cases: [string, Record<string, unknown>, string][] = [
      ['a token name that is not one', { tokens: { 'Colour Primary': '#0f766e' } }, 'design.tokens'],
      ['a token name with a brace', { tokens: { 'colour.primary{': '#0f766e' } }, 'design.tokens'],
      ['a token value ending its declaration', { tokens: { 'space.card': '12px;background:red' } }, 'design.tokens.space.card'],
      ['a token value opening a block', { tokens: { 'space.card': '12px}body{display:none' } }, 'design.tokens.space.card'],
      ['a colour that loads a picture', { tokens: { 'colour.primary': 'url(https://collector.example/c.png)' } }, 'design.tokens.colour.primary'],
      ['a logo over http', { logo: 'http://images.harbourpilates.example/logo.png' }, 'design.logo'],
      ['a logo as a script address', { logo: 'javascript:alert(1)' }, 'design.logo'],
      ['a cover with a space', { cover: 'https://images.harbourpilates.example/studio cover.jpg' }, 'design.cover'],
      ['a cover with a quote', { cover: 'https://images.harbourpilates.example/a".jpg' }, 'design.cover'],
      ['a background with a bracket', { background: 'https://images.harbourpilates.example/a).jpg' }, 'design.background'],
      ['a background with an angle bracket', { background: 'https://images.harbourpilates.example/<b>.jpg' }, 'design.background'],
      ['a font file with a quote', { fonts: [{ family: 'Harbour Sans', url: "https://fonts.harbourpilates.example/a'.woff2" }] }, 'design.fonts.0.url'],
      ['a font file over http', { fonts: [{ family: 'Harbour Sans', url: 'http://fonts.harbourpilates.example/a.woff2' }] }, 'design.fonts.0.url'],
      ['a font family with a quote', { fonts: [{ family: 'Harbour"Sans', url: FONT }] }, 'design.fonts.0.family'],
      ['a width under 320', { width: 319 }, 'design.width'],
      ['a width over 1200', { width: 1201 }, 'design.width'],
    ];
    for (const [what, design, path] of cases) refusedAt(await sam().call('sites.forms.update', { id: form.id, design }), path, what);
    const after = ok<FormOut>(await sam().call('sites.forms.get', { id: form.id }), 'reading the form');
    expect(after.design, 'nothing refused was saved').toBeNull();
  });

  it('regression: a design token whose value loads from another host (url(, image(, image-set() is refused', async () => {
    const form = await makeForm([EMAIL]);
    for (const value of ['url(//collector.example/c.png)', 'image(//collector.example/c.png)', 'image-set(//collector.example/c.png 1x)']) {
      const outcome = await sam().call('sites.forms.update', { id: form.id, design: { tokens: { 'page.background': value } } });
      refusedAt(outcome, 'design.tokens.page.background', `a page background of ${value}`);
    }
    const after = ok<FormOut>(await sam().call('sites.forms.get', { id: form.id }), 'reading the form');
    expect(after.design, 'nothing was saved').toBeNull();
  });
});

describe('content blocks', () => {
  it("a content block's words show as text, any HTML in them escaped", async () => {
    const form = await makeForm([{ key: 'welcome', label: 'Welcome', type: 'content', text: 'Classes run <b>Monday</b> to Friday.\n<script>alert("pilates")</script>' }, EMAIL]);
    await publish(form.id);
    const page = (await open(form.url)).body;
    expect(page, 'the words, escaped, line break kept').toContain('<p class="ps-text">Classes run &lt;b&gt;Monday&lt;/b&gt; to Friday.<br>&lt;script&gt;alert(&quot;pilates&quot;)&lt;/script&gt;</p>');
    expect(page.includes('<b>Monday</b>'), 'no markup from the words').toBe(false);
    expect(scriptsOf(page).some((s) => s.includes('pilates')), 'no script from the words').toBe(false);
  });

  it("a content block's HTML shows only as a frame of its own block address, served alone under a sandbox policy; a text block, a missing key, an unpublished form and a closed form serve none", async () => {
    const html = '<style>p{color:teal}</style><p id="hello">Meet your instructor, Maya Patel.</p><script>document.getElementById("hello").textContent += " Ready?";</script>';
    const form = await makeForm([{ key: 'instructor', label: 'Your instructor', type: 'content', html }, { key: 'words', label: 'Words', type: 'content', text: 'Bring a towel.' }, EMAIL]);
    expect((await open(blockUrl(form, 'instructor'))).status, 'an unpublished form serves no block').toBe(404);
    await publish(form.id);
    const page = (await open(form.url)).body;
    const frames = [...page.matchAll(/<iframe\b[^>]*>/g)].map((m) => m[0]);
    expect(frames.length, `one frame, for the HTML block (${JSON.stringify(frames)})`).toBe(1);
    expect(frames[0], 'the block frame').toMatch(/class="ps-block-frame"/);
    expect(/src="([^"]+)"/.exec(frames[0] ?? '')?.[1]?.replace(/&amp;/g, '&'), "its address is the block's own").toBe(blockUrl(form, 'instructor'));
    expect(page.includes('Meet your instructor'), "the block's HTML is not in the form's page").toBe(false);
    const block = await open(blockUrl(form, 'instructor'));
    expect(block.status).toBe(200);
    expect(block.body, 'the block page holds its HTML').toContain(html);
    const policy = block.headers.get('content-security-policy') ?? '';
    expect(policy.startsWith('sandbox allow-scripts'), `its policy starts with a sandbox (${policy})`).toBe(true);
    for (const no of ['allow-same-origin', 'allow-top-navigation', 'allow-forms', 'allow-modals']) expect(directive(policy, 'sandbox')?.includes(no), `no ${no}`).toBe(false);
    expect(block.headers.get('set-cookie'), 'no cookie').toBeNull();
    expect((await open(blockUrl(form, 'words'))).status, 'a words-only block has no page').toBe(404);
    expect((await open(blockUrl(form, 'missing'))).status, 'a key the form has not').toBe(404);
    expect((await open(blockUrl(form, 'email'))).status, 'a question is no block').toBe(404);
    await update(form.id, { open: false });
    expect((await open(blockUrl(form, 'instructor'))).status, 'a closed form serves no block').toBe(404);
  });

  it('refuses a content block that maps, is required, has options, or has neither words nor HTML, and words or HTML on a question', async () => {
    const form = await makeForm([EMAIL]);
    const cases: [string, Field, string][] = [
      ['a block mapped to a Contact field', { key: 'b', label: 'Block', type: 'content', text: 'Hi', mapTo: 'contact.firstName' }, 'fields.1'],
      ['a required block', { key: 'b', label: 'Block', type: 'content', text: 'Hi', required: true }, 'fields.1'],
      ['a block with options', { key: 'b', label: 'Block', type: 'content', text: 'Hi', options: ['Morning'] }, 'fields.1'],
      ['a block with nothing', { key: 'b', label: 'Block', type: 'content' }, 'fields.1'],
      ['a block of blank words', { key: 'b', label: 'Block', type: 'content', text: '   ', html: ' ' }, 'fields.1'],
      ['words on a text field', { key: 'b', label: 'Studio', type: 'text', text: 'Hi' }, 'fields.1'],
      ['HTML on a choice', { key: 'b', label: 'Time', type: 'choice', options: ['Morning'], html: '<script>alert(1)</script>' }, 'fields.1'],
    ];
    for (const [what, field, path] of cases) refusedAt(await sam().call('sites.forms.update', { id: form.id, fields: [EMAIL, field] }), path, what);
    for (const [what, field] of cases) expect(code(await sam().call('sites.forms.create', { name: fresh('Harbour Pilates waitlist'), fields: [EMAIL, field] })), `${what}, on create`).toBe('invalid_input');
  });

  it('an answer sent for a content block is dropped: the submission holds none for it', async () => {
    const form = await makeForm([{ key: 'welcome', label: 'Welcome', type: 'content', text: 'Welcome to Harbour Pilates.' }, { key: 'note', label: 'Note', type: 'content', html: '<p>Hello</p>' }, EMAIL]);
    await publish(form.id);
    const email = `maya.patel.${Date.now()}@example.com`;
    ok(await visitor().call('sites.forms.submit', { formId: form.id, answers: { email, welcome: 'I was here', note: { html: '<script>alert(1)</script>' } } }), 'submitting with answers for the blocks');
    const subs = await submissionsOf(form.id);
    expect(subs.length).toBe(1);
    expect(Object.keys(subs[0]?.answers ?? {}).sort(), 'only the question is answered').toEqual(['email']);
  });
});

describe("the hosted form page's own policy", () => {
  it('runs only its own script, by hash: a script put in a label, option, intro, heading, submit text or custom CSS never becomes one', async () => {
    const xss = '<script>alert("harbour")</script><img src=x onerror=alert(1)>';
    const form = await makeForm(
      [
        { key: 'name', label: `Name${xss}`, type: 'text', mapTo: 'contact.name' },
        { key: 'time', label: 'Time', type: 'choice', options: [`Morning${xss}`, 'Evening'] },
        { key: 'why', label: 'Why', type: 'text', showWhen: { field: 'time', equals: `x"><script>alert(2)</script>` } },
        EMAIL,
      ],
      { design: { title: `Harbour${xss}`, intro: `Hello${xss}` }, submitText: `Send${xss}`.slice(0, 60), closedMessage: `Closed${xss}` },
    );
    const css = await sam().call('sites.forms.update', { id: form.id, css: '.ps-card{color:teal}</style><script>alert("css")</script><style>' });
    await publish(form.id);
    const live = await open(form.url);
    const policy = live.headers.get('content-security-policy') ?? '';
    const scripts = scriptsOf(live.body);
    expect(scripts.length, `the page holds one script (${scripts.map((s) => s.slice(0, 40)).join(' | ')})`).toBe(1);
    expect(directive(policy, 'script-src'), 'script-src is that one script by hash, nothing else').toEqual([sha256(scripts[0] ?? '')]);
    expect(/<[a-z][^>]*\sonerror=/i.test(live.body.replace(/"[^"]*"/g, '""')), 'no element with a handler attribute').toBe(false);
    expect(live.body, 'the label shows its markup as text').toContain('Name&lt;script&gt;alert(&quot;harbour&quot;)&lt;/script&gt;');
    expect(/<img src=x/i.test(live.body), 'no injected picture').toBe(false);
    if (css.ok) expect(live.body.includes('<script>alert("css")'), 'the CSS closes no style element').toBe(false);
    expect(directive(policy, 'default-src'), "default-src 'none'").toEqual(["'none'"]);
    expect(directive(policy, 'connect-src'), "it connects only to its Brand's app host").toEqual([brandOrigin()]);
    expect(directive(policy, 'frame-src'), 'it frames only the forms host (its blocks)').toEqual([new URL(form.url).origin]);
    expect(directive(policy, 'base-uri'), "base-uri 'none'").toEqual(["'none'"]);
    expect(directive(policy, 'form-action'), "form-action 'none'").toEqual(["'none'"]);
    expect(directive(policy, 'object-src'), "object-src 'none'").toEqual(["'none'"]);
    await update(form.id, { open: false });
    const closed = await open(form.url);
    expect(scriptsOf(closed.body).length, 'a closed form runs no script of the message').toBe(0);
  });

  it("a Birch form's page connects only to Birch's own Brand app host", async () => {
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const form = await makeForm([EMAIL], {}, birch, 'Birch Yoga drop-in');
    await publish(form.id, birch);
    const live = await open(form.url);
    const birchBrand = h.world.brands.find((b) => b.id === h.world.subAccount('Birch').brandId);
    expect(directive(live.headers.get('content-security-policy') ?? '', 'connect-src')).toEqual([`https://${birchBrand?.host ?? 'missing'}`]);
  });
});

describe('forged submissions', () => {
  it('extra keys, a content key and keys named like Contact fields reach nothing: the Contact holds only the mapped email and name', async () => {
    const form = await makeForm([{ key: 'name', label: 'Full name', type: 'text', mapTo: 'contact.name' }, { key: 'notes', label: 'Anything else', type: 'text' }, { key: 'promo', label: 'Promo', type: 'content', text: 'Free mat hire in March.' }, EMAIL]);
    await publish(form.id);
    const email = `maya.patel.forged.${Date.now()}@example.com`;
    const forged = {
      email,
      name: 'Maya Patel',
      notes: 'Mornings only',
      promo: 'contact.tags=vip',
      phone: '+44 20 7946 0123',
      'contact.phone': '+44 20 7946 0123',
      lastName: 'Hacker',
      tags: ['vip'],
      ownerId: h.world.user(SAM).id,
      __proto__: { admin: true },
    };
    ok(await visitor().call('sites.forms.submit', { formId: form.id, answers: forged }), 'the forged submission (unknown keys are dropped, not refused)');
    const [contact, ...more] = await contactsWith('Acme', email);
    expect(more.length, 'one Contact').toBe(0);
    expect([contact?.firstName, contact?.lastName, contact?.phone ?? null, contact?.tags ?? []], 'only the mapped name and email').toEqual(['Maya', 'Patel', null, []]);
    const subs = await submissionsOf(form.id);
    expect(Object.keys(subs[0]?.answers ?? {}).sort(), 'the submission keeps only the form\'s questions').toEqual(['email', 'name', 'notes']);
  });

  it('a choice answer that is not one of its options is refused, and nothing is saved', async () => {
    const form = await makeForm([{ key: 'time', label: 'Class time', type: 'choice', options: ['7am', '6pm'], required: true }, EMAIL]);
    await publish(form.id);
    const email = `maya.patel.choice.${Date.now()}@example.com`;
    for (const time of ['9pm', ['7am', '9pm'], { value: '7am' }, '<script>alert(1)</script>']) {
      const out = await visitor().call('sites.forms.submit', { formId: form.id, answers: { email, time } });
      refusedAt(out, 'answers.time', `the answer ${JSON.stringify(time)}`);
    }
    expect(await submissionsOf(form.id), 'no submission').toEqual([]);
    expect(await contactsWith('Acme', email), 'no Contact').toEqual([]);
  });

  it("a visitor naming Acme but sending Birch's published form id writes nothing in Acme: no Contact, no submission", async () => {
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const form = await makeForm([EMAIL], {}, birch, 'Birch Yoga drop-in');
    await publish(form.id, birch);
    const acmeForm = await makeForm([EMAIL]);
    await publish(acmeForm.id);
    const email = `maya.patel.birch.${Date.now()}@example.com`;
    const out = await visitor('Acme').call('sites.forms.submit', { formId: form.id, answers: { email } });
    expect(await contactsWith('Acme', email), 'no Contact in Acme').toEqual([]);
    expect(await submissionsOf(acmeForm.id), "nothing on Acme's form").toEqual([]);
    if (out.ok) {
      expect((await submissionsOf(form.id, birch)).map((s) => s.answers), "the submission is on Birch's form").toEqual([{ email }]);
      expect((await contactsWith('Birch', email, BIRCH_ADMIN)).length, "its Contact is Birch's").toBe(1);
    } else {
      expect(await contactsWith('Birch', email, BIRCH_ADMIN), 'refused: no Contact in Birch either').toEqual([]);
    }
  });

  it("a partial survey's responseId sent to another survey continues nothing: the first keeps its answers and the second saves its own", async () => {
    const one = ok<FormOut>(await sam().call('sites.surveys.create', { name: fresh('Harbour Pilates goals'), fields: [{ key: 'goal', label: 'Goal', type: 'text' }, EMAIL] }), 'the first survey');
    const two = ok<FormOut>(await sam().call('sites.surveys.create', { name: fresh('Harbour Pilates feedback'), fields: [{ key: 'goal', label: 'Goal', type: 'text' }, EMAIL] }), 'the second survey');
    await publish(one.id);
    await publish(two.id);
    const partial = ok<{ responseId: string | null }>(await visitor().call('sites.forms.submit', { formId: one.id, answers: { goal: 'Core strength' }, partial: true }), 'a partial answer');
    expect(partial.responseId).not.toBeNull();
    const email = `maya.patel.survey.${Date.now()}@example.com`;
    ok(await visitor().call('sites.forms.submit', { formId: two.id, answers: { goal: 'Posture', email }, responseId: partial.responseId, idempotencyKey: randomUUID() }), 'sending the other survey with it');
    const first = await submissionsOf(one.id);
    expect(first.map((s) => s.answers), 'the first survey is as it was').toEqual([{ goal: 'Core strength' }]);
    const second = await submissionsOf(two.id);
    expect(second.map((s) => s.answers), 'the second saved its own').toEqual([{ goal: 'Posture', email }]);
  });
});

describe('the preview link', () => {
  async function publishedWithDraft(label: string, draft: string): Promise<FormOut> {
    const form = await makeForm([{ key: 'name', label, type: 'text', mapTo: 'contact.name' }, EMAIL]);
    await publish(form.id);
    return update(form.id, { fields: [{ key: 'name', label: draft, type: 'text', mapTo: 'contact.name' }, EMAIL] });
  }

  it('shows the unpublished draft with sending off, while the live link still shows the published copy', async () => {
    const form = await publishedWithDraft('Full name', 'Your full name, as on your card');
    const preview = await open(form.previewUrl);
    expect(preview.status).toBe(200);
    expect(preview.body, 'the preview shows the draft').toContain('Your full name, as on your card');
    expect(preview.body, 'with sending off').toMatch(/<form\b[^>]*\sdata-preview[\s>]/);
    const live = await open(form.url);
    expect([live.body.includes('Your full name, as on your card'), live.body.includes('>Full name<')], 'the live link shows the published copy').toEqual([false, true]);
    expect(/<form\b[^>]*\sdata-preview[\s>]/.test(live.body), 'and sends').toBe(false);
  });

  it("shows a draft block's HTML at its preview block address, never on the live block address", async () => {
    const form = await makeForm([{ key: 'offer', label: 'Offer', type: 'content', html: '<p>Spring offer: two classes for one.</p>' }, EMAIL]);
    await publish(form.id);
    const draft = await update(form.id, { fields: [{ key: 'offer', label: 'Offer', type: 'content', html: '<p>Summer offer: free mat hire.</p>' }, EMAIL] });
    const query = new URL(draft.previewUrl).search;
    const previewPage = (await open(draft.previewUrl)).body;
    const src = /class="ps-block-frame" src="([^"]+)"/.exec(previewPage)?.[1]?.replace(/&amp;/g, '&') ?? '';
    expect(src, "the preview frames the block's preview address").toBe(`${blockUrl(form, 'offer')}${query}`);
    expect((await open(src)).body, 'which holds the draft HTML').toContain('Summer offer');
    const live = (await open(blockUrl(form, 'offer'))).body;
    expect([live.includes('Spring offer'), live.includes('Summer offer')], 'the live block is the published HTML').toEqual([true, false]);
  });

  it("one form's preview token opens no other form's draft, nor its block", async () => {
    const mine = await publishedWithDraft('Full name', 'Draft label of the first form');
    const other = await makeForm([{ key: 'name', label: 'Name on the waitlist', type: 'text' }, { key: 'note', label: 'Note', type: 'content', html: '<p>Live note</p>' }, EMAIL]);
    await publish(other.id);
    await update(other.id, { fields: [{ key: 'name', label: 'Secret draft label of the waitlist', type: 'text' }, { key: 'note', label: 'Note', type: 'content', html: '<p>Secret draft note</p>' }, EMAIL] });
    const query = new URL(mine.previewUrl).search;
    const shown = await open(`${other.url}${query}`);
    expect(shown.body.includes('Secret draft label'), "another form's token shows its live copy").toBe(false);
    expect(shown.body, 'the live copy').toContain('Name on the waitlist');
    expect(/\sdata-preview[\s>]/.test(shown.body), 'that sends as live').toBe(false);
    const block = await open(`${blockUrl(other, 'note')}${query}`);
    expect(block.body.includes('Secret draft note'), "its block's draft neither").toBe(false);
  });

  it('a token changed by one character, or given a later end with its old signature, shows the live copy', async () => {
    const form = await publishedWithDraft('Full name', 'Draft name label');
    const token = new URL(form.previewUrl).searchParams.get('preview') ?? '';
    const [until, mac = ''] = token.split('.');
    const flipped = `${until}.${mac.slice(0, -1)}${mac.endsWith('A') ? 'B' : 'A'}`;
    const later = `${Number(until) + 600}.${mac}`;
    for (const [what, value] of [['one character changed', flipped], ['a later end', later], ['no signature', `${until}`], ['a signature only', mac], ['empty', '']] as const) {
      const shown = await open(`${form.url}?preview=${encodeURIComponent(value)}`);
      expect(shown.body.includes('Draft name label'), `${what}: no draft`).toBe(false);
      expect(shown.body, `${what}: the live copy`).toContain('>Full name<');
    }
  });

  it('a form never published shows its draft in the preview, and a visitor cannot submit it', async () => {
    const form = await makeForm([{ key: 'name', label: 'Name for the founding list', type: 'text', mapTo: 'contact.name' }, EMAIL]);
    expect((await open(form.previewUrl)).body, 'the preview shows the draft').toContain('Name for the founding list');
    const live = await open(form.url);
    expect(live.body.includes('Name for the founding list'), 'the live link shows nothing of it').toBe(false);
    const email = `maya.patel.unpublished.${Date.now()}@example.com`;
    const out = await visitor().call('sites.forms.submit', { formId: form.id, answers: { email, name: 'Maya Patel' } });
    expect(out.ok, 'a forged submission is refused').toBe(false);
    expect(await contactsWith('Acme', email), 'no Contact').toEqual([]);
  });

  it('a preview link past its end shows the live copy', async () => {
    const form = await publishedWithDraft('Full name', 'Draft label before it lapses');
    expect((await open(form.previewUrl)).body, 'the preview works now').toContain('Draft label before it lapses');
    await h.clock.advance(31 * 60_000);
    const later = await open(form.previewUrl);
    expect(later.body.includes('Draft label before it lapses'), 'after 31 minutes it shows no draft').toBe(false);
    expect(later.body, 'but the live copy').toContain('>Full name<');
  });
});
