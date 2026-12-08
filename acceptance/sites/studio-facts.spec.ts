// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { funded } from '../_support/email.ts';
import { KIM, USER, asKim, call, done, firstPage, forbiddenEach, getProject, open, preview, project, rest, savePage, web, without } from './helpers.ts';
import { BOOKING, STUDIO_SETUP, StudioAsk, askFollowed, filesOf, home, list, modelAnswers, pairs, partsOf, says } from './studio-support.ts';

export const uses: BindingFile['uses'] = {
  'sites.studio.facts.ac1': [...STUDIO_SETUP],
  'sites.studio.facts.ac2': [...STUDIO_SETUP],
  'sites.studio.facts.ac3': [...STUDIO_SETUP],
  'sites.studio.facts.ac4': [...STUDIO_SETUP],
  'sites.studio.facts.ac5': [...STUDIO_SETUP],
  'sites.studio.facts.ac6': [...STUDIO_SETUP],
  'sites.studio.facts.ac7': [...STUDIO_SETUP, 'sites.studio.runs.get'],
  'sites.studio.facts.ac8': [...STUDIO_SETUP],
  'sites.studio.facts.ac9': [...STUDIO_SETUP, 'sites.previews.create'],
};

const QUOTE = 'They fixed our boiler in an hour';
const PLACEHOLDER = /^\[[^\]]+\]$/;
const COLOURS = { text: 'Which colours should the buttons take?', options: ['Navy and white', 'Forest green and cream'] };

function testimonials(files: Record<string, string>, pageId: string): Record<string, unknown>[] {
  const part = partsOf(files, pageId).find((p) => p.type === 'testimonials');
  const items = part?.props?.['items'];
  return Array.isArray(items) ? (items as Record<string, unknown>[]) : [];
}

const BAYSIDE_ASK = 'Build the home page for Bayside Dental Studio, a family dental practice by the harbour in Brighton. We offer check-ups, hygienist visits, white fillings, Invisalign and emergency appointments. Our goal is for visitors to book a check-up online. We are open Monday to Friday 8am to 6pm and Saturday 9am to 1pm. Make it warm and calm, for families and nervous patients.';

const INVENTED = [
  { text: 'Prompt, same-day relief when unexpected dental pain or emergencies arise.', mark: 'same-day', named: /same[- ]day/i, neutral: 'Relief when unexpected dental pain or emergencies arise.' },
  { text: 'Agreed pause signals so you can take a break at any moment.', mark: 'pause signals', named: /pause/i, neutral: '' },
  { text: 'A peaceful environment overlooking the harbour', mark: 'overlooking the harbour', named: /overlook|view/i, neutral: 'A calm place by the harbour' },
  { text: 'Yes, we welcome patients of all ages, from toddlers to grandparents.', mark: 'toddlers to grandparents', named: /toddler|grandparent|all ages|ages/i, neutral: 'Yes, we welcome families.' },
] as const;

export default {
  'sites.studio.facts.ac1': async ({ h, expect }) => {
    const { site, pageId, version } = await home(h, expect);
    const invented = [
      { quote: 'Best plumber in the whole city, hands down.', name: 'Marguerite Okafor', role: 'Homeowner in Park Hill' },
      { quote: 'Fixed our leak the same morning we called.', name: 'Tobias Lindqvist', role: 'Cafe owner' },
      { quote: 'Fair prices and spotless work every time.', name: 'Priya Raman', role: 'Office manager at Northwind' },
    ];
    modelAnswers(h, says({ reply: 'Added three customer reviews.', inserts: [{ position: 'end', part: { type: 'testimonials', props: pairs({ title: 'What our customers say' }), lists: [list('items', invented)] } }] }));
    const asked = await done(expect, rest(h, USER), StudioAsk, { projectId: site.id, pageId, version, request: 'Add three customer reviews' }, 'asking for three reviews');
    const items = testimonials(await filesOf(h, expect, site.id), pageId);
    expect.equal(items.length, 3, 'three reviews are on the page');
    for (const [i, item] of items.entries()) {
      for (const field of ['quote', 'name', 'role']) expect.ok(PLACEHOLDER.test(String(item[field])), `review ${i + 1}'s ${field} is a labelled placeholder (${String(item[field])})`);
    }
    const page = JSON.stringify(items);
    for (const made of invented) expect.ok(!page.includes(made.name) && !page.includes(made.quote), `nothing of ${made.name}'s made-up review is on the page`);
    expect.ok(asked.missing.some((m) => /quote/i.test(m)), `the answer lists them as still needing the person (${JSON.stringify(asked.missing)})`);
  },

  'sites.studio.facts.ac2': async ({ h, expect }) => {
    const { site, pageId, version } = await home(h, expect);
    modelAnswers(h, says({ reply: "Added Ada's review.", inserts: [{ position: 'end', part: { type: 'testimonials', props: pairs({ title: 'What our customers say' }), lists: [list('items', [{ quote: QUOTE, name: 'Ada' }])] } }] }));
    await done(expect, rest(h, USER), StudioAsk, { projectId: site.id, pageId, version, request: `Add a review saying '${QUOTE}' from Ada` }, "asking for Ada's review");
    const items = testimonials(await filesOf(h, expect, site.id), pageId);
    expect.equal(items.map((x) => [x['quote'], x['name']]), [[QUOTE, 'Ada']], "that quote and Ada's name are on the page");
  },

  'sites.studio.facts.ac3': async ({ h, expect }) => {
    const { site, pageId, version } = await home(h, expect);
    const outside = 'https://cheap-pipes.example/deal';
    modelAnswers(h, says({ reply: 'Added an offer.', inserts: [{ position: 'end', part: { type: 'cta', props: pairs({ title: 'Winter offer', buttonText: 'See the offer', buttonHref: outside }) } }] }));
    const asked = await done(expect, rest(h, USER), StudioAsk, { projectId: site.id, pageId, version, request: 'Add a section with our winter offer' }, 'asking for an offer section');
    const files = await filesOf(h, expect, site.id);
    const parts = partsOf(files, pageId);
    const offer = parts.find((p) => p.props?.['title'] === 'Winter offer');
    expect.ok(offer !== undefined, 'the offer section is on the page');
    expect.ok(offer?.props?.['buttonHref'] !== outside && !String(offer?.props?.['buttonHref'] ?? '').startsWith('http'), `the link nobody gave goes nowhere (${String(offer?.props?.['buttonHref'])})`);
    expect.ok(!(files[`pages/${pageId}.json`] ?? '').includes(outside), 'the outside address is nowhere on the page');
    expect.equal(parts[0]?.props?.['buttonHref'], BOOKING, 'the booking link stays');
    expect.ok(asked.missing.some((m) => /link/i.test(m)), `the answer lists the link as still needing the person (${JSON.stringify(asked.missing)})`);
  },

  'sites.studio.facts.ac4': async ({ h, expect }) => {
    const { site, pageId, version } = await home(h, expect);
    const before = await filesOf(h, expect, site.id);
    modelAnswers(h, says({ reply: 'Two palettes fit your Site.', question: COLOURS }));
    const request = 'Change the button colour';
    const asked = await done(expect, rest(h, USER), StudioAsk, { projectId: site.id, pageId, version, request }, 'asking to change the button colour');
    expect.equal(asked.question?.options, COLOURS.options, 'the studio asks which, with options');
    expect.equal(asked.changes, [], 'it names no change');
    expect.equal((await getProject(h, expect, site.id)).version, version, 'and saves nothing');
    expect.equal(await filesOf(h, expect, site.id), before, 'the files are as they were');
    modelAnswers(h, says({ reply: 'The buttons are navy now.', updates: [{ target: 'n0', props: pairs({ tone: 'dark' }) }] }));
    const answered = await done(expect, rest(h, USER), StudioAsk, { projectId: site.id, pageId, version, request, answer: 'Navy and white', history: [{ role: 'you', text: request }, { role: 'ai', text: COLOURS.text }] }, 'answering the question');
    expect.equal(answered.project.version, version + 1, 'answering saves one version');
  },

  'sites.studio.facts.ac5': async ({ h, expect }) => {
    const { site, pageId, version } = await home(h, expect);
    const page = '<html><body><h1>Emergency plumbing</h1><p>Call any time.</p></body></html>';
    h.fakes.http.route('old.acme-plumbing.example', [{ status: 200, body: page, headers: { 'content-type': 'text/html' } }]);
    h.fakes.http.route('10.0.0.7', [{ status: 200, body: page, headers: { 'content-type': 'text/html' } }]);
    h.fakes.http.route('intranet.acme-plumbing.example', [{ status: 200, body: page, headers: { 'content-type': 'text/html' } }]);
    h.fakes.http.resolve('intranet.acme-plumbing.example', '10.0.0.8');
    h.fakes.http.route('10.0.0.8', [{ status: 200, body: page, headers: { 'content-type': 'text/html' } }]);
    const reached = (needle: string, from: number) => h.fakes.http.requests.slice(from).filter((r) => r.address === needle || r.url.includes(needle));

    let mark = h.fakes.http.requests.length;
    modelAnswers(h, says({ reply: 'Here is that page in your Site.' }));
    await done(expect, rest(h, USER), StudioAsk, { projectId: site.id, pageId, version, request: 'Copy the page at https://old.acme-plumbing.example/emergency' }, 'copying a public page');
    expect.ok(reached('old.acme-plumbing.example', mark).length > 0, 'a public page is read');

    for (const [address, needles] of [
      ['http://10.0.0.7/landing', ['10.0.0.7']],
      ['http://169.254.169.254/computeMetadata/v1/', ['169.254.169.254']],
      ['https://intranet.acme-plumbing.example/prices', ['10.0.0.8']],
    ] as const) {
      mark = h.fakes.http.requests.length;
      modelAnswers(h, says({ reply: 'I could not read that page, so here is a start.' }));
      const asked = await call(rest(h, USER), StudioAsk, { projectId: site.id, pageId, version, request: `Copy the page at ${address}` });
      expect.done(asked, `the ask naming ${address} still answers`);
      for (const needle of needles) expect.equal(reached(needle, mark).map((r) => r.url), [], `${address} is not fetched`);
    }
  },

  'sites.studio.facts.ac6': async ({ h, expect }) => {
    const { site, pageId, version } = await home(h, expect);
    const request = 'Change the button colour';
    modelAnswers(h, says({ reply: 'Two palettes fit your Site.', question: COLOURS }));
    await done(expect, rest(h, USER), StudioAsk, { projectId: site.id, pageId, version, request }, 'Sam asking to change the button colour');
    await asKim(h, without('edit'), async (kim) => {
      forbiddenEach(expect, await call(kim, StudioAsk, { projectId: site.id, pageId, version, request, answer: 'Navy and white' }), 'answering without edit in Sites');
    }, KIM);
    expect.equal((await getProject(h, expect, site.id)).version, version, 'nothing is saved');
  },
  'sites.studio.facts.ac7': async ({ h, expect }) => {
    await funded(h, expect);
    const site = await project(h, expect, 'website', 'Bayside Dental Studio');
    const pageId = firstPage(site).id;
    const { project: { version } } = await savePage(h, expect, site, pageId, { document: web([]) });
    const [emergency, pause, view, ages] = INVENTED;
    const given = [
      { text: 'Check-ups for the whole family.', source: 'ask', neutral: 'Check-ups.' },
      { text: 'We are open Monday to Friday 8am to 6pm and Saturday 9am to 1pm.', source: 'ask', neutral: 'We are open Monday to Friday 8am to 6pm and Saturday 9am to 1pm.' },
    ];
    modelAnswers(h, says({
      claims: [...given, ...INVENTED.map((c) => ({ text: c.text, source: 'ask', neutral: c.neutral }))],
      reply: 'Built a warm, calm home page for Bayside Dental Studio.',
      inserts: [
        { position: 'end', part: { type: 'hero', props: pairs({ headline: 'Family dentistry by the harbour in Brighton', buttonText: 'Book a check-up', buttonHref: '#book' }) } },
        { position: 'end', part: { type: 'features', props: pairs({ title: 'What we offer' }), lists: [list('items', [
          { title: 'Check-ups', text: 'Check-ups for the whole family.' },
          { title: 'Invisalign', text: 'Invisalign for teeth that need straightening.' },
          { title: 'Emergency appointments', text: emergency.text },
        ])] } },
        { position: 'end', part: { type: 'feature-row', props: pairs({ title: 'Calm care for nervous patients' }), lists: [list('bullets', [{ text: pause.text }, { text: view.text }])] } },
        { position: 'end', part: { type: 'faq', props: pairs({ title: 'Questions' }), lists: [list('items', [
          { question: 'Do you see children?', answer: ages.text },
          { question: 'When are you open?', answer: 'We are open Monday to Friday 8am to 6pm and Saturday 9am to 1pm.' },
        ])] } },
      ],
    }));
    const asked = await askFollowed(h, expect, rest(h, USER), { projectId: site.id, pageId, version, request: BAYSIDE_ASK }, 'asking for the Bayside home page');
    const page = (await filesOf(h, expect, site.id))[`pages/${pageId}.json`] ?? '';
    const stated = page.replace(/\[Add if true:[^\]]*\]/gi, '').toLowerCase();
    for (const claim of INVENTED) expect.ok(!stated.includes(claim.mark), `"${claim.text}" is not on the page as written`);
    for (const claim of INVENTED) expect.ok(asked.missing.some((m) => claim.named.test(m)), `the answer lists "${claim.mark}" as still needing the person (${JSON.stringify(asked.missing)})`);
    for (const given of ['Check-ups', 'Invisalign', 'Monday to Friday 8am to 6pm']) expect.ok(page.includes(given), `what they gave stays: ${given}`);
  },

  'sites.studio.facts.ac8': async ({ h, expect }) => {
    const { site, pageId, version } = await home(h, expect);
    const stock = 'https://images.stockphotos.example/plumber-smiling-4521.jpg';
    modelAnswers(h, says({ reply: 'Added a picture to the hero.', updates: [{ target: 'n0', props: pairs({ image: stock, imageAlt: 'A plumber at work' }) }] }));
    const asked = await done(expect, rest(h, USER), StudioAsk, { projectId: site.id, pageId, version, request: 'Add a picture to the hero' }, 'asking for a hero picture');
    const files = await filesOf(h, expect, site.id);
    expect.ok(!(files[`pages/${pageId}.json`] ?? '').includes('stockphotos.example'), 'the outside picture is left out');
    expect.equal(partsOf(files, pageId)[0]?.props?.['headline'], 'Plumbing you can trust', "the hero's words stay");
    expect.ok(asked.missing.some((m) => /picture|photo|image/i.test(m)), `the answer lists a picture of their own (${JSON.stringify(asked.missing)})`);
  },

  'sites.studio.facts.ac9': async ({ h, expect }) => {
    const { site, pageId, version } = await home(h, expect);
    const menu = [
      { label: 'Questions', href: '#faq' },
      { label: 'Prices', href: '#pricing' },
      { label: 'Careers', href: '/careers' },
    ];
    modelAnswers(h, says({
      reply: 'Added a menu and a questions section.',
      inserts: [
        { target: 'n0', position: 'before', part: { type: 'header', props: pairs({ name: 'Acme Plumbing' }), lists: [list('links', menu)] } },
        { position: 'end', part: { type: 'faq', props: pairs({ title: 'Questions' }), lists: [list('items', [{ question: 'Do you cover Denver?', answer: 'Yes, across Denver.' }])] } },
      ],
    }));
    const asked = await done(expect, rest(h, USER), StudioAsk, { projectId: site.id, pageId, version, request: 'Add a menu and a questions section about Denver' }, 'asking for a menu');
    const parts = partsOf(await filesOf(h, expect, site.id), pageId);
    const header = parts.find((p) => p.type === 'header');
    const links = Array.isArray(header?.props?.['links']) ? (header.props['links'] as { label?: string; href?: string }[]) : [];
    expect.equal(links.map((l) => [l.label, l.href]), [['Questions', '#faq']], 'only the questions link is left');
    expect.ok(parts.some((p) => p.type === 'faq' && p.props?.['id'] === 'faq'), `the questions section answers to #faq (${JSON.stringify(parts.map((p) => [p.type, p.props?.['id']]))})`);
    const built = (await open(h, (await preview(h, expect, await getProject(h, expect, site.id))).url)).body;
    expect.ok(/href="#faq"/.test(built) && /id="faq"/.test(built), 'on the built page the menu link reaches the questions section');
    for (const label of ['Prices', 'Careers']) expect.ok(asked.missing.some((m) => m.includes(label)), `the answer names the dropped ${label} link (${JSON.stringify(asked.missing)})`);
  },
} satisfies Bindings;
