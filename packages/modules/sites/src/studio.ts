// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { SITE_FILE, STYLE_FILE, SITE_PATH, pageOf, pagePath, siteOf, writeJson, type Files, type SiteNode } from './format.ts';
import { LIBRARY } from './library.ts';
import { SITE_PACKAGES } from './components.ts';

export const EDIT_OPS = ['update', 'replace', 'insert', 'remove', 'write', 'new-page', 'page-seo', 'site-seo'] as const;
export type EditOp = (typeof EDIT_OPS)[number];

export interface Edit {
  op: EditOp;
  page?: string | undefined;
  target?: string | undefined;
  position?: 'before' | 'after' | 'inside-start' | 'inside-end' | undefined;
  props?: string | undefined;
  node?: string | undefined;
  path?: string | undefined;
  content?: string | undefined;
  name?: string | undefined;
  title?: string | undefined;
  description?: string | undefined;
}

export interface Claim {
  text: string;
  source: 'ask' | 'profile' | 'site' | 'picture' | 'none';
  neutral: string;
}

export interface StudioAnswer {
  reply: string;
  question: { text: string; options: string[] } | null;
  missing: string[];
  edits: Edit[];
  claims: Claim[];
}

export function studioSchema(): Record<string, unknown> {
  const text = { type: 'string' };
  const pairs = { type: 'array', items: { type: 'object', properties: { name: text, value: text }, required: ['name', 'value'] } };
  const lists = {
    type: 'array',
    description: "The part's lists (items, plans, links, bullets): each its name and its items, each item its fields as name and value.",
    items: { type: 'object', properties: { name: text, items: { type: 'array', items: { type: 'object', properties: { fields: pairs }, required: ['fields'] } } }, required: ['name', 'items'] },
  };
  const leaf = { type: 'object', properties: { type: text, props: pairs, lists }, required: ['type', 'props'] };
  const part = { type: 'object', properties: { type: text, props: pairs, lists, children: { type: 'array', items: leaf } }, required: ['type', 'props'] };
  const seo = { type: 'object', properties: { title: text, description: text }, required: ['title', 'description'] };
  return {
    type: 'object',
    properties: {
      reply: { type: 'string', description: 'What you changed, in two or three plain sentences, and what the person still has to add.' },
      question: {
        type: 'object',
        description: 'Only when you need the person to choose (a taste, or a fact you must not make up): one question, 2 to 4 short options. Then make no changes. Leave text empty otherwise.',
        properties: { text, options: { type: 'array', items: text } },
        required: ['text', 'options'],
      },
      missing: { type: 'array', items: text, description: 'Each placeholder you left for a fact only the business knows, in words ("a real customer quote").' },
      updates: { type: 'array', items: { type: 'object', properties: { target: text, props: pairs, lists }, required: ['target', 'props'] } },
      inserts: { type: 'array', items: { type: 'object', properties: { target: text, position: { type: 'string', enum: ['before', 'after', 'inside-start', 'inside-end', 'end'] }, part }, required: ['position', 'part'] } },
      replaces: { type: 'array', items: { type: 'object', properties: { target: text, part }, required: ['target', 'part'] } },
      removes: { type: 'array', items: text },
      files: { type: 'array', items: { type: 'object', properties: { path: text, content: text }, required: ['path', 'content'] } },
      newPages: { type: 'array', items: { type: 'object', properties: { name: text, path: text, title: text, description: text, parts: { type: 'array', items: part } }, required: ['name', 'path', 'title', 'description', 'parts'] } },
      pageSeo: seo,
      siteSeo: seo,
      claims: {
        type: 'array',
        description: 'Each statement about the business you wrote (a service, a promise or policy, how staff behave, who it is for, where it is, hours, prices), exactly as written, where it came from, and neutral: the same words without anything nobody gave (empty to leave it out).',
        items: { type: 'object', properties: { text, source: { type: 'string', enum: ['ask', 'profile', 'site', 'picture', 'none'] }, neutral: text }, required: ['text', 'source', 'neutral'] },
      },
    },
    required: ['reply', 'question', 'missing', 'updates', 'inserts', 'replaces', 'removes', 'files', 'newPages', 'claims'],
  };
}

function valueOf(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? null;
  const t = value.trim();
  if (/^(true|false|null|-?\d+(\.\d+)?)$/.test(t) || t.startsWith('[') || t.startsWith('{')) {
    try {
      return JSON.parse(t);
    } catch {
      return value;
    }
  }
  return value;
}

const pairsOf = (raw: unknown): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  if (!Array.isArray(raw)) return out;
  for (const pair of raw) {
    if (pair === null || typeof pair !== 'object') continue;
    const { name, value } = pair as { name?: unknown; value?: unknown };
    if (typeof name === 'string' && name !== '') out[name] = valueOf(value);
  }
  return out;
};

function partProps(raw: Record<string, unknown>): Record<string, unknown> {
  const props = pairsOf(raw['props']);
  if (Array.isArray(raw['lists'])) {
    for (const list of raw['lists'] as unknown[]) {
      if (list === null || typeof list !== 'object') continue;
      const { name, items } = list as { name?: unknown; items?: unknown };
      if (typeof name !== 'string' || name === '' || !Array.isArray(items)) continue;
      props[name] = items.map((item) => pairsOf(item !== null && typeof item === 'object' ? (item as { fields?: unknown }).fields : undefined));
    }
  }
  return props;
}

function typedPart(raw: unknown): SiteNode | null {
  if (raw === null || typeof raw !== 'object') return null;
  const x = raw as Record<string, unknown>;
  if (typeof x['type'] !== 'string' || x['type'] === '') return null;
  const props = partProps(x);
  const children = Array.isArray(x['children']) ? (x['children'] as unknown[]).map(typedPart).filter((c): c is SiteNode => c !== null) : [];
  return { type: x['type'], ...(Object.keys(props).length ? { props } : {}), ...(children.length ? { children } : {}) };
}

function editsOf(r: Record<string, unknown>): Edit[] {
  const list = (key: string) => (Array.isArray(r[key]) ? (r[key] as unknown[]).filter((v): v is Record<string, unknown> => v !== null && typeof v === 'object') : []);
  const target = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);
  const edits: Edit[] = [];
  for (const u of list('updates')) {
    const props = partProps(u);
    if (Object.keys(props).length) edits.push({ op: 'update', target: target(u['target']), props: JSON.stringify(props) });
  }
  for (const i of list('inserts')) {
    const node = typedPart(i['part']);
    if (!node) continue;
    const at = target(i['target']);
    const position = i['position'];
    const placed = at !== undefined && (position === 'before' || position === 'after' || position === 'inside-start' || position === 'inside-end');
    edits.push({ op: 'insert', node: JSON.stringify(node), ...(placed ? { target: at, position } : {}) });
  }
  for (const rp of list('replaces')) {
    const node = typedPart(rp['part']);
    if (node) edits.push({ op: 'replace', target: target(rp['target']), node: JSON.stringify(node) });
  }
  for (const rm of Array.isArray(r['removes']) ? (r['removes'] as unknown[]) : []) {
    const at = target(rm);
    if (at !== undefined) edits.push({ op: 'remove', target: at });
  }
  for (const f of list('files')) if (typeof f['path'] === 'string' && typeof f['content'] === 'string') edits.push({ op: 'write', path: f['path'], content: f['content'] });
  for (const p of list('newPages')) {
    const parts = Array.isArray(p['parts']) ? (p['parts'] as unknown[]).map(typedPart).filter((n): n is SiteNode => n !== null) : [];
    edits.push({ op: 'new-page', name: str(p['name']), path: str(p['path']), title: str(p['title']), description: str(p['description']), node: JSON.stringify(parts) });
  }
  const seo = (key: string, op: EditOp) => {
    const v = r[key];
    if (v === null || typeof v !== 'object') return;
    const { title, description } = v as { title?: unknown; description?: unknown };
    if (str(title).trim() || str(description).trim()) edits.push({ op, ...(str(title).trim() ? { title: str(title) } : {}), ...(str(description).trim() ? { description: str(description) } : {}) });
  };
  seo('pageSeo', 'page-seo');
  seo('siteSeo', 'site-seo');
  return edits;
}

const str = (value: unknown) => (typeof value === 'string' ? value : '');

export function answerOf(text: string): StudioAnswer | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const q = (r['question'] ?? null) as Record<string, unknown> | null;
  const options = Array.isArray(q?.['options']) ? (q['options'] as unknown[]).map(str).filter(Boolean).slice(0, 4) : [];
  const edits = Array.isArray(r['edits']) ? (r['edits'] as unknown[]) : [];
  return {
    reply: str(r['reply']).slice(0, 4000),
    question: q && str(q['text']).trim() !== '' && options.length > 0 ? { text: str(q['text']).trim(), options } : null,
    missing: Array.isArray(r['missing']) ? (r['missing'] as unknown[]).map(str).filter(Boolean).slice(0, 30) : [],
    claims: (Array.isArray(r['claims']) ? (r['claims'] as unknown[]) : []).flatMap((c): Claim[] => {
      if (c === null || typeof c !== 'object') return [];
      const x = c as Record<string, unknown>;
      const source = str(x['source']);
      const text = str(x['text']).trim();
      if (text.length < 4) return [];
      return [{ text, source: source === 'ask' || source === 'profile' || source === 'site' || source === 'picture' ? source : 'none', neutral: str(x['neutral']).trim() }];
    }).slice(0, 60),
    edits: [...editsOf(r), ...edits.flatMap((e): Edit[] => {
      if (e === null || typeof e !== 'object') return [];
      const x = e as Record<string, unknown>;
      const op = str(x['op']) as EditOp;
      if (!(EDIT_OPS as readonly string[]).includes(op)) return [];
      const pick = (key: string) => {
        const v = x[key];
        return typeof v === 'string' && v !== '' ? v : undefined;
      };
      const position = pick('position');
      return [{ op, page: pick('page'), target: pick('target'), position: position === 'before' || position === 'after' || position === 'inside-start' || position === 'inside-end' ? position : undefined, props: propsOf(x['props']), node: pick('node'), path: pick('path'), content: pick('content'), name: pick('name'), title: pick('title'), description: pick('description') }];
    })],
  };
}

const addressOf = (path: readonly number[]) => `n${path.join('.')}`;

function addressed(nodes: readonly SiteNode[], at: readonly number[] = []): unknown[] {
  return nodes.map((node, i) => {
    const path = [...at, i];
    return { '@': addressOf(path), type: node.type, ...(node.props ? { props: node.props } : {}), ...(node.children?.length ? { children: addressed(node.children, path) } : {}) };
  });
}

function signature(spec: (typeof LIBRARY)[number]): string {
  const props = spec.props.map((p) => `${p.name}${p.required ? '*' : ''}${p.choices ? `:[${p.choices.join('|')}]` : p.type === 'text' ? '' : `:${p.type}`}${p.fields ? `{${p.fields.map((f) => f.name).join(',')}}` : ''}`);
  return `${spec.type}(${props.join(', ')})${spec.children ? ' holds children' : ''}`;
}

export interface BriefInput {
  files: Files;
  projectName: string;
  pageId: string;
  request: string;
  selected: readonly string[];
  history: readonly { role: 'you' | 'ai'; text: string }[];
  answer?: string | undefined;
  problems?: readonly string[] | undefined;
  reference?: string | undefined;
  profile?: string | undefined;
  pictures?: number | undefined;
}

export function studioBrief(input: BriefInput): string {
  const site = siteOf(input.files);
  const page = pageOf(input.files, input.pageId);
  const entry = site.pages.find((p) => p.id === input.pageId);
  const components = Object.keys(input.files)
    .filter((path) => path.startsWith('components/'))
    .map((path) => `--- ${path}\n${(input.files[path] ?? '').slice(0, 6000)}`);
  return [
    `You edit the website "${input.projectName}". It is a set of files, and you answer with edits to them. Change only what the ask needs.`,
    '',
    'RULES',
    "- Never make up a fact only the business knows: no customer quotes, reviews, ratings, prices, figures, awards, client names or logos, phone numbers, addresses, emails, opening hours or booking links. Use what the site or the person gave, else leave a labelled placeholder in square brackets, such as \"[Add a real customer quote]\" or \"[Your phone number]\", and list it in missing. Code replaces anything else with a placeholder.",
    '- Ask one question (question, with 2 to 4 options) only for a choice of taste or a fact you need, and then make no edits. Otherwise leave question.text empty.',
    '- State facts about the business (a service, a promise or policy such as same-day or a guarantee, how staff behave, who it is for, where it is, hours, prices) only from the ask, the business profile, the site or an attached picture. List each such statement you wrote in claims with its source, and neutral: the same words without anything nobody gave (empty to leave it out).',
    '- One goal per page: every button leads to the same action. Words are specific and plain; buttons say a verb and the result.',
    '- A menu or button link to a section of this page names it: give that section an id prop (a short code, such as services or faq) in the same answer, and link to #<that id>. A link to another page is its address (/contact).',
    '- Parts are addressed as "n1.0" (the first child of the second top-level part). For a picked part, prefer update on it, or on the section around it when the ask is about the section.',
    '- updates: target and the props to change (each its name and new value; null removes it), and lists to set (a list prop\'s items, each item\'s fields as name and value). inserts: a part, at position before, after, inside-start or inside-end of target, or end (the end of the page). replaces: target and a part. removes: targets. Each applies to the page in view. A part is a type from PARTS with its props and lists, and, for a part that holds children, its children (each a type with props and lists).',
    `- files: path and content, the whole file: "${STYLE_FILE}" (the Site's styles: {"tokens":{...},"css":"...","fonts":[]}) or "components/<Name>.tsx", a React component as the default export that marks what a person may change, each with a plain label for the editor's settings, with export const editable = { title: { type: 'text', label: 'Title' }, buttonHref: { type: 'url', label: 'Button link' } }. It may import only react, ./<Other> components and these packages: ${SITE_PACKAGES.join(', ')}. Style it with the Site's CSS variables (var(--colour-primary), var(--colour-text), var(--colour-background), var(--font-heading), var(--font-body), var(--radius-button)) so global styles apply; it renders on the server first, so it must not touch window or document while rendering. Place it on a page as a part of type "custom/<Name>".`,
    '- newPages: name, path (such as /pricing), title, description and parts. pageSeo (the page in view) and siteSeo: title and description, only when the ask is about them.',
    '',
    'PARTS (type(props) — * is required, [a|b] are the choices, {a,b} are a list\'s item fields)',
    ...LIBRARY.filter((spec) => !spec.type.startsWith('webinar-') || Object.values(input.files).some((file) => file.includes('"webinar-'))).map(signature),
    '',
    `STYLES (${STYLE_FILE})`,
    (input.files[STYLE_FILE] ?? '{}').slice(0, 4000),
    '',
    `PAGES: ${site.pages.map((p) => `${p.name} ${p.path} (${p.id})`).join('; ')}`,
    '',
    `THE PAGE IN VIEW: ${entry?.name ?? ''} ${entry?.path ?? ''} (${input.pageId}), title ${JSON.stringify(page?.seo?.title ?? '')}, description ${JSON.stringify(page?.seo?.description ?? '')}`,
    JSON.stringify(addressed(page?.body ?? [])),
    '',
    ...(components.length > 0 ? ['COMPONENTS', ...components, ''] : []),
    ...(input.pictures ? [`PICTURES: the person attached ${input.pictures === 1 ? 'a picture' : `${input.pictures} pictures`} with this ask. Build what it shows (its layout, order, look and feel) with this Site's parts, styles and, where a part is needed that the library lacks, a component; take its words where they are readable, and where a fact is unreadable or only a sample leave a labelled placeholder.`, ''] : []),
    ...(input.profile ? ['BUSINESS PROFILE (facts you may state)', input.profile.slice(0, 4000), ''] : []),
    ...(input.reference ? ['A WEB PAGE THE PERSON NAMED (rebuild it with this Site\'s parts and styles; keep its words and links, never its code)', input.reference.slice(0, 20_000), ''] : []),
    ...(input.history.length > 0 ? ['EARLIER IN THIS CHAT', ...input.history.map((h) => `${h.role === 'you' ? 'Person' : 'You'}: ${h.text.slice(0, 1000)}`), ''] : []),
    ...(input.selected.length > 0 ? [`PICKED: ${input.selected.join(', ')}`] : []),
    `ASK: ${input.request}`,
    ...(input.answer ? [`THE PERSON'S ANSWER TO YOUR QUESTION: ${input.answer}`] : []),
    ...(input.problems?.length ? ['', 'YOUR LAST ANSWER WAS REFUSED FOR THESE; ANSWER AGAIN WITH THEM FIXED:', ...input.problems.map((p) => `- ${p}`)] : []),
  ].join('\n');
}

export interface Applied {
  files: Files;
  changes: { path: string; label: string }[];
  problems: string[];
}

function propsOf(raw: unknown): string | undefined {
  if (Array.isArray(raw)) {
    const out: Record<string, unknown> = {};
    for (const pair of raw) {
      if (pair === null || typeof pair !== 'object') continue;
      const { name, value } = pair as { name?: unknown; value?: unknown };
      if (typeof name !== 'string' || name === '') continue;
      if (typeof value !== 'string') {
        out[name] = value ?? null;
        continue;
      }
      let read: unknown = value;
      try {
        read = JSON.parse(value);
      } catch {
      }
      out[name] = typeof read === 'string' ? value : read;
    }
    return Object.keys(out).length > 0 ? JSON.stringify(out) : undefined;
  }
  if (raw !== null && typeof raw === 'object') return JSON.stringify(raw);
  return typeof raw === 'string' && raw !== '' ? raw : undefined;
}

function fitProps(type: string, props: Record<string, unknown>): Record<string, unknown> {
  const spec = LIBRARY.find((c) => c.type === type);
  if (!spec) return props;
  const out: Record<string, unknown> = { ...props };
  for (const prop of spec.props) {
    const value = out[prop.name];
    if (value === undefined || value === null) continue;
    if (prop.type === 'number' && typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())) out[prop.name] = Number(value);
    else if (prop.type === 'boolean' && (value === 'true' || value === 'false')) out[prop.name] = value === 'true';
    else if (prop.type !== 'number' && prop.type !== 'boolean' && prop.type !== 'list' && (typeof value === 'number' || typeof value === 'boolean')) out[prop.name] = String(value);
  }
  return out;
}

function fitPart(node: SiteNode): SiteNode {
  return { ...node, ...(node.props ? { props: fitProps(node.type, node.props) } : {}), ...(node.children ? { children: node.children.map(fitPart) } : {}) };
}

function partOf(value: unknown): SiteNode | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v['type'] !== 'string' || v['type'] === '') return null;
  const props = v['props'] !== null && typeof v['props'] === 'object' && !Array.isArray(v['props']) ? (v['props'] as Record<string, unknown>) : undefined;
  const children = Array.isArray(v['children']) ? (v['children'] as unknown[]).map(partOf) : undefined;
  if (children?.some((c) => c === null)) return null;
  return { type: v['type'], ...(props ? { props } : {}), ...(children ? { children: children as SiteNode[] } : {}) };
}

const parse = (text: string | undefined): unknown => {
  try {
    return text === undefined ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
};

export function applyEdits(before: Files, pageInView: string, edits: readonly Edit[]): Applied {
  const files: Files = { ...before };
  const changes = new Map<string, string>();
  const partChanges: { path: string; label: string }[] = [];
  const partTitle = (type: string) => LIBRARY.find((spec) => spec.type === type)?.title ?? type.replace(/^custom\//, '');
  const problems: string[] = [];
  const site = siteOf(before);
  const bodies = new Map<string, { body: SiteNode[]; at: Map<string, { node: SiteNode; parent: SiteNode[] }> }>();
  const bodyOf = (pageId: string) => {
    let found = bodies.get(pageId);
    if (!found) {
      const file = pageOf(files, pageId);
      if (!file) return null;
      const body = structuredClone<SiteNode[]>(file.body);
      const at = new Map<string, { node: SiteNode; parent: SiteNode[] }>();
      const walk = (nodes: SiteNode[], path: number[]) => nodes.forEach((node, i) => {
        at.set(addressOf([...path, i]), { node, parent: nodes });
        if (node.children) walk(node.children, [...path, i]);
      });
      walk(body, []);
      found = { body, at };
      bodies.set(pageId, found);
    }
    return found;
  };
  const pageName = (id: string) => site.pages.find((p) => p.id === id)?.name ?? 'the page';
  let pages = [...site.pages];
  let siteSeo = { ...site.seo };
  for (const edit of edits) {
    const pageId = edit.page ?? pageInView;
    switch (edit.op) {
      case 'update':
      case 'replace':
      case 'remove':
      case 'insert': {
        const page = bodyOf(pageId);
        if (!page) {
          problems.push(`${edit.op}: there is no page ${pageId}.`);
          break;
        }
        const target = edit.target === undefined ? null : page.at.get(edit.target);
        if (edit.target !== undefined && !target) {
          problems.push(`${edit.op}: there is no part ${edit.target} on ${pageName(pageId)}.`);
          break;
        }
        if (edit.op === 'update') {
          const props = parse(edit.props);
          if (!target || props === null || typeof props !== 'object' || Array.isArray(props)) {
            problems.push(`update ${edit.target ?? ''}: give target and props as a JSON object.`);
            break;
          }
          const next: Record<string, unknown> = { ...(target.node.props ?? {}) };
          for (const [key, value] of Object.entries(props as Record<string, unknown>)) {
            if (value === null) delete next[key];
            else next[key] = value;
          }
          target.node.props = fitProps(target.node.type, next);
        } else if (edit.op === 'remove') {
          if (!target) {
            problems.push('remove: name the part (target).');
            break;
          }
          const i = target.parent.indexOf(target.node);
          if (i >= 0) target.parent.splice(i, 1);
        } else {
          const read = partOf(parse(edit.node));
          const part = read && fitPart(read);
          if (!part) {
            problems.push(`${edit.op} ${edit.target ?? ''}: node must be one part as JSON, {"type": ..., "props": {...}}.`);
            break;
          }
          if (edit.op === 'replace') {
            if (!target) {
              problems.push('replace: name the part (target).');
              break;
            }
            const i = target.parent.indexOf(target.node);
            if (i >= 0) target.parent[i] = part;
          } else if (!target) {
            page.body.push(part);
          } else if (edit.position === 'inside-start' || edit.position === 'inside-end') {
            target.node.children ??= [];
            if (edit.position === 'inside-start') target.node.children.unshift(part);
            else target.node.children.push(part);
          } else {
            const i = target.parent.indexOf(target.node);
            target.parent.splice(edit.position === 'before' ? Math.max(0, i) : i + 1, 0, part);
          }
        }
        const named = edit.op === 'update' || edit.op === 'remove' ? target?.node.type : (partOf(parse(edit.node))?.type ?? target?.node.type);
        const label = `${pageName(pageId)}: ${named ? partTitle(named) : 'a part'} ${{ update: 'changed', replace: 'replaced', remove: 'removed', insert: 'added' }[edit.op]}`;
        if (!partChanges.some((c) => c.label === label)) partChanges.push({ path: pagePath(pageId), label });
        break;
      }
      case 'write': {
        const path = edit.path ?? '';
        if (path !== STYLE_FILE && !/^components\/[A-Z][A-Za-z0-9]{0,63}\.(tsx|jsx)$/.test(path)) {
          problems.push(`write ${path}: only ${STYLE_FILE} and components/<Name>.tsx can be written here.`);
          break;
        }
        if (edit.content === undefined) {
          problems.push(`write ${path}: give the whole file as content.`);
          break;
        }
        files[path] = edit.content;
        changes.set(path, path === STYLE_FILE ? 'Styles' : path.slice('components/'.length).replace(/\.(tsx|jsx)$/, ''));
        break;
      }
      case 'new-page': {
        const path = edit.path ?? '';
        const body = parse(edit.node);
        const parts = Array.isArray(body) ? body.map((b) => { const read = partOf(b); return read && fitPart(read); }) : null;
        if (!SITE_PATH.test(path) || pages.some((p) => p.path === path)) {
          problems.push(`new-page ${path}: give an address no page has, such as /pricing.`);
          break;
        }
        if (!parts || parts.some((p) => p === null)) {
          problems.push(`new-page ${path}: node must be a JSON list of parts.`);
          break;
        }
        const id = randomUUID();
        const name = (edit.name ?? edit.title ?? path).slice(0, 120) || path;
        pages = [...pages, { id, name, path }];
        files[pagePath(id)] = writeJson({ format: 1, kind: 'web', seo: { ...(edit.title ? { title: edit.title.slice(0, 300) } : {}), ...(edit.description ? { description: edit.description.slice(0, 1000) } : {}) }, body: parts });
        changes.set(pagePath(id), `New page ${name}`);
        break;
      }
      case 'page-seo': {
        const file = pageOf(files, pageId);
        if (!file) {
          problems.push(`page-seo: there is no page ${pageId}.`);
          break;
        }
        const seo = { ...file.seo, ...(edit.title ? { title: edit.title.slice(0, 300) } : {}), ...(edit.description ? { description: edit.description.slice(0, 1000) } : {}) };
        const held = bodies.get(pageId);
        files[pagePath(pageId)] = writeJson({ ...file, seo, ...(held ? { body: held.body } : {}) });
        changes.set(pagePath(pageId), pageName(pageId));
        break;
      }
      case 'site-seo':
        siteSeo = { ...siteSeo, ...(edit.title ? { title: edit.title.slice(0, 120) } : {}), ...(edit.description ? { description: edit.description.slice(0, 1000) } : {}) };
        changes.set(SITE_FILE, 'Site title and description');
        break;
    }
  }
  for (const [pageId, page] of bodies) {
    const file = pageOf(files, pageId);
    if (file) files[pagePath(pageId)] = writeJson({ ...file, body: page.body });
  }
  if (pages !== site.pages || siteSeo !== site.seo) files[SITE_FILE] = writeJson({ ...site, pages, seo: siteSeo });
  return { files, changes: [...partChanges, ...[...changes].map(([path, label]) => ({ path, label }))], problems };
}

const FACT_FIELDS: Readonly<Record<string, { list: string; fields: readonly string[]; placeholder: string }>> = {
  testimonials: { list: 'items', fields: ['quote', 'name', 'role'], placeholder: 'Add a real customer quote' },
  stats: { list: 'items', fields: ['value'], placeholder: 'Add a real figure' },
  pricing: { list: 'plans', fields: ['price'], placeholder: 'Your price' },
  logos: { list: 'items', fields: ['name'], placeholder: 'Add a real client or partner' },
};

const isPlaceholder = (text: string) => /^\s*\[[^\]]{2,80}\]\s*$/.test(text);
const plain = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim();

export function guardFacts(before: Files, after: Files, said: string): { files: Files; replaced: string[] } {
  const known = plain(`${said}\n${Object.values(before).join('\n')}`);
  const replaced = new Set<string>();
  const files: Files = { ...after };
  const kept = (value: string) => value.trim() === '' || isPlaceholder(value) || known.includes(plain(value));
  const walk = (nodes: SiteNode[]) => {
    for (const node of nodes) {
      const rule = FACT_FIELDS[node.type];
      const props = node.props ?? {};
      if (rule && Array.isArray(props[rule.list])) {
        for (const item of props[rule.list] as Record<string, unknown>[]) {
          if (item === null || typeof item !== 'object') continue;
          for (const field of rule.fields) {
            const value = item[field];
            if (typeof value === 'string' && !kept(value)) {
              item[field] = `[${rule.placeholder}]`;
              replaced.add(rule.placeholder.toLowerCase());
            }
          }
        }
      }
      const links = (holder: Record<string, unknown>) => {
        for (const key of ['href', 'buttonHref', 'secondaryHref', 'link', 'mapHref']) {
          const value = holder[key];
          if (typeof value !== 'string') continue;
          if (isPlaceholder(value)) {
            holder[key] = '#add-link';
            replaced.add(value.trim().slice(1, -1).toLowerCase() || 'a link only the business can give');
          } else if (/^https?:\/\//i.test(value) && !known.includes(plain(value))) {
            holder[key] = '#add-link';
            replaced.add('a link only the business can give');
          }
        }
      };
      links(props);
      const pictures = (holder: Record<string, unknown>) => {
        for (const key of ['image', 'src', 'avatar', 'logo']) {
          const value = holder[key];
          if (typeof value === 'string' && /^https?:\/\//i.test(value) && !known.includes(plain(value))) {
            delete holder[key];
            replaced.add('a picture of your own');
          }
        }
      };
      pictures(props);
      for (const list of Object.values(props)) if (Array.isArray(list)) for (const item of list) if (item !== null && typeof item === 'object') pictures(item as Record<string, unknown>);
      for (const list of Object.values(props)) if (Array.isArray(list)) for (const item of list) if (item !== null && typeof item === 'object') links(item as Record<string, unknown>);
      if (node.children) walk(node.children);
    }
  };
  for (const path of Object.keys(after)) {
    if (!/^pages\/[0-9a-f-]{36}\.json$/.test(path) || after[path] === before[path]) continue;
    const id = path.slice('pages/'.length, -'.json'.length);
    const page = pageOf(after, id);
    if (!page) continue;
    const body = structuredClone<SiteNode[]>(page.body);
    walk(body);
    files[path] = writeJson({ ...page, body });
  }
  return { files, replaced: [...replaced] };
}


const stems = (text: string) => new Set((text.toLowerCase().match(/[a-z0-9][a-z0-9-]{4,}/g) ?? []).map((w) => w.slice(0, 5)));

function sourced(claim: Claim, sources: { ask: string; profile: string; site: string; pictures: boolean }): boolean {
  if (claim.source === 'none') return false;
  if (claim.source === 'picture') return sources.pictures;
  const words = [...stems(claim.text)];
  if (words.length === 0) return true;
  const from = stems(claim.source === 'ask' ? sources.ask : claim.source === 'profile' ? sources.profile : sources.site);
  return words.filter((w) => from.has(w)).length * 2 >= words.length;
}

export function dropUnsourced(before: Files, after: Files, claims: readonly Claim[], sources: { ask: string; profile: string; site: string; pictures: boolean }): { files: Files; leftOut: string[] } {
  const unsourced = claims.filter((c) => !sourced(c, sources));
  if (unsourced.length === 0) return { files: after, leftOut: [] };
  const leftOut = new Set<string>();
  const fix = (value: string): string => {
    let out = value;
    for (const claim of unsourced) {
      const at = out.indexOf(claim.text);
      if (at < 0) continue;
      leftOut.add(claim.text);
      if (claim.neutral !== '' && claim.neutral !== claim.text) {
        out = out.slice(0, at) + claim.neutral + out.slice(at + claim.text.length);
        continue;
      }
      const start = Math.max(out.lastIndexOf('. ', at) + 1, 0);
      const stop = out.indexOf('. ', at + claim.text.length);
      out = `${out.slice(0, start)}${stop < 0 ? '' : out.slice(stop + 1)}`.replace(/\s{2,}/g, ' ').trim();
      if (out === '') out = `[Add if true: ${claim.text.slice(0, 80)}]`;
    }
    return out;
  };
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') return fix(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, walk(v)]));
    return value;
  };
  const files: Files = { ...after };
  for (const path of Object.keys(after)) {
    if (!/^pages\/[0-9a-f-]{36}\.json$/.test(path) || after[path] === before[path]) continue;
    const page = pageOf(after, path.slice('pages/'.length, -'.json'.length));
    if (!page) continue;
    const body = (page.body as unknown[]).map((node) => {
      const n = node as SiteNode;
      return { ...n, ...(n.props ? { props: walk(n.props) as Record<string, unknown> } : {}), ...(n.children ? { children: walk(n.children) as SiteNode[] } : {}) };
    });
    files[path] = writeJson({ ...page, body });
  }
  return { files, leftOut: [...leftOut] };
}

const ANCHOR_TYPES: Readonly<Record<string, readonly string[]>> = {
  faq: ['faq'], questions: ['faq'], services: ['features'], treatments: ['features'], features: ['features'], offer: ['features'],
  pricing: ['pricing'], prices: ['pricing'], plans: ['pricing'], reviews: ['testimonials'], testimonials: ['testimonials'],
  steps: ['steps'], process: ['steps'], 'how-it-works': ['steps'], about: ['feature-row'], why: ['feature-row'],
  contact: ['cta', 'footer'], book: ['cta'], booking: ['cta'], start: ['cta'], hours: ['footer'],
};

export function fixMenuLinks(before: Files, after: Files): { files: Files; dropped: string[] } {
  const paths = new Set(siteOf(after).pages.map((p) => p.path));
  const dropped: string[] = [];
  const files: Files = { ...after };
  for (const path of Object.keys(after)) {
    if (!/^pages\/[0-9a-f-]{36}\.json$/.test(path) || after[path] === before[path]) continue;
    const page = pageOf(after, path.slice('pages/'.length, -'.json'.length));
    if (!page) continue;
    const body = structuredClone<SiteNode[]>(page.body);
    const all: SiteNode[] = [];
    const collect = (nodes: SiteNode[]) => nodes.forEach((n) => (all.push(n), n.children && collect(n.children)));
    collect(body);
    const ids = new Set(all.flatMap((n) => (typeof n.props?.['id'] === 'string' ? [n.props['id']] : [])));
    const menus = ['header', 'footer', 'menu'];
    const target = (href: string): string | null => {
      if (href === '#add-link' || /^(https?:|mailto:|tel:)/i.test(href)) return href;
      if (href.startsWith('/')) return paths.has(href.split(/[?#]/)[0] ?? href) ? href : null;
      if (!href.startsWith('#')) return href;
      const anchor = href.slice(1);
      if (ids.has(anchor)) return href;
      const holder = all.find((n) => !menus.includes(n.type) && (ANCHOR_TYPES[anchor] ?? [anchor]).includes(n.type));
      if (!holder) return null;
      const id = holder.props?.['id'];
      if (typeof id === 'string' && id !== '') return `#${id}`;
      holder.props = { ...(holder.props ?? {}), id: anchor };
      ids.add(anchor);
      return href;
    };
    for (const node of all) {
      if (!menus.includes(node.type) || !Array.isArray(node.props?.['links'])) continue;
      node.props = {
        ...node.props,
        links: (node.props['links'] as Record<string, unknown>[]).flatMap((link) => {
          const href = typeof link?.['href'] === 'string' ? link['href'] : '';
          const label = typeof link?.['label'] === 'string' ? link['label'] : '';
          const to = target(href);
          if (to === href) return [link];
          if (to !== null) return [{ ...link, href: to }];
          dropped.push(label !== '' ? label : href);
          return [];
        }),
      };
    }
    files[path] = writeJson({ ...page, body });
  }
  return { files, dropped };
}
