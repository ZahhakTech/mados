// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { COMPONENT_SETS, type ComponentSpec, type ListField, type PropSpec, type PropType } from '@mados/pages';
import { ICONS, TONES } from './render/sections.ts';

const p = (name: string, type: PropType, required = false, choices?: readonly string[]): PropSpec =>
  choices === undefined ? { name, type, required, token: null } : { name, type, required, token: null, choices };

const list = (name: string, fields: readonly (string | ListField)[]): PropSpec => ({
  name,
  type: 'list',
  required: false,
  token: null,
  fields: fields.map((f) => (typeof f === 'string' ? { name: f, type: 'text' as const } : f)),
});
const url = (name: string): ListField => ({ name, type: 'url' });
const img = (name: string): ListField => ({ name, type: 'image' });
const tone = p('tone', 'choice', false, TONES);
const buttonProps = [p('buttonText', 'text'), p('buttonHref', 'url')];

const SECTIONS: readonly ComponentSpec[] = [
  { type: 'header', title: 'Header', props: [p('name', 'text'), p('logo', 'image'), list('links', ['label', url('href')]), ...buttonProps], children: false },
  {
    type: 'hero',
    title: 'Hero',
    props: [p('eyebrow', 'text'), p('headline', 'text', true), p('subheadline', 'rich-text'), ...buttonProps, p('secondaryText', 'text'), p('secondaryHref', 'url'), p('note', 'text'), p('image', 'image'), p('imageAlt', 'text'), p('layout', 'choice', false, ['split', 'centered', 'cover']), tone],
    children: true,
  },
  { type: 'features', title: 'Features', props: [p('eyebrow', 'text'), p('title', 'text'), p('intro', 'rich-text'), list('items', ['icon', 'title', 'text']), p('columns', 'choice', false, ['2', '3', '4']), tone], children: false },
  {
    type: 'feature-row',
    title: 'Feature with picture',
    props: [p('eyebrow', 'text'), p('title', 'text'), p('text', 'rich-text'), list('bullets', ['text']), p('image', 'image'), p('imageAlt', 'text'), p('side', 'choice', false, ['right', 'left']), ...buttonProps, tone],
    children: false,
  },
  { type: 'testimonials', title: 'Testimonials', props: [p('eyebrow', 'text'), p('title', 'text'), p('intro', 'rich-text'), list('items', ['quote', 'name', 'role', img('avatar')]), tone], children: false },
  { type: 'stats', title: 'Figures', props: [p('eyebrow', 'text'), p('title', 'text'), p('intro', 'rich-text'), list('items', ['value', 'label']), tone], children: false },
  { type: 'logos', title: 'Logos', props: [p('title', 'text'), list('items', ['name', img('src')]), tone], children: false },
  { type: 'steps', title: 'Steps', props: [p('eyebrow', 'text'), p('title', 'text'), p('intro', 'rich-text'), list('items', ['title', 'text']), ...buttonProps, tone], children: false },
  { type: 'faq', title: 'Questions', props: [p('eyebrow', 'text'), p('title', 'text'), p('intro', 'rich-text'), list('items', ['question', 'answer']), tone], children: false },
  {
    type: 'pricing',
    title: 'Prices',
    props: [p('eyebrow', 'text'), p('title', 'text'), p('intro', 'rich-text'), list('plans', ['name', 'price', 'period', 'description', 'features', 'badge', 'buttonText', url('buttonHref')]), tone],
    children: false,
  },
  { type: 'guarantee', title: 'Guarantee', props: [p('title', 'text'), p('text', 'rich-text'), p('badge', 'text'), tone], children: false },
  { type: 'cta', title: 'Call to action', props: [p('title', 'text'), p('text', 'rich-text'), ...buttonProps, p('note', 'text'), tone], children: true },
  { type: 'footer', title: 'Footer', props: [p('name', 'text'), p('text', 'rich-text'), list('links', ['label', url('href')]), p('note', 'text')], children: false },
];

export const SECTION_ICONS = Object.keys(ICONS);

const SITE_ONLY: readonly ComponentSpec[] = [
  { type: 'form', title: 'Form', props: [p('formId', 'text', true)], children: false },
  { type: 'calendar', title: 'Calendar', props: [p('link', 'url', true)], children: false },
  { type: 'video', title: 'Video', props: [p('src', 'url', true), p('title', 'text'), p('autoplay', 'boolean')], children: false },
  { type: 'popup', title: 'Popup', props: [p('name', 'text', true), p('trigger', 'choice', false, ['click', 'load', 'timer', 'exit']), p('delay', 'number')], children: true },
  { type: 'menu', title: 'Menu', props: [p('links', 'list'), p('align', 'choice', false, ['left', 'center', 'right'])], children: false },
  { type: 'countdown', title: 'Countdown', props: [p('until', 'text', true), p('message', 'text')], children: false },
  { type: 'posts', title: 'Blog posts', props: [p('category', 'text'), p('limit', 'number')], children: false },
  { type: 'products', title: 'Store products', props: [p('limit', 'number')], children: false },
  { type: 'block', title: 'Block', props: [p('blockId', 'text', true)], children: false },
  {
    type: 'webinar-register',
    title: 'Webinar sign-up',
    props: [p('timeLabel', 'text'), p('firstNameLabel', 'text'), p('lastNameLabel', 'text'), p('emailLabel', 'text'), p('buttonText', 'text'), p('emptyText', 'text'), p('next', 'url')],
    children: false,
  },
  { type: 'webinar-confirmation', title: 'Webinar confirmation', props: [p('joinText', 'text'), p('calendarText', 'text'), p('emailedText', 'text'), p('note', 'text')], children: false },
  { type: 'webinar-watch', title: 'Webinar room', props: [p('note', 'text')], children: false },
];

export const LIBRARY: readonly ComponentSpec[] = [...COMPONENT_SETS.web, ...SITE_ONLY, ...SECTIONS];

export function librarySpec(type: string): ComponentSpec | undefined {
  return LIBRARY.find((spec) => spec.type === type);
}

export function libraryTypes(): string[] {
  return LIBRARY.map((spec) => spec.type);
}
