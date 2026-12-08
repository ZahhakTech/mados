// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { SiteNode } from './format.ts';
import { ICONS, TONES } from './render/sections.ts';

export const PAGE_KINDS = ['opt-in', 'sales', 'webinar', 'booking', 'thank-you', 'home', 'services', 'about', 'contact', 'landing'] as const;
export type PageKind = (typeof PAGE_KINDS)[number];
const isKind = (value: unknown): value is PageKind => typeof value === 'string' && (PAGE_KINDS as readonly string[]).includes(value);

const BODY_BLOCKS = ['hero', 'features', 'feature-row', 'testimonials', 'stats', 'logos', 'steps', 'faq', 'pricing', 'guarantee', 'cta'] as const;

export function outlineFor(type: string, count: number): string {
  if (type === 'funnel') {
    return [
      'A funnel is steps a visitor goes through in order. Choose the steps from the description.',
      count >= 3
        ? 'A funnel that books a call, a visit or a consultation keeps the booking on a step of its own: an opt-in step that takes their name and email first, then the booking step, then a thank-you step.'
        : 'A funnel that books a call, a visit or a consultation with 2 steps: the booking step, then a thank-you step.',
      'Any other funnel: an opt-in (a free download, an app install or a newsletter) or a webinar sign-up or a sales page first, then a thank-you step that confirms and gives one next step.',
      `With ${count} steps, add only what the description asks for (an order or upsell step is a sales page).`,
    ].join(' ');
  }
  return `A ${type}'s pages: a home page first, then the services or products, about and contact pages, then any other the description asks for, ${count} in all.`;
}

const ORDER: Readonly<Record<PageKind, string>> = {
  'opt-in':
    'hero (an outcome headline, what they get, the form to sign up in the hero itself), features or a feature-row on what is inside (3 to 5 points), proof only if the description gives any, who it is from only if the description says, then a cta repeating the offer. 80 to 250 words. One goal: no other links.',
  sales:
    'hero (the promise and one button), the problem, the new way (feature-row), the offer and its benefits (features), steps (how it works), proof only if given, pricing (from the description only), guarantee (only if the description offers one), who it is for, faq, then a closing cta. 600 to 2,000 words.',
  webinar:
    'hero (the title, the date and time with the time zone if given, the sign-up form in the hero), features on what they will learn (3 to 5), the host (feature-row) only if the description names them, proof only if given, who it is for, then a cta. 200 to 500 words.',
  booking:
    'hero (who it is for, what the visit is, how long and the cost if given; the booking calendar in the hero itself), what to expect (steps), features or reasons to choose them, proof only if given, faq, then a cta to book. 100 to 300 words.',
  'thank-you':
    'hero (centered: a confirmation of what they just did and what happens next), steps (2 or 3 next steps, the first the one thing to do now), then a cta with one next action. Short.',
  home:
    'hero (what the business does, for whom, where, one button), features (the main services as cards with icons), feature-row (why choose them), steps (how it works), proof only if given, faq, then a cta. 300 to 700 words.',
  services: 'hero (centered), features (each service with what it includes), feature-row (one service in depth), steps, faq, then a cta. 250 to 600 words.',
  about: 'hero (centered: the story in one line), feature-row (the story and who is behind it), features (values or what makes them different), stats only from given facts, then a cta. 200 to 500 words.',
  contact: 'hero (centered: how to reach them), features (the phone, email, address and hours the description gives, as cards; leave it out when it gives none), faq (practical questions), then a cta. 80 to 250 words.',
  landing: 'hero (the promise and one button), features, feature-row, steps, proof only if given, faq, then a closing cta. 250 to 600 words.',
};

export interface PageGoal {
  href: string;
  label: string;
  holds: SiteNode | null;
  place: 'hero' | 'cta';
}

const text = { type: 'string' } as const;
const list = (items: Record<string, unknown>, least = 0, most = 12) => ({ type: 'array', items, ...(least ? { minItems: least } : {}), maxItems: most }) as const;
const shape = (properties: Record<string, unknown>, required: readonly string[]) => ({ type: 'object', properties, required: [...required], additionalProperties: false });
const tone = { type: 'string', enum: [...TONES] };

function blockShapes(): Record<string, unknown>[] {
  const block = (name: string) => ({ type: 'string', enum: [name] });
  const picture = { imagePrompt: text, imageAlt: text };
  return [
    shape({ block: block('hero'), eyebrow: text, headline: text, subheadline: text, buttonText: text, note: text, layout: { type: 'string', enum: ['split', 'centered', 'cover'] }, tone, ...picture }, ['block', 'headline', 'subheadline', 'buttonText', 'layout', 'imagePrompt', 'imageAlt']),
    shape({ block: block('features'), eyebrow: text, title: text, intro: text, columns: { type: 'string', enum: ['2', '3', '4'] }, tone, items: list(shape({ icon: { type: 'string', enum: Object.keys(ICONS) }, title: text, text }, ['icon', 'title', 'text']), 3, 6) }, ['block', 'title', 'items']),
    shape({ block: block('feature-row'), eyebrow: text, title: text, text, bullets: list(text, 3, 5), side: { type: 'string', enum: ['right', 'left'] }, buttonText: text, tone, ...picture }, ['block', 'title', 'text', 'bullets', 'imagePrompt', 'imageAlt']),
    shape({ block: block('steps'), eyebrow: text, title: text, intro: text, buttonText: text, tone, items: list(shape({ title: text, text }, ['title', 'text']), 2, 5) }, ['block', 'title', 'items']),
    shape({ block: block('faq'), eyebrow: text, title: text, intro: text, tone, items: list(shape({ question: text, answer: text }, ['question', 'answer']), 3, 8) }, ['block', 'title', 'items']),
    shape({ block: block('testimonials'), eyebrow: text, title: text, intro: text, tone, items: list(shape({ quote: text, name: text, role: text }, ['quote', 'name']), 1, 6) }, ['block', 'title', 'items']),
    shape({ block: block('stats'), eyebrow: text, title: text, intro: text, tone, items: list(shape({ value: text, label: text }, ['value', 'label']), 2, 4) }, ['block', 'items']),
    shape({ block: block('logos'), title: text, tone, items: list(shape({ name: text }, ['name']), 3, 8) }, ['block', 'items']),
    shape({ block: block('pricing'), eyebrow: text, title: text, intro: text, tone, plans: list(shape({ name: text, price: text, period: text, description: text, features: text, badge: text, buttonText: text }, ['name', 'price', 'features']), 1, 4) }, ['block', 'title', 'plans']),
    shape({ block: block('guarantee'), title: text, text, badge: text, tone }, ['block', 'title', 'text']),
    shape({ block: block('cta'), title: text, text, buttonText: text, note: text, tone }, ['block', 'title', 'text', 'buttonText']),
  ];
}

export function sectionsSchema(): Record<string, unknown> {
  return shape({ title: text, description: text, sections: list({ anyOf: blockShapes() }, 3, 14) }, ['title', 'description', 'sections']);
}

export function gapsOf(page: Drafted): string[] {
  const gaps: string[] = [];
  page.sections.forEach((section, i) => {
    const at = `section ${i + 1} (${section.block})`;
    const has = (name: string) => cut(section[name], 2_000) !== '';
    if (section.block === 'hero') {
      if (!has('headline')) gaps.push(`${at} has no headline`);
      if (!has('subheadline')) gaps.push(`${at} has no subheadline`);
      return;
    }
    if (!['stats', 'logos'].includes(section.block) && !has('title') && !has('headline')) gaps.push(`${at} has no title`);
    if (['guarantee', 'cta', 'feature-row'].includes(section.block) && !has('text')) gaps.push(`${at} has no text`);
    const items = Array.isArray(section['items']) ? (section['items'] as unknown[]) : [];
    const words: Record<string, string> = { features: 'text', steps: 'text', faq: 'answer', testimonials: 'quote' };
    const needed = words[section.block];
    if (needed !== undefined && items.some((item) => item === null || typeof item !== 'object' || cut((item as Record<string, unknown>)[needed], 2_000) === '')) gaps.push(`${at} has items with no ${needed}`);
  });
  return gaps;
}

export interface Sends {
  confirm: readonly string[];
  remind: readonly string[];
}

export const SENDS_NOTHING: Sends = { confirm: [], remind: [] };

const PROMISE =
  /\b(?:e-?mails?|inbox|download link|text message|confirmation|reminder)\b[^.!?]*\b(?:sent|on (?:its|the) way|arriv\w*|coming|dispatched|deliver\w*|land\w*)\b|\b(?:on (?:its|the) way|sent|heading|going) to your (?:e-?mail|inbox|phone)\b|\b(?:check|look in|open) (?:your|the) (?:e-?mail|inbox|messages|phone)\b|\b(?:we(?:'ve| have| will|'ll)?|you(?:'ll| will)) (?:just |also |now |soon |then )?(?:sent|send|get|receive) (?:you )?(?:an? |your |the )?(?:e-?mail|confirmation|download|link|text|reminder|call|whatsapp)\b|\bwe(?:'ll| will)? (?:also |then |soon )?(?:text|e-?mail|message|whatsapp|remind) you\b|\bwe(?:'ll| will)? (?:also |then )?(?:call|ring|phone) you\b[^.!?]*\b(?:remind\w*|confirm\w*|before)\b/i;
const SENTENCE = /(?<=[.!?])\s+/;

const CHANNEL_WORDS: readonly [string, RegExp][] = [
  ['email', /\be-?mail(?:s|ed)?\b|\binbox\b|\bdownload link\b/i],
  ['sms', /\btext(?:s|ed)?\b|\bsms\b|\b(?:check|look at) (?:your|the) (?:phone|messages)\b/i],
  ['call', /\b(?:call|ring|phone) you\b|\b(?:a|the) (?:phone )?call\b/i],
  ['whatsapp', /\bwhatsapp\b/i],
];

function covered(sentence: string, sends: Sends): boolean {
  const kind = /remind|the day before|(?:hours?|minutes?|days?) before|beforehand/i.test(sentence) ? sends.remind : /confirm/i.test(sentence) ? sends.confirm : [];
  const named = CHANNEL_WORDS.filter(([, words]) => words.test(sentence)).map(([channel]) => channel);
  return kind.length > 0 && named.every((channel) => kind.includes(channel));
}

function promised(value: unknown, sends: Sends): string[] {
  if (typeof value !== 'string') return [];
  return value.split(SENTENCE).filter((t) => PROMISE.test(t) && !covered(t, sends));
}

export function promisesIn(page: Drafted, sends: Sends): string[] {
  return page.sections.flatMap((section) =>
    Object.values(section).flatMap((value) => (Array.isArray(value) ? value.flatMap((item) => (item !== null && typeof item === 'object' ? Object.values(item as Record<string, unknown>).flatMap((v) => promised(v, sends)) : [])) : promised(value, sends))),
  );
}

export function withoutPromises(page: Drafted, sends: Sends): Drafted {
  const clean = (value: unknown): unknown => (typeof value === 'string' ? value.split(SENTENCE).filter((t) => !promised(t, sends).length).join(' ') : value);
  const sections = page.sections.flatMap((section): DraftedSection[] => {
    const out: DraftedSection = { ...section };
    for (const [name, value] of Object.entries(section)) {
      if (name === 'block') continue;
      if (!Array.isArray(value)) {
        out[name] = clean(value);
        continue;
      }
      out[name] = value.flatMap((item) => {
        if (item === null || typeof item !== 'object') return [clean(item)].filter((v) => v !== '');
        const kept = Object.fromEntries(Object.entries(item as Record<string, unknown>).map(([k, v]) => [k, clean(v)]));
        return Object.entries(item as Record<string, unknown>).some(([k, v]) => typeof v === 'string' && v.trim() !== '' && kept[k] === '') ? [] : [kept];
      });
    }
    if (section.block === 'hero') return [{ ...out, headline: cut(out['headline'], 300) || 'Thank you' }];
    return cut(section['title'], 300) !== '' && cut(out['title'], 300) === '' ? [] : [out];
  });
  return { ...page, sections };
}

export const placeholdersIn = (page: Drafted): number => (JSON.stringify(page.sections).match(/\[[^\][]{2,60}\]/g) ?? []).length;

export function calendarByWords<T extends { name: string }>(calendars: readonly T[], words: string): T | null {
  const wordsOf = (text: string) => new Set(text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []);
  const said = wordsOf(words);
  const scored = calendars.map((c) => ({ c, n: [...wordsOf(c.name)].filter((w) => said.has(w)).length }));
  const best = scored.reduce((most, s) => Math.max(most, s.n), 0);
  const top = scored.filter((s) => s.n === best);
  return best > 0 && top.length === 1 ? (top[0]?.c ?? null) : null;
}

const RULES = [
  'Write for this business only, in plain, specific, confident words a visitor scans: short sentences, subheads that tell the story on their own, no filler or hype.',
  'One goal per page: every button asks for the same action. Button words are a verb and the result ("Get the free guide", "Book my check-up"), never "Submit" or "Click here".',
  "Never invent facts: no testimonials, reviews, ratings, figures, client logos, awards, prices or guarantees unless the description gives them. Leave out testimonials, stats, logos and pricing sections when the description gives none. Never invent a brand name: use the business's own, or describe it plainly.",
  'Never promise what nothing on the site does: no email, download, reminder, call or confirmation "on its way" or "sent" unless the description says one is sent. A thank-you page says what was received and the next step the visitor takes.',
  'Never guess a fact. A detail a sentence needs that the description does not give (a phone number, an email address, an address, opening hours, a date and time) is written as a placeholder in square brackets for the owner to fill, such as [Your phone number] or [Date and time]. A section about a person or a team the description does not name (a host, who it is from, the team) is left out.',
  'The hero says what it is, for whom, and the next step, within the first screen. Its headline is an outcome in 4 to 10 words.',
  'Alternate section backgrounds: the hero light, then mostly light with one tint section between, and the closing cta on brand.',
  'Use features for 3, 4 or 6 parallel points (each with an icon); feature-row for one idea with a picture; steps for 3 steps; faq for 4 to 6 real objections.',
  'Every section is complete: a title that tells its point on its own (the hero a headline and a subheadline), and every item its words (each step and feature a sentence, each question its answer). Never a section with only a label.',
  'imagePrompt: for a hero (layout split or cover) and at most one feature-row, describe one photograph for the section in 1 to 2 sentences (the scene, the people if any, natural light, no text or logos in it); leave it empty elsewhere. imageAlt says what the picture shows, honestly.',
];

export function pageBrief(input: { type: string; kind: PageKind; title: string; path: string; prompt: string; business: string; goal: PageGoal; pages: { title: string; path: string; kind: PageKind }[]; minutes?: number | null }): string {
  return [
    `Write the ${input.kind} page "${input.title}" (${input.path}) of a ${input.type} for ${input.business}, as page sections in order. Answer with JSON alone, no code fences, in the shape asked.`,
    `Its sections, in this order: ${ORDER[input.kind]}`,
    input.goal.holds === null ? '' : `The ${input.goal.place === 'hero' ? 'hero' : 'closing cta'} holds the ${input.goal.holds.type === 'calendar' ? 'booking calendar' : 'form (name, email, phone)'} itself, so write it no button.`,
    input.goal.href === '' ? 'This page has no button and is the last step: leave every buttonText empty and write no cta section.' : `Every button leads to one action: ${input.goal.label}.`,
    `The ${input.type}'s pages: ${input.pages.map((p) => `${p.title} (${p.path}, ${p.kind})`).join('; ')}.`,
    input.minutes == null ? '' : lengthRule(input.minutes),
    ...RULES,
    '',
    'The description:',
    input.prompt,
  ]
    .filter((line) => line !== '')
    .join('\n');
}

const lengthRule = (minutes: number) => `The booking calendar books ${minutes}-minute visits: wherever the pages say how long a visit is, it is ${minutes} minutes, whatever the description says.`;

export function minutesSaid(prompt: string): number | null {
  const said = VISIT_LENGTH.exec(prompt);
  return said ? Number(said[1]) : null;
}

const VISIT_LENGTH = /\b(\d{1,3})[-\s](?:minute|min)\b/i;

export function withLength(drafted: Drafted, said: number, minutes: number): Drafted {
  if (said === minutes) return drafted;
  const pattern = new RegExp(`\\b${said}(?=[-\\s](?:minute|min)\\b)`, 'gi');
  const fix = (value: unknown): unknown =>
    typeof value === 'string' ? value.replace(pattern, String(minutes)) : Array.isArray(value) ? value.map(fix) : value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fix(v)])) : value;
  return fix(drafted) as Drafted;
}

export function reviewBrief(input: { kind: PageKind; prompt: string; draft: unknown; gaps: readonly string[]; minutes?: number | null }): string {
  return [
    `Here is a drafted ${input.kind} page as JSON. Review it as the best conversion copywriter and designer would, and answer the improved page as JSON alone, in the same shape.`,
    ...(input.gaps.length ? [`It is missing words: ${input.gaps.join('; ')}. Fill every one.`] : []),
    ...(input.minutes == null ? [] : [lengthRule(input.minutes)]),
    `Check: the section order (${ORDER[input.kind]}); the hero passes the five-second test; one goal; every button is a verb and the result; nothing is invented that the description does not say (remove such sections); words are specific to this business and short enough to scan; no section is thin or repeats another; backgrounds alternate; image prompts are photographs that fit.`,
    ...RULES,
    '',
    'The description:',
    input.prompt,
    '',
    'The draft:',
    JSON.stringify(input.draft),
  ].join('\n');
}

export function outlineSchema(count: number, calendars: readonly string[] = []): Record<string, unknown> {
  const page = { type: 'object', properties: { path: text, title: text, kind: { type: 'string', enum: [...PAGE_KINDS] } }, required: ['path', 'title', 'kind'], additionalProperties: false };
  const pick = calendars.length > 1 ? { calendar: { type: 'string', enum: [...new Set(calendars)] } } : {};
  return { type: 'object', properties: { name: text, business: text, ...pick, pages: { type: 'array', items: page, minItems: count, maxItems: count } }, required: ['name', 'business', ...Object.keys(pick), 'pages'], additionalProperties: false };
}

export const kindOf = (value: unknown, index: number, type: string): PageKind => (isKind(value) ? value : type === 'funnel' ? (index === 0 ? 'landing' : 'thank-you') : index === 0 ? 'home' : 'landing');

export interface DraftedSection {
  block: (typeof BODY_BLOCKS)[number];
  [name: string]: unknown;
}

export interface Drafted {
  title: string;
  description: string;
  sections: DraftedSection[];
}

const cut = (value: unknown, most: number) => (typeof value === 'string' ? value.trim().slice(0, most) : '');

export function draftedOf(value: unknown): Drafted | null {
  const page = (value ?? {}) as { title?: unknown; description?: unknown; sections?: unknown };
  const sections = (Array.isArray(page.sections) ? page.sections : [])
    .filter((s): s is DraftedSection => s !== null && typeof s === 'object' && (BODY_BLOCKS as readonly string[]).includes((s as { block?: unknown }).block as string))
    .slice(0, 14);
  if (sections.length === 0) return null;
  return { title: cut(page.title, 120), description: cut(page.description, 300), sections };
}

export function shaped(page: Drafted, goal: PageGoal): Drafted {
  const sections = page.sections[0]?.block === 'hero' ? [...page.sections] : [{ block: 'hero' as const, headline: page.title }, ...page.sections];
  if (goal.holds !== null && goal.place === 'cta' && !sections.some((s) => s.block === 'cta')) sections.push({ block: 'cta', title: goal.label });
  return { ...page, sections: goal.href === '' && goal.holds === null ? sections.filter((s) => s.block !== 'cta') : sections };
}

export function imageWants(page: Drafted, goal: PageGoal): { index: number; prompt: string }[] {
  const wants: { index: number; prompt: string }[] = [];
  const heroHolds = goal.holds !== null && goal.place === 'hero';
  let rows = 0;
  page.sections.forEach((s, index) => {
    const prompt = cut(s['imagePrompt'], 800);
    if (prompt === '') return;
    if (s.block === 'hero' && !heroHolds && s['layout'] !== 'centered') wants.push({ index, prompt });
    else if (s.block === 'feature-row' && rows++ === 0) wants.push({ index, prompt });
  });
  return wants.slice(0, 2);
}

export function pageNodes(page: Drafted, goal: PageGoal, images: ReadonlyMap<number, string>, frame: { header: SiteNode; footer: SiteNode }): SiteNode[] {
  const s = (v: unknown, most = 2_000) => cut(v, most);
  const pick = (from: Record<string, unknown>, names: readonly string[]): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const name of names) {
      const value = s(from[name]);
      if (value !== '') out[name] = value;
    }
    return out;
  };
  const items = (v: unknown, fields: readonly string[]): Record<string, string>[] =>
    (Array.isArray(v) ? (v as unknown[]) : [])
      .slice(0, 12)
      .filter((x): x is Record<string, unknown> => x !== null && typeof x === 'object')
      .map((x) => pick(x, fields))
      .filter((x) => Object.keys(x).length > 0);
  const tone = (v: unknown) => ((TONES as readonly string[]).includes(s(v)) ? { tone: s(v) } : {});
  const button = (v: unknown) => (goal.href === '' ? {} : { buttonText: s(v, 60) || goal.label, buttonHref: goal.href });
  const holdsAt = goal.holds === null ? -1 : goal.place === 'hero' ? 0 : page.sections.map((x) => x.block).lastIndexOf('cta');
  const holderId = goal.holds?.type === 'calendar' ? 'book' : 'signup';
  const body = page.sections.map((section, index): SiteNode => {
    const image = images.get(index);
    const picture = image === undefined ? {} : { image, imageAlt: s(section['imageAlt'], 300) };
    const words = (names: readonly string[]) => ({ ...pick(section, names), ...(names.includes('title') && s(section['title']) === '' && s(section['headline']) !== '' ? { title: s(section['headline'], 200) } : {}) });
    switch (section.block) {
      case 'hero': {
        const holds = index === holdsAt ? goal.holds : null;
        const layout = holds ? 'split' : image === undefined ? 'centered' : section['layout'] === 'cover' ? 'cover' : 'split';
        return {
          type: 'hero',
          props: { ...(holds ? { id: holderId } : {}), ...words(['eyebrow', 'subheadline', 'note']), headline: s(section['headline'], 200) || s(section['title'], 200) || page.title || 'Welcome', ...(holds ? {} : button(section['buttonText'])), ...(holds ? {} : picture), layout, ...tone(section['tone']) },
          ...(holds ? { children: [holds] } : {}),
        };
      }
      case 'features':
        return { type: 'features', props: { ...words(['eyebrow', 'title', 'intro']), items: items(section['items'], ['icon', 'title', 'text']), ...(['2', '3', '4'].includes(s(section['columns'])) ? { columns: s(section['columns']) } : {}), ...tone(section['tone']) } };
      case 'feature-row':
        return {
          type: 'feature-row',
          props: { ...words(['eyebrow', 'title', 'text']), bullets: (Array.isArray(section['bullets']) ? (section['bullets'] as unknown[]) : []).slice(0, 8).map((b) => ({ text: s(b, 300) })).filter((b) => b.text !== ''), ...picture, side: s(section['side']) === 'left' ? 'left' : 'right', ...(s(section['buttonText']) ? button(section['buttonText']) : {}), ...tone(section['tone']) },
        };
      case 'testimonials':
        return { type: 'testimonials', props: { ...words(['eyebrow', 'title', 'intro']), items: items(section['items'], ['quote', 'name', 'role']), ...tone(section['tone']) } };
      case 'stats':
        return { type: 'stats', props: { ...words(['eyebrow', 'title', 'intro']), items: items(section['items'], ['value', 'label']), ...tone(section['tone']) } };
      case 'logos':
        return { type: 'logos', props: { ...words(['title']), items: items(section['items'], ['name']), ...tone(section['tone']) } };
      case 'steps':
        return { type: 'steps', props: { ...words(['eyebrow', 'title', 'intro']), items: items(section['items'], ['title', 'text']), ...(s(section['buttonText']) ? button(section['buttonText']) : {}), ...tone(section['tone']) } };
      case 'faq':
        return { type: 'faq', props: { ...words(['eyebrow', 'title', 'intro']), items: items(section['items'], ['question', 'answer']), ...tone(section['tone']) } };
      case 'pricing':
        return {
          type: 'pricing',
          props: { ...words(['eyebrow', 'title', 'intro']), plans: items(section['plans'], ['name', 'price', 'period', 'description', 'features', 'badge', 'buttonText']).map((plan) => ({ ...plan, ...(goal.href === '' ? {} : { buttonText: plan['buttonText'] ?? goal.label, buttonHref: goal.href }) })), ...tone(section['tone']) },
        };
      case 'guarantee':
        return { type: 'guarantee', props: { ...words(['title', 'text', 'badge']), ...tone(section['tone']) } };
      case 'cta': {
        const holds = index === holdsAt ? goal.holds : null;
        return { type: 'cta', props: { ...(holds ? { id: holderId } : {}), ...words(['title', 'text', 'note']), ...(holds ? {} : button(section['buttonText'])), ...tone(section['tone']) }, ...(holds ? { children: [holds] } : {}) };
      }
    }
  });
  return [frame.header, ...body, frame.footer];
}
