// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import * as z from 'zod';
import { Condition, patternProblem, sameAnswer, type FormField } from '@mados/shared/form-fields';
import type { Problem } from '../format.ts';

export const FORM_KINDS = ['form', 'survey', 'quiz'] as const;
export type FormKind = (typeof FORM_KINDS)[number];

export const Slide = z.object({ id: z.string(), jumpTo: z.array(z.object({ when: Condition.nullable(), slide: z.string() })) });
export type Slide = z.infer<typeof Slide>;

export const ScoreRange = z.object({
  from: z.number(),
  to: z.number(),
  result: z.string(),
  title: z.string().trim().max(80).optional(),
  colour: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'A colour such as #16a34a.').optional(),
  button: z.object({ text: z.string().trim().min(1).max(60), url: z.string().max(2000).regex(/^(https:\/\/|\/)[^\s"'<>]*$/, 'An address starting with https:// or a page of the site starting with /.') }).optional(),
});
export type ScoreRange = z.infer<typeof ScoreRange>;

export const Scoring = z.object({
  mode: z.enum(['points', 'right-wrong', 'category']),
  ranges: z.array(ScoreRange),
  categories: z.array(z.string()),
  saveTo: z.string().nullable(),
});
export type Scoring = z.infer<typeof Scoring>;

const WebFile = z.string().max(2000).regex(/^https:\/\/[^\s"'()\\<>]+$/, 'An address starting with https://, with no spaces, quotes or brackets.');

export const FormDesign = z.object({
  layout: z.enum(['one-page', 'one-at-a-time']).optional(),
  title: z.string().trim().max(200).nullable().optional(),
  intro: z.string().max(2000).optional(),
  logo: WebFile.optional(),
  cover: WebFile.optional(),
  background: WebFile.optional(),
  width: z.number().int().min(320).max(1200).optional(),
  card: z.boolean().optional(),
  columns: z.union([z.literal(1), z.literal(2)]).optional(),
  inputStyle: z.enum(['box', 'line']).optional(),
  labels: z.enum(['top', 'left', 'hidden']).optional(),
  spacing: z.number().int().min(4).max(80).optional(),
  tokens: z.record(z.string(), z.string().max(200)).optional(),
  fonts: z
    .array(
      z.object({
        family: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 -]{0,59}$/, 'A font family is letters, digits, spaces and hyphens.'),
        url: WebFile,
        weight: z.string().regex(/^[1-9]00(?: [1-9]00)?$/, 'A weight such as 400, or a range such as 100 900.').optional(),
        style: z.enum(['normal', 'italic']).optional(),
      }),
    )
    .max(8)
    .optional(),
});
export type FormDesign = z.infer<typeof FormDesign>;

export interface Definition {
  fields: FormField[];
  notify: string[];
  emailTo: string[];
  contactless: boolean;
  paymentAccountId: string | null;
  themeId: string | null;
  css: string;
  opensAt: string | null;
  closesAt: string | null;
  closedMessage: string | null;
  submitText?: string | null;
  design?: FormDesign | null;
  slides: Slide[];
  scoring: Scoring | null;
  dismissed: string[];
  consentBusiness?: string;
  publishedUnder?: string;
}

export const EMPTY_DEFINITION: Definition = {
  fields: [],
  notify: [],
  emailTo: [],
  contactless: false,
  paymentAccountId: null,
  themeId: null,
  css: '',
  opensAt: null,
  closesAt: null,
  closedMessage: null,
  slides: [],
  scoring: null,
  dismissed: [],
};

export const CONTACT_FIELDS: Readonly<Record<string, string>> = {
  name: 'name',
  firstName: 'firstName',
  lastName: 'lastName',
  email: 'email',
  phone: 'phone',
  companyName: 'companyName',
  city: 'city',
  dateOfBirth: 'dateOfBirth',
};

type Token = { kind: 'num'; value: number } | { kind: 'name'; value: string } | { kind: 'op'; value: string };

function tokens(formula: string): Token[] | null {
  const out: Token[] = [];
  const re = /\s*(?:(\d+(?:\.\d+)?)|([A-Za-z][A-Za-z0-9_-]*)|([+\-*/()]))/y;
  let at = 0;
  while (at < formula.length) {
    if (/^\s+$/.test(formula.slice(at))) break;
    re.lastIndex = at;
    const m = re.exec(formula);
    if (!m) return null;
    if (m[1] !== undefined) out.push({ kind: 'num', value: Number(m[1]) });
    else if (m[2] !== undefined) out.push({ kind: 'name', value: m[2] });
    else if (m[3] !== undefined) out.push({ kind: 'op', value: m[3] });
    at = re.lastIndex;
  }
  return out;
}

export function formulaNames(formula: string): string[] | null {
  const list = tokens(formula);
  if (!list) return null;
  try {
    evaluate(list, () => 1);
  } catch {
    return null;
  }
  return list.filter((t) => t.kind === 'name').map((t) => t.value);
}

function evaluate(list: readonly Token[], value: (name: string) => number): number {
  let i = 0;
  const peek = () => list[i];
  const expr = (): number => {
    let left = term();
    for (let t = peek(); t?.kind === 'op' && (t.value === '+' || t.value === '-'); t = peek()) {
      i++;
      left = t.value === '+' ? left + term() : left - term();
    }
    return left;
  };
  const term = (): number => {
    let left = factor();
    for (let t = peek(); t?.kind === 'op' && (t.value === '*' || t.value === '/'); t = peek()) {
      i++;
      const right = factor();
      left = t.value === '*' ? left * right : right === 0 ? 0 : left / right;
    }
    return left;
  };
  const factor = (): number => {
    const t = list[i++];
    if (!t) throw new Error('end');
    if (t.kind === 'num') return t.value;
    if (t.kind === 'name') return value(t.value);
    if (t.value === '(') {
      const inner = expr();
      if (list[i++]?.value !== ')') throw new Error('paren');
      return inner;
    }
    if (t.value === '-') return -factor();
    throw new Error('op');
  };
  const result = expr();
  if (i !== list.length) throw new Error('rest');
  return result;
}

export function calculate(formula: string, answers: Readonly<Record<string, unknown>>): number | null {
  const list = tokens(formula);
  if (!list) return null;
  try {
    const result = evaluate(list, (name) => {
      const raw = answers[name];
      const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : 0;
      return Number.isFinite(n) ? n : 0;
    });
    return Number.isFinite(result) ? Math.round(result * 1e6) / 1e6 : null;
  } catch {
    return null;
  }
}

export interface DefinitionCheck {
  mappable: ReadonlySet<string>;
  kept?: { mappings: ReadonlySet<string>; saveTo: string | null } | null;
  businessName: string | null;
}

export const keptMapping = (field: { key: string; mapTo?: string | null | undefined }): string => `${field.key}\u0000${field.mapTo ?? ''}`;

const CONSENT_PURPOSE = /^(marketing|informational:[a-z0-9-]+)$/;

export function definitionProblems(definition: Definition, check: DefinitionCheck): Problem[] {
  const problems: Problem[] = [];
  const keys = new Map<string, number>();
  const targets = new Map<string, number[]>();
  definition.fields.forEach((field, i) => {
    const at = `fields.${i}`;
    if (keys.has(field.key)) problems.push({ path: `${at}.key`, message: `Two fields have the key "${field.key}".` });
    keys.set(field.key, i);
    if (field.mapTo !== undefined && field.mapTo !== null && field.mapTo !== '') {
      if (!check.mappable.has(field.mapTo) && check.kept?.mappings.has(keptMapping(field)) !== true) problems.push({ path: `${at}.mapTo`, message: `There is no field "${field.mapTo}" to map ${field.label} to.` });
      else targets.set(field.mapTo, [...(targets.get(field.mapTo) ?? []), i]);
    }
    if (field.consent !== undefined && !CONSENT_PURPOSE.test(field.consent.purpose)) problems.push({ path: `${at}.consent.purpose`, message: `${field.label}'s purpose "${field.consent.purpose}" is not one consent is kept for: use marketing, or informational: with what it is about in lower-case words joined by hyphens (informational:appointments).` });
    const badPattern = field.pattern === undefined ? null : patternProblem(field.pattern);
    if (badPattern !== null) problems.push({ path: `${at}.pattern`, message: badPattern });
    if ((field.type === 'choice' || field.type === 'checkbox') && field.options !== undefined && field.options.length === 0) problems.push({ path: `${at}.options`, message: `${field.label} needs at least one option.` });
    if (field.terms === true && (field.type !== 'checkbox' || field.options !== undefined)) problems.push({ path: `${at}.terms`, message: `Only a single checkbox can be the form's terms; ${field.label} is not one.` });
    if (field.terms === true && definition.fields.findIndex((f) => f.terms === true) !== i) problems.push({ path: `${at}.terms`, message: 'A form has one terms checkbox.' });
    if (field.type === 'content') {
      if ((field.text ?? '').trim() === '' && (field.html ?? '').trim() === '') problems.push({ path: `${at}.text`, message: `${field.label} needs its words (text) or its HTML (html).` });
      if (field.mapTo || field.required || field.options !== undefined) problems.push({ path: at, message: `${field.label} is a content block: it takes no answer, so it maps to nothing, is never required and has no options.` });
    } else if (field.text !== undefined || field.html !== undefined) problems.push({ path: `${at}.html`, message: `Only a content block takes text or html; ${field.label} is a ${field.type} field.` });
    if (field.type === 'calculated') {
      const names = field.formula === undefined ? null : formulaNames(field.formula);
      if (names === null) problems.push({ path: `${at}.formula`, message: `${field.label} needs a calculation such as "Quantity * 10", over numbers and other fields.` });
    }
    if (field.type === 'consent') {
      if (!field.consent) problems.push({ path: `${at}.consent`, message: `${field.label} needs its Channel, Purpose and wording.` });
      else {
        if (field.consent.checkedByDefault === true) problems.push({ path: `${at}.consent.checkedByDefault`, message: 'A consent box always starts unticked: the person ticks it themselves.' });
        if (check.businessName !== null && !field.consent.wording.toLowerCase().includes(check.businessName.toLowerCase())) {
          problems.push({ path: `${at}.consent.wording`, message: `The consent wording must name who sends: ${check.businessName}.` });
        }
      }
      if (definition.contactless) problems.push({ path: 'contactless', message: 'A contactless form cannot collect consent: it keeps no Contact to hold it.' });
    }
    if (field.type === 'payment' && definition.contactless) problems.push({ path: 'contactless', message: 'A contactless form cannot take payment: it keeps no Contact to pay.' });
    if (field.verify === true && field.type === 'phone' && definition.contactless) problems.push({ path: 'contactless', message: 'A contactless form cannot check a phone by SMS: it keeps no Contact to text the code to.' });
  });
  for (const [target, at] of targets) {
    if (at.length < 2) continue;
    for (const i of at) problems.push({ path: `fields.${i}.mapTo`, message: `${at.map((n) => definition.fields[n]?.label ?? '').join(' and ')} both map to ${target}: map each field to its own.` });
  }
  definition.fields.forEach((field, i) => {
    for (const rule of ['showWhen', 'requiredWhen'] as const) {
      const c = field[rule];
      if (c && !keys.has(c.field)) problems.push({ path: `fields.${i}.${rule}.field`, message: `${field.label}'s condition names "${c.field}", which is not a field of this form.` });
    }
  });
  const saveTo = definition.scoring?.saveTo;
  if (saveTo !== undefined && saveTo !== null && saveTo !== '' && !check.mappable.has(saveTo) && check.kept?.saveTo !== saveTo) problems.push({ path: 'scoring.saveTo', message: `There is no field "${saveTo}" to save the result to.` });
  const slideIds = definition.slides.map((s) => s.id);
  definition.slides.forEach((slide, i) => {
    slide.jumpTo.forEach((jump, j) => {
      const to = slideIds.indexOf(jump.slide);
      if (to === -1) problems.push({ path: `slides.${i}.jumpTo.${j}.slide`, message: `There is no slide "${jump.slide}".` });
      else if (to <= i) problems.push({ path: 'slides', message: `Slide ${slide.id} jumps back to slide ${jump.slide}, which makes a loop between slides ${jump.slide} and ${slide.id}.` });
    });
  });
  return problems;
}

export function warnings(definition: Definition): { field: string | null; message: string }[] {
  const out: { field: string | null; message: string }[] = [];
  for (const field of definition.fields) {
    const c = field.showWhen;
    if (!c) continue;
    const parent = definition.fields.find((f) => f.key === c.field);
    if (!parent) continue;
    const options = parent.type === 'checkbox' && parent.options === undefined ? [true, false] : parent.options;
    if (c.field === field.key || (options !== undefined && !options.some((o) => sameAnswer(o, c.equals)))) out.push({ field: field.key, message: `${field.label} will never show: ${parent.label} has no answer "${String(c.equals)}".` });
  }
  return out;
}

export interface FormCheckItem {
  id: string;
  level: 'error' | 'recommendation';
  message: string;
  fix: string;
  dismissed: boolean;
}

function rangeGaps(scoring: Scoring): string[] {
  const ranges = [...scoring.ranges].sort((a, b) => a.from - b.from);
  const gaps: string[] = [];
  for (let i = 1; i < ranges.length; i++) {
    const before = ranges[i - 1];
    const next = ranges[i];
    if (before && next && next.from > before.to + 1) gaps.push(`${before.to + 1} to ${next.from - 1}`);
  }
  return gaps;
}

export function formChecks(definition: Definition, kind: FormKind, formId: string, place: { sendingNumber: boolean | null } = { sendingNumber: null }): FormCheckItem[] {
  const out: FormCheckItem[] = [];
  const fix = (what: string) => `/sites/forms/${formId}#${what}`;
  const mapped = new Map<string, number>();
  for (const field of definition.fields) if (field.mapTo) mapped.set(field.mapTo, (mapped.get(field.mapTo) ?? 0) + 1);
  for (const [target, n] of mapped) if (n > 1) out.push({ id: `two-fields-${target}`, level: 'error', message: `Two fields map to ${target}.`, fix: fix('fields'), dismissed: false });
  if (definition.fields.some((f) => f.type === 'payment') && definition.paymentAccountId === null) {
    out.push({ id: 'payment-account', level: 'error', message: 'A payment field needs a Payment account to take the money: choose one.', fix: fix('settings/payment-account'), dismissed: false });
  }
  if (kind === 'quiz') {
    if (!definition.fields.some((f) => f.scoring !== undefined)) {
      out.push({ id: 'quiz-scoring', level: 'error', message: 'A quiz needs answers that score: give the answers of at least one question points.', fix: fix('fields'), dismissed: false });
    } else if (definition.scoring !== null) {
      for (const gap of rangeGaps(definition.scoring)) out.push({ id: `range-gap-${gap}`, level: 'error', message: `The results leave a gap from ${gap}: a score there has no result.`, fix: fix('scoring'), dismissed: false });
    }
  }
  const phone = definition.fields.some((f) => f.type === 'phone');
  const smsConsent = definition.fields.some((f) => f.type === 'consent' && f.consent?.channel === 'sms');
  if (phone && !smsConsent && !definition.contactless) {
    out.push({ id: 'sms-consent', level: 'recommendation', message: 'This form asks for a phone but no SMS consent: add a consent field so you may text people who ask.', fix: fix('add/consent-sms'), dismissed: definition.dismissed.includes('sms-consent') });
  }
  if (place.sendingNumber === false && !definition.contactless && definition.fields.some((f) => f.type === 'phone' && f.verify === true)) {
    out.push({
      id: 'sms-number',
      level: 'recommendation',
      message: 'This form checks phones with a code by SMS, but the Sub-account has no number to text from, so no code goes out: buy or connect a number.',
      fix: '/settings/phone-numbers',
      dismissed: definition.dismissed.includes('sms-number'),
    });
  }
  return out;
}

export function consentProblem(field: FormField, businessName: string | null): string | null {
  if (field.type !== 'consent' || field.consent === undefined) return null;
  const wording = field.consent.wording.trim();
  if (wording === '') return `${field.label} has no consent wording.`;
  if (businessName !== null && !wording.toLowerCase().includes(businessName.toLowerCase())) return `${field.label}'s wording does not name ${businessName}, who sends now.`;
  return null;
}

const CHANNEL_WORDS: Readonly<Record<string, string>> = { sms: 'text', email: 'email', whatsapp: 'message on WhatsApp', call: 'call' };

export function freshWording(field: FormField, businessName: string, oldName: string | undefined): string {
  const consent = field.consent;
  if (consent === undefined) return '';
  const wording = consent.wording.trim();
  if (wording === '') return `Yes, ${businessName} may ${CHANNEL_WORDS[consent.channel] ?? 'contact'} me about ${consent.purpose}.`;
  if (oldName !== undefined && oldName !== '' && wording.includes(oldName)) return wording.split(oldName).join(businessName);
  return `${businessName}: ${wording}`;
}

export function withFreshConsent(definition: Definition, businessName: string): Definition {
  if (!definition.fields.some((f) => consentProblem(f, businessName) !== null)) return definition;
  return {
    ...definition,
    fields: definition.fields.map((f) => (consentProblem(f, businessName) !== null && f.consent !== undefined ? { ...f, consent: { ...f.consent, wording: freshWording(f, businessName, definition.consentBusiness) } } : f)),
    consentBusiness: businessName,
  };
}

export interface QuizResult {
  score: number | null;
  category: string | null;
  message: string;
  max?: number | null;
  title?: string | null;
  colour?: string | null;
  button?: { text: string; url: string } | null;
}

function maxPoints(definition: Definition): number {
  let most = 0;
  for (const field of definition.fields) {
    const points = Object.values(field.scoring ?? {}).filter((v): v is number => typeof v === 'number');
    if (points.length === 0) continue;
    most += field.type === 'checkbox' ? points.filter((p) => p > 0).reduce((a, b) => a + b, 0) : points.reduce((a, b) => Math.max(a, b), 0);
  }
  return most;
}

export function score(definition: Definition, answers: Readonly<Record<string, unknown>>): QuizResult {
  const scoring: Scoring = definition.scoring ?? { mode: 'points', ranges: [], categories: [], saveTo: null };
  if (scoring.mode === 'category') {
    const counts = new Map<string, number>();
    for (const field of definition.fields) {
      const answer = answers[field.key];
      const picked = typeof answer === 'string' ? field.scoring?.[answer] : undefined;
      if (typeof picked === 'string') counts.set(picked, (counts.get(picked) ?? 0) + 1);
    }
    let best: string | null = null;
    let most = 0;
    for (const category of scoring.categories) {
      const n = counts.get(category) ?? 0;
      if (n > most) {
        best = category;
        most = n;
      }
    }
    return { score: null, category: best, message: best ?? '' };
  }
  let total = 0;
  for (const field of definition.fields) {
    const answer = answers[field.key];
    const values = Array.isArray(answer) ? answer : [answer];
    for (const value of values) {
      const points = typeof value === 'string' ? field.scoring?.[value] : undefined;
      if (typeof points === 'number') total += points;
    }
  }
  const range = scoring.ranges.find((r) => total >= r.from && total <= r.to);
  return {
    score: total,
    category: null,
    message: range?.result ?? (scoring.ranges.length === 0 ? `Your score: ${total}.` : ''),
    max: maxPoints(definition),
    title: range?.title ?? null,
    colour: range?.colour ?? null,
    button: range?.button ?? null,
  };
}
