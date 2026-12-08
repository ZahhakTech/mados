// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

const OPT_OUT = ['stop', 'stopall', 'stop all', 'quit', 'end', 'revoke', 'opt out', 'optout', 'opt me out', 'cancel', 'unsubscribe', 'no more texts', 'no more messages', 'no more emails', 'no more reminders'];
const OPT_IN = ['start', 'unstop', 'yes'];
const LOCAL_OPT_OUT: ReadonlySet<string> = new Set(['stopp', 'abmelden', 'abbestellen', 'arret', 'desabonner', 'baja', 'parar', 'sair', 'cancelar', 'afmelden', 'stoppen', 'afmeld', 'avsluta', 'lopeta', 'wypisz', 'odhlasit']);

const FILLER = new Set(['please', 'pls', 'now', 'thanks', 'thank', 'you', 'thx']);
const OPT_OUT_FILLER: ReadonlySet<string> = new Set([
  ...FILLER, 'plz', 'ty', 'me', 'the', 'these', 'your', 'from', 'list',
  'could', 'can', 'would', 'will', 'kindly', 'i', 'want', 'to', 'd', 'like',
  'texting', 'messaging', 'sending', 'emailing', 'contacting',
  'text', 'texts', 'message', 'messages', 'sms', 'email', 'emails', 'reminders', 'notifications', 'alerts',
  'bitte', 'danke', 'svp', 'stp', 'merci', 's', 'il', 'vous', 'te', 'plait', 'por', 'favor', 'gracias', 'obrigado', 'obrigada',
  'alsjeblieft', 'aub', 'bedankt', 'tak', 'tack', 'kiitos', 'prosze', 'dziekuje', 'prosim', 'dekuji', 'dakujem',
]);

export function replyKey(reply: string): string {
  return reply
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{S}\p{Z}\s]+/gu, ' ')
    .trim();
}

function leading(key: string, words: readonly string[]): { word: string; rest: string[] } | null {
  for (const word of [...words].sort((a, b) => b.length - a.length)) {
    if (key === word || key.startsWith(`${word} `)) return { word, rest: key.slice(word.length).split(' ').filter((w) => w !== '') };
  }
  return null;
}

export type ReplyMeaning =
  | { kind: 'opt-out'; everything: boolean }
  | { kind: 'opt-in' }
  | { kind: 'none' };

const ONLY_ALONE: ReadonlySet<string> = new Set(['cancel', 'end', 'cancelar']);

export function replyMeaning(reply: string): ReplyMeaning {
  const key = replyKey(reply);
  const out = optOutAt(key);
  const alone = out !== null && out.before === 0 && out.rest.length === 0;
  if (out && out.rest.every((w) => OPT_OUT_FILLER.has(w)) && (alone || !ONLY_ALONE.has(out.word))) return { kind: 'opt-out', everything: out.word === 'stopall' || out.word === 'stop all' };
  const into = leading(key, OPT_IN);
  if (into && into.rest.every((w) => FILLER.has(w))) return { kind: 'opt-in' };
  return { kind: 'none' };
}

function optOutAt(key: string): { word: string; before: number; rest: string[] } | null {
  const words = key.normalize('NFD').replace(/\p{M}/gu, '').split(' ').filter((w) => w !== '');
  const from = words.findIndex((w) => !OPT_OUT_FILLER.has(w));
  if (from < 0) return null;
  const head = leading(words.slice(from).join(' '), OPT_OUT);
  if (head) return { ...head, before: from };
  const local = words[from] ?? '';
  return LOCAL_OPT_OUT.has(local) ? { word: local, before: from, rest: words.slice(from + 1) } : null;
}

export function emailMeaning(own: string): ReplyMeaning {
  const read = replyMeaning(own);
  if (read.kind !== 'none') return read;
  const top = replyMeaning(own.split('\n').find((line) => line.trim() !== '') ?? '');
  return top.kind === 'opt-out' ? top : read;
}

export function startsWithOptOut(reply: string): boolean {
  return replyMeaning(reply).kind === 'none' && optOutAt(replyKey(reply)) !== null;
}

const QUOTE_RULE = /^(-{2,}\s*(original message|forwarded message|urspr\u00fcngliche nachricht|message d'origine|mensaje original|mensagem original)\s*-{2,}|_{8,})$/i;
const WROTE = /\b(wrote|schrieb|a \u00e9crit|escribi\u00f3|escreveu|schreef|skrev|kirjoitti|napisa\u0142(?:\(a\))?|napsal(?:a)?)(?:\s+[^:<>]{0,120}<\s*[^<>\s@]+@[^<>\s]+\s*>)?\s*:$/i;
const WROTE_START = /^(on|am|le|el|em|op|den|il|dne|w dniu)\s/i;
const WROTE_NAME = /\b(wrote|schrieb|a \u00e9crit|escribi\u00f3|escreveu|schreef|skrev|kirjoitti|napisa\u0142(?:\(a\))?|napsal(?:a)?)\s+[^:<>]{1,120}:$/i;
const attribution = (line: string): boolean => WROTE.test(line) || (WROTE_START.test(line) && WROTE_NAME.test(line));
const FROM_LINE = /^(from|von|de|van|fr\u00e5n|od):\s/i;
const HEADER_LINE = /^(sent|date|to|subject|gesendet|an|betreff|envoy\u00e9|enviado|para|asunto):\s/i;

export function ownWords(reply: string): string {
  const lines = reply.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const t = line.trim();
    if (QUOTE_RULE.test(t) || attribution(t) || (WROTE_START.test(t) && attribution(`${t} ${(lines[i + 1] ?? '').trim()}`))) break;
    if (FROM_LINE.test(t) && lines.slice(i + 1, i + 4).some((next) => HEADER_LINE.test(next.trim()))) break;
    if (t.startsWith('>')) continue;
    out.push(line);
  }
  return out.join('\n').trim();
}
