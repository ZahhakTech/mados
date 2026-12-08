// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { fallbackFor } from './fonts.ts';

export interface TranscriptEntry {
  who: string;
  meta: string;
  details?: string[] | undefined;
  subject?: string | undefined;
  text: string;
  quote?: { label: string; text: string } | undefined;
  flag?: string | undefined;
  files?: string[] | undefined;
  activity?: boolean | undefined;
}

export interface TranscriptSection {
  heading: string;
  lines: string[];
  days: { label: string; entries: TranscriptEntry[] }[];
  empty: string;
}

export interface TranscriptJob {
  title: string;
  savedAt: string;
  intro: string[];
  sections: TranscriptSection[];
  footer: string;
  maxPages: number;
}

export const TRANSCRIPT_TEXT_LIMIT = 20_000;

const DRAWN =
  '9,a,20-7e,a0-17f,18f,192,1a0-1a1,1af-1b0,1f0,1fa-1ff,218-21b,237,259,2bc,2c6-2c7,2c9,2d8-2dd,2f3,300-301,303,309,30f,323,384-38a,38c,38e-3a1,3a3-3ce,3d1-3d2,3d6,400-486,488-513,1e00-1e01,1e3e-1e3f,1e80-1e85,1e9e,1ea0-1ef9,1f4d,2000-200b,2010-2011,2013-2015,2017-201e,2020-2022,2025-2027,2030,2032-2033,2039-203a,203c,2044,2070,2074-208e,20a3-20a4,20a6-20ac,20b1,20b9-20ba,20bc-20bd,20c1,2105,2113,2116,2122,2126,212e,215b-215e,2202,2206,220f,2211-2212,221a,221e,222b,2248,2260,2264-2265,25a0,25ca-25cb,25cf,fb01-fb04';
const RANGES = DRAWN.split(',').map((r) => {
  const [a = '0', b = a] = r.split('-');
  return [parseInt(a, 16), parseInt(b, 16)] as const;
});
const drawn = (code: number) => RANGES.some(([a, b]) => code >= a && code <= b);
const SILENT: readonly (readonly [number, number])[] = [[0x061c, 0x061c], [0x200c, 0x200f], [0x202a, 0x202e], [0x2060, 0x2069], [0xfe00, 0xfe0f], [0xfeff, 0xfeff], [0xe0100, 0xe01ef]];
const silent = (code: number) => SILENT.some(([a, b]) => code >= a && code <= b);
const MISSING = String.fromCodePoint(0xfffd);
const fallbacks = new Map<number, string | null>();
const fallback = (code: number): string | null => {
  let font = fallbacks.get(code);
  if (font === undefined) {
    font = fallbackFor(code);
    fallbacks.set(code, font);
  }
  return font;
};
const control = (code: number) => code <= 0x1f || code === 0x7f || (code >= 0x80 && code < 0xa0);

export function printable(text: string): string {
  let out = '';
  let missing = false;
  for (const ch of text.replace(/\r\n?/g, '\n')) {
    const code = ch.codePointAt(0) ?? 0;
    if (silent(code)) continue;
    if (code === 0x0a || drawn(code) || (!control(code) && fallback(code) !== null)) {
      out += ch === '\t' ? '    ' : ch;
      missing = false;
    } else if (!control(code) && !missing) {
      out += MISSING;
      missing = true;
    }
  }
  return out;
}

const cut = (text: string, limit: number) => (/[\ud800-\udbff]/.test(text.charAt(limit - 1)) ? text.slice(0, limit - 1) : text.slice(0, limit));

type Rich = string | { text: string; font?: string }[];
export function rich(text: string): Rich {
  const runs: { text: string; font?: string }[] = [];
  let current: string | undefined;
  let run = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const font = code === 0x0a || drawn(code) ? undefined : (fallback(code) ?? undefined);
    if (font !== current && run !== '') {
      runs.push(current === undefined ? { text: run } : { text: run, font: current });
      run = '';
    }
    current = font;
    run += ch;
  }
  if (run !== '') runs.push(current === undefined ? { text: run } : { text: run, font: current });
  return runs.length <= 1 && runs[0]?.font === undefined ? text : runs;
}

export function capped(text: string, limit = TRANSCRIPT_TEXT_LIMIT): string {
  if (text.length <= limit) return text;
  return `${cut(text, limit)}…\n[${(text.length - limit).toLocaleString('en-GB')} more characters not shown here]`;
}

const INK = '#1f1f1f';
const GREY = '#6b6b6b';
const HAIRLINE = '#e3e3e3';
const RED = '#b42318';
const WIDTH = 595.28 - 2 * 56;

type Block = Record<string, unknown>;

const rule = (top: number, bottom: number): Block => ({ canvas: [{ type: 'line', x1: 0, y1: 0, x2: WIDTH, y2: 0, lineWidth: 0.5, lineColor: HAIRLINE }], margin: [0, top, 0, bottom] });
const grey = (text: string, margin: number[] = [0, 1, 0, 0]): Block => ({ text: rich(short(text)), fontSize: 8.25, color: GREY, margin });

const WHOLE = 1500;
const WHOLE_LINES = 24;
const lineCount = (text: string) => (text === '' ? 0 : text.split('\n').length);
const LEAD = 500;

function lead(text: string): [string, string] {
  const tenth = text.split('\n', 10).join('\n').length;
  if (lineCount(text) > 10 && tenth < LEAD) return [text.slice(0, tenth).trimEnd(), text.slice(tenth + 1).trimStart()];
  if (text.length <= WHOLE) return [text, ''];
  const window = text.slice(LEAD, LEAD * 2);
  const line = window.indexOf('\n');
  const sentence = window.search(/[.!?]\s/);
  const at = line !== -1 ? LEAD + line : sentence !== -1 ? LEAD + sentence + 1 : text.lastIndexOf(' ', LEAD) > 0 ? text.lastIndexOf(' ', LEAD) : LEAD;
  return [text.slice(0, at).trimEnd(), text.slice(at).replace(/^[ \t]*\n?/, '').trimStart()];
}

const RUN = 200;
const LINE = 80;
const broken = (text: string) => text.replace(new RegExp(`\\S{${RUN},}`, 'gu'), (run) => (run.match(new RegExp(`[^]{1,${LINE}}`, 'gu')) ?? [run]).join('\n'));

const body = (text: string) => broken(printable(capped(text)).replace(/\n[ \t]*(\n[ \t]*)+/g, '\n\n')).trim();

const SHORT = 500;
const short = (text: string) => {
  const t = printable(text);
  return broken(t.length > SHORT ? `${cut(t, SHORT)}…` : t);
};

const quoted = (parts: Block[], top: number): Block => ({
  table: { widths: [WIDTH - 12], body: [[{ stack: parts }]] },
  layout: { hLineWidth: () => 0, vLineWidth: (i: number) => (i === 0 ? 1.5 : 0), vLineColor: () => HAIRLINE, paddingLeft: () => 10, paddingRight: () => 0, paddingTop: () => 0, paddingBottom: () => 0 },
  margin: [0, top, 0, 0],
});
const QUOTE_TEXT = { color: '#3d3d3d', lineHeight: 1.3 };

function entry(e: TranscriptEntry, before: Block[]): Block[] {
  if (e.activity) {
    const line = { text: [{ text: rich(short(e.who)), bold: true }, { text: rich(`   ${short(e.text)}`) }, { text: rich(`   ${short(e.meta)}`) }], fontSize: 8.25, color: GREY };
    return [{ stack: [...before, line], unbreakable: true, margin: [0, 0, 0, 8] }];
  }
  const head: Block[] = [...before, { text: [{ text: rich(short(e.who)), bold: true, color: INK }, { text: rich(`   ${short(e.meta)}`), color: GREY, fontSize: 8.25 }], fontSize: 9 }];
  for (const line of e.details ?? []) head.push(grey(line));
  if (e.flag) head.push({ text: rich(short(e.flag)), fontSize: 8.25, color: RED, margin: [0, 1, 0, 0] });
  if (e.subject) head.push({ text: rich(short(e.subject)), bold: true, margin: [0, 4, 0, 0] });
  const rest: Block[] = [];
  const text = body(e.text);
  const quote = e.quote ? body(e.quote.text) : '';
  const whole = text.length + quote.length <= WHOLE && lineCount(text) + lineCount(quote) <= WHOLE_LINES;
  if (text !== '') {
    const [first, more] = whole ? [text, ''] : lead(text);
    head.push({ text: rich(first), margin: [0, e.subject ? 2 : 4, 0, 0], lineHeight: 1.3 });
    if (more !== '') rest.push({ text: rich(more), lineHeight: 1.3 });
  }
  if (e.quote && quote !== '') {
    const label = grey(e.quote.label, [0, 0, 0, 2]);
    const withHead = text.length <= WHOLE && lineCount(text) <= WHOLE_LINES;
    const [first, more] = whole || !withHead ? [quote, ''] : lead(quote);
    (withHead ? head : rest).push(quoted([label, { text: rich(first), ...QUOTE_TEXT }], 6));
    if (more !== '') rest.push(quoted([{ text: rich(more), ...QUOTE_TEXT }], 0));
  }
  const files = e.files && e.files.length > 0 ? grey(`Files: ${e.files.join(', ')}`, [0, 4, 0, 0]) : null;
  if (files) (rest.length === 0 ? head : rest).push(files);
  return [{ stack: head, unbreakable: true, margin: [0, 0, 0, rest.length === 0 ? 14 : 0] }, ...(rest.length === 0 ? [] : [{ stack: rest, margin: [0, 0, 0, 14] }])];
}

const dayLine = (label: string): Block => ({ text: rich(short(label)), fontSize: 8.25, bold: true, color: GREY, margin: [0, 2, 0, 10] });

function section(s: TranscriptSection, first: boolean): Block[] {
  const top: Block[] = [{ text: rich(short(s.heading)), fontSize: 15, bold: true, color: INK, margin: [0, first ? 0 : 22, 0, 3] }];
  for (const line of s.lines) top.push(grey(line));
  top.push(rule(10, 12));
  if (s.days.length === 0) return [{ stack: [...top, grey(s.empty)], unbreakable: true, margin: [0, 0, 0, 14] }];
  const out: Block[] = [];
  let before: Block[] = top;
  for (const day of s.days) {
    before = [...before, dayLine(day.label)];
    for (const e of day.entries) {
      for (const block of entry(e, before)) out.push(block);
      before = [];
    }
  }
  return out;
}

function lastWithoutMargin(blocks: Block[]): Block[] {
  const last = blocks.at(-1);
  const margin = last?.['margin'];
  if (last === undefined || !Array.isArray(margin)) return blocks;
  return [...blocks.slice(0, -1), { ...last, margin: [margin[0], margin[1], margin[2], 0] }];
}

export function transcriptDefinition(job: TranscriptJob, pages: (count: number) => void): Record<string, unknown> {
  return {
    info: { title: short(job.title), producer: 'pdfmake', creator: 'pdfmake', creationDate: new Date(job.savedAt), modDate: new Date(job.savedAt) },
    pageSize: 'A4',
    pageMargins: [56, 52, 56, 56],
    defaultStyle: { font: 'Roboto', fontSize: 9.75, color: INK },
    footer: (current: number, count: number) => {
      pages(count);
      return {
        columns: [
          { text: rich(short(job.footer)), width: '*' },
          { text: `Page ${current} of ${count}`, width: 'auto', alignment: 'right' },
        ],
        fontSize: 7.5,
        color: GREY,
        margin: [56, 24, 56, 0],
      };
    },
    content: lastWithoutMargin([...job.intro.map((line) => grey(line, [0, 0, 0, 1])), { text: '', margin: [0, 0, 0, 18] }, ...job.sections.flatMap((s, i) => section(s, i === 0))]),
  };
}
