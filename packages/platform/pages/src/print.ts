// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { format } from '@mados/shared/money';
import * as z from 'zod';
import { standardRuns, standardText as words } from './fonts.ts';
import { dateOf, FilledIn, proseBreaks, proseToPdf, signatureBlock, type Signer } from './prose.ts';
import { colour, num, str, type Filled, type Tokens } from './tokens.ts';

export const Currency = z.string().regex(/^[A-Z]{3}$/);
export const Money = z.object({ amountMicros: z.number().int(), currency: Currency });

export const Line = z.object({ name: z.string(), description: z.string().optional(), quantity: z.number(), unitPrice: Money, amount: Money });

export const Totals = z.object({
  subtotal: Money,
  discount: Money.optional(),
  taxes: z.array(z.object({ name: z.string(), rate: z.number(), amount: Money })).default([]),
  total: Money,
  paid: Money.optional(),
  refunded: Money.optional(),
  amountDue: Money.optional(),
  parts: z.array(z.object({ label: z.string().max(100), dueOn: z.string().max(40), amount: Money })).max(24).optional(),
  tipsNote: z.string().max(200).optional(),
});

export const Signed = z.object({ text: z.string().max(200).optional(), image: z.string().optional(), at: z.string().optional() });
export type Signed = z.output<typeof Signed>;

export const Certificate = z.object({
  title: z.string().max(255),
  documentId: z.string().max(64),
  shownSha256: z.string().max(64),
  completedAt: z.string(),
  recipients: z
    .array(
      z.object({
        name: z.string().max(200),
        email: z.string().max(320),
        role: z.string().max(40),
        as: z.string().max(60).optional(),
        person: z.string().max(200).optional(),
        business: z.string().max(200).optional(),
      }),
    )
    .max(200),
  events: z.array(z.object({ at: z.string(), who: z.string().max(200), action: z.string().max(60), device: z.string().max(400).optional(), address: z.string().max(64).optional() })).max(2_000),
});
export type Certificate = z.output<typeof Certificate>;

export const PrintData = z
  .object({
    lines: z.array(Line).optional(),
    totals: Totals.optional(),
    signatures: z.record(z.string(), Signed).optional(),
    fields: z.record(z.string(), FilledIn).optional(),
    certificate: Certificate.optional(),
  })
  .catchall(z.unknown());
export type PrintData = z.output<typeof PrintData>;

export const PDF_MAX_PAGES = 500;

export interface PrintJob {
  title: string;
  savedAt: string;
  body: Filled[];
  tokens: Tokens;
  data: PrintData;
  maxPages: number;
}

type Block = Record<string, unknown>;

export function pdfFont(family: string | null): 'Helvetica' | 'Times' | 'Courier' {
  const name = (family ?? '').toLowerCase();
  if (/mono|courier|consol/.test(name)) return 'Courier';
  if (/serif/.test(name) && !/sans/.test(name)) return 'Times';
  if (/times|georgia|garamond/.test(name)) return 'Times';
  return 'Helvetica';
}

const money = (m: z.output<typeof Money>) => format(m.amountMicros, m.currency);
const rate = (r: number) => `${Number.isInteger(r) ? r : Number(r.toFixed(4))}%`;

function lineItems(data: PrintData, tokens: Tokens): Block {
  const items = data.lines ?? [];
  const head = ['Item', 'Qty', 'Unit price', 'Amount'].map((text, i) => ({ text, bold: true, alignment: i === 0 ? 'left' : 'right', color: '#ffffff', fillColor: tokens['colour.primary'] ?? '#2563eb' }));
  const rows = items.map((line) => [
    line.description ? { stack: [{ text: words(line.name) }, { text: words(line.description), fontSize: 8, color: '#6b7280' }] } : { text: words(line.name) },
    { text: String(line.quantity), alignment: 'right' },
    { text: money(line.unitPrice), alignment: 'right' },
    { text: money(line.amount), alignment: 'right' },
  ]);
  return {
    table: { headerRows: 1, dontBreakRows: true, widths: ['*', 'auto', 'auto', 'auto'], body: [head, ...(rows.length > 0 ? rows : [[{ text: 'No lines', colSpan: 4, color: '#6b7280' }, '', '', '']])] },
    layout: {
      hLineWidth: (i: number) => (i === 0 ? 0 : 0.5),
      vLineWidth: () => 0,
      hLineColor: () => '#e5e7eb',
      paddingTop: () => 7,
      paddingBottom: () => 7,
      paddingLeft: () => 6,
      paddingRight: () => 6,
    },
    margin: [0, 8, 0, 8],
  };
}

function totals(data: PrintData): Block | null {
  const t = data.totals;
  if (!t) return null;
  const row = (label: string, value: string, bold = false) => [
    { text: words(label), alignment: 'right', bold },
    { text: value, alignment: 'right', bold },
  ];
  const body = [row('Subtotal', money(t.subtotal))];
  if (t.discount && t.discount.amountMicros !== 0) body.push(row('Discount', `-${money(t.discount)}`));
  for (const tax of t.taxes) body.push(row(`${tax.name} (${rate(tax.rate)})`, money(tax.amount)));
  body.push(row('Total', money(t.total), true));
  if (t.paid && t.paid.amountMicros !== 0) body.push(row('Paid', money(t.paid)));
  if (t.refunded && t.refunded.amountMicros !== 0) body.push(row('Refunded', money(t.refunded)));
  if (t.amountDue) body.push(row('Amount due', money(t.amountDue), true));
  const block: Block = { columns: [{ width: '*', text: '' }, { width: 'auto', table: { widths: ['auto', 'auto'], body }, layout: 'noBorders' }], margin: [0, 8, 0, 8] };
  const parts = t.parts ?? [];
  if (parts.length === 0 && !t.tipsNote) return block;
  const schedule: Block[] =
    parts.length > 0
      ? [
          { text: 'Payment schedule', bold: true, margin: [0, 8, 0, 4] },
          {
            table: { widths: ['*', 'auto', 'auto'], body: parts.map((p) => [{ text: words(p.label) }, { text: p.dueOn, alignment: 'right' }, { text: money(p.amount), alignment: 'right' }]) },
            layout: { hLineWidth: (i: number) => (i === 0 ? 0 : 0.5), vLineWidth: () => 0, hLineColor: () => '#e5e7eb', paddingTop: () => 4, paddingBottom: () => 4 },
          },
        ]
      : [];
  return { stack: [block, ...schedule, ...(t.tipsNote ? [{ text: words(t.tipsNote), color: '#6b7280', margin: [0, 8, 0, 0] }] : [])] };
}

function signLine(c: Filled, data: PrintData): Block {
  const signer = str(c.props['signer']);
  const signed = data.signatures?.[signer];
  if (c.type === 'signature' || c.type === 'initials') {
    const who = signedNames(data)[signer];
    return signatureBlock({ kind: c.type, image: signed?.image, text: signed?.text, at: signed?.at, name: who?.name, business: who?.business, role: signer || 'Signer' });
  }
  const day = dateOf(signed?.at);
  return {
    unbreakable: true,
    stack: [
      { text: day ?? ' ', fontSize: 11, margin: [0, day === null ? 18 : 8, 0, 2] },
      { canvas: [{ type: 'line', x1: 0, y1: 0, x2: 140, y2: 0, lineWidth: 0.75, lineColor: '#374151' }] },
      { text: signer ? `Date signed · ${signer}` : 'Date signed', fontSize: 7.5, color: '#6b7280', margin: [0, 3, 0, 0] },
    ],
    margin: [0, 4, 0, 10],
  };
}

function signedNames(data: PrintData): Record<string, Signer> {
  const out = Object.create(null) as Record<string, Signer>;
  for (const r of data.certificate?.recipients ?? []) {
    if (r.as === undefined || Object.hasOwn(out, r.as)) continue;
    const person = r.person?.trim() ?? '';
    if (r.business !== undefined) out[r.as] = { ...(person === '' ? {} : { name: person }), business: r.business };
    else if (r.name.trim() !== '') out[r.as] = { name: r.name.trim() };
  }
  return out;
}

function block(c: Filled, job: PrintJob, page: { current: number; count: number } | null): Block | null {
  const p = c.props;
  const tokens = job.tokens;
  const kids = () => c.children.map((child) => block(child, job, page)).filter((b): b is Block => b !== null);
  const align = ['left', 'center', 'right'].includes(str(p['align'])) ? str(p['align']) : 'left';
  switch (c.type) {
    case 'section':
      return { stack: kids(), margin: [0, 0, 0, num(p['padding'], 8)] };
    case 'columns':
      return { columns: c.children.map((child) => ({ width: '*', stack: child.type === 'column' ? child.children.map((k) => block(k, job, page)).filter(Boolean) : [block(child, job, page)].filter(Boolean) })), columnGap: num(p['gap'], 16) };
    case 'column':
      return { stack: kids() };
    case 'heading': {
      const level = Math.min(3, Math.max(1, Math.round(num(p['level'], 1))));
      return { text: words(str(p['text'])), fontSize: level === 1 ? 18 : level === 2 ? 14 : 12, bold: true, color: colour(p['colour'], tokens['colour.text'] ?? '#1f2937'), font: pdfFont(str(p['font'], tokens['font.heading'] ?? '')), alignment: align, margin: [0, 2, 0, 6] };
    }
    case 'text':
      return { text: words(str(p['text'])), color: colour(p['colour'], tokens['colour.text'] ?? '#1f2937'), font: pdfFont(str(p['font'], tokens['font.body'] ?? '')), alignment: align, margin: [0, 0, 0, 6] };
    case 'image': {
      const src = str(p['src']);
      if (!src.startsWith('data:image/')) return null;
      return { image: src, fit: [Math.min(num(p['width'], 515), 515), 400], margin: [0, 4, 0, 8] };
    }
    case 'divider':
      return { canvas: [{ type: 'line', x1: 0, y1: 0, x2: 515, y2: 0, lineWidth: 0.75, lineColor: colour(p['colour'], tokens['colour.accent'] ?? '#e5e7eb') }], margin: [0, 6, 0, 6] };
    case 'spacer':
      return { text: '', margin: [0, Math.min(400, num(p['height'], 16)), 0, 0] };
    case 'page-break':
      return { text: '', pageBreak: 'after' };
    case 'page-number':
      return page === null ? null : { text: `Page ${page.current} of ${page.count}`, fontSize: 9, color: '#6b7280', alignment: align };
    case 'line-items':
      return lineItems(job.data, tokens);
    case 'totals':
      return totals(job.data);
    case 'field': {
      if (typeof p['value'] !== 'string') return null;
      return { columns: [{ width: 160, text: words(str(p['label'])), color: '#6b7280' }, { width: '*', text: words(p['value']) }], margin: [0, 0, 0, 4] };
    }
    case 'signature':
    case 'initials':
    case 'signed-date':
      return signLine(c, job.data);
    case 'prose':
      return proseToPdf(p['doc'], {
        font: pdfFont(tokens['font.body']),
        headingFont: pdfFont(tokens['font.heading'] ?? tokens['font.body']),
        text: tokens['colour.text'] ?? '#1f2937',
        primary: tokens['colour.primary'] ?? '#2563eb',
        lineItems: () => lineItems(job.data, tokens),
        hasLines: (job.data.lines ?? []).length > 0,
        totals: () => totals(job.data),
        fields: job.data.fields ?? {},
        signers: signedNames(job.data),
        width: PAGE_WIDTH - 2 * PROSE_SIDE,
      });
    default:
      return kids().length > 0 ? { stack: kids() } : null;
  }
}

export function pagesAtLeast(body: readonly Filled[]): number {
  let breaks = 0;
  const walk = (components: readonly Filled[]) => {
    for (const c of components) {
      if (c.type === 'page-break') breaks++;
      if (c.type === 'prose') breaks += proseBreaks(c.props['doc']);
      walk(c.children);
    }
  };
  walk(body);
  return breaks + 1;
}

function certTime(at: string): { day: string; time: string } {
  const time = Date.parse(at);
  if (Number.isNaN(time)) return { day: at, time: '' };
  const d = new Date(time);
  return {
    day: new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(d),
    time: `${new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZone: 'UTC' }).format(d)} UTC`,
  };
}

const CERT_ACTIONS: Readonly<Record<string, string>> = { created: 'Created', sent: 'Sent', viewed: 'Viewed', signed: 'Signed', approved: 'Approved', declined: 'Declined', withdrawn: 'Withdrawn', paid: 'Paid', 'payment-declined': 'Card declined', completed: 'Completed', countersigned: 'Countersigned', reminded: 'Reminded', link: 'Links shared' };
const wrappable = (email: string): string => (email.length > 44 && email.indexOf('@') > 0 ? `${email.slice(0, email.indexOf('@'))} ${email.slice(email.indexOf('@'))}` : email);

const PARTS: Readonly<Record<string, string>> = { signer: 'Signer', approver: 'Approver', viewer: 'Viewer' };

const BROWSERS: readonly (readonly [string, RegExp])[] = [
  ['Edge', /Edg(?:e|A|iOS)?\/(\d+)/],
  ['Opera', /OPR\/(\d+)/],
  ['Samsung Internet', /SamsungBrowser\/(\d+)/],
  ['Firefox', /(?:Firefox|FxiOS)\/(\d+)/],
  ['Chrome', /(?:CriOS|Chrome)\/(\d+)/],
  ['Safari', /Version\/(\d+)[\d.]* (?:Mobile\/\S+ )?Safari\//],
];
const SYSTEMS: readonly (readonly [string, RegExp, RegExp | null])[] = [
  ['iOS', /iPhone|iPad|iPod/, /OS (\d+(?:_\d+)?)/],
  ['Android', /Android/, /Android (\d+(?:\.\d+)?)/],
  ['ChromeOS', /CrOS/, null],
  ['macOS', /Mac OS X|Macintosh/, null],
  ['Windows', /Windows/, null],
  ['Linux', /Linux/, null],
];

function browserOf(agent: string): string | null {
  const found = BROWSERS.map(([name, re]) => [name, agent.match(re)?.[1]] as const).find(([, v]) => v !== undefined);
  const browser = found ? `${found[0]} ${found[1] ?? ''}`.trim() : null;
  const system = SYSTEMS.find(([, re]) => re.test(agent));
  const version = system?.[2] ? agent.match(system[2])?.[1]?.replace('_', '.') : undefined;
  const os = system ? `${system[0]}${version ? ` ${version}` : ''}` : null;
  if (browser === null) return os === null ? null : `A browser on ${os}`;
  return os === null ? browser : `${browser} on ${os}`;
}

function deviceWords(device: string): string {
  let rest = device.trim();
  const parts: string[] = [];
  const hash = rest.match(/(?:^|;\s*)address ([0-9a-f]{6,64})$/i);
  if (hash) rest = rest.slice(0, hash.index).trim();
  const cut = rest.lastIndexOf('; ');
  let place = '';
  if (cut > 0 && !/[()/]/.test(rest.slice(cut + 2))) {
    place = rest.slice(cut + 2).trim();
    rest = rest.slice(0, cut).trim();
  }
  if (rest !== '') parts.push(browserOf(rest) ?? (rest.length > 80 ? `${rest.slice(0, 79)}…` : rest));
  if (place !== '') parts.push(place);
  if (hash?.[1]) parts.push(`address hash ${hash[1]}`);
  return parts.join(' · ');
}

function actedAt(c: Certificate): ({ what: string; at: string } | null)[] {
  const used = new Set<number>();
  const take = (name: string, actions: readonly string[]) => {
    const i = c.events.findIndex((e, n) => !used.has(n) && e.who === name && actions.includes(e.action));
    if (i < 0) return null;
    used.add(i);
    const e = c.events[i];
    return e === undefined ? null : { what: CERT_ACTIONS[e.action] ?? e.action, at: e.at };
  };
  return c.recipients.map((r) => take(r.name, r.role === 'viewer' ? ['viewed'] : r.role === 'approver' ? ['approved', 'declined'] : ['signed', 'countersigned', 'declined']));
}

function cellRuns(text: string, room: number, size: number): Block[] {
  const longest = text.split(/\s+/).reduce((most, w) => Math.max(most, [...w].length), 0);
  const breakAll = longest * size * 0.5 > room ? { wordBreak: 'break-all' } : {};
  return standardRuns(text).map((r) => (r.font === null ? { text: r.text, ...breakAll } : { text: r.text, font: r.font, ...breakAll }));
}

function certificatePage(c: Certificate, width: number): Block[] {
  const grey = '#6b7280';
  const dark = '#111827';
  const line = '#e5e7eb';
  const mono = { font: 'Courier', fontSize: 7.5 };
  const labelWidth = 120;
  const valueWidth = width - labelWidth - 41;
  const nameRoom = width - 220 - 40;
  const eventRoom = width - 88;
  const fitted = (value: string, room: number): string => {
    const perLine = Math.max(8, Math.floor(room / (0.6 * mono.fontSize)));
    if (value.length <= perLine) return value;
    const group = value.length % 2 === 0 && value.length / 2 <= perLine ? value.length / 2 : Math.min(16, perLine);
    return value.match(new RegExp(`.{1,${group}}`, 'g'))?.join(' ') ?? value;
  };
  const completed = certTime(c.completedAt);
  const summary: [string, Block][] = [
    ['Document', { text: cellRuns(c.title || '-', valueWidth, 9), bold: true }],
    ['Document ID', { text: fitted(c.documentId, valueWidth), ...mono }],
    ['Completed', { text: `${completed.day}, ${completed.time}` }],
    ['Recipients', { text: String(c.recipients.length) }],
    ['SHA-256 of the document shown and signed', { text: fitted(c.shownSha256, valueWidth), ...mono, margin: [0, 1, 0, 0] }],
  ];
  const acted = actedAt(c);
  const head = (text: string) => ({ text, bold: true, fontSize: 7.5, color: grey, fillColor: '#f9fafb' });
  const timeCell = (at: string) => {
    const t = certTime(at);
    return { stack: [{ text: t.day, color: dark }, { text: t.time, color: grey, fontSize: 7.5, margin: [0, 1.5, 0, 0] }] };
  };
  return [
    { text: '', pageBreak: 'before' },
    { text: 'Signing certificate', fontSize: 18, bold: true, color: dark, margin: [0, 0, 0, 3] },
    { text: 'Who was asked to sign this document, what each of them did, when, and from where. Times are in UTC.', fontSize: 9, color: grey, margin: [0, 0, 0, 12] },
    {
      table: { widths: [labelWidth, valueWidth], body: summary.map(([k, v]) => [{ text: k, color: grey }, v]) },
      layout: {
        fillColor: () => '#f9fafb',
        hLineWidth: (i: number, node: { table: { body: unknown[] } }) => (i === 0 || i === node.table.body.length ? 0.5 : 0),
        vLineWidth: (i: number) => (i === 0 || i === 2 ? 0.5 : 0),
        hLineColor: () => line,
        vLineColor: () => line,
        paddingLeft: () => 10,
        paddingRight: () => 10,
        paddingTop: (i: number) => (i === 0 ? 8 : 3),
        paddingBottom: (i: number, node: { table: { body: unknown[] } }) => (i === node.table.body.length - 1 ? 8 : 3),
      },
      fontSize: 9,
      margin: [0, 0, 0, 16],
    },
    { text: 'Recipients', fontSize: 12, bold: true, color: dark, margin: [0, 0, 0, 6] },
    {
      table: {
        headerRows: 1,
        dontBreakRows: true,
        widths: ['*', 60, 48, 112],
        body: [
          [head('Recipient'), head('Signs as'), head('Part'), head('Done')],
          ...c.recipients.map((r, i) => {
            const done = acted[i] ?? null;
            const t = done === null ? null : certTime(done.at);
            return [
              { stack: [{ text: cellRuns(r.name || '-', nameRoom, 8.5), color: dark }, { text: cellRuns(wrappable(r.email) || '-', nameRoom, 7.5), color: grey, fontSize: 7.5, margin: [0, 1.5, 0, 0] }] },
              { text: cellRuns(r.as ?? '-', 50, 8.5) },
              { text: PARTS[r.role] ?? r.role },
              t === null || done === null ? { text: '-', color: grey } : { stack: [{ text: done.what, color: dark }, { text: `${t.day}, ${t.time}`, color: grey, fontSize: 7.5, margin: [0, 1.5, 0, 0] }] },
            ];
          }),
        ],
      },
      layout: {
        hLineWidth: (i: number) => (i === 0 ? 0 : 0.5),
        vLineWidth: () => 0,
        hLineColor: () => line,
        paddingLeft: () => 5,
        paddingRight: () => 5,
        paddingTop: () => 4,
        paddingBottom: () => 4,
      },
      fontSize: 8.5,
      margin: [0, 0, 0, 16],
    },
    { text: 'History', fontSize: 12, bold: true, color: dark, margin: [0, 0, 0, 6] },
    c.events.length === 0 ? { text: 'No signing events recorded.', fontSize: 8.5, color: grey } : {
      table: {
        dontBreakRows: true,
        widths: [76, 12, '*'],
        body: c.events.map((e, i) => {
          const detail = [e.device ? deviceWords(e.device) : '', e.address ? `IP address ${e.address}` : ''].filter((p) => p !== '');
          return [
            timeCell(e.at),
            { canvas: [{ type: 'ellipse', x: 3, y: 5, r1: 2.5, r2: 2.5, color: i === c.events.length - 1 ? '#16a34a' : '#9ca3af' }] },
            {
              stack: [
                { text: [{ text: CERT_ACTIONS[e.action] ?? e.action, bold: true, color: dark }, { text: '   ' }, ...cellRuns(e.who || '-', eventRoom, 8.5).map((run) => ({ ...run, color: dark }))] },
                ...(detail.length > 0 ? [{ text: cellRuns(detail.join(' · '), eventRoom, 7.5), color: grey, fontSize: 7.5, margin: [0, 2, 0, 0] }] : []),
              ],
            },
          ];
        }),
      },
      layout: {
        hLineWidth: (i: number, node: { table: { body: unknown[] } }) => (i === 0 || i === node.table.body.length ? 0 : 0.5),
        vLineWidth: () => 0,
        hLineColor: () => '#f3f4f6',
        paddingLeft: () => 0,
        paddingRight: () => 0,
        paddingTop: () => 4,
        paddingBottom: () => 4,
      },
      fontSize: 8.5,
    },
    { canvas: [{ type: 'line', x1: 0, y1: 0, x2: width, y2: 0, lineWidth: 0.5, lineColor: line }], margin: [0, 14, 0, 6] },
    {
      text: 'Each signer agreed to sign electronically. The SHA-256 above is of the document as every recipient was shown it; the signed file, this page included, is kept with its own SHA-256 by the business that sent it.',
      fontSize: 7.5,
      color: grey,
      lineHeight: 1.25,
    },
  ];
}

const PAGE_WIDTH = 595.28;
const PROSE_SIDE = 56;

const hasProse = (body: readonly Filled[]): boolean => body.some((c) => c.type === 'prose' || hasProse(c.children));

export function definition(job: PrintJob, pages: (count: number) => void): Record<string, unknown> {
  const header = job.body.find((c) => c.type === 'page-header');
  const footer = job.body.find((c) => c.type === 'page-footer');
  const prose = hasProse(job.body);
  const side = prose ? PROSE_SIDE : 40;
  const width = PAGE_WIDTH - 2 * side;
  const repeat = (part: Filled | undefined, top: boolean) =>
    part === undefined
      ? undefined
      : (current: number, count: number) => {
          pages(count);
          return { stack: part.children.map((c) => block(c, job, { current, count })).filter(Boolean), margin: top ? [side, 24, side, 0] : [side, 12, side, 0] };
        };
  const grey = '#6b7280';
  const proseHeader = () => ({
    stack: [
      { text: job.title, fontSize: 8, color: grey },
      { canvas: [{ type: 'line', x1: 0, y1: 0, x2: width, y2: 0, lineWidth: 0.5, lineColor: '#e5e7eb' }], margin: [0, 4, 0, 0] },
    ],
    margin: [side, 30, side, 0],
  });
  const proseFooter = (current: number, count: number) => {
    pages(count);
    return { text: `Page ${current} of ${count}`, fontSize: 8, color: grey, alignment: 'right', margin: [side, 22, side, 0] };
  };
  const content = job.body.filter((c) => c !== header && c !== footer && c.type !== 'page-header' && c.type !== 'page-footer');
  while (content.at(-1)?.type === 'page-break') content.pop();
  return {
    info: { title: job.title, producer: 'pdfmake', creator: 'pdfmake', creationDate: new Date(job.savedAt), modDate: new Date(job.savedAt) },
    pageSize: 'A4',
    pageMargins: [side, header ? 96 : prose ? 68 : 40, side, footer ? 64 : prose ? 56 : 40],
    defaultStyle: { font: pdfFont(job.tokens['font.body']), fontSize: 10, color: job.tokens['colour.text'] ?? '#1f2937' },
    header: repeat(header, true) ?? (prose ? proseHeader : undefined),
    footer: repeat(footer, false) ?? (prose ? proseFooter : (_current: number, count: number) => (pages(count), null)),
    content: [...content.map((c) => block(c, job, null)).filter(Boolean), ...(job.data.certificate ? certificatePage(job.data.certificate, width) : [])],
  };
}
