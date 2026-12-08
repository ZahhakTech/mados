// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { askStudio, isStudio, judgeStudio, prepareStudio, studioProgress, studioTurn, type StudioState } from '../studio-run.ts';
import type { StudioAnswer } from '../studio.ts';
import { apart, type TenantDatabase } from '@mados/db';
import { DueEvent, cancelEvents, scheduleEvent, takeDue } from '@mados/engine';
import { ACCOUNT_PLAN_LIMIT, EXAMPLE_ID, Id, actingUser, changed, dbOf, invalid, json, kept, mayDo, notFound, one, placeOf, recordTool, rows, type Place, type RecordUndoTarget } from '@mados/record-core';
import { ToolError, sameValue, uuidv7, type AnyTool, type ToolCaller, type ToolContext, type ToolErrorBody } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { DRAFT, REPLY_MICROS, answerJson, askDraft, askModel, draftRefusal, holdRun, releaseRun } from '../ai-draft.ts';
import { nowIso, projectOut, type Deps } from '../deps.ts';
import { PROJECT_TYPES, SITE_FILE, SITE_PATH, pagePath, siteOf, writeJson, type Files, type SiteNode } from '../format.ts';
import { brandStyles, insertNewProject, isSite, requireSiteRoom } from '../new-project.ts';
import { SENDS_NOTHING, calendarByWords, draftedOf, gapsOf, imageWants, kindOf, minutesSaid, outlineFor, outlineSchema, pageBrief, pageNodes, placeholdersIn, promisesIn, reviewBrief, sectionsSchema, shaped, withLength, withoutPromises, type Drafted, type Sends, type PageGoal, type PageKind } from '../page-draft.ts';
import { checked, refuse, saveFiles } from '../save.ts';
import { Instant, Project } from '../schemas.ts';
import { startFiles } from '../starters.ts';
import { MODULE, PROJECT_KIND, draftOf, loadProject, requireProject, stateOf, undoTargets as projectUndoTargets } from '../store.ts';
import { checkLocks, projectOfInput } from './editor.ts';

const GENERATED_TYPES = ['website', 'funnel', 'store', 'blog'] as const;
const Money = z.object({ amountMicros: z.number().int(), currency: z.string() });
const MEDIA = 'ai.media.generate';
const IMAGE_MICROS = 40_000;
const MOST_IMAGES = 4;
const REQUEST_MS = 25_000;
const STUDIO_MODEL_MS = 150_000;
const STUDIO_CLAIM_MS = 200_000;
const STUDIO_RESCUE_MS = STUDIO_CLAIM_MS + 10_000;
const LEASE_MS = 20_000;
const RENEW_MS = 5_000;
const RESCUE_MS = LEASE_MS + 2_000;
const MOST_TRIES = 4;
const BACKOFF_MS = [15_000, 45_000, 120_000, 240_000] as const;
const PICTURE_TRIES = 3;
const LOCK_WAIT_MS = 60_000;
const MOST_RUNNING = 3;
const STEP_TOOL = 'sites.generations.step';
const FINISH_TOOL = 'sites.generations.finish';
const PICTURE_TOOL = 'sites.generations.picture';
const ANSWER_TOOL = 'sites.generations.answer';
const EDITOR_GENERATION = 'sites.editor.generation';
const STUDIO_RUN = 'sites.studio.run';
const SETTLE = 'ai.turns.settle';
const FINISH_BY_MS = 20_000;
const STEP_DUE = 'sites.generation.step';
const GENERATION_KIND = 'sites-generation';
const stepKey = (id: string) => `sites.generation:${id}`;
const PENDING_FORM = { signup: 'pending-signup', contact: 'pending-contact' } as const;
const SYSTEM_FONT = 'system-ui, -apple-system, Segoe UI, Roboto, Helvetica Neue, Arial, sans-serif';
const PLAIN_FONT = 'Helvetica, Arial, sans-serif';

const BOOKS = /(?<![-\w])(book|booking|bookings|appointments?|consultations?|consult|discovery call|strategy call|sessions?|check-up|visit)\b/i;
const pagesFor = (type: string, pages: number | undefined, prompt = '') => pages ?? (type === 'funnel' ? (BOOKS.test(prompt) ? 3 : 2) : 4);
const FREE = /(?<![-\w]|\bfeel )(free|complimentary)\b|\bno (charge|cost)\b|\bat no cost\b|\bwithout charge\b/i;
const priceText = (price: { amountMicros: number; currency: string }) => {
  try {
    return new Intl.NumberFormat('en-GB', { style: 'currency', currency: price.currency }).format(price.amountMicros / 1_000_000);
  } catch {
    return `${(price.amountMicros / 1_000_000).toFixed(2)} ${price.currency}`;
  }
};
const costOf = (pages: number) => ({ amountMicros: (1 + 2 * pages) * REPLY_MICROS + Math.min(MOST_IMAGES, 2 * pages) * IMAGE_MICROS, currency: 'USD' });

function addressFrom(said: unknown, index: number, taken: Set<string>): string {
  const raw = typeof said === 'string' ? said : '';
  let path = index === 0 ? '/' : `/${raw.toLowerCase().replace(/^\/+/, '').replace(/[^a-z0-9/._~-]+/g, '-').replace(/\/+/g, '/').replace(/(^[-/]+|[-/]+$)/g, '')}`;
  if (!SITE_PATH.test(path) || (path === '/' && index > 0)) path = `/page-${index + 1}`;
  let unique = path;
  for (let n = 2; taken.has(unique); n++) unique = `${path}-${n}`;
  taken.add(unique);
  return unique;
}

async function must(context: ToolContext, name: string, input: unknown): Promise<unknown> {
  const result = await context.tools.call(name, input);
  if (!result.ok) throw new ToolError(result.error);
  return result.data;
}

async function formFor(context: ToolContext, name: string, holders: readonly PageKind[], submitText: string, publish: boolean): Promise<string> {
  const contact = holders.includes('contact');
  const apply = holders.includes('sales');
  const fields = [
    { key: 'name', label: 'Your name', type: 'text', mapTo: 'contact.name', required: true },
    { key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true },
    ...(contact || apply || holders.includes('booking') ? [{ key: 'phone', label: 'Phone', type: 'phone', mapTo: 'contact.phone', required: false }] : []),
    ...(contact ? [{ key: 'message', label: 'How can we help?', type: 'text', multiline: true, mapTo: null, required: true }] : []),
    ...(apply ? [{ key: 'about', label: 'Tell us a little about yourself and what you want from this', type: 'text', multiline: true, mapTo: null, required: false }] : []),
  ];
  const { id } = (await must(context, 'sites.forms.create', { name: name.slice(0, 255), fields, ...(submitText ? { submitText: submitText.slice(0, 60) } : {}) })) as { id: string };
  if (!publish) return id;
  const live = await context.tools.call('sites.forms.update', { id, publish: true });
  if (!live.ok && live.error.code !== 'forbidden') throw new ToolError(live.error);
  return id;
}

async function requestHost(context: ToolContext): Promise<string | null> {
  return (await one<{ host: string | null }>(dbOf(context), "SELECT current_setting('mados.request_host', true) AS host"))?.host || null;
}

interface Bookable {
  id: string;
  name: string;
  minutes: number;
  link: string;
  sends: Sends;
  price: { amountMicros: number; currency: string } | null;
}

async function bookable(context: ToolContext, host: string | null): Promise<Bookable[]> {
  const listed = await context.tools.call('calendars.list', {});
  if (!listed.ok) return [];
  type Amount = { amountMicros: number; currency: string };
  const calendars = (
    listed.data as {
      calendars: { id: string; name: string; link: string; durationMinutes: number; confirmations?: { channel: string }[]; reminders?: { channel: string }[]; payment?: { price?: Amount | null; deposit?: Amount | null } | null }[];
    }
  ).calendars;
  return calendars.flatMap((c) => {
    const link = /^https?:/.test(c.link) ? c.link : host ? `https://${host}${c.link}` : null;
    const charged = [c.payment?.price, c.payment?.deposit].find((m): m is Amount => m != null && m.amountMicros > 0) ?? null;
    return link === null || !/^(https?:\/\/[^/]+)?\/book\//.test(c.link)
      ? []
      : [{ id: c.id, name: c.name, minutes: c.durationMinutes, link, sends: { confirm: (c.confirmations ?? []).map((x) => x.channel), remind: (c.reminders ?? []).map((x) => x.channel) }, price: charged }];
  });
}

interface Planned {
  id: string;
  title: string;
  path: string;
  kind: PageKind;
}

type GeneratedType = (typeof GENERATED_TYPES)[number];

interface RunState {
  type: GeneratedType;
  prompt: string;
  count: number;
  brand: Record<string, string>;
  host: string | null;
  business: string | null;
  name?: string | null;
  calendarId?: string | null;
  calendar: string | null;
  sends?: Sends;
  minutes?: number | null;
  notes?: string[];
  plan: Planned[] | null;
  drafts: (Drafted | null)[];
  reviewed: boolean[];
  done?: number;
  attempt: number;
  kept?: boolean;
  projectId: string | null;
  finished?: boolean;
  askedBy?: { kind: string; id: string } | null;
  mayPublish?: boolean;
  forms?: Record<string, string>;
  formWords?: string[];
  saved?: (string | null)[];
  pending?: (string | null)[];
  theirs?: string[];
  images?: Record<string, Record<string, string>>;
  pictured?: Record<string, 'made' | 'failed'>;
  missed?: string[];
  missedWhy?: string[];
  answers?: Record<string, string>;
  tries?: { unit: string; count: number; next: string } | null;
  failedPage?: number | null;
  claim?: { token: string; until: string } | null;
}

type TextUnit = { kind: 'outline' } | { kind: 'draft' | 'review'; page: number };
interface Want {
  page: number;
  index: number;
  prompt: string;
  key: string;
}
type Unit = TextUnit | { kind: 'setup' } | { kind: 'save'; page: number } | { kind: 'picture'; want: Want } | { kind: 'wait'; until: number } | { kind: 'finish' };

const isText = (unit: Unit): unit is TextUnit => unit.kind === 'outline' || unit.kind === 'draft' || unit.kind === 'review';
const unitKey = (unit: TextUnit) => (unit.kind === 'outline' ? 'outline' : `${unit.kind}-${unit.page}`);
const triesOf = (state: RunState, key: string) => (state.tries?.unit === key ? state.tries.count : 0);
const hashOf = (text: string) => createHash('sha256').update(text).digest('hex');
const withAt = <T>(list: readonly (T | null)[] | undefined, size: number, index: number, value: T | null): (T | null)[] => {
  const out: (T | null)[] = Array.from({ length: size }, (_, i) => list?.[i] ?? null);
  out[index] = value;
  return out;
};
const withoutKey = (answers: Record<string, string> | undefined, key: string): Record<string, string> => Object.fromEntries(Object.entries(answers ?? {}).filter(([k]) => k !== key));
const listed = (names: readonly string[]) => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1] ?? ''}`);

const turnOf = (id: string, state: RunState) => ({ id: `sites.generation:${id}:${state.attempt}`, maxCalls: Math.min(50, 2 * state.count + 3), hold: true });

const retried = (error: unknown) => error instanceof ToolError && (error.body.code === 'internal' || error.body.code === 'operation_in_progress');

const notMade = (error: ToolErrorBody) =>
  retried(new ToolError(error))
    ? 'the picture service was busy'
    : error.code === 'quota_exceeded'
      ? 'the Wallet could not pay for them'
      : error.code === 'forbidden' || error.code === 'approval_required'
        ? 'AI pictures are not allowed here'
        : 'the picture service turned them down';

function goalOf(state: RunState, index: number): PageGoal {
  const plan = state.plan ?? [];
  const page = plan[index];
  if (page === undefined) return { href: '', label: '', holds: null, place: 'hero' };
  const funnel = state.type === 'funnel';
  const next = funnel ? plan[index + 1] : undefined;
  const form = (which: keyof typeof PENDING_FORM): SiteNode => ({ type: 'form', props: { formId: PENDING_FORM[which] } });
  if (page.kind === 'booking') return state.calendar ? { href: '#book', label: 'Book now', holds: { type: 'calendar', props: { link: state.calendar } }, place: 'hero' } : { href: '#signup', label: 'Request a time', holds: form('signup'), place: 'hero' };
  if (funnel) {
    if (page.kind === 'thank-you') return next ? { href: '#next', label: 'Continue', holds: null, place: 'hero' } : { href: '', label: '', holds: null, place: 'hero' };
    if (page.kind === 'sales') return next && next.kind !== 'thank-you' ? { href: '#next', label: 'Get started', holds: null, place: 'hero' } : { href: '#signup', label: 'Apply now', holds: form('signup'), place: 'cta' };
    return { href: '#signup', label: 'Sign up', holds: form('signup'), place: 'hero' };
  }
  if (page.kind === 'contact') return { href: '#signup', label: 'Send', holds: form('contact'), place: 'hero' };
  if (page.kind === 'thank-you') return { href: '/', label: 'Back to the home page', holds: null, place: 'hero' };
  const towards = plan.find((p) => p.kind === 'booking')?.path ?? plan.find((p) => p.kind === 'contact')?.path ?? null;
  if (towards !== null && towards !== page.path) return { href: towards, label: 'Get in touch', holds: null, place: 'hero' };
  return { href: '#signup', label: 'Get in touch', holds: form('contact'), place: 'cta' };
}

const allReviewed = (state: RunState) => state.plan !== null && state.plan.every((_, page) => state.reviewed[page] === true);

function pictureWants(state: RunState): Want[] {
  const plan = state.plan ?? [];
  const theirs = new Set(state.theirs ?? []);
  return state.drafts
    .flatMap((drafted, page) => {
      const id = plan[page]?.id;
      if (drafted == null || id === undefined || theirs.has(id)) return [];
      return imageWants(shaped(drafted, goalOf(state, page)), goalOf(state, page)).map((w) => ({ page, ...w, key: `${id}:${w.index}` }));
    })
    .slice(0, MOST_IMAGES);
}

function nextUnit(state: RunState, now: number): Unit {
  if (state.plan === null) return { kind: 'outline' };
  if (state.projectId === null) return { kind: 'setup' };
  const pending = state.pending ?? [];
  const due = pending.findIndex((until) => typeof until === 'string' && Date.parse(until) <= now);
  if (due >= 0) return { kind: 'save', page: due };
  for (const page of state.plan.keys()) {
    if (state.drafts[page] == null) return { kind: 'draft', page };
    if (state.reviewed[page] !== true) return { kind: 'review', page };
  }
  const want = pictureWants(state).find((w) => state.pictured?.[w.key] === undefined);
  if (want) return { kind: 'picture', want };
  const until = pending.reduce<number | null>((soonest, at) => (typeof at === 'string' && (soonest === null || Date.parse(at) < soonest) ? Date.parse(at) : soonest), null);
  if (until !== null) return { kind: 'wait', until };
  return { kind: 'finish' };
}

function textUnitOf(state: RunState): TextUnit | null {
  if (state.plan === null) return { kind: 'outline' };
  for (const page of state.plan.keys()) {
    if (state.drafts[page] == null) return { kind: 'draft', page };
    if (state.reviewed[page] !== true) return { kind: 'review', page };
  }
  return null;
}

const PAGE_STATES = ['waiting', 'writing', 'written', 'reviewing', 'done', 'failed'] as const;
type PageState = (typeof PAGE_STATES)[number];

function progressOf(state: RunState, status: GenerationRow['status'], now?: number): { done: number; total: number; doing: string; pages: { id: string; title: string; path: string; state: PageState }[] } {
  const plan = state.plan ?? [];
  const wants = allReviewed(state) ? pictureWants(state) : [];
  const settled = wants.filter((w) => state.pictured?.[w.key] !== undefined).length;
  const total = 3 + 2 * (state.plan?.length ?? state.count) + wants.length;
  const counted = (state.plan ? 1 : 0) + (state.projectId ? 1 : 0) + state.drafts.filter((d) => d != null).length + state.reviewed.filter(Boolean).length + settled + (state.finished ? 1 : 0);
  const unit = status === 'running' && state.finished !== true ? nextUnit(state, 0) : null;
  const title = (page: number) => plan[page]?.title ?? `page ${page + 1}`;
  const waitingOn = (state.pending ?? []).findIndex((until) => typeof until === 'string');
  let doing =
    unit === null
      ? 'Done'
      : unit.kind === 'outline'
        ? 'Planning the pages'
        : unit.kind === 'setup'
          ? 'Setting up the project'
          : unit.kind === 'draft'
            ? `Writing ${title(unit.page)}`
            : unit.kind === 'review'
              ? `Reviewing ${title(unit.page)}`
              : unit.kind === 'picture'
                ? `Making the pictures (${settled + 1} of ${wants.length})`
                : unit.kind === 'wait' || unit.kind === 'save'
                  ? `Waiting to save ${title(waitingOn)}: someone is editing it`
                  : 'Putting the finishing touches';
  if (unit !== null && (isText(unit) ? state.tries?.unit === unitKey(unit) : unit.kind === 'picture' && state.tries?.unit === `picture-${unit.want.key}`)) doing = `${doing} (trying again shortly)`;
  if (unit !== null && now !== undefined && state.claim && Date.parse(state.claim.until) < now) doing = 'Resuming…';
  const pageState = (page: number): PageState => {
    if (status === 'failed' && state.failedPage === page) return 'failed';
    const reviewed = state.reviewed[page] === true;
    const pending = typeof state.pending?.[page] === 'string';
    if (reviewed) return pending ? 'reviewing' : 'done';
    const current = unit !== null && (unit.kind === 'draft' || unit.kind === 'review') && unit.page === page;
    if (state.drafts[page] != null) return current ? 'reviewing' : 'written';
    return current ? 'writing' : 'waiting';
  };
  return { done: status === 'done' ? total : Math.min(counted, total), total, doing, pages: plan.map((p, page) => ({ id: p.id, title: p.title, path: p.path, state: pageState(page) })) };
}

function withForms(nodes: SiteNode[], forms: ReadonlyMap<string, string>): SiteNode[] {
  return nodes.map((node) => {
    const pending = node.type === 'form' && typeof node.props?.['formId'] === 'string' ? forms.get(node.props['formId']) : undefined;
    const props = pending === undefined ? node.props : { ...node.props, formId: pending };
    return { ...node, ...(props === undefined ? {} : { props }), ...(node.children ? { children: withForms(node.children, forms) } : {}) };
  });
}

function pageText(state: RunState, index: number, year: string): string {
  const plan = state.plan ?? [];
  const page = plan[index];
  if (page === undefined) throw new Error(`a drafted project has no page ${index}`);
  const business = state.business ?? state.prompt.slice(0, 80);
  const funnel = state.type === 'funnel';
  const goal = goalOf(state, index);
  const logo = state.brand['logo'];
  const links = funnel ? [] : plan.filter((p) => p.path !== '/').slice(0, 5).map((p) => ({ label: p.title, href: p.path }));
  const header: SiteNode = { type: 'header', props: { name: business, ...(logo ? { logo } : {}), links, ...(funnel || goal.href === '' || goal.href.startsWith('#') ? {} : { buttonText: goal.label, buttonHref: goal.href }) } };
  const footer: SiteNode = { type: 'footer', props: { name: business, links, note: `© ${year} ${business}` } };
  const drafted = state.drafts[index];
  if (drafted == null) {
    const hero: SiteNode = { type: 'hero', props: { headline: page.title, subheadline: 'This page is being written with AI. It fills in here on its own in a minute or two.', layout: 'centered' } };
    return writeJson({ format: 1, kind: 'web', seo: { title: page.title }, body: [header, hero, footer] });
  }
  const forms = new Map(Object.entries(state.forms ?? {}));
  const images = new Map(Object.entries(state.images?.[page.id] ?? {}).map(([at, url]) => [Number(at), url] as const));
  let body = withForms(pageNodes(shaped(drafted, goal), goal, images, { header, footer }), forms);
  if (state.type === 'blog' && page.path === '/') body = [...body.slice(0, 2), { type: 'section', children: [{ type: 'posts', props: { limit: 10 } }] }, ...body.slice(2)];
  return writeJson({ format: 1, kind: 'web', seo: { title: drafted.title || page.title, ...(drafted.description ? { description: drafted.description } : {}) }, body });
}

function lengthOf(state: RunState, drafted: Drafted): Drafted {
  const said = minutesSaid(state.prompt);
  return said === null || state.minutes == null ? drafted : withLength(drafted, said, state.minutes);
}

interface TextAsk {
  brief: string;
  schema: Record<string, unknown>;
  apply: (answer: unknown) => void;
  thinking?: 'low';
}

async function textAsk(context: ToolContext, state: RunState, unit: TextUnit): Promise<TextAsk | null> {
  if (unit.kind === 'outline') {
    const calendars = await bookable(context, state.host);
    const asked = calendars.find((c) => c.id === state.calendarId);
    const names = asked ? [] : calendars.map((c) => c.name);
    return {
      brief: [
        `Plan a ${state.count}-page ${state.type} for this business. Answer with JSON alone, no code fences: { "name": "...", "business": "...", "pages": [{ "path": "/", "title": "...", "kind": "..." }, ...] }, exactly ${state.count} pages, the first at "/", each path lower-case words joined by hyphens.`,
        `name: what this ${state.type} is, in 2 to 6 plain words ending with "${state.type}" ("Whitening consultation funnel", "Family dental website"), as its list of projects shows it; not the business's name alone.`,
        'business: the business\'s own name as the description gives it; else 2 to 4 plain words naming what it is ("Career coaching", "Bookkeeping workshop"). Never an invented brand name, never the description itself.',
        ...(names.length > 1 && !asked
          ? [
              `calendar: the Calendar a booking page frames, the one whose name, length and price best fit what the description books (a free offer takes a free Calendar): ${calendars.map((c) => `${JSON.stringify(c.name)} (${c.minutes} min, ${c.price === null ? 'free' : priceText(c.price)})`).join(', ')}.`,
            ]
          : []),
        outlineFor(state.type, state.count),
        '',
        state.prompt,
      ].join('\n'),
      schema: outlineSchema(state.count, names),
      thinking: 'low',
      apply: (answer) => {
        const outline = answer as { name?: unknown; business?: unknown; calendar?: unknown; pages?: unknown };
        const listedPages = (Array.isArray(outline.pages) ? outline.pages : []).slice(0, state.count) as { path?: unknown; title?: unknown; kind?: unknown }[];
        if (listedPages.length === 0) throw new ToolError({ code: 'internal', message: 'The generation failed: the AI answered no pages.' });
        const short = (words: string) => (words.length <= 48 ? words : words.slice(0, 48).replace(/\s+\S*$/, ''));
        const plain = (words: unknown) => (typeof words === 'string' ? short(words.replace(/\s+/g, ' ').replace(/[\p{Cc}\p{Cf}]/gu, '').trim()) : '');
        state.business = plain(outline.business) || plain(state.prompt);
        const named = plain(outline.name);
        state.name = named || null;
        const taken = new Set<string>();
        state.plan = listedPages.map((p, i) => ({
          id: uuidv7(),
          title: typeof p.title === 'string' && p.title.trim() !== '' ? p.title.trim().slice(0, 120) : `Page ${i + 1}`,
          path: addressFrom(p.path, i, taken),
          kind: kindOf(p.kind, i, state.type),
        }));
        state.drafts = state.plan.map(() => null);
        state.reviewed = state.plan.map(() => false);
        const booking = state.plan.some((p) => p.kind === 'booking');
        const words = [state.prompt, ...state.plan.map((p) => p.title)].join(' ');
        const free = FREE.test(words);
        const pool = free && calendars.some((c) => c.price === null) ? calendars.filter((c) => c.price === null) : calendars;
        const chosen = !booking ? null : (asked ?? pool.find((c) => c.name === outline.calendar) ?? (pool.length === 1 ? pool[0] : calendarByWords(pool, words)) ?? null);
        state.calendar = chosen?.link ?? null;
        state.sends = chosen?.sends ?? SENDS_NOTHING;
        state.minutes = chosen?.minutes ?? null;
        const length = minutesSaid(state.prompt);
        state.notes = [
          ...(booking && chosen === null && calendars.length > 1 ? ['Several Calendars could fit, so the booking page asks for a time with a form. Put the Calendar it should show in its hero in the editor.'] : []),
          ...(chosen !== null && free && chosen.price !== null ? [`The pages offer it free, but the Calendar "${chosen.name}" charges ${priceText(chosen.price)} to book. Pick a free Calendar in the booking page's hero in the editor, or take the charge off the Calendar.`] : []),
          ...(chosen !== null && length !== null && length !== chosen.minutes ? [`The description says ${length} minutes, but the Calendar "${chosen.name}" books ${chosen.minutes}-minute visits, so the pages say ${chosen.minutes} minutes. Change the Calendar's length in its settings if ${length} minutes is right, then the pages' words.`] : []),
          ...(chosen !== null && !chosen.sends.confirm.includes('email') ? [`The Calendar "${chosen.name}" sends no confirmation email, so the pages promise none. Turn one on in its settings to send one.`] : []),
        ];
      },
    };
  }
  const plan = state.plan ?? [];
  const page = plan[unit.page];
  if (page === undefined) return null;
  if (unit.kind === 'draft') {
    return {
      brief: pageBrief({ type: state.type, kind: page.kind, title: page.title, path: page.path, prompt: state.prompt, business: state.business ?? '', goal: goalOf(state, unit.page), pages: plan, minutes: state.minutes ?? null }),
      schema: sectionsSchema(),
      apply: (answer) => {
        const drafted = draftedOf(answer);
        if (drafted === null) throw new ToolError({ code: 'internal', message: `The generation failed: the AI answered ${page.title} with no sections.` });
        state.drafts[unit.page] = lengthOf(state, drafted);
      },
    };
  }
  const draft = state.drafts[unit.page];
  if (draft == null) return null;
  const allowed = state.sends ?? SENDS_NOTHING;
  const gaps = [...gapsOf(draft), ...promisesIn(draft, allowed).map((t) => `it promises a message nothing sends ("${t.slice(0, 160)}"): take it out`)];
  return {
    brief: reviewBrief({ kind: page.kind, prompt: state.prompt, draft, gaps, minutes: state.minutes ?? null }),
    schema: sectionsSchema(),
    apply: (answer) => {
      state.drafts[unit.page] = lengthOf(state, withoutPromises(draftedOf(answer) ?? draft, allowed));
      state.reviewed[unit.page] = true;
    },
  };
}

function stoppedBy(error: unknown, state: RunState, unit: Unit, tries: number): string {
  const title = (page: number) => state.plan?.[page]?.title ?? `page ${page + 1}`;
  const at =
    unit.kind === 'outline'
      ? 'planning the pages'
      : unit.kind === 'setup'
        ? 'setting up the project'
        : unit.kind === 'draft'
          ? `writing ${title(unit.page)}`
          : unit.kind === 'review'
            ? `reviewing ${title(unit.page)}`
            : unit.kind === 'save'
              ? `saving ${title(unit.page)}`
              : unit.kind === 'picture'
                ? 'making the pictures'
                : 'finishing';
  const body = error instanceof ToolError ? error.body : null;
  const said = body
    ? (body.message.match(/[^.!?]+[.!?]*/g) ?? [])
        .filter((sentence) => !/^\s*Nothing was (kept|charged|saved)\b/.test(sentence))
        .join('')
        .trim()
    : '';
  const why =
    isText(unit) && retried(error) && tries > 0
      ? `the AI service could not answer after ${tries} ${tries === 1 ? 'try' : 'tries'}.`
      : body?.code === 'not_found' && state.projectId !== null
        ? 'its project was deleted, so there was nowhere to save the pages.'
        : said
          ? said.replace(/[.!]?$/, '.')
          : 'something went wrong on our side.';
  const made = (state.plan ?? []).flatMap((p, page) => (state.drafts[page] != null && typeof state.pending?.[page] !== 'string' ? [p.title] : []));
  const kept =
    made.length > 0
      ? `${listed(made)} ${made.length === 1 ? 'is' : 'are'} written, saved and charged; Retry finishes the rest.`
      : state.plan === null
        ? 'Nothing was made or charged; Retry starts it again.'
        : state.projectId === null
          ? `Its plan of the pages is kept${state.kept === true ? ' and charged' : ''}; Retry goes on from there.`
          : `The project and its pages are set up${state.kept === true ? ', and its plan is charged' : ''}; Retry writes them.`;
  console.warn(JSON.stringify({ message: 'sites.generation stopped', unit: unit.kind, tries, error: body ?? String(error instanceof Error ? (error.stack ?? error.message) : error) }));
  return `It stopped ${at}: ${why} ${kept}`.slice(0, 2000);
}

export interface GenerationRow {
  id: string;
  status: 'running' | 'done' | 'failed' | 'discarded';
  name: string;
  state: RunState | StudioState;
  user_id: string | null;
  project_id: string | null;
  error: string | null;
  version: string;
  created_at: Date;
  updated_at: Date;
}

const GENERATION = 'SELECT id, status, name, state, user_id, project_id, error, version::text AS version, created_at, updated_at FROM sites_generations';
const RETURNING = 'RETURNING id, status, name, state, user_id, project_id, error, version::text AS version, created_at, updated_at';

const Generation = z.object({
  id: Id,
  status: z.enum(['running', 'done', 'failed', 'discarded']),
  name: z.string(),
  type: z.enum(GENERATED_TYPES),
  done: z.number().int(),
  total: z.number().int(),
  doing: z.string(),
  error: z.string().nullable(),
  notes: z.array(z.string()),
  projectId: Id.nullable(),
  pages: z.array(z.object({ id: Id, title: z.string(), path: z.string(), state: z.enum(PAGE_STATES) })),
  createdAt: Instant,
  updatedAt: Instant,
});

function plainNote(note: string): string {
  const pictures = /^(\d+) of (\d+) pictures could not be made \(/.exec(note);
  return pictures ? `Pictures couldn't be made just now (${pictures[1]} of ${pictures[2]}); add one in the editor or retry.` : note;
}

export function generationOut(row: GenerationRow, now?: number): z.input<typeof Generation> {
  const progress = isStudio(row.state) ? { ...studioProgress(row.state), pages: [] } : progressOf(row.state, row.status, now);
  return {
    id: row.id,
    status: row.status,
    name: row.name,
    type: row.state.type,
    ...progress,
    doing: row.status === 'running' ? progress.doing : row.status === 'done' ? 'Done' : row.status === 'failed' ? 'Stopped' : 'Discarded',
    error: row.error,
    notes: isStudio(row.state) ? [] : (row.state.notes ?? []).map(plainNote),
    projectId: row.project_id,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

const loggedOf = (row: Pick<GenerationRow, 'status' | 'name' | 'project_id' | 'error'>) => ({ status: row.status, name: row.name, projectId: row.project_id, error: row.error });

export async function requireGeneration(db: ClientBase, place: Place, id: string, lock = false): Promise<GenerationRow> {
  const row = await one<GenerationRow>(db, `${GENERATION} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3${lock ? ' FOR UPDATE' : ''}`, [place.subAccountId, place.accountId, id]);
  if (!row) throw notFound();
  return row;
}

async function queueOn(db: ClientBase, id: string): Promise<void> {
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('sites.generation:' || $1, 0))`, [id]);
}

export async function startStudioRun(deps: Deps, context: ToolContext, place: Place, state: StudioState): Promise<GenerationRow> {
  const db = dbOf(context);
  const id = uuidv7();
  const made = await one<GenerationRow>(
    db,
    `INSERT INTO sites_generations (sub_account_id, account_id, id, status, name, state, user_id, project_id, created_at, updated_at) VALUES ($1, $2, $3, 'running', $4, $5, $6, $7, $8, $8) ${RETURNING}`,
    [place.subAccountId, place.accountId, id, state.request.replace(/\s+/g, ' ').trim().slice(0, 200), JSON.stringify(state), actingUser(context.tenant), state.projectId, nowIso(deps)],
  );
  if (!made) throw new Error('a new studio run came back empty');
  changed(context, GENERATION_KIND, id, null, { value: loggedOf(made), version: 1 });
  await planStep(db, id, deps.now());
  return made;
}

export async function endStudioRun(deps: Deps, context: ToolContext, place: Place, before: GenerationRow, state: StudioState): Promise<GenerationRow> {
  const row = await one<GenerationRow>(
    dbOf(context),
    `UPDATE sites_generations SET status = 'done', state = $4, error = NULL, updated_at = $5 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 ${RETURNING}`,
    [place.subAccountId, place.accountId, before.id, JSON.stringify(state), nowIso(deps)],
  );
  if (!row) throw new Error('a studio run being ended came back empty');
  return row;
}

export function generationUndoTargets(deps: Deps): Readonly<Record<string, RecordUndoTarget>> {
  const projects = projectUndoTargets(deps.now)[PROJECT_KIND];
  if (!projects) throw new Error('the Sites project undo target is missing');
  const locked = (db: ClientBase, place: Place, id: string) => one<GenerationRow>(db, `${GENERATION} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE`, [place.subAccountId, place.accountId, id]);
  const bump = async (db: ClientBase, place: Place, id: string, state: StudioState) => {
    const row = await one<{ version: string }>(db, 'UPDATE sites_generations SET state = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version', [place.subAccountId, place.accountId, id, JSON.stringify(state)]);
    return Number(row?.version ?? 0);
  };
  return {
    [GENERATION_KIND]: {
      includes: [SETTLE],
      async lockVersion(db, place, id) {
        await queueOn(db, id);
        const row = await locked(db, place, id);
        return row ? Number(row.version) : null;
      },
      async restore(db, place, id, state) {
        const row = await locked(db, place, id);
        const run = row && isStudio(row.state) ? row.state : null;
        if (row && run?.undone) return { version: await bump(db, place, id, run) };
        if (state !== null) throw new ToolError({ code: 'invalid_input', message: 'This AI ask was undone and cannot be brought back: ask again.' });
        if (!row) throw new Error(`AI run ${id} is gone`);
        if (run && row.status === 'done' && typeof run.savedVersion === 'number' && run.result) {
          const at = nowIso(deps);
          const project = await loadProject(db, place, run.projectId, at, { lock: true, trash: true });
          if (!project) throw new ToolError({ code: 'invalid_input', message: 'The Site this AI ask changed is gone, so nothing was undone.' });
          if (project.draft_version !== run.savedVersion) {
            const newer = await one<{ note: string }>(db, 'SELECT note FROM sites_versions WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 AND version = $4', [place.subAccountId, place.accountId, project.id, project.draft_version]);
            const what = newer?.note ? ` ("${newer.note.slice(0, 80)}")` : '';
            throw new ToolError({
              code: 'invalid_input',
              message: `The Site changed after this AI ask saved version ${run.savedVersion}: its draft is now version ${project.draft_version}${what}, so nothing was undone. To go back to before the ask, restore version ${run.result.before} in Version history.`,
            });
          }
          const was = draftOf(stateOf(project));
          const back = { ...was, draftVersion: run.result.before };
          const put = await projects.restore(db, place, project.id, back);
          return {
            version: await bump(db, place, id, { ...run, undone: true }),
            alsoChanged: [{ recordKind: PROJECT_KIND, recordId: project.id, before: json(was), after: json(back), versionBefore: Number(project.row_version), versionAfter: put.version }],
          };
        }
        const gone = await one<{ version: string }>(db, 'DELETE FROM sites_generations WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version', [place.subAccountId, place.accountId, id]);
        if (!gone) throw new Error(`AI run ${id} is gone`);
        await cancelEvents(db, stepKey(id));
        return { version: Number(gone.version) + 1 };
      },
      async describe(db, place, id) {
        const row = await one<{ status: string }>(db, 'SELECT status FROM sites_generations WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, id]);
        return row?.status === 'failed' || row?.status === 'discarded' ? 'the AI ask has ended without changing the Site, so there is nothing to undo' : '';
      },
      async afterUndo(context, _place, items) {
        for (const item of items) await context.tools.call(SETTLE, { turnId: studioTurn(item.recordId), charge: false });
      },
    },
  };
}

async function planStep(db: ClientBase, id: string, now: number, at = now): Promise<void> {
  await scheduleEvent(db, { key: stepKey(id), type: STEP_DUE, recordKind: GENERATION_KIND, recordId: id, data: { generationId: id }, at: new Date(Math.max(at, now)), now, tool: STEP_TOOL });
}

interface StepOut {
  generation: z.input<typeof Generation> | null;
  skipped: string | null;
}

const idle = (context: ToolContext, skipped: string): StepOut => (context.activity.recorded ? { generation: null, skipped } : kept(context, { generation: null, skipped }));

export function generateTools(deps: Deps & { db?: Pick<TenantDatabase, 'withTenantClient'> }): AnyTool[] {
  const save = async (context: ToolContext, place: Place, before: GenerationRow, next: { status: GenerationRow['status']; state: RunState | StudioState; error: string | null }): Promise<GenerationRow> => {
    const row = await one<GenerationRow>(
      dbOf(context),
      `UPDATE sites_generations SET status = $4, state = $5, error = $6, project_id = $7, name = $8, version = version + 1, updated_at = $9
        WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 ${RETURNING}`,
      [place.subAccountId, place.accountId, before.id, next.status, JSON.stringify(next.state), next.error, next.state.projectId, ((isStudio(next.state) ? null : (next.state.name ?? next.state.business)) ?? before.name).slice(0, 200), nowIso(deps)],
    );
    if (!row) throw new Error('a generation being saved came back empty');
    if (!sameValue(loggedOf(before), loggedOf(row))) changed(context, GENERATION_KIND, row.id, { value: loggedOf(before), version: Number(before.version) }, { value: loggedOf(row), version: Number(row.version) });
    return row;
  };

  const drop = async (context: ToolContext, id: string, state: RunState): Promise<void> => {
    const dropped = await context.tools.call(SETTLE, { turnId: turnOf(id, state).id, charge: false });
    if (!dropped.ok) throw new ToolError(dropped.error);
  };

  const settleTry = async (context: ToolContext, id: string, state: RunState): Promise<void> => {
    const settled = await context.tools.call(SETTLE, { turnId: turnOf(id, state).id, charge: state.kept === true });
    if (!settled.ok) throw new ToolError(settled.error);
  };

  const tell = (context: ToolContext, row: GenerationRow): void => {
    if (row.status !== 'done' && row.status !== 'failed') return;
    context.activity.event({
      type: row.status === 'done' ? 'sites.generation.done' : 'sites.generation.failed',
      schemaVersion: 1,
      data: {
        generationId: row.id,
        projectId: row.project_id,
        ...(row.user_id === null
          ? {}
          : { notify: { userIds: [row.user_id], title: row.status === 'done' ? `Your draft "${row.name}" is ready` : `Drafting "${row.name}" stopped`, body: row.status === 'done' ? ['Every page is written and reviewed. Open it in Sites to edit and publish.', ...(isStudio(row.state) ? [] : (row.state.notes ?? []))].join(' ') : (row.error ?? 'Open Sites to retry it.') } }),
      },
    });
  };

  const note = (state: RunState, words: string): void => {
    state.notes = [...(state.notes ?? []), words];
  };

  const madeFor = (row: GenerationRow, state: RunState) => state.askedBy ?? (row.user_id === null ? undefined : { kind: 'user', id: row.user_id });

  const savePage = async (context: ToolContext, place: Place, row: GenerationRow, state: RunState, index: number, summary: string): Promise<'saved' | 'locked' | 'theirs'> => {
    const plan = state.plan ?? [];
    const page = plan[index];
    if (page === undefined || state.projectId === null) throw new Error(`a drafted project has no page ${index} to save`);
    const db = dbOf(context);
    const now = nowIso(deps);
    const project = await requireProject(db, place, state.projectId, now, { lock: true });
    const path = pagePath(page.id);
    const current = project.files[path];
    const saved = state.saved?.[index] ?? null;
    if ((state.theirs ?? []).includes(page.id) || current === undefined || (saved !== null && hashOf(current) !== saved)) {
      state.pending = withAt(state.pending, plan.length, index, null);
      if (!(state.theirs ?? []).includes(page.id)) state.theirs = [...(state.theirs ?? []), page.id];
      state.reviewed[index] = true;
      return 'theirs';
    }
    try {
      await checkLocks(context, db, place, project.id, [page.id], now, madeFor(row, state));
    } catch (error) {
      if (!(error instanceof ToolError) || error.body.code !== 'invalid_input') throw error;
      state.pending = withAt(state.pending, plan.length, index, new Date(deps.now() + LOCK_WAIT_MS).toISOString());
      return 'locked';
    }
    const text = pageText(state, index, now.slice(0, 4));
    if (text === current) {
      state.saved = withAt(state.saved, plan.length, index, hashOf(current));
      state.pending = withAt(state.pending, plan.length, index, null);
      return 'saved';
    }
    const after = await saveFiles(context, db, place, project, { ...project.files, [path]: text }, now, { summary });
    state.saved = withAt(state.saved, plan.length, index, hashOf(after.files[path] ?? text));
    state.pending = withAt(state.pending, plan.length, index, null);
    return 'saved';
  };

  const keptTheirs = (state: RunState, index: number, what: string) => note(state, `${state.plan?.[index]?.title ?? 'A page'} was changed in the editor while the AI worked on it, so ${what} was not saved over it.`);

  const formWords = async (context: ToolContext, state: RunState, index: number): Promise<void> => {
    const goal = goalOf(state, index);
    const which = goal.holds?.type === 'form' ? goal.holds.props?.['formId'] : undefined;
    if (typeof which !== 'string' || (state.formWords ?? []).includes(which)) return;
    state.formWords = [...(state.formWords ?? []), which];
    const formId = state.forms?.[which];
    const words = (state.drafts[index]?.sections ?? []).map((s) => (typeof s['buttonText'] === 'string' ? s['buttonText'].trim() : '')).find((w) => w !== '');
    if (formId === undefined || words === undefined) return;
    await context.tools.call('sites.forms.update', { id: formId, submitText: words.slice(0, 60), ...(state.mayPublish === true ? { publish: true } : {}) });
  };

  const afterText = async (context: ToolContext, place: Place, row: GenerationRow, state: RunState, unit: TextUnit): Promise<void> => {
    if (unit.kind === 'outline') return;
    const page = state.plan?.[unit.page];
    if (page === undefined) return;
    if (unit.kind === 'draft') await formWords(context, state, unit.page);
    const saved = await savePage(context, place, row, state, unit.page, unit.kind === 'draft' ? `AI wrote ${page.title}` : `AI reviewed ${page.title}`);
    if (saved === 'theirs') keptTheirs(state, unit.page, unit.kind === 'draft' ? "the AI's draft" : "the AI's review");
  };

  const setup = async (context: ToolContext, place: Place, state: RunState): Promise<void> => {
    const db = dbOf(context);
    const plan = state.plan ?? [];
    const business = state.business ?? state.prompt.slice(0, 80);
    const goals = plan.map((_, i) => goalOf(state, i));
    for (const [which, label] of [[PENDING_FORM.signup, 'sign-up'], [PENDING_FORM.contact, 'contact']] as const) {
      if (state.forms?.[which] !== undefined) continue;
      const holding = plan.flatMap((_, i) => (goals[i]?.holds?.type === 'form' && goals[i].holds.props?.['formId'] === which ? [i] : []));
      if (holding.length === 0) continue;
      const words = holding.flatMap((i) => (state.drafts[i]?.sections ?? []).map((s) => (typeof s['buttonText'] === 'string' ? s['buttonText'].trim() : '')).filter(Boolean));
      const first = holding[0] ?? 0;
      const id = await formFor(context, `${business}: ${label}`, holding.map((i) => plan[i]?.kind ?? 'landing'), words[0] ?? goals[first]?.label ?? '', state.mayPublish === true);
      state.forms = { ...(state.forms ?? {}), [which]: id };
      if (words.length > 0) state.formWords = [...(state.formWords ?? []), which];
    }
    const id = uuidv7();
    const now = nowIso(deps);
    const files: Files = startFiles(state.type, business, id, state.brand);
    const site = siteOf(files);
    for (const entry of site.pages) delete files[pagePath(entry.id)];
    const texts = plan.map((_, i) => pageText(state, i, now.slice(0, 4)));
    for (const [i, page] of plan.entries()) files[pagePath(page.id)] = texts[i] ?? '';
    files[SITE_FILE] = writeJson({ ...site, pages: plan.map((p) => ({ id: p.id, name: p.title, path: p.path })), notFound: null });
    checked(files);
    await insertNewProject(context, db, place, id, { name: state.name ?? business, type: state.type, origin: { kind: 'blank' } }, files, now);
    state.projectId = id;
    state.saved = texts.map(hashOf);
    state.pending = plan.map(() => null);
    state.theirs = [];
  };

  const saveAgain = async (context: ToolContext, place: Place, row: GenerationRow, state: RunState, index: number): Promise<void> => {
    const page = state.plan?.[index];
    const saved = await savePage(context, place, row, state, index, `AI wrote ${page?.title ?? 'a page'}`);
    if (saved === 'theirs') keptTheirs(state, index, "the AI's version");
  };

  const pictureAsk = (state: RunState, want: Want) => ({
    prompt: `${want.prompt} A real photograph for the website of ${state.business ?? state.prompt.slice(0, 80)}: natural light, true to life, no text, letters or logos.`.slice(0, 4_000),
    name: `${state.plan?.[want.page]?.title ?? 'Picture'}.png`.slice(0, 255),
  });

  const takePicture = async (context: ToolContext, place: Place, row: GenerationRow, state: RunState, want: Want, url: string | null, why: string | null): Promise<void> => {
    const page = state.plan?.[want.page];
    if (page === undefined) return;
    if (url === null) {
      state.pictured = { ...(state.pictured ?? {}), [want.key]: 'failed' };
      state.missed = [...(state.missed ?? []), want.key];
      if (why !== null) state.missedWhy = [...(state.missedWhy ?? []), why];
      return;
    }
    state.pictured = { ...(state.pictured ?? {}), [want.key]: 'made' };
    state.images = { ...(state.images ?? {}), [page.id]: { ...(state.images?.[page.id] ?? {}), [String(want.index)]: url } };
    const saved = await savePage(context, place, row, state, want.page, `AI added a picture to ${page.title}`);
    if (saved === 'theirs') note(state, `A picture made for ${page.title} is in the media library: the page was changed in the editor, so it was not put on it.`);
  };

  const hardRefusal = (error: unknown): Error => (error instanceof ToolError ? (error.body.code === 'invalid_input' ? error : draftRefusal(error.body)) : error instanceof Error ? error : new Error(String(error)));

  const work = async (context: ToolContext, place: Place, row: GenerationRow, budget: number, finishBy: number, background: boolean): Promise<{ row: GenerationRow; at: number }> => {
    const state = structuredClone(row.state as RunState);
    const started = deps.now();
    let at = deps.now();
    while (deps.now() - started < budget && !(background && state.plan !== null)) {
      const unit = textUnitOf(state);
      if (unit === null) break;
      const ask = await textAsk(context, state, unit);
      if (ask === null) break;
      try {
        ask.apply(await askDraft(context.tools, { brief: ask.brief, schema: ask.schema, turn: turnOf(row.id, state), ...(ask.thinking === undefined ? {} : { thinking: ask.thinking }) }));
      } catch (error) {
        if (!retried(error)) throw hardRefusal(error);
        const next = deps.now() + BACKOFF_MS[0];
        state.tries = { unit: unitKey(unit), count: 1, next: new Date(next).toISOString() };
        at = next;
        break;
      }
      state.tries = null;
      state.kept = true;
    }
    if (state.plan !== null && state.projectId === null) await setup(context, place, state);
    if (state.projectId !== null && state.tries == null && nextUnit(state, deps.now()).kind === 'finish' && deps.now() - started < finishBy) {
      await save(context, place, row, { status: 'running', state, error: null });
      const finished = await context.tools.call(FINISH_TOOL, { id: row.id, background: false });
      if (!finished.ok) throw new ToolError(finished.error);
      return { row: await requireGeneration(dbOf(context), place, row.id, true), at };
    }
    return { row: await save(context, place, row, { status: 'running', state, error: null }), at };
  };

  const generate = recordTool({
    name: 'sites.projects.generate',
    title: 'Draft a project with AI',
    askedAs: ['make a website with AI', 'draft a website', 'generate a website', 'write my website', 'AI website builder', 'make a one-page website', 'build me a website from a description'],
    description:
      "Drafts a whole project with AI from a description or notes (prompt). Call it with confirm: true to draft; without confirm it only answers the most it can cost and makes nothing. It plans an outline of `pages` pages (a funnel 2, anything else 4, unless given), each with its kind (an opt-in, sales, webinar, booking or thank-you step; a home, services, about or contact page), makes the project at once with every page listed, then writes each page as conversion sections (a hero with one call to action, features, steps, an FAQ, a closing call to action, and proof, pricing or a guarantee only where the description gives them) in the Brand's colours and fonts and reviews it, saving each into the project as it is made. A page that asks for sign-ups holds a real form mapped to the Contact (a funnel's form goes on to its next step), a booking page frames the booking page of the Calendar whose name fits the description, and up to 4 pictures are made with AI and kept in the media library. With confirm it answers the project when the run is done within the request; a longer run, or one asked with background (answered as soon as the project is made, after the outline), answers its generation as running and goes on in the background (sites.generations.get shows each page's progress; its User is told when it is done or stopped), at most 3 at once in a Sub-account. Only what is delivered is charged: its AI text once a try, when the draft is done or when it stops or is discarded having written something (what it wrote stays saved in the project), and each picture as it is made. A run that stops keeps the project and every page it wrote, and sites.generations.retry goes on from where it stopped. It never publishes.",
    input: z.object({
      type: z.enum(GENERATED_TYPES),
      prompt: z.string().trim().min(1).max(10_000),
      pages: z.number().int().min(1).max(20).optional(),
      calendarId: Id.optional(),
      confirm: z.boolean().optional(),
      background: z.boolean().optional(),
    }),
    output: z.object({ cost: Money, project: Project.nullable(), generation: Generation.nullable(), reservationId: Id.nullable() }),
    tables: ['sites_projects', 'sites_versions', 'sites_forms', 'sites_generations', 'engine.scheduled_event'],
    actionClass: 'irreversible',
    permission: { module: MODULE, action: 'create' },
    includes: ['brands.theme.get', DRAFT, 'calendars.list', 'sites.forms.create', 'sites.forms.update', FINISH_TOOL, SETTLE, ACCOUNT_PLAN_LIMIT],
    spends: {
      estimate: (input) => {
        const pages = pagesFor(input.type, input.pages, input.prompt);
        return input.confirm === true ? { ...costOf(pages), description: `Drafting a ${pages}-page ${input.type} with AI` } : { amountMicros: 0, currency: 'USD', description: 'The cost of drafting, answered without spending' };
      },
    },
    examples: [{ type: 'website' as const, prompt: 'A 4-page website for a plumbing business in Lyon', pages: 4 }],
    handler: async (input, context) => {
      if (!(PROJECT_TYPES as readonly string[]).includes(input.type)) refuse([{ path: 'type', message: `There is no project type "${input.type}".` }]);
      const count = pagesFor(input.type, input.pages, input.prompt);
      const cost = costOf(count);
      if (input.confirm !== true) return kept(context, { cost, project: null, generation: null, reservationId: null });
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const host = await requestHost(context);
      if (input.calendarId !== undefined && !(await bookable(context, host)).some((c) => c.id === input.calendarId)) throw invalid('calendarId', 'Choose a Calendar here that has a booking page (calendars.list).');
      const running = await one<{ n: string }>(db, "SELECT count(*) AS n FROM sites_generations WHERE sub_account_id = $1 AND account_id = $2 AND status = 'running' AND state->>'kind' IS DISTINCT FROM 'studio'", [place.subAccountId, place.accountId]);
      if (Number(running?.n ?? 0) >= MOST_RUNNING) throw invalid('confirm', `${MOST_RUNNING} drafts are being written here already; start this one when one of them is done (sites.generations.list).`);
      if (isSite(input.type)) await requireSiteRoom(context, db, place, 'type');
      const hold = await holdRun(context, 1 + 2 * count);
      const brand = await brandStyles(context);
      for (const font of ['font.body', 'font.heading']) if (brand[font] === undefined || brand[font] === PLAIN_FONT) brand[font] = SYSTEM_FONT;
      const state: RunState = {
        type: input.type,
        prompt: input.prompt,
        count,
        brand,
        host,
        business: null,
        calendarId: input.calendarId ?? null,
        calendar: null,
        plan: null,
        drafts: [],
        reviewed: [],
        attempt: 1,
        projectId: null,
        askedBy: { kind: context.tenant.principal.kind, id: context.tenant.principal.id },
        mayPublish: await mayDo(context, place, MODULE, 'publish'),
      };
      const id = uuidv7();
      const made = await one<GenerationRow>(
        db,
        `INSERT INTO sites_generations (sub_account_id, account_id, id, status, name, state, user_id, created_at, updated_at) VALUES ($1, $2, $3, 'running', $4, $5, $6, $7, $7) ${RETURNING}`,
        [place.subAccountId, place.accountId, id, input.prompt.replace(/\s+/g, ' ').trim().slice(0, 200), JSON.stringify(state), actingUser(context.tenant), nowIso(deps)],
      );
      if (!made) throw new Error('a new generation came back empty');
      changed(context, GENERATION_KIND, id, null, { value: loggedOf(made), version: 1 });
      const { row, at } = await work(context, place, made, REQUEST_MS, FINISH_BY_MS, input.background === true);
      if (row.status === 'running') await planStep(db, id, deps.now(), at);
      releaseRun(context, `generate:${id}`, hold);
      const project = row.status === 'done' && row.project_id !== null ? projectOut(deps, await requireProject(db, place, row.project_id, nowIso(deps))) : null;
      return { cost, project, generation: generationOut(row, deps.now()), reservationId: hold };
    },
  });

  const finish = recordTool({
    name: FINISH_TOOL,
    title: 'Deliver a project drafted with AI',
    description:
      "Only as part of drafting a project with AI: once every page is written, reviewed and saved and its pictures made, charges the draft's AI text once (ai.turns.settle), marks the draft done with what is left for the person (pictures not made, placeholders to fill) and, for a run in the background, tells its User. It asks no AI and makes nothing.",
    input: z.object({ id: Id, background: z.boolean() }),
    output: z.object({ projectId: Id }),
    tables: ['sites_generations'],
    actionClass: 'irreversible',
    undo: { none: 'The draft goes to the trash with sites.projects.delete; what its AI text cost stays charged.' },
    permission: { module: MODULE, action: 'create' },
    nestedIn: ['sites.projects.generate', STEP_TOOL],
    includes: [SETTLE],
    examples: [{ id: EXAMPLE_ID, background: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await requireGeneration(db, place, input.id, true);
      if (isStudio(before.state) || before.status !== 'running' || before.state.projectId === null || before.state.finished === true) throw invalid('id', 'This draft is not waiting to be finished.');
      const state = structuredClone(before.state);
      const projectId = state.projectId;
      if (projectId === null) throw invalid('id', 'This draft is not waiting to be finished.');
      const charged = await context.tools.call(SETTLE, { turnId: turnOf(before.id, state).id, charge: true });
      if (!charged.ok) throw new ToolError(charged.error);
      const blanks = state.drafts.reduce((n, d) => n + (d == null ? 0 : placeholdersIn(d)), 0);
      const missed = state.missed ?? [];
      const wanted = pictureWants(state).length;
      state.notes = [
        ...(state.notes ?? []),
        ...(missed.length ? [`${missed.length} of ${wanted} pictures could not be made: ${listed([...new Set(state.missedWhy ?? [])]) || 'the picture service was busy'}. Add one in the editor or retry.`] : []),
        ...(blanks ? [`Fill the ${blanks} placeholder${blanks === 1 ? '' : 's'} in square brackets (a phone number, a date) before you publish.`] : []),
      ];
      state.finished = true;
      state.claim = null;
      state.tries = null;
      const row = await save(context, place, before, { status: 'done', state, error: null });
      if (input.background) tell(context, row);
      return { projectId };
    },
  });

  const keepAnswer = async (context: ToolContext, id: string, key: string, token: string, answer: string): Promise<boolean> => {
    const place = placeOf(context.tenant);
    const updated = await dbOf(context).query(
      `UPDATE sites_generations SET state = jsonb_set(state, '{answers}', coalesce(state->'answers', '{}'::jsonb) || jsonb_build_object($4::text, $5::text))
        WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND status = 'running' AND state->>'kind' IS DISTINCT FROM 'studio' AND state->'claim'->>'token' = $6`,
      [place.subAccountId, place.accountId, id, key, answer, token],
    );
    return (updated.rowCount ?? 0) > 0;
  };

  const picture = recordTool({
    name: PICTURE_TOOL,
    title: 'Make a picture for a project drafted with AI',
    description:
      "Only as part of drafting a project with AI in the background: makes one picture a drafted page asks for through ai.media.generate as the Sub-account, kept in the media library, keeps its address on the run and answers it, and the step puts it on its page. Kept only while the run is still that step's (token, its claim): for a step taken over, or whose run ended, the call fails, so the picture is neither kept nor charged. Called from the step's work outside its transaction, so the draft waits on nothing while the picture is made.",
    input: z.object({ id: Id, key: z.string().min(1).max(200), token: z.string().min(1).max(200), prompt: z.string().trim().min(1).max(4_000), name: z.string().trim().min(1).max(255) }),
    output: z.object({ url: z.string() }),
    tables: ['ai_calls', 'media_files', 'media_file_versions', 'sites_generations'],
    actionClass: 'irreversible',
    undo: { none: 'The picture stays in the media library and what it cost stays charged; delete the file to remove it.' },
    principals: ['system'],
    permission: { module: MODULE, action: 'create' },
    nestedIn: [STEP_TOOL],
    platformCalls: [MEDIA],
    examples: [{ id: EXAMPLE_ID, key: 'picture-1-home:0', token: EXAMPLE_ID, prompt: 'A plumber fixing a kitchen sink, in natural light.', name: 'Home.png' }],
    handler: async (input, context) => {
      const made = await context.tools.call(MEDIA, { prompt: input.prompt, name: input.name });
      if (!made.ok) throw new ToolError(made.error);
      const url = (made.data as { file: { publicUrl?: unknown } }).file.publicUrl;
      if (typeof url !== 'string') throw new ToolError({ code: 'internal', message: 'The picture was made but has no public address.' });
      if (!(await keepAnswer(context, input.id, input.key, input.token, url))) throw invalid('token', "This draft is no longer this step's to work, so its picture was not kept and nothing was charged.");
      return { url };
    },
  });

  const studioStep = async (context: ToolContext, place: Place, before: GenerationRow) => {
    const state = before.state as StudioState;
    const turn = studioTurn(before.id);
    const nothing = (skipped: string) => (context.activity.recorded ? { generation: null, skipped } : kept(context, { generation: null, skipped }));
    if (state.claim && Date.parse(state.claim.until) > deps.now()) return nothing('Another step is working this run.');
    const attempt = (state.attempt ?? 0) + 1;
    const fixing = (state.problems?.length ?? 0) > 0;
    const claim = { token: uuidv7(), until: new Date(deps.now() + STUDIO_CLAIM_MS).toISOString() };
    const working: StudioState = { ...state, stage: fixing ? 'fixing' : 'writing', stageAt: nowIso(deps), attempt, claim };
    await dbOf(context).query('UPDATE sites_generations SET state = $4, updated_at = $5 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, before.id, JSON.stringify(working), nowIso(deps)]);
    const fail = async (message: string, row: GenerationRow) => {
      await context.tools.call(SETTLE, { turnId: turn, charge: false });
      await cancelEvents(dbOf(context), stepKey(row.id));
      const ended = await save(context, place, row, { status: 'failed', state: { ...(row.state as StudioState), claim: null }, error: message.slice(0, 2000) });
      return { generation: generationOut(ended, deps.now()), skipped: null };
    };
    let prep: Awaited<ReturnType<typeof prepareStudio>>;
    try {
      prep = await prepareStudio(context, deps, place, working);
    } catch (error) {
      return fail(error instanceof ToolError ? error.body.message : 'The AI studio could not read the page.', before);
    }
    const asked = await context.outside(
      async (tools): Promise<{ answer: StudioAnswer } | { failure: string }> => {
        try {
          return { answer: await askStudio(tools, prep, working, fixing ? working.problems : undefined, { turn: { id: turn, maxCalls: 6 }, key: `studio-${attempt}`, timeoutMs: STUDIO_MODEL_MS }) };
        } catch (error) {
          return { failure: error instanceof ToolError ? error.body.message : 'The AI could not answer.' };
        }
      },
      { again: 'kept-answers', limitSeconds: Math.ceil(STUDIO_CLAIM_MS / 1000) },
    );
    const db = dbOf(context);
    await queueOn(db, before.id);
    const now = await one<GenerationRow>(db, `${GENERATION} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE`, [place.subAccountId, place.accountId, before.id]);
    if (!now) {
      await context.tools.call(SETTLE, { turnId: turn, charge: false });
      return nothing('Undone while it ran.');
    }
    const nowState = now.state as StudioState;
    if (now.status !== 'running' || nowState.claim?.token !== claim.token) {
      if (now.status !== 'running') await context.tools.call(SETTLE, { turnId: turn, charge: false });
      return nothing('Discarded while it ran.');
    }
    if ('failure' in asked) return fail(`${asked.failure} Nothing was changed or charged; ask again.`, now);
    const got = asked.answer;
    const settled = judgeStudio(prep, working, got, fixing);
    if (settled.problems.length > 0 && got.question === null && !fixing) {
      await db.query('UPDATE sites_generations SET state = $4, updated_at = $5 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, now.id, JSON.stringify({ ...nowState, problems: settled.problems, claim: null }), nowIso(deps)]);
      await planStep(db, now.id, deps.now());
      return nothing('Asking again with what did not fit.');
    }
    const ran = await context.tools.call(STUDIO_RUN, { id: now.id, answer: JSON.stringify(got), fixing });
    if (!ran.ok) return fail(ran.error.message, now);
    await context.tools.call(SETTLE, { turnId: turn, charge: true });
    await cancelEvents(db, stepKey(now.id));
    return { generation: generationOut(await requireGeneration(db, place, now.id), deps.now()), skipped: null };
  };


  const claimed = async <T>(
    context: ToolContext,
    place: Place,
    before: GenerationRow,
    working: RunState,
    work: (tools: ToolCaller, token: string) => Promise<T>,
    take: (now: GenerationRow, got: T) => Promise<StepOut>,
    lost?: (got: T) => string | undefined,
  ): Promise<StepOut> => {
    const lease = deps.db === undefined ? STUDIO_CLAIM_MS : LEASE_MS;
    if (working.claim) console.warn(JSON.stringify({ message: 'sites.generation step taken over', generation: before.id, lapsedAt: working.claim.until }));
    const claim = { token: uuidv7(), until: new Date(deps.now() + lease).toISOString() };
    working.claim = claim;
    await dbOf(context).query('UPDATE sites_generations SET state = $4, updated_at = $5 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, before.id, JSON.stringify(working), nowIso(deps)]);
    await planStep(dbOf(context), before.id, deps.now(), deps.now() + lease + 2_000);
    const got = await context.outside(
      async (tools) => {
        const stop = heartbeat(context, place, before.id, claim.token);
        try {
          return await work(tools, claim.token);
        } finally {
          stop();
        }
      },
      { again: 'kept-answers', limitSeconds: Math.ceil(STUDIO_CLAIM_MS / 1000) },
    );
    const db = dbOf(context);
    await queueOn(db, before.id);
    const now = await requireGeneration(db, place, before.id, true);
    if (now.status !== 'running' || (now.state as RunState).claim?.token !== claim.token) {
      const callId = lost?.(got);
      if (callId !== undefined) {
        const waived = await context.tools.call(SETTLE, { turnId: turnOf(now.id, working).id, charge: false, callId });
        if (!waived.ok) throw new ToolError(waived.error);
      }
      if (now.status === 'discarded') await drop(context, now.id, working);
      return idle(context, 'Discarded while it ran.');
    }
    working.claim = null;
    return take(now, got);
  };

  /** @outside */
  const heartbeat = (context: ToolContext, place: Place, id: string, token: string): (() => void) => {
    const db = deps.db;
    if (db === undefined) return () => undefined;
    const tenant = context.tenant;
    let busy = false;
    const renew = () => {
      if (busy) return;
      busy = true;
      const now = deps.now();
      db.withTenantClient(tenant, async (client) => {
        const renewed = await client.query(
          `UPDATE sites_generations SET state = jsonb_set(state, '{claim,until}', to_jsonb($5::text))
            WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND status = 'running' AND state->'claim'->>'token' = $4`,
          [place.subAccountId, place.accountId, id, token, new Date(now + LEASE_MS).toISOString()],
        );
        if ((renewed.rowCount ?? 0) === 0) return;
        await client.query('SAVEPOINT sites_rescue');
        try {
          await planStep(client, id, now, now + RESCUE_MS);
          await client.query('RELEASE SAVEPOINT sites_rescue');
        } catch (error) {
          await client.query('ROLLBACK TO SAVEPOINT sites_rescue');
          console.warn(JSON.stringify({ message: 'sites.generation rescue not planned again', id, error: error instanceof Error ? error.message : String(error) }));
        }
      })
        .catch((error: unknown) => console.warn(JSON.stringify({ message: 'sites.generation lease not renewed', id, error: error instanceof Error ? error.message : String(error) })))
        .finally(() => {
          busy = false;
        });
    };
    const timer = apart(() => setInterval(renew, RENEW_MS));
    return () => clearInterval(timer);
  };

  const goOn = async (context: ToolContext, place: Place, row: GenerationRow, state: RunState, at = deps.now()): Promise<StepOut> => {
    const saved = await save(context, place, row, { status: 'running', state: { ...state, claim: null }, error: null });
    await planStep(dbOf(context), saved.id, deps.now(), at);
    const answered = { generation: generationOut(saved, deps.now()), skipped: null };
    return context.activity.recorded ? answered : kept(context, answered);
  };

  const stop = async (context: ToolContext, place: Place, row: GenerationRow, state: RunState, error: unknown, unit: Unit, tries: number): Promise<StepOut> => {
    await settleTry(context, row.id, state);
    const failedPage = unit.kind === 'draft' || unit.kind === 'review' || unit.kind === 'save' ? unit.page : unit.kind === 'picture' ? unit.want.page : null;
    const words = stoppedBy(error, state, unit, tries);
    const ended = await save(context, place, row, { status: 'failed', state: { ...state, claim: null, tries: null, failedPage, attempt: state.attempt + 1, kept: false }, error: words });
    tell(context, ended);
    await cancelEvents(dbOf(context), stepKey(ended.id));
    return { generation: generationOut(ended, deps.now()), skipped: null };
  };

  const failedTry = (context: ToolContext, place: Place, row: GenerationRow, state: RunState, error: unknown, unit: TextUnit, tryNo: number): Promise<StepOut> => {
    if (!retried(error) || tryNo >= MOST_TRIES) return stop(context, place, row, state, error, unit, tryNo);
    const next = deps.now() + (BACKOFF_MS[tryNo - 1] ?? 240_000);
    console.warn(JSON.stringify({ message: 'sites.generation trying again', unit: unitKey(unit), try: tryNo, error: error instanceof ToolError ? error.body : String(error instanceof Error ? error.message : error) }));
    return goOn(context, place, row, { ...state, tries: { unit: unitKey(unit), count: tryNo, next: new Date(next).toISOString() } }, next);
  };

  const textStep = async (context: ToolContext, place: Place, before: GenerationRow, unit: TextUnit): Promise<StepOut> => {
    const working = structuredClone(before.state as RunState);
    let ask: TextAsk | null;
    try {
      ask = await textAsk(context, working, unit);
    } catch (error) {
      return stop(context, place, before, working, error, unit, 0);
    }
    if (ask === null) return idle(context, 'Nothing to ask.');
    const { brief, schema, apply, thinking } = ask;
    const key = unitKey(unit);
    const tryNo = triesOf(working, key) + 1;
    const turn = turnOf(before.id, working);
    const answerKey = `unit-${working.attempt}-${key}-${tryNo}`;
    const take = async (now: GenerationRow, asked: { suggestion: string } | { error: ToolErrorBody }): Promise<StepOut> => {
      working.answers = withoutKey(working.answers, answerKey);
      const unchanged = structuredClone(working);
      try {
        if ('error' in asked) throw new ToolError(asked.error);
        apply(answerJson(asked.suggestion));
      } catch (error) {
        return failedTry(context, place, now, unchanged, error, unit, tryNo);
      }
      working.tries = null;
      working.kept = true;
      try {
        await afterText(context, place, now, working, unit);
      } catch (error) {
        return stop(context, place, now, unchanged, error, unit, 0);
      }
      return goOn(context, place, now, working);
    };
    const left = working.answers?.[answerKey];
    if (left !== undefined) return take(before, { suggestion: left });
    return claimed(
      context,
      place,
      before,
      working,
      async (tools, token): Promise<{ suggestion: string; lost?: string } | { error: ToolErrorBody }> => {
        let suggestion: string;
        let callId: string | undefined;
        try {
          ({ suggestion, callId } = await askModel(tools, { brief, schema, turn, platform: true, timeoutMs: STUDIO_MODEL_MS, key: answerKey, ...(thinking === undefined ? {} : { thinking }) }));
        } catch (error) {
          return { error: error instanceof ToolError ? error.body : { code: 'internal', message: error instanceof Error ? error.message : String(error) } };
        }
        const kept = await tools.call(ANSWER_TOOL, { id: before.id, key: answerKey, token, answer: suggestion });
        return (kept.ok && (kept.data as { kept: boolean }).kept === true) || callId === undefined ? { suggestion } : { suggestion, lost: callId };
      },
      take,
      (got) => ('lost' in got ? got.lost : undefined),
    );
  };

  const pictureStep = async (context: ToolContext, place: Place, before: GenerationRow, want: Want): Promise<StepOut> => {
    const working = structuredClone(before.state as RunState);
    const ask = pictureAsk(working, want);
    const unit = `picture-${want.key}`;
    const tryNo = triesOf(working, unit) + 1;
    const key = `picture-${working.attempt}-${want.key}${tryNo === 1 ? '' : `-${tryNo}`}`;
    const take = async (now: GenerationRow, got: { url: string } | { error: ToolErrorBody }): Promise<StepOut> => {
      working.answers = withoutKey(working.answers, key);
      if ('error' in got) {
        console.warn(JSON.stringify({ message: 'sites.generation picture not made', picture: want.key, try: tryNo, error: got.error }));
        if (retried(new ToolError(got.error)) && tryNo < PICTURE_TRIES) {
          const next = deps.now() + (BACKOFF_MS[tryNo - 1] ?? 240_000);
          return goOn(context, place, now, { ...working, tries: { unit, count: tryNo, next: new Date(next).toISOString() } }, next);
        }
      }
      working.tries = null;
      try {
        await takePicture(context, place, now, working, want, 'url' in got ? got.url : null, 'error' in got ? notMade(got.error) : null);
      } catch (error) {
        return stop(context, place, now, working, error, { kind: 'picture', want }, 0);
      }
      return goOn(context, place, now, working);
    };
    const left = working.answers?.[key];
    if (left !== undefined) return take(before, { url: left });
    return claimed(
      context,
      place,
      before,
      working,
      async (tools, token): Promise<{ url: string } | { error: ToolErrorBody }> => {
        const made = await tools.call(PICTURE_TOOL, { ...ask, id: before.id, key, token }, { key });
        return made.ok ? { url: (made.data as { url: string }).url } : { error: made.error };
      },
      take,
    );
  };

  const inlineStep = async (context: ToolContext, place: Place, before: GenerationRow, unit: Exclude<Unit, TextUnit | { kind: 'picture' }>): Promise<StepOut> => {
    const db = dbOf(context);
    const state = structuredClone(before.state as RunState);
    if (unit.kind === 'wait') {
      await planStep(db, before.id, deps.now(), unit.until);
      return idle(context, 'Waiting for a person to leave a page it saves.');
    }
    try {
      if (unit.kind === 'finish') {
        const finished = await context.tools.call(FINISH_TOOL, { id: before.id, background: true });
        if (!finished.ok) throw new ToolError(finished.error);
        await cancelEvents(db, stepKey(before.id));
        return { generation: generationOut(await requireGeneration(db, place, before.id), deps.now()), skipped: null };
      }
      if (unit.kind === 'setup') await setup(context, place, state);
      else await saveAgain(context, place, before, state, unit.page);
    } catch (error) {
      return stop(context, place, before, state, error, unit, 0);
    }
    return goOn(context, place, before, state);
  };

  const step = recordTool({
    name: STEP_TOOL,
    title: 'Go on drafting a project with AI',
    description:
      "The platform's own job: goes on with a project being drafted with AI that outlasted its request, one unit a step (the project set up, the next page written or reviewed and saved into it, a picture, then the finish that charges its text), saving after each and planning the next, until it is delivered, stops (keeping what it made and charging the text it kept, for a retry) or is discarded. A model call that fails is asked again later; its User is told when it is done or stopped.",
    input: DueEvent,
    output: z.object({ generation: Generation.nullable(), skipped: z.string().nullable() }),
    tables: ['sites_generations', 'sites_projects', 'sites_versions', 'sites_forms', 'engine.scheduled_event'],
    actionClass: 'irreversible',
    undo: { none: 'The draft it made goes to the trash with sites.projects.delete; its pictures stay in the media library.' },
    principals: ['system'],
    permission: { module: MODULE, action: 'create' },
    platformCalls: ['calendars.list', 'sites.forms.create', 'sites.forms.update', FINISH_TOOL, SETTLE, STUDIO_RUN, ACCOUNT_PLAN_LIMIT],
    examples: [{ eventId: EXAMPLE_ID, type: STEP_DUE, recordKind: GENERATION_KIND, recordId: EXAMPLE_ID, data: { generationId: EXAMPLE_ID }, activityId: null, occurredAt: '2026-11-15T09:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const skip = (skipped: string) => kept(context, { generation: null, skipped });
      const id = typeof input.data['generationId'] === 'string' ? input.data['generationId'] : null;
      if (id !== null) await queueOn(db, id);
      if (!(await takeDue(db, input.eventId))) return skip('Not due, or taken already.');
      const before = id === null ? undefined : await one<GenerationRow>(db, `${GENERATION} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE`, [place.subAccountId, place.accountId, id]);
      if (!before || before.status !== 'running') return skip('Not running.');
      await planStep(db, before.id, deps.now(), deps.now() + (isStudio(before.state) ? STUDIO_RESCUE_MS : RESCUE_MS));
      if (isStudio(before.state)) return studioStep(context, place, before);
      const run = before.state;
      if (run.claim && Date.parse(run.claim.until) > deps.now()) return skip('Another step is working this run.');
      if (run.finished === true) {
        await cancelEvents(db, stepKey(before.id));
        return skip('Delivered already.');
      }
      if (run.tries && Date.parse(run.tries.next) > deps.now()) {
        await planStep(db, before.id, deps.now(), Date.parse(run.tries.next));
        return skip('Waiting to ask the AI again.');
      }
      const unit = nextUnit(run, deps.now());
      if (isText(unit)) return textStep(context, place, before, unit);
      if (unit.kind === 'picture') return pictureStep(context, place, before, unit.want);
      return inlineStep(context, place, before, unit);
    },
  });

  const get = recordTool({
    name: 'sites.generations.get',
    title: 'Read a project being drafted with AI',
    description:
      "How far a project being drafted with AI got: running, done, failed (why, and what it kept; a retry goes on from there) or discarded; its project once made, the steps done of those it will take, what it is doing now, and each page's state.",
    input: z.object({ id: Id }),
    output: Generation,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await requireGeneration(dbOf(context), placeOf(context.tenant), input.id);
      if (isStudio(row.state)) throw notFound();
      return generationOut(row, deps.now());
    },
  });

  const list = recordTool({
    name: 'sites.generations.list',
    title: 'List projects being drafted with AI',
    description: 'The projects being drafted with AI here that are running or stopped, and those done in the last day, newest first. An AI studio ask going on in the editor is not one: read it with sites.studio.runs.get.',
    input: z.object({}),
    output: z.object({ generations: z.array(Generation) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const place = placeOf(context.tenant);
      const found = await rows<GenerationRow>(
        dbOf(context),
        `${GENERATION} WHERE sub_account_id = $1 AND account_id = $2 AND state->>'kind' IS DISTINCT FROM 'studio' AND (status IN ('running', 'failed') OR (status = 'done' AND updated_at > $3)) ORDER BY created_at DESC LIMIT 20`,
        [place.subAccountId, place.accountId, new Date(deps.now() - 86_400_000).toISOString()],
      );
      return { generations: found.map(generationOut) };
    },
  });

  const retry = recordTool({
    name: 'sites.generations.retry',
    title: 'Retry drafting a project with AI',
    description:
      'Goes on with a project being drafted with AI that stopped (a failed one), in the background, from the first unit it had not finished: the pages it wrote stay as they are. The text it writes from here on is charged once, when it is delivered, stops or is discarded. A running one, a done one and a discarded one answer as they are.',
    input: z.object({ id: Id }),
    output: Generation,
    tables: ['sites_generations', 'engine.scheduled_event'],
    actionClass: 'irreversible',
    undo: { none: 'Discard the draft being written with sites.generations.discard.' },
    permission: { module: MODULE, action: 'create' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await queueOn(db, input.id);
      const before = await requireGeneration(db, place, input.id, true);
      if (isStudio(before.state)) throw notFound();
      if (before.status !== 'failed') return kept(context, generationOut(before, deps.now()));
      const running = await one<{ n: string }>(db, "SELECT count(*) AS n FROM sites_generations WHERE sub_account_id = $1 AND account_id = $2 AND status = 'running' AND state->>'kind' IS DISTINCT FROM 'studio'", [place.subAccountId, place.accountId]);
      if (Number(running?.n ?? 0) >= MOST_RUNNING) throw invalid('id', `${MOST_RUNNING} drafts are being written here already; retry this one when one of them is done.`);
      const state: RunState = { ...structuredClone(before.state), claim: null, tries: null, failedPage: null, mayPublish: await mayDo(context, place, MODULE, 'publish') };
      if (state.projectId !== null && !(await loadProject(db, place, state.projectId, nowIso(deps)))) Object.assign(state, { projectId: null, saved: [], pending: [], theirs: [] });
      const row = await save(context, place, before, { status: 'running', state, error: null });
      await planStep(db, row.id, deps.now());
      return generationOut(row, deps.now());
    },
  });

  const discard = recordTool({
    name: 'sites.generations.discard',
    title: 'Discard a project being drafted with AI',
    description:
      'Stops a project being drafted with AI (running or stopped) and lets it go: the project it made so far stays as it is, with the pages it wrote (delete it with sites.projects.delete), and the AI text it wrote since it was last charged is charged once (nothing when it wrote nothing). A done one is a project of its own.',
    input: z.object({ id: Id }),
    output: Generation,
    tables: ['sites_generations', 'engine.scheduled_event'],
    actionClass: 'irreversible',
    undo: { none: 'Draft it again with sites.projects.generate.' },
    permission: { module: MODULE, action: 'create' },
    includes: [SETTLE],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await queueOn(db, input.id);
      const before = await requireGeneration(db, place, input.id, true);
      if (before.status !== 'running' && before.status !== 'failed') return kept(context, generationOut(before, deps.now()));
      if (isStudio(before.state)) await context.tools.call(SETTLE, { turnId: studioTurn(before.id), charge: false });
      else await settleTry(context, before.id, before.state);
      const row = await save(context, place, before, { status: 'discarded', state: before.state, error: before.error });
      await cancelEvents(db, stepKey(row.id));
      return generationOut(row, deps.now());
    },
  });

  const editorGeneration = recordTool({
    name: EDITOR_GENERATION,
    title: "Read how a project's AI draft is going",
    description:
      "The latest AI draft (sites.projects.generate) of this project, or null: running, done, failed or discarded, its steps done and what it is doing, and each page's state (waiting, writing, written, reviewing, done or failed), so the visual editor shows the pages filling in. The editor's token reads it on its project.",
    input: z.object({ projectId: Id }),
    output: z.object({ generation: Generation.nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    limitedObject: projectOfInput,
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await requireProject(db, place, input.projectId, nowIso(deps));
      const row = await one<GenerationRow>(db, `${GENERATION} WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 AND state->>'kind' IS DISTINCT FROM 'studio' ORDER BY created_at DESC LIMIT 1`, [
        place.subAccountId,
        place.accountId,
        input.projectId,
      ]);
      return { generation: row ? generationOut(row, deps.now()) : null };
    },
  });

  const answer = recordTool({
    name: ANSWER_TOOL,
    title: 'Keep what a step of a project drafted with AI got',
    description:
      "Only as part of drafting a project with AI in the background: keeps a model's answer on the run as soon as the step's work outside its transaction has it, so a step that dies before taking it in leaves it for its rescue, which takes it in rather than asking the AI again. Kept only while the run is still that step's (token, its claim): a step taken over, or whose run ended, keeps nothing. Bookkeeping of the run: no change of the draft's.",
    input: z.object({ id: Id, key: z.string().min(1).max(200), token: z.string().min(1).max(200), answer: z.string().max(2_000_000) }),
    output: z.object({ kept: z.boolean() }),
    tables: ['sites_generations'],
    actionClass: 'irreversible',
    undo: { none: 'Bookkeeping of a run being drafted: its next step takes it in or lets it go.' },
    principals: ['system'],
    permission: { module: MODULE, action: 'create' },
    nestedIn: [STEP_TOOL],
    examples: [{ id: EXAMPLE_ID, key: 'unit-1-draft-0-1', token: EXAMPLE_ID, answer: '{"title":"Home","sections":[]}' }],
    handler: async (input, context) => kept(context, { kept: await keepAnswer(context, input.id, input.key, input.token, input.answer) }),
  });

  return [generate, finish, picture, answer, step, get, list, retry, discard, editorGeneration];
}
