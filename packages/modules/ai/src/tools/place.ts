// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export const PLACE_KINDS = [
  'email-body',
  'email-subject',
  'email-preview-text',
  'email-text-block',
  'email-heading',
  'email-button',
  'sms',
  'chat',
  'comment-reply',
  'review-reply',
  'note',
  'campaign-notes',
  'snippet',
  'social-post',
  'ad-primary-text',
  'ad-headline',
  'ad-description',
  'blog-post',
  'help-article',
  'page-section',
  'document',
  'lesson-text',
  'lesson-notes',
  'community-post',
] as const;
export type PlaceKind = (typeof PLACE_KINDS)[number];

export interface DraftPlace {
  kind: PlaceKind;
  maxCharacters?: number | undefined;
  network?: string | undefined;
}

export const PLACE_MOST_CHARACTERS = 100_000;
export const NOT_IN_A_NETWORK = /[\p{Cc}\p{Zl}\p{Zp}<>{}]/u;
export const NETWORK_NAME_LENGTH = 60;
export const NETWORK_KINDS: ReadonlySet<PlaceKind> = new Set(['social-post']);

const KEPT_LIMIT: Partial<Record<PlaceKind, number>> = { sms: 160 };

const MERGE_SUCH_AS = ' Keep merge fields such as {{contact.first_name}} as they are.';
const MERGE = ' Keep merge fields as they are.';
const of = (max: number | undefined): string => (max === undefined ? '' : ` of at most ${max} characters`);
const commaOf = (max: number | undefined): string => (max === undefined ? '' : `, of at most ${max} characters`);

type Said = { words: string; saysLimit: boolean };
const plain = (words: string): Said => ({ words, saysLimit: false });
const limited = (words: string): Said => ({ words, saysLimit: true });

const SAID: Readonly<Record<PlaceKind, (max: number | undefined, network: string | undefined) => Said>> = {
  'email-body': () => plain(`It is the body of an email, with no subject line.${MERGE_SUCH_AS}`),
  'email-subject': () => plain(`It is an email's subject line: one short line, with no quotation marks.${MERGE}`),
  'email-preview-text': () => plain("It is an email's preview text, the one short line an inbox shows after the subject."),
  'email-text-block': () => plain(`It is a block of words in an email's body, as plain text with no subject line.${MERGE}`),
  'email-heading': () => plain('It is a heading in an email: one short line.'),
  'email-button': () => plain('It is the words on a button in an email: a few words.'),
  sms: (max) => limited(`It is a text message (SMS)${of(max)}.${MERGE_SUCH_AS}`),
  chat: () => plain('It is a short chat message, with no subject line.'),
  'comment-reply': () => plain('It is a short public reply to a comment on a social media post.'),
  'review-reply': () => plain("It is the business's short public reply to a customer's review."),
  note: () => plain('It is an internal note for the team, never sent to the contact.'),
  'campaign-notes': () => plain("It is the team's internal notes about an email campaign."),
  snippet: () => plain(`It is a saved reply the team reuses in conversations.${MERGE_SUCH_AS}`),
  'social-post': (max, network) => limited(network === undefined ? `It is a social media post${of(max)}.` : `It is the ${network} version of a social media post${commaOf(max)}.`),
  'ad-primary-text': (max) => limited(`It is an ad's primary text${commaOf(max)}.`),
  'ad-headline': (max) => limited(`It is an ad's headline${commaOf(max)}.`),
  'ad-description': (max) => limited(`It is an ad's description${commaOf(max)}.`),
  'blog-post': () => plain('It is the body of a blog post, as plain text with no title.'),
  'help-article': () => plain('It is a help centre article for customers, as plain text with no title.'),
  'page-section': () => plain('It is the words of a section of a web page, as plain text.'),
  document: () => plain('It is the words of a business document such as a proposal, estimate or contract, as plain text.'),
  'lesson-text': () => plain('It is the text of a lesson in an online course, as plain text.'),
  'lesson-notes': () => plain('It is the notes shown with a lesson in an online course, as plain text.'),
  'community-post': () => plain('It is a post to the members of a community group.'),
};

export function placeLimit(place: DraftPlace): number | undefined {
  return place.maxCharacters ?? KEPT_LIMIT[place.kind];
}

export function placeWords(place: DraftPlace): string {
  const max = placeLimit(place);
  const said = SAID[place.kind](max, place.network?.trim());
  return said.saysLimit || max === undefined ? said.words : `${said.words} Keep it to at most ${max} characters.`;
}
