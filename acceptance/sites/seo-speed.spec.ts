// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  S, USER, addressOf, asKim, c, call, done, firstPage, forbiddenEach, getProject, heading, open, publish, realFont, refused, rest, savePage, section, siteWith,
  web, without, type Component, type Project,
} from './helpers.ts';
import { images, links } from './seo-support.ts';

const BASE = ['sites.projects.create', 'sites.projects.get', 'sites.pages.create', 'sites.pages.update'];

export const pending: BindingFile['pending'] = {
  'sites.seo.speed.ac1': "Waits for the designed sections: the hero picture has no width and height yet",
  'sites.seo.speed.ac3': "Waits for the designed sections: header, footer and FAQ links are 19 to 28 px tall on a phone",
};

export const uses: BindingFile['uses'] = {
  'sites.seo.speed.ac1': BASE,
  'sites.seo.speed.ac2': [...BASE, 'sites.fonts.upload'],
  'sites.seo.speed.ac3': BASE,
  'sites.seo.speed.ac4': [...BASE, 'sites.files.read', 'sites.files.write'],
  'sites.seo.speed.ac5': BASE,
};

const PICTURES = 'images.acmeplumbing.example';
const picture = (name: string) => `https://${PICTURES}/${name}.jpg`;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

const link = (label: string, href: string) => ({ label, href });
const hero = (layout: string) =>
  c('hero', { headline: 'Boilers fixed today', subheadline: 'Plumbers in Lyon since 1990.', buttonText: 'Book a visit', buttonHref: '/contact', secondaryText: 'Our prices', secondaryHref: '/pricing', image: picture(`hero-${layout}`), imageAlt: 'A plumber at work', layout });

function everySection(): Component[] {
  const services = [{ title: 'Boilers', text: 'Repairs and yearly service.' }, { title: 'Radiators', text: 'Bleeding, fitting and moving.' }, { title: 'Leaks', text: 'Found and fixed the same day.' }, { title: 'Bathrooms', text: 'Fitted from start to finish.' }];
  return [
    c('header', { name: 'Acme Plumbing', links: [link('Services', '/services'), link('Prices', '/pricing'), link('Contact', '/contact')], buttonText: 'Book a visit', buttonHref: '/contact' }),
    ...['split', 'centered', 'cover'].map(hero),
    ...['2', '3', '4'].map((columns) => c('features', { eyebrow: 'What we do', title: 'Our services', intro: 'Everything for your heating and water.', items: services, columns })),
    ...['right', 'left'].map((side) =>
      c('feature-row', { eyebrow: 'Boilers', title: 'Serviced every year', text: 'A yearly check keeps your warranty.', bullets: [{ text: 'Gas Safe engineers' }, { text: 'Fixed prices' }], image: picture(`row-${side}`), imageAlt: 'A boiler being serviced', side, buttonText: 'Book a service', buttonHref: '/contact' }),
    ),
    c('testimonials', { title: 'What customers say', items: [{ quote: 'Came the same day and fixed our boiler.', name: 'Claire Martin', role: 'Croix-Rousse' }, { quote: 'Clear prices and tidy work.', name: 'Hugo Bernard', role: 'Confluence' }] }),
    c('stats', { title: 'Acme in figures', items: [{ value: '30', label: 'years in Lyon' }, { value: '4,800', label: 'boilers serviced' }, { value: '2 h', label: 'to reach you' }] }),
    c('logos', { title: 'Trusted by', items: [{ name: 'Gas Safe' }, { name: 'Which? Trusted Trader' }, { name: 'Checkatrade' }] }),
    c('steps', { title: 'How it works', items: [{ title: 'Call us', text: 'Tell us what is wrong.' }, { title: 'We visit', text: 'Usually the same day.' }, { title: 'Fixed', text: 'At the price we agreed.' }], buttonText: 'Call now', buttonHref: 'tel:+33465710000' }),
    c('faq', { title: 'Questions', items: [{ question: 'Do you work at weekends?', answer: 'Yes, on Saturdays.' }, { question: 'Do you charge to call out?', answer: 'No, the visit is free.' }] }),
    c('pricing', { title: 'Prices', plans: [{ name: 'Boiler service', price: '€89', period: 'once', description: 'Yearly check', features: 'Safety check\nCleaning', buttonText: 'Book', buttonHref: '/contact' }, { name: 'Cover', price: '€12', period: 'a month', description: 'Repairs included', features: 'Free repairs\nYearly service', badge: 'Popular', buttonText: 'Join', buttonHref: '/contact' }] }),
    c('guarantee', { title: 'Fixed or free', text: 'If it breaks again within 90 days, we come back for free.', badge: '90 days' }),
    c('cta', { title: 'Need a plumber today?', text: 'We answer seven days a week.', buttonText: 'Book a visit', buttonHref: '/contact', note: 'No call-out charge.' }),
    c('footer', { name: 'Acme Plumbing', text: '12 Rue de la République, Lyon', links: [link('Services', '/services'), link('Prices', '/pricing'), link('Contact', '/contact')], note: 'Acme Plumbing SARL' }),
  ];
}

const preloadedFonts = (html: string, page: string) =>
  links(html)
    .filter((l) => (l['rel'] ?? '').toLowerCase() === 'preload' && l['as'] === 'font')
    .map((l) => ({ href: new URL(l['href'] ?? '', page).href, type: l['type'] ?? '', crossorigin: 'crossorigin' in l }));

export default {
  'sites.seo.speed.ac2': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/services']);
    const upload = (family: string, file: string) => done(expect, rest(h, USER), S.FontsUpload, { projectId: site.id, family, fileName: file, contentType: 'font/woff2', contentBase64: realFont() }, `uploading ${family}`);
    const body = await upload('Acme Sans', 'acme-sans.woff2');
    const headings = await upload('Acme Serif', 'acme-serif.woff2');
    const unnamed = await upload('Acme Script', 'acme-script.woff2');
    await done(expect, rest(h, USER), S.StylesUpdate, { projectId: site.id, tokens: { 'font.body': 'Acme Sans, sans-serif', 'font.heading': 'Acme Serif, Georgia, serif' } }, 'naming the body and heading fonts');
    const live = await publish(h, expect, await getProject(h, expect, site.id));
    const host = new URL(live.live.url).host;
    for (const path of ['/', '/services']) {
      const page = addressOf(live, path);
      const fonts = preloadedFonts((await open(h, page)).body, page);
      for (const font of [body, headings]) {
        const found = fonts.find((f) => new URL(f.href).pathname === new URL(font.url, page).pathname);
        expect.ok(found !== undefined && new URL(found.href).host === host && found.type === 'font/woff2' && found.crossorigin, `${path} fetches ${font.family} early from the Site's own host (${JSON.stringify(fonts)})`);
      }
      expect.ok(!fonts.some((f) => new URL(f.href).pathname === new URL(unnamed.url, page).pathname), `${path} does not fetch ${unnamed.family}, which no style names`);
    }
    const file = await open(h, new URL(body.url, addressOf(live, '/')).href);
    expect.ok(file.status === 200 && /font/.test(file.response.headers.get('content-type') ?? ''), `the body font is served from the Site's host (${file.status} ${file.response.headers.get('content-type') ?? ''})`);
  },
  'sites.seo.speed.ac4': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/']);
    const before = await getProject(h, expect, site.id);
    const read = await done(expect, rest(h, USER), S.FilesRead, { projectId: site.id, paths: ['styles.json'] }, 'reading the style file');
    const styles = JSON.parse(read.files.find((f) => f.path === 'styles.json')?.content ?? '{}') as { tokens: Record<string, string>; css: string; fonts: { family: string; url: string }[] };
    const named = { ...styles, tokens: { ...styles.tokens, 'font.heading': 'Acme Display, serif' }, fonts: [...styles.fonts, { family: 'Acme Display', url: '/assets/fonts/acme-display.woff2' }] };
    const message = refused(expect, await call(rest(h, USER), S.FilesWrite, { projectId: site.id, files: [{ path: 'styles.json', content: JSON.stringify(named) }] }), 'invalid_input', 'naming a font file that is not uploaded');
    expect.ok(message.includes('Acme Display'), `the refusal names the font: ${message}`);
    const after = await getProject(h, expect, site.id);
    expect.equal([after.version, after.styles], [before.version, before.styles], 'the styles are unchanged');
  },
  'sites.seo.speed.ac5': async ({ h, expect }) => {
    const site: Project = await siteWith(h, expect, 'Acme home', ['/']);
    await asKim(h, without('edit'), async (kim) => forbiddenEach(expect, await call(kim, S.StylesUpdate, { projectId: site.id, tokens: { 'font.body': 'Georgia, serif', 'font.heading': 'Georgia, serif' } }), 'changing its fonts'));
    expect.equal((await getProject(h, expect, site.id)).styles, site.styles, 'the fonts are unchanged');
  },
} satisfies Bindings;

export const held: Bindings = {
  'sites.seo.speed.ac1': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/contact']);
    await savePage(h, expect, site, firstPage(site).id, {
      document: web([hero('split'), section(heading('Our work', { level: 2 }), ...['kitchen', 'bathroom', 'boiler'].map((name) => c('image', { src: picture(name), alt: `A ${name} we fitted`, width: 800 })))]),
    });
    const live = await publish(h, expect, site);
    const shown = images((await open(h, addressOf(live, '/'))).body);
    expect.equal(shown.map((img) => img['src']), [picture('hero-split'), picture('kitchen'), picture('bathroom'), picture('boiler')], 'the hero picture comes first, then the three below');
    const [first, ...below] = shown;
    expect.ok(/^\d+$/.test(first?.['width'] ?? '') && /^\d+$/.test(first?.['height'] ?? ''), `the hero picture has its width and height (${JSON.stringify(first)})`);
    expect.ok(first?.['loading'] !== 'lazy' && first?.['fetchpriority'] === 'high', `the hero picture loads first (${JSON.stringify(first)})`);
    for (const img of below) expect.ok(img['loading'] === 'lazy' && img['fetchpriority'] !== 'high', `${img['src'] ?? ''} loads lazily (${JSON.stringify(img)})`);
  },
  'sites.seo.speed.ac3': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/services', '/pricing', '/contact']);
    await savePage(h, expect, site, firstPage(site).id, { document: web(everySection()) });
    const live = await publish(h, expect, site);
    const address = addressOf(live, '/');
    const host = new URL(address).host;
    const browser = await h.browser();
    const page = await browser.page();
    await page.route(`https://${host}/**`, async (route) => {
      const asked = route.request();
      const answered = await h.fetch(asked.url(), { method: asked.method(), headers: asked.headers() });
      const headers: Record<string, string> = {};
      answered.headers.forEach((value, key) => {
        if (!['content-encoding', 'content-length', 'transfer-encoding'].includes(key)) headers[key] = value;
      });
      await route.fulfill({ status: answered.status, headers, body: Buffer.from(await answered.arrayBuffer()) });
    });
    await page.route(`https://${PICTURES}/**`, (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
    await page.setViewportSize({ width: 375, height: 812 });
    const opened = await page.goto(address, { waitUntil: 'load' });
    expect.equal(opened?.status(), 200, 'the page opens');
    const measured = (await page.evaluate(`(() => {
      const doc = document.documentElement;
      const small = [];
      let shown = 0;
      for (const el of document.querySelectorAll('a[href], button, summary, [role="button"], input[type="submit"]')) {
        const box = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        if (box.width === 0 || box.height === 0 || style.visibility === 'hidden') continue;
        shown++;
        if (box.height < 44) small.push(el.tagName.toLowerCase() + ' "' + (el.textContent || '').trim().slice(0, 40) + '" ' + Math.round(box.height) + 'px');
      }
      return { viewport: window.innerWidth, scrollWidth: Math.max(doc.scrollWidth, document.body.scrollWidth), shown, small };
    })()`)) as { viewport: number; scrollWidth: number; shown: number; small: string[] };
    expect.equal(measured.viewport, 375, 'the page is 375 pixels wide');
    expect.ok(measured.scrollWidth <= measured.viewport, `nothing scrolls sideways (the page is ${measured.scrollWidth} pixels wide)`);
    expect.ok(measured.shown >= 10, `the page shows its links and buttons (${measured.shown})`);
    expect.equal(measured.small, [], 'every link and button is at least 44 pixels tall');
  },
};
