// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

const WORDS: Readonly<Record<string, string>> = {
  eyebrow: 'Small heading',
  headline: 'Headline',
  subheadline: 'Text under the headline',
  title: 'Title',
  intro: 'Introduction',
  text: 'Text',
  note: 'Note under the button',
  buttonText: 'Button text',
  timeLabel: 'Words above the times',
  firstNameLabel: 'First name label',
  lastNameLabel: 'Last name label',
  emailLabel: 'Email label',
  emptyText: 'Words when no time is coming up',
  next: 'Page after signing up',
  joinText: 'Watch link text',
  calendarText: 'Calendar link text',
  buttonHref: 'Button link',
  secondaryText: 'Second button text',
  secondaryHref: 'Second button link',
  image: 'Picture',
  imageAlt: 'Picture description (for screen readers)',
  src: 'Picture',
  alt: 'Picture description (for screen readers)',
  href: 'Link',
  avatar: 'Photo',
  tone: 'Background',
  layout: 'Layout',
  side: 'Picture side',
  columns: 'Columns',
  items: 'Items',
  plans: 'Plans',
  bullets: 'Bullet points',
  quote: 'Quote',
  name: 'Name',
  role: 'Role',
  value: 'Figure',
  label: 'Label',
  question: 'Question',
  answer: 'Answer',
  price: 'Price',
  period: 'Per',
  badge: 'Badge',
  features: 'What is included',
  icon: 'Icon',
  colour: 'Colour',
  background: 'Background colour',
  padding: 'Space inside',
  gap: 'Space between',
  width: 'Width',
  align: 'Alignment',
  level: 'Heading size',
  font: 'Font',
  formId: 'Form',
  calendarId: 'Calendar',
};

const SAID: Readonly<Record<string, string>> = { href: 'link', src: 'picture', alt: 'description', bg: 'background', url: 'link', img: 'picture', cta: 'button' };

export function propLabel(name: string, declared?: string | null): string {
  if (declared) return declared;
  const known = WORDS[name];
  if (known) return known;
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .map((w) => SAID[w] ?? w)
    .join(' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}
