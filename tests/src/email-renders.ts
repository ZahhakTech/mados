// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import path from 'node:path';
import { COMPONENT_SETS, FORMAT_VERSION, STARTERS, renderEmail, resolveTokens, type Component, type Document, type Fill, type Tokens, type Warning } from '@mados/pages';

export const EMAIL_RENDERS_DIR = path.resolve(import.meta.dirname, '..', 'test', 'email-renders');

export const BRAND_LOGO = 'https://oldmill.example/images/old-mill-logo.png';
export const BRAND: Tokens = resolveTokens({ colours: { primary: '#2F6B4F', accent: '#C8A165', background: '#FAF7F2' }, logoUrl: BRAND_LOGO });

const VALUES: Readonly<Record<string, string>> = {
  'contact.first_name': 'Rosalind',
  'business.name': 'Old Mill Kitchen & Bakery',
  'business.phone': '(415) 555-0147',
  'sub_account.name': 'Old Mill Kitchen & Bakery',
  'data.amount': '$42.50',
  'data.url': 'https://oldmill.example/receipts/1042',
  'data.title': 'Your table is booked',
  'data.message': 'We have you down for Friday at seven, a table for four by the fire.',
  'data.action': 'See your booking',
};
const FILL: Fill = { value: (field) => VALUES[field], known: () => true };

const PREVIEW = 'Fresh from the mill: what is on this week';

const c = (type: string, props: Record<string, unknown> = {}, children?: Component[]): Component => (children === undefined ? { type, props } : { type, props, children });
const words = (text: string, props: Record<string, unknown> = {}) => c('text', { text, ...props });
const picture = (name: string) => `https://oldmill.example/images/${name}.jpg`;

export const BLOCK_SAMPLES: Readonly<Record<string, Component[]>> = {
  section: [
    c('section', { background: '#F1EBE0', padding: 32, role: 'main' }, [c('heading', { text: 'Harvest supper at the mill', level: 2 }), words('Five courses by the millpond, with cider from this year’s pressing.')]),
    c('section', {}, [words('A section with no look of its own takes the email’s.')]),
  ],
  columns: [
    c('columns', { gap: 16 }, [
      c('column', {}, [c('heading', { text: 'Lunch', level: 2 }), words('Soup, bread from the oven and a slice of apple cake, from noon.')]),
      c('column', {}, [c('heading', { text: 'Supper', level: 2 }), words('Five courses by candlelight, from seven.')]),
    ]),
  ],
  column: [
    c('columns', {}, [
      c('column', { width: 50 }, [c('image', { src: picture('millpond'), alt: 'The millpond at dusk', width: 280 })]),
      c('column', {}, [words('Half the row is the picture; these words and the next take a quarter each.')]),
      c('column', {}, [c('button', { text: 'Book', href: 'https://oldmill.example/book' })]),
    ]),
  ],
  heading: [
    c('heading', { text: 'Harvest supper on Friday' }),
    c('heading', { text: 'Five courses, one long table', level: 2, align: 'center', colour: '#7A3E12' }),
    c('heading', { text: 'Doors open at seven', level: 3, align: 'right', font: 'Georgia, serif', padding: 24 }),
  ],
  text: [
    words('Hi {{contact.first_name|there}},\n\nThe press is running every morning this week.'),
    words('This week: **fresh cider**, *warm bread* and [the new menu](https://oldmill.example/menu).\n\n- Pressing at nine\n- Tasting at noon\n\n1. Book a table\n2. Bring a basket', { marks: true }),
    words('Kept to the right, in our own colour.', { align: 'right', colour: '#7A3E12', padding: 12 }),
  ],
  image: [
    c('image', { src: picture('cider-press'), alt: 'The cider press in the barn', width: 560, href: 'https://oldmill.example/cider' }),
    c('image', { src: picture('apples'), alt: 'A basket of apples', width: 200 }),
  ],
  button: [
    c('button', { text: 'Book a table', href: 'https://oldmill.example/book' }),
    c('button', { text: 'See the menu', href: 'https://oldmill.example/menu', background: '#7A3E12', colour: '#FFF8EE', align: 'center', padding: 20 }),
    c('button', { text: 'Visit us', href: '{{contact.website|https://oldmill.example/visit}}', align: 'right' }),
  ],
  divider: [words('Above the line.'), c('divider'), words('Between the lines.'), c('divider', { colour: '#7A3E12', padding: 8 })],
  spacer: [words('Above the space.'), c('spacer', { height: 48 }), words('Below the space.'), c('spacer')],
  social: [
    c('social', {
      links: [
        { network: 'facebook', url: 'https://facebook.example/oldmillkitchen', label: 'Facebook' },
        { network: 'instagram', url: 'https://instagram.example/oldmillkitchen', label: 'Instagram' },
        { network: 'web', url: 'https://oldmill.example', label: 'Our website' },
      ],
    }),
  ],
  footer: [
    c('footer', { text: '{{business.name|}}\n12 Mill Lane, Bayside\n[Choose what you hear from us](https://oldmill.example/preferences)', marks: true }),
    c('footer', { text: 'You are getting this email because you booked a table with us.' }),
  ],
  html: [
    c('html', {
      html: [
        '<h2 style="margin:0 0 12px;color:#7A3E12">Cider pressing day</h2>',
        '<p style="font-size:16px" onclick="steal()">Bring a basket of <b>apples</b> on Saturday.</p>',
        '<img src="https://oldmill.example/images/apples.jpg" alt="Apples in the barn" width="300">',
        '<script>document.location="https://thief.example/"</script>',
        '<a href="https://oldmill.example/cider">See the day</a>',
      ].join('\n'),
    }),
  ],
  logo: [c('logo'), c('logo', { src: 'https://oldmill.example/images/old-mill-mark.png', alt: 'Old Mill Kitchen', width: 96, href: 'https://oldmill.example', align: 'left' })],
  'video-link': [
    c('video-link', { href: 'https://video.example/watch/old-mill-harvest', src: picture('harvest-video'), alt: 'Our harvest in two minutes', label: 'Watch the harvest', width: 560 }),
    c('video-link', { href: 'https://video.example/watch/old-mill-press', src: picture('press-video'), background: '#7A3E12' }),
  ],
  products: [
    c('products', {
      columns: '3',
      button: 'Order',
      items: [
        { name: 'Sourdough loaf', description: 'Baked every morning.', price: '$6.00', src: picture('sourdough'), href: 'https://oldmill.example/shop/sourdough' },
        { name: 'Pressed apple juice', description: 'A litre, from this year’s apples.', price: '$4.50', src: picture('juice'), href: 'https://oldmill.example/shop/juice' },
        { name: 'Apple cake', description: 'For {{contact.first_name|you}}, a slice on us with any order.', price: '$3.00', src: picture('cake') },
      ],
    }),
    c('columns', {}, [
      c('column', {}, [c('products', { items: [{ name: 'Cider vinegar', price: '$5.00', src: picture('vinegar'), href: 'https://oldmill.example/shop/vinegar' }] })]),
      c('column', {}, [words('In a column, products go one under another.')]),
    ]),
  ],
  review: [
    c('review', { text: 'How was your supper, {{contact.first_name|friend}}?', button: 'Leave a review', href: 'https://reviews.example/old-mill-kitchen', stars: true }),
    c('review', { href: 'https://reviews.example/old-mill-kitchen', stars: false, align: 'left', colour: '#7A3E12' }),
  ],
  faq: [
    c('faq', {
      items: [
        { question: 'Is there parking?', answer: 'Yes, free after six behind the mill.' },
        { question: 'Can {{contact.first_name|you}} bring a dog?', answer: 'Dogs are welcome on the terrace.\nWater bowls are by the door.' },
      ],
    }),
  ],
};

const SCREENS: Component[] = [
  words('Shown on every screen.'),
  words('Shown on desktops only.', { show: 'desktop' }),
  words('Shown on phones only.', { show: 'phone' }),
  c('section', { show: 'phone', background: '#F1EBE0' }, [c('heading', { text: 'On your phone', level: 2 }), c('button', { text: 'Call us', href: 'https://oldmill.example/call' })]),
  c('image', { src: picture('terrace'), alt: 'The terrace', width: 560, show: 'desktop' }),
];

export interface RenderCase {
  name: string;
  title: string;
  document: Document;
  preview?: string;
  block?: string;
}

const doc = (body: Component[]): Document => ({ format: FORMAT_VERSION, kind: 'email', body });

export function renderCases(): RenderCase[] {
  return [
    ...STARTERS.filter((s) => s.kind === 'email').map((s) => ({ name: `starters/${s.id}`, title: s.name, document: s.document, preview: PREVIEW })),
    ...COMPONENT_SETS.email.flatMap((spec) => {
      const body = BLOCK_SAMPLES[spec.type];
      return body === undefined ? [] : [{ name: `blocks/${spec.type}`, title: `The ${spec.title.toLowerCase()} block`, document: doc(body), block: spec.type }];
    }),
    { name: 'screens', title: 'Kept to phones or desktops', document: doc(SCREENS) },
  ];
}

export interface Rendered {
  html: string;
  text: string;
  warnings: Warning[];
}

export async function renderCase(one: RenderCase, document: Document = one.document): Promise<Rendered> {
  return renderEmail(document, { tokens: BRAND, fill: FILL, title: one.title, ...(one.preview === undefined ? {} : { preview: one.preview }) });
}

export async function emailRenderFiles(): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const one of renderCases()) {
    const out = await renderCase(one);
    files.set(`${one.name}.html`, `${out.html}\n`);
    files.set(`${one.name}.txt`, `${out.text}\n`);
  }
  return files;
}
