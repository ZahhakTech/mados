// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ParseErrorMessage, tokenize, TokenType, type ParseError } from '@csstools/css-tokenizer';

const BAD_URL = 'a url( holds a quote, "(", a space or a control character';

const ERRORS: Readonly<Record<string, string>> = {
  [ParseErrorMessage.UnexpectedNewLineInString]: 'a string runs past the end of its line',
  [ParseErrorMessage.UnexpectedEOFInString]: 'a string is not closed',
  [ParseErrorMessage.UnexpectedEOFInComment]: 'a comment is not closed',
  [ParseErrorMessage.UnexpectedEOFInURL]: 'a url( is not closed',
  [ParseErrorMessage.UnexpectedEOFInEscapedCodePoint]: 'an escape ends the CSS',
  [ParseErrorMessage.UnexpectedCharacterInURL]: BAD_URL,
  [ParseErrorMessage.InvalidEscapeSequenceInURL]: BAD_URL,
  [ParseErrorMessage.InvalidEscapeSequenceAfterBackslash]: 'a "\\" escapes nothing',
};

function lines(css: string): (index: number) => number {
  let at = 0;
  let line = 1;
  return (index) => {
    for (; at < index; at++) {
      const c = css[at];
      if (c === '\n' || c === '\f' || (c === '\r' && css[at + 1] !== '\n')) line++;
    }
    return line;
  };
}

const CLOSER: Partial<Record<TokenType, TokenType>> = {
  [TokenType.OpenCurly]: TokenType.CloseCurly,
  [TokenType.OpenParen]: TokenType.CloseParen,
  [TokenType.Function]: TokenType.CloseParen,
  [TokenType.OpenSquare]: TokenType.CloseSquare,
};
const CLOSES = new Set<TokenType>([TokenType.CloseCurly, TokenType.CloseParen, TokenType.CloseSquare]);
const TEXT: Partial<Record<TokenType, string>> = { [TokenType.CloseCurly]: '}', [TokenType.CloseParen]: ')', [TokenType.CloseSquare]: ']' };

export function scopedCssProblem(css: string): string | null {
  const lt = css.indexOf('<');
  if (lt >= 0) return `line ${lines(css)(lt)}: "<" has no place in CSS`;
  const errors = new Map<number, string>();
  const onParseError = (e: ParseError) => {
    if (!errors.has(e.sourceStart)) errors.set(e.sourceStart, ERRORS[e.message] ?? e.message);
  };
  const lineAt = lines(css);
  const open: { closer: TokenType; line: number }[] = [];
  for (const [type, text, start] of tokenize({ css }, { onParseError })) {
    if (type === TokenType.EOF) break;
    const line = lineAt(start);
    const error = errors.get(start) ?? (type === TokenType.BadURL ? BAD_URL : undefined);
    if (error) return `line ${line}: ${error}`;
    if (type === TokenType.CDO || type === TokenType.CDC) return `line ${line}: "${text}" has no place in CSS`;
    const closer = CLOSER[type];
    if (closer) open.push({ closer, line });
    else if (CLOSES.has(type)) {
      const top = open.pop();
      if (!top) return `line ${line}: a "${text}" closes nothing`;
      if (top.closer !== type) return `line ${line}: a "${text}" closes nothing; the "${TEXT[top.closer] ?? ''}" it stands for is missing`;
    }
  }
  const last = open.at(-1);
  if (last) return `line ${last.line}: a block opened here is never closed (a "${TEXT[last.closer] ?? ''}" is missing)`;
  return null;
}

function isData(address: string): boolean {
  let a = address.replace(/[\t\n\r]/g, '').toLowerCase();
  while (a !== '' && a.charCodeAt(0) <= 0x20) a = a.slice(1);
  return a.startsWith('data:');
}

const LOADS_A_STRING = /^(-[a-z]+-)?(image-set|image|src|filter)$/;

const OPENS = new Set<TokenType>([TokenType.OpenCurly, TokenType.OpenParen, TokenType.OpenSquare]);

export function appCssProblem(css: string): string | null {
  const scoped = scopedCssProblem(css);
  if (scoped) return scoped;
  const lineAt = lines(css);
  const open: string[] = [];
  for (const token of tokenize({ css })) {
    const [type, , start] = token;
    if (type === TokenType.EOF) break;
    const value = (token[4] as { value?: unknown } | undefined)?.value;
    if (type === TokenType.AtKeyword && typeof value === 'string' && value.toLowerCase() === 'import') return `line ${lineAt(start)}: @import has no place here: put the rules themselves in`;
    if (type === TokenType.Function) {
      const name = typeof value === 'string' ? value.toLowerCase() : '';
      if (LOADS_A_STRING.test(name)) return `line ${lineAt(start)}: ${name}() has no place here: use url() with a data: address`;
      open.push(name);
    } else if (OPENS.has(type)) open.push('');
    else if (CLOSES.has(type)) open.pop();
    else if ((type === TokenType.URL || (type === TokenType.String && open.at(-1) === 'url')) && typeof value === 'string' && !isData(value)) {
      return `line ${lineAt(start)}: "${value.slice(0, 80)}" loads from an address; only a data: address can be used here`;
    }
  }
  return null;
}
