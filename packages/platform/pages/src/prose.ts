// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import * as z from 'zod';
import { signatureRuns, standardRuns } from './fonts.ts';

export const FILL_KINDS = ['signature', 'initials', 'date', 'text', 'checkbox', 'dropdown'] as const;
export type FillKind = (typeof FILL_KINDS)[number];

export interface Fillable {
  id: string;
  kind: FillKind;
  role: string;
  required: boolean;
  label: string;
  options: string[];
}

export interface ProseNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: ProseNode[];
  text?: string;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
}

const BLOCKS = new Set(['paragraph', 'heading', 'bulletList', 'orderedList', 'blockquote', 'table', 'image', 'horizontalRule', 'pageBreak', 'lineItems', 'totals']);
const INLINE = new Set(['text', 'hardBreak', 'fillable']);
const MARKS = new Set(['bold', 'italic', 'underline', 'strike', 'link']);
const ALIGN = new Set(['left', 'center', 'right', 'justify']);
const HOLDS: Readonly<Record<string, ReadonlySet<string>>> = {
  doc: BLOCKS,
  paragraph: INLINE,
  heading: INLINE,
  bulletList: new Set(['listItem']),
  orderedList: new Set(['listItem']),
  listItem: new Set(['paragraph', 'heading', 'bulletList', 'orderedList']),
  blockquote: new Set(['paragraph', 'heading', 'bulletList', 'orderedList']),
  table: new Set(['tableRow']),
  tableRow: new Set(['tableCell', 'tableHeader']),
  tableCell: new Set(['paragraph', 'heading', 'bulletList', 'orderedList', 'image']),
  tableHeader: new Set(['paragraph', 'heading', 'bulletList', 'orderedList', 'image']),
};
const FIELD_ID = /^[A-Za-z0-9_-]{1,64}$/;
const NODE_KEYS = new Set(['type', 'attrs', 'content', 'text', 'marks']);
const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');
const LINK = /^(https?:\/\/|mailto:|tel:)[^\s<>"]+$/i;
const DATA_IMAGE = /^data:image\/(png|jpeg|gif|webp);base64,/i;

export const PROSE_LIMITS = { nodes: 20_000, text: 400_000, fields: 300, depth: 16 } as const;

export function proseProblem(value: unknown): string | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || (value as ProseNode).type !== 'doc') return 'The document must be a tree whose top node is { "type": "doc" }.';
  let nodes = 0;
  let text = 0;
  const ids = new Set<string>();
  const walk = (node: unknown, parent: string, depth: number, at: string): string | null => {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return `${at} must be a node object.`;
    const n = node as ProseNode;
    if (++nodes > PROSE_LIMITS.nodes) return `A document holds at most ${PROSE_LIMITS.nodes} nodes.`;
    if (depth > PROSE_LIMITS.depth) return `A document nests at most ${PROSE_LIMITS.depth} deep.`;
    for (const key of Object.keys(n)) if (!NODE_KEYS.has(key)) return `${at}: a node holds only type, attrs, content, text and marks; "${key}" is not one.`;
    const allowed = HOLDS[parent];
    if (typeof n.type !== 'string' || !allowed?.has(n.type)) return `${at}: a ${parent} cannot hold "${String(n.type)}". It holds: ${[...(allowed ?? [])].join(', ')}.`;
    const attrs = n.attrs ?? {};
    if (typeof attrs !== 'object' || attrs === null || Array.isArray(attrs)) return `${at}.attrs must be an object.`;
    for (const [key, v] of Object.entries(attrs)) {
      const plain = (x: unknown) => x === null || typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean';
      if (!(plain(v) || (Array.isArray(v) && v.every(plain)))) return `${at}.attrs.${key} must be text, a number, true or false, or a list of them.`;
    }
    const align = attrs['textAlign'];
    if (align !== undefined && align !== null && !(typeof align === 'string' && ALIGN.has(align))) return `${at}: textAlign is left, center, right or justify.`;
    switch (n.type) {
      case 'text': {
        if (typeof n.text !== 'string' || n.text === '') return `${at}: a text node needs its text.`;
        text += n.text.length;
        if (text > PROSE_LIMITS.text) return `A document holds at most ${PROSE_LIMITS.text} characters.`;
        for (const mark of n.marks ?? []) {
          if (mark === null || typeof mark !== 'object' || !MARKS.has(mark.type)) return `${at}: marks are ${[...MARKS].join(', ')}.`;
          if (mark.type === 'link' && !LINK.test(textOf(mark.attrs?.['href']))) return `${at}: a link starts with https://, http://, mailto: or tel:.`;
        }
        return null;
      }
      case 'heading': {
        const level = attrs['level'];
        if (level !== 1 && level !== 2 && level !== 3) return `${at}: a heading's level is 1, 2 or 3.`;
        break;
      }
      case 'image': {
        const src = attrs['src'];
        if (typeof src !== 'string' || !(DATA_IMAGE.test(src) || /^https:\/\/[^\s<>"]+$/i.test(src))) return `${at}: an image is a media library address (https://) or a PNG, JPEG, GIF or WebP in base64.`;
        const width = attrs['width'];
        if (width !== undefined && width !== null && !(typeof width === 'number' && width > 0 && width <= 2000)) return `${at}: an image's width is a number of points up to 2000.`;
        if (attrs['alt'] !== undefined && attrs['alt'] !== null && (typeof attrs['alt'] !== 'string' || attrs['alt'].length > 500)) return `${at}: alt is text of at most 500 characters.`;
        return null;
      }
      case 'tableCell':
      case 'tableHeader':
        for (const span of ['colspan', 'rowspan']) {
          const v = attrs[span];
          if (v !== undefined && v !== null && !(Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 20)) return `${at}: ${span} is a whole number from 1 to 20.`;
        }
        break;
      case 'orderedList': {
        const start = attrs['start'];
        if (start !== undefined && start !== null && !(Number.isInteger(start) && (start as number) >= 0 && (start as number) <= 100_000)) return `${at}: a list starts at a whole number.`;
        break;
      }
      case 'fillable': {
        const problem = fillableProblem(attrs, at);
        if (problem !== null) return problem;
        const id = String(attrs['id']);
        if (ids.has(id)) return `${at}: two fields share the id "${id}"; each field needs its own.`;
        ids.add(id);
        if (ids.size > PROSE_LIMITS.fields) return `A document holds at most ${PROSE_LIMITS.fields} fields.`;
        return null;
      }
      default:
        break;
    }
    if (n.content === undefined) return null;
    if (!Array.isArray(n.content)) return `${at}.content must be a list.`;
    if (!HOLDS[n.type]) return `${at}: a ${n.type} holds nothing.`;
    for (const [i, child] of n.content.entries()) {
      const problem = walk(child, n.type, depth + 1, `${at}.content.${i}`);
      if (problem !== null) return problem;
    }
    return null;
  };
  const doc = value as ProseNode;
  if (!Array.isArray(doc.content)) return 'The document needs its content: a list of blocks.';
  for (const [i, child] of doc.content.entries()) {
    const problem = walk(child, 'doc', 1, `content.${i}`);
    if (problem !== null) return problem;
  }
  return null;
}

function fillableProblem(attrs: Record<string, unknown>, at: string): string | null {
  if (typeof attrs['id'] !== 'string' || !FIELD_ID.test(attrs['id']) || attrs['id'] === '__proto__') return `${at}: a field's id is 1 to 64 letters, digits, - or _.`;
  if (!(FILL_KINDS as readonly unknown[]).includes(attrs['kind'])) return `${at}: a field's kind is one of ${FILL_KINDS.join(', ')}.`;
  const role = attrs['role'];
  if (typeof role !== 'string' || role.trim() === '' || role.length > 60) return `${at}: a field names the role that fills it ("Client"), at most 60 characters.`;
  if (attrs['required'] !== undefined && typeof attrs['required'] !== 'boolean') return `${at}: required is true or false.`;
  if (attrs['label'] !== undefined && attrs['label'] !== null && (typeof attrs['label'] !== 'string' || attrs['label'].length > 200)) return `${at}: a field's label is at most 200 characters.`;
  const options = attrs['options'];
  if (attrs['kind'] === 'dropdown') {
    if (!Array.isArray(options) || options.length === 0 || options.length > 50) return `${at}: a dropdown has 1 to 50 options.`;
    const seen = new Set<string>();
    for (const o of options) {
      if (typeof o !== 'string' || o.trim() === '' || o.length > 200) return `${at}: each option is text of at most 200 characters.`;
      if (seen.has(o)) return `${at}: the option "${o}" is there twice.`;
      seen.add(o);
    }
  } else if (options !== undefined && options !== null && !(Array.isArray(options) && options.length === 0)) return `${at}: only a dropdown has options.`;
  return null;
}

export function fillablesIn(value: unknown): Fillable[] {
  const out: Fillable[] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (node === null || typeof node !== 'object') return;
    const n = node as ProseNode & { body?: unknown; children?: unknown; props?: { doc?: unknown } };
    if (n.type === 'fillable' && n.attrs) {
      const a = n.attrs;
      out.push({
        id: String(a['id']),
        kind: a['kind'] as FillKind,
        role: String(a['role']).trim(),
        required: a['required'] !== false,
        label: typeof a['label'] === 'string' ? a['label'] : '',
        options: Array.isArray(a['options']) ? a['options'].filter((o): o is string => typeof o === 'string') : [],
      });
      return;
    }
    walk(n.content);
    walk(n.body);
    walk(n.children);
    if (n.type === 'prose') walk(n.props?.doc);
  };
  walk(value);
  return out;
}

export function mapProseText(value: unknown, fill: (text: string) => string): unknown {
  const walk = (node: ProseNode): ProseNode => {
    if (node.type === 'text' && typeof node.text === 'string') return { ...node, text: fill(node.text) };
    return Array.isArray(node.content) ? { ...node, content: node.content.map(walk) } : node;
  };
  return value !== null && typeof value === 'object' ? walk(value as ProseNode) : value;
}

export function mapProseImages(value: unknown, image: (src: string, at: string) => Promise<string | null>): Promise<unknown> {
  const walk = async (node: ProseNode, at: string): Promise<ProseNode | null> => {
    if (node.type === 'image') {
      const src = await image(textOf(node.attrs?.['src']), at);
      return src === null ? null : { ...node, attrs: { ...node.attrs, src } };
    }
    if (!Array.isArray(node.content)) return node;
    const kids: ProseNode[] = [];
    for (const [i, child] of node.content.entries()) {
      const out = await walk(child, `${at}.content.${i}`);
      if (out !== null) kids.push(out);
    }
    return { ...node, content: kids };
  };
  return value !== null && typeof value === 'object' ? walk(value as ProseNode, 'doc') : Promise.resolve(value);
}

export function proseBreaks(value: unknown): number {
  let n = 0;
  const walk = (node: unknown) => {
    if (node === null || typeof node !== 'object') return;
    if ((node as ProseNode).type === 'pageBreak') n++;
    const content = (node as ProseNode).content;
    if (Array.isArray(content)) content.forEach(walk);
  };
  walk(value);
  return n;
}

export const FilledIn = z.object({ text: z.string().max(2_000).optional(), image: z.string().optional(), checked: z.boolean().optional(), at: z.string().optional() });
export type FilledIn = z.output<typeof FilledIn>;


type Block = Record<string, unknown>;

export interface ProseStyle {
  font: string;
  headingFont: string;
  text: string;
  primary: string;
  lineItems: () => Block;
  hasLines: boolean;
  totals: () => Block | null;
  fields: Readonly<Record<string, FilledIn>>;
  signers: Readonly<Record<string, Signer>>;
  width: number;
}

export interface Signer {
  name?: string | undefined;
  business?: string | undefined;
}

const PROSE_TYPE = {
  body: 10.5,
  lineHeight: 1.3,
  headings: { 1: { size: 20, margin: [0, 0, 0, 10] }, 2: { size: 14, margin: [0, 12, 0, 6] }, 3: { size: 11.5, margin: [0, 10, 0, 4] } },
  after: 8,
} as const;

const GREY = '#6b7280';
const MUTED = '#374151';
const RULE = '#d1d5db';
const TICK = '#1f2937';
const INK = '#1e3a8a';
const SIGNED_IMAGE = /^data:image\/(png|jpe?g);base64,/i;
const PRINTED_IMAGE = /^data:image\/(png|jpe?g);base64,/i;

export function dateOf(at: string | undefined): string | null {
  if (at === undefined) return null;
  const time = Date.parse(at);
  return Number.isNaN(time) ? null : new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(time));
}

const KIND_WORDS: Readonly<Record<FillKind, string>> = { signature: 'Signature', initials: 'Initials', date: 'Date signed', text: 'Text', checkbox: 'Checkbox', dropdown: 'Choice' };

const caption = (f: Fillable) => `${f.label.trim() || KIND_WORDS[f.kind]} (${f.role})`;

const asFillable = (attrs: Record<string, unknown>): Fillable => fillablesIn({ type: 'fillable', attrs })[0] ?? { id: '', kind: 'text', role: '', required: false, label: '', options: [] };

export interface MarkSpec {
  kind: 'signature' | 'initials';
  image?: string | undefined;
  text?: string | undefined;
  at?: string | undefined;
  name?: string | undefined;
  business?: string | undefined;
  role: string;
  label?: string | undefined;
}

function typedMark(typed: string, small: boolean): Block {
  const room = small ? 90 : 212;
  const runs = signatureRuns(typed);
  const ems = runs.reduce((sum, r) => sum + [...r.text].length * (r.font?.startsWith('Hand') ? 0.46 : 0.6), 0);
  const size = Math.max(11, Math.min(small ? 20 : 28, Math.floor(room / Math.max(0.5, ems))));
  const text = runs.map((r) => (r.font === null ? { text: r.text, font: 'Times', italics: true } : { text: r.text, font: r.font }));
  return { text, color: INK, fontSize: size, lineHeight: 1 };
}

const nameRuns = (text: string): Block[] => standardRuns(text).map((r) => (r.font === null ? { text: r.text } : { text: r.text, font: r.font }));

export function signatureBlock(m: MarkSpec): Block {
  const small = m.kind === 'initials';
  const width = small ? 96 : 220;
  const height = small ? 36 : 48;
  const typed = m.text?.trim() ?? '';
  let mark: Block | null = null;
  if (m.image !== undefined && SIGNED_IMAGE.test(m.image)) mark = { image: m.image, fit: [width, height - 4] };
  else if (typed !== '') mark = typedMark(typed, small);
  const day = mark === null ? null : dateOf(m.at);
  const what = m.label?.trim() ? `${m.label.trim()} · ${m.role}` : m.role;
  const name = m.name?.trim() ?? '';
  const business = m.business?.trim() ?? '';
  const shownName = mark !== null && m.image === undefined && typed !== '' ? typed : name;
  const under: Block[] =
    mark === null
      ? [{ text: `${m.label?.trim() || (small ? 'Initials' : 'Signature')} · ${m.role}`, fontSize: 7.5, color: GREY }]
      : [
          ...(!small && shownName !== '' ? [{ text: nameRuns(shownName), fontSize: 8.5, color: MUTED }] : []),
          { text: day === null ? what : `${what} · Signed ${day}`, fontSize: 7.5, color: GREY },
          ...(!small && business !== '' ? [{ text: nameRuns(name === '' ? `Signed for ${business}` : `Signed for ${business} by ${name}`), fontSize: 7.5, color: GREY }] : []),
        ];
  return {
    unbreakable: true,
    stack: [
      {
        table: { widths: [width], heights: [height], body: [[{ stack: [mark ?? { text: ' ' }], verticalAlignment: 'bottom' }]] },
        layout: { hLineWidth: (i: number) => (i === 1 ? 0.75 : 0), vLineWidth: () => 0, hLineColor: () => MUTED, paddingLeft: () => 0, paddingRight: () => 0, paddingTop: () => 0, paddingBottom: () => 5 },
      },
      { stack: under, margin: [0, 3, 0, 0], lineHeight: 1.2 },
    ],
    margin: [0, 4, 0, 10],
  };
}

function markBlock(f: Fillable, done: FilledIn | undefined, style: ProseStyle): Block {
  const kind = f.kind === 'initials' ? 'initials' : 'signature';
  const signer = style.signers[f.role];
  return signatureBlock({ kind, image: done?.image, text: done?.text, at: done?.at, name: signer?.name, business: signer?.business, role: f.role, label: f.label });
}

function tickBox(checked: boolean): Block {
  const s = 9.5;
  const top = 0.4;
  return {
    width: s + 6,
    canvas: checked
      ? [
          { type: 'rect', x: 0, y: top, w: s, h: s, r: 2, color: TICK },
          { type: 'polyline', points: [{ x: 2.3, y: top + 4.9 }, { x: 4.1, y: top + 6.9 }, { x: 7.3, y: top + 2.7 }], lineWidth: 1.4, lineColor: '#ffffff', lineCap: 'round' },
        ]
      : [{ type: 'rect', x: 0.4, y: top + 0.4, w: s - 0.8, h: s - 0.8, r: 2, lineWidth: 0.8, lineColor: GREY }],
  };
}

function inlineField(f: Fillable, done: FilledIn | undefined): Block {
  switch (f.kind) {
    case 'date': {
      const day = dateOf(done?.at);
      return day === null ? { text: `[${caption(f)}]`, color: GREY } : { text: day, decoration: 'underline', decorationColor: RULE };
    }
    default: {
      const value = done?.text?.trim() ?? '';
      return value === '' ? { text: `[${caption(f)}]`, color: GREY } : { text: value, decoration: 'underline', decorationColor: RULE };
    }
  }
}

function runs(nodes: readonly ProseNode[] | undefined, style: ProseStyle): Block[] {
  const out: Block[] = [];
  for (const n of nodes ?? []) {
    if (n.type === 'hardBreak') out.push({ text: '\n' });
    else if (n.type === 'fillable') out.push(inlineField(asFillable(n.attrs ?? {}), style.fields[textOf(n.attrs?.['id'])]));
    else if (n.type === 'text' && typeof n.text === 'string') {
      const run: Block = { text: n.text };
      const decoration: string[] = [];
      for (const m of n.marks ?? []) {
        if (m.type === 'bold') run['bold'] = true;
        if (m.type === 'italic') run['italics'] = true;
        if (m.type === 'underline') decoration.push('underline');
        if (m.type === 'strike') decoration.push('lineThrough');
        if (m.type === 'link' && LINK.test(textOf(m.attrs?.['href']))) {
          run['link'] = textOf(m.attrs?.['href']);
          run['color'] = style.primary;
          decoration.push('underline');
        }
      }
      if (decoration.length > 0) run['decoration'] = decoration[0];
      const parts = standardRuns(n.text);
      if (parts.every((r) => r.font === null)) out.push(run);
      else for (const r of parts) out.push(r.font === null ? { ...run, text: r.text } : { ...run, text: r.text, font: r.font });
    }
  }
  return out;
}

const alignOf = (node: ProseNode) => (ALIGN.has(textOf(node.attrs?.['textAlign'])) ? textOf(node.attrs?.['textAlign']) : 'left');

function lineBlocks(node: ProseNode, style: ProseStyle, base: Block): Block[] {
  const out: Block[] = [];
  let pending: ProseNode[] = [];
  let box: { f: Fillable; checked: boolean } | null = null;
  const flush = (beforeMark: boolean) => {
    const words = runs(pending, style);
    pending = [];
    const tight = beforeMark ? { margin: [0, 0, 0, 0] } : {};
    if (box !== null) {
      const label = box.f.label.trim();
      const first = words[0]?.['text'];
      const gap = label !== '' && words.length > 0 && !(typeof first === 'string' && /^\s/.test(first)) ? [{ text: ' ' }] : [];
      const text = [...(label === '' ? [] : [{ text: label }]), ...gap, ...words];
      out.push({ ...base, columns: [tickBox(box.checked), { width: '*', text: text.length > 0 ? text : ' ', alignment: alignOf(node) }], columnGap: 0, ...tight });
      box = null;
      return;
    }
    if (words.length === 0 || words.every((w) => typeof w['text'] === 'string' && w['text'].trim() === '')) return;
    out.push({ ...base, text: words, alignment: alignOf(node), ...tight });
  };
  for (const child of node.content ?? []) {
    const kind = child.type === 'fillable' ? child.attrs?.['kind'] : null;
    if (kind === 'signature' || kind === 'initials') {
      flush(true);
      const f = asFillable(child.attrs ?? {});
      out.push(markBlock(f, style.fields[f.id], style));
    } else if (kind === 'checkbox') {
      flush(true);
      const f = asFillable(child.attrs ?? {});
      box = { f, checked: style.fields[f.id]?.checked === true };
    } else pending.push(child);
  }
  flush(false);
  if (out.length === 0) out.push({ ...base, text: ' ' });
  return out;
}

function tableBlock(node: ProseNode, style: ProseStyle): Block | null {
  const rows = (node.content ?? []).filter((r) => r.type === 'tableRow');
  if (rows.length === 0) return null;
  const grid: (Block | null)[][] = rows.map(() => []);
  let columns = 0;
  rows.forEach((row, r) => {
    let c = 0;
    for (const cell of row.content ?? []) {
      while (grid[r]?.[c] !== undefined) c++;
      const colSpan = Math.min(20, Math.max(1, Number(cell.attrs?.['colspan'] ?? 1) || 1));
      const rowSpan = Math.min(rows.length - r, Math.max(1, Number(cell.attrs?.['rowspan'] ?? 1) || 1));
      const kids = blocks(cell.content ?? [], { ...style, width: Math.max(40, style.width / 2) });
      const last = kids.at(-1);
      if (last !== undefined) kids[kids.length - 1] = { ...last, margin: [0, 0, 0, 0] };
      const block: Block = { stack: kids.length > 0 ? kids : [{ text: ' ' }], ...(cell.type === 'tableHeader' ? { fillColor: '#f3f4f6', bold: true } : {}) };
      if (colSpan > 1) block['colSpan'] = colSpan;
      if (rowSpan > 1) block['rowSpan'] = rowSpan;
      for (let dr = 0; dr < rowSpan; dr++) for (let dc = 0; dc < colSpan; dc++) {
        const line = grid[r + dr];
        if (line) line[c + dc] = dr === 0 && dc === 0 ? block : {};
      }
      c += colSpan;
      columns = Math.max(columns, c);
    }
  });
  if (columns === 0) return null;
  const body = grid.map((line) => Array.from({ length: columns }, (_, c) => line[c] ?? { text: '' }));
  return {
    table: { headerRows: rows[0]?.content?.every((c) => c.type === 'tableHeader') ? 1 : 0, dontBreakRows: true, widths: Array.from({ length: columns }, () => '*'), body },
    layout: { hLineWidth: () => 0.5, vLineWidth: () => 0.5, hLineColor: () => RULE, vLineColor: () => RULE, paddingTop: () => 5, paddingBottom: () => 5, paddingLeft: () => 6, paddingRight: () => 6 },
    margin: [0, 2, 0, PROSE_TYPE.after + 2],
  };
}

function listBlock(node: ProseNode, style: ProseStyle, depth: number): Block {
  const items = (node.content ?? []).map((item) => {
    const kids = blocks(item.content ?? [], { ...style, width: style.width - 18 }, depth + 1).map((b) => ('ul' in b || 'ol' in b ? b : { ...b, margin: [0, 0, 0, 3] }));
    return kids.length === 1 ? kids[0] : { stack: kids };
  });
  const margin = [depth > 0 ? 4 : 6, depth > 0 ? 1 : 0, 0, depth > 0 ? 2 : PROSE_TYPE.after];
  if (node.type === 'orderedList') {
    const start = Number.isInteger(node.attrs?.['start']) ? Number(node.attrs?.['start']) : 1;
    const marker = 8 + 5.5 * String(start + items.length).length;
    return {
      stack: items.map((item, i) => ({ columns: [{ width: marker, text: `${start + i}.`, color: GREY, fontSize: PROSE_TYPE.body, lineHeight: PROSE_TYPE.lineHeight }, { width: '*', stack: [item] }], columnGap: 2 })),
      margin,
    };
  }
  return { ul: items, ...(depth > 0 ? { type: 'circle' } : {}), markerColor: GREY, fontSize: PROSE_TYPE.body, margin };
}

function blocks(nodes: readonly ProseNode[], style: ProseStyle, depth = 0): Block[] {
  const out: Block[] = [];
  for (const node of nodes) {
    switch (node.type) {
      case 'paragraph':
        for (const b of lineBlocks(node, style, { font: style.font, color: style.text, fontSize: PROSE_TYPE.body, lineHeight: PROSE_TYPE.lineHeight, margin: [0, 0, 0, PROSE_TYPE.after] })) out.push(b);
        break;
      case 'heading': {
        const level = node.attrs?.['level'] === 2 ? 2 : node.attrs?.['level'] === 3 ? 3 : 1;
        const h = PROSE_TYPE.headings[level];
        for (const b of lineBlocks(node, style, { font: style.headingFont, color: style.text, bold: true, fontSize: h.size, lineHeight: 1.15, margin: h.margin })) out.push(b);
        break;
      }
      case 'bulletList':
      case 'orderedList':
        out.push(listBlock(node, style, depth));
        break;
      case 'blockquote':
        out.push({
          table: { widths: ['*'], body: [[{ stack: blocks(node.content ?? [], { ...style, width: style.width - 16 }, depth).map((b, i, all) => (i === all.length - 1 ? { ...b, margin: [0, 0, 0, 0] } : b)), color: '#4b5563', italics: true }]] },
          layout: { hLineWidth: () => 0, vLineWidth: (i: number) => (i === 0 ? 2 : 0), vLineColor: () => RULE, paddingLeft: () => 12, paddingRight: () => 0, paddingTop: () => 2, paddingBottom: () => 2 },
          margin: [0, 2, 0, PROSE_TYPE.after + 2],
        });
        break;
      case 'table': {
        const table = tableBlock(node, style);
        if (table) out.push(table);
        break;
      }
      case 'image': {
        const src = textOf(node.attrs?.['src']);
        if (!PRINTED_IMAGE.test(src)) break;
        const width = Number(node.attrs?.['width'] ?? 0);
        out.push({ image: src, fit: [Math.min(width > 0 ? width : style.width, style.width), 400], margin: [0, 4, 0, PROSE_TYPE.after + 2] });
        break;
      }
      case 'horizontalRule':
        out.push({ canvas: [{ type: 'line', x1: 0, y1: 0, x2: style.width, y2: 0, lineWidth: 0.5, lineColor: RULE }], margin: [0, 6, 0, 12] });
        break;
      case 'pageBreak':
        out.push({ text: '', pageBreak: 'after' });
        break;
      case 'lineItems':
        if (style.hasLines) out.push(style.lineItems());
        break;
      case 'totals': {
        const totals = style.totals();
        if (totals) out.push(totals);
        break;
      }
      default:
        break;
    }
  }
  return out;
}

export function proseToPdf(value: unknown, style: ProseStyle): Block {
  const doc = value as ProseNode;
  const out = blocks(Array.isArray(doc?.content) ? doc.content : [], style);
  while (out.at(-1)?.['pageBreak'] === 'after') out.pop();
  return { stack: out };
}
