// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import * as z from 'zod';
import { escapeHtml } from './html.ts';
import { safeUrl } from './url.ts';

export const SystemEmailInput = z.object({
  action: z.object({ label: z.string().trim().min(1).max(80), url: z.url().max(4_000) }).optional(),
  lang: z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/).optional(),
});

export function systemEmailAllowed(context: { tenant: { principal: { kind: string } }; via?: readonly string[] | undefined; chosen?: true | undefined }): boolean {
  return context.tenant.principal.kind === 'system' || ((context.via ?? []).length > 0 && context.chosen !== true);
}

export interface EmailBrand {
  name: string;
  logoUrl?: string | null;
  colour?: string | null;
}

export type EmailBlock =
  | { kind: 'heading'; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'html'; html: string; text: string }
  | { kind: 'button'; label: string; url: string }
  | { kind: 'rows'; rows: readonly (readonly [label: string, value: string])[] }
  | { kind: 'quote'; text: string; label?: string }
  | { kind: 'note'; text: string };

export interface EmailFooter {
  why: string;
  from?: readonly string[];
  links?: readonly { label: string; url: string }[];
}

export interface LayoutEmail {
  brand: EmailBrand;
  subject: string;
  preheader?: string;
  lang?: string;
  body: readonly EmailBlock[];
  text?: string;
  footer: EmailFooter;
}

export interface LaidOutEmail {
  subject: string;
  text: string;
  html: string;
}

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif";
const WIDTH = 560;
const INK = '#1f2328';
const MUTED = '#656d76';
const RULE = '#e6e8eb';
const PAGE = '#ffffff';
const DARK = { page: '#111315', ink: '#e6e8eb', muted: '#9ba3ab', rule: '#2d3136' } as const;
const DEFAULT_COLOUR = '#111827';
const COLOUR = /^#[0-9a-f]{6}$/i;

function luminance(hex: string): number {
  const channel = (i: number) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

function coloursOf(given: string | null | undefined) {
  const button = given && COLOUR.test(given) ? given.toLowerCase() : DEFAULT_COLOUR;
  const label = contrast(button, '#ffffff') >= contrast(button, INK) ? '#ffffff' : INK;
  const link = contrast(button, PAGE) >= 4.5 ? button : INK;
  const fadesInDark = contrast(button, DARK.page) < 2;
  return { button, label, link, fadesInDark };
}

const paragraphsOf = (text: string): string[] =>
  text
    .replace(/\r\n?/g, '\n')
    .split(/\n[ \t]*\n/)
    .map((p) => p.trim())
    .filter((p) => p !== '');

const lines = (text: string) => escapeHtml(text).replace(/\n/g, '<br>');

function blockHtml(block: EmailBlock, c: ReturnType<typeof coloursOf>): string {
  switch (block.kind) {
    case 'heading':
      return `<h1 class="ml-ink" style="margin:0 0 16px;font-family:${FONT};font-size:22px;line-height:30px;font-weight:600;color:${INK}">${escapeHtml(block.text)}</h1>`;
    case 'text':
      return paragraphsOf(block.text)
        .map((p) => `<p class="ml-ink" style="margin:0 0 16px;font-family:${FONT};font-size:16px;line-height:26px;color:${INK};overflow-wrap:anywhere;word-break:break-word">${lines(p)}</p>`)
        .join('\n');
    case 'html':
      return `<div class="ml-ink" style="margin:0 0 16px;font-family:${FONT};font-size:16px;line-height:26px;color:${INK};overflow-wrap:anywhere;word-break:break-word">${block.html}</div>`;
    case 'button': {
      const url = safeUrl(block.url);
      if (url === null) return '';
      const href = escapeHtml(url);
      return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 12px"><tr><td class="ml-button${c.fadesInDark ? ' ml-button-fades' : ''}" bgcolor="${c.button}" style="border-radius:6px;background-color:${c.button};mso-padding-alt:12px 22px"><a href="${href}" target="_blank" class="ml-button-label" style="display:inline-block;padding:12px 22px;font-family:${FONT};font-size:15px;line-height:20px;font-weight:600;color:${c.label};text-decoration:none;border-radius:6px">${escapeHtml(block.label)}</a></td></tr></table>
<div class="ml-muted" style="margin:0 0 20px;font-family:${FONT};font-size:13px;line-height:20px;color:${MUTED}">Or paste this link into your browser:<br><span style="word-break:break-all">${href}</span></div>`;
    }
    case 'rows':
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="ml-rule" style="margin:4px 0 20px;border-top:1px solid ${RULE}">${block.rows
        .map(
          ([label, value]) =>
            `<tr><td class="ml-muted ml-rule" valign="top" style="padding:10px 12px 10px 0;border-bottom:1px solid ${RULE};font-family:${FONT};font-size:14px;line-height:20px;color:${MUTED}">${lines(label)}</td><td class="ml-ink ml-rule" valign="top" align="right" style="padding:10px 0;border-bottom:1px solid ${RULE};font-family:${FONT};font-size:14px;line-height:20px;color:${INK};text-align:right">${lines(value)}</td></tr>`,
        )
        .join('')}</table>`;
    case 'quote':
      return `${block.label === undefined ? '' : `<div class="ml-muted" style="margin:0 0 6px;font-family:${FONT};font-size:13px;line-height:20px;color:${MUTED}">${escapeHtml(block.label)}</div>`}<div class="ml-ink ml-rule" style="margin:0 0 20px;padding:2px 0 2px 14px;border-left:3px solid ${RULE};font-family:${FONT};font-size:15px;line-height:24px;color:${INK}">${lines(block.text.trim())}</div>`;
    case 'note':
      return `<div class="ml-muted" style="margin:0 0 12px;font-family:${FONT};font-size:13px;line-height:20px;color:${MUTED}">${lines(block.text)}</div>`;
  }
}

function blockText(block: EmailBlock): string {
  switch (block.kind) {
    case 'heading':
    case 'note':
      return block.text.trim();
    case 'text':
      return paragraphsOf(block.text).join('\n\n');
    case 'html':
      return block.text.trim();
    case 'button':
      return safeUrl(block.url) === null ? '' : `${block.label}: ${block.url}`;
    case 'rows':
      return block.rows.map(([label, value]) => `${label}: ${value}`).join('\n');
    case 'quote':
      return `${block.label === undefined ? '' : `${block.label}:\n`}${block.text
        .trim()
        .split(/\r?\n/)
        .map((l) => `> ${l}`)
        .join('\n')}`;
  }
}

function headerHtml(brand: EmailBrand): string {
  const logo = brand.logoUrl ? safeUrl(brand.logoUrl, ['https']) : null;
  if (logo !== null) {
    return `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td class="ml-logo" style="border-radius:6px"><img src="${escapeHtml(logo)}" alt="${escapeHtml(brand.name)}" height="32" style="display:block;height:32px;width:auto;max-width:200px;border:0;outline:none;text-decoration:none;font-family:${FONT};font-size:16px;font-weight:600;color:${INK}"></td></tr></table>`;
  }
  return `<div class="ml-ink" style="font-family:${FONT};font-size:17px;line-height:24px;font-weight:600;color:${INK}">${escapeHtml(brand.name)}</div>`;
}

function footerHtml(footer: EmailFooter, brand: EmailBrand): string {
  const from = footer.from ?? [brand.name];
  const parts = [
    `<div style="margin:0 0 8px">${lines(footer.why)}</div>`,
    ...(from.length === 0 ? [] : [`<div style="margin:0 0 8px">${from.map(lines).join('<br>')}</div>`]),
  ];
  const links = linksOf(footer);
  if (links.length > 0) {
    parts.push(
      `<div style="margin:0">${links.map((l) => `<a href="${escapeHtml(l.url)}" target="_blank" class="ml-muted" style="color:${MUTED};text-decoration:underline">${escapeHtml(l.label)}</a>`).join(' &nbsp;&middot;&nbsp; ')}</div>`,
    );
  }
  return parts.join('');
}

const linksOf = (footer: EmailFooter) => (footer.links ?? []).flatMap((l) => {
  const url = safeUrl(l.url, ['http', 'https', 'mailto']);
  return url === null ? [] : [{ label: l.label, url }];
});

function footerText(footer: EmailFooter, brand: EmailBrand): string {
  const from = footer.from ?? [brand.name];
  return [footer.why.trim(), ...from, ...linksOf(footer).map((l) => `${l.label}: ${l.url}`)].filter((l) => l !== '').join('\n');
}

function preheaderHtml(preheader: string): string {
  const pad = '&#847;&zwnj;&nbsp;'.repeat(60);
  return `<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;color:${PAGE}">${escapeHtml(preheader)}${pad}</div>`;
}

const STYLE = (c: ReturnType<typeof coloursOf>) => `<style>
:root{color-scheme:light dark;supported-color-schemes:light dark}
body{margin:0;padding:0;width:100%;-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%}
table,td{border-collapse:collapse;mso-table-lspace:0pt;mso-table-rspace:0pt}
img{border:0;outline:none;text-decoration:none;-ms-interpolation-mode:bicubic}
a{color:${c.link}}
@media only screen and (max-width:600px){
.ml-outer{padding:24px 16px !important}
.ml-button,.ml-button-label{display:block !important;text-align:center !important}
}
@media (prefers-color-scheme:dark){
.ml-page{background-color:${DARK.page} !important}
.ml-ink,.ml-ink p,.ml-ink h1,.ml-ink td{color:${DARK.ink} !important}
.ml-muted,.ml-muted a,.ml-ink td.ml-muted{color:${DARK.muted} !important}
.ml-rule{border-color:${DARK.rule} !important}
.ml-ink a:not(.ml-button-label){color:${DARK.ink} !important}
.ml-logo{background-color:#ffffff !important;padding:6px 8px !important}
.ml-button-fades{background-color:${DARK.ink} !important}
.ml-button-fades a{color:${DARK.page} !important}
}
[data-ogsc] .ml-page{background-color:${DARK.page} !important}
[data-ogsc] .ml-ink,[data-ogsc] .ml-ink p,[data-ogsc] .ml-ink h1,[data-ogsc] .ml-ink td{color:${DARK.ink} !important}
[data-ogsc] .ml-muted,[data-ogsc] .ml-muted a{color:${DARK.muted} !important}
[data-ogsc] .ml-logo{background-color:#ffffff !important;padding:6px 8px !important}
</style>
<!--[if mso]><style>body,table,td,div,p,a,h1{font-family:'Segoe UI',Arial,sans-serif !important}</style><![endif]-->`;

export const EMAIL_ACTION_MARK = '<!--email-action-->';
export const EMAIL_ACTION_END = '<!--/email-action-->';

export function emailActionHtml(label: string, url: string): string {
  const href = safeUrl(url);
  return `${EMAIL_ACTION_MARK}${href === null ? '' : `<p><a href="${escapeHtml(href)}">${escapeHtml(label)}</a></p>`}${EMAIL_ACTION_END}`;
}

export function emailBlocksHtml(blocks: readonly EmailBlock[]): string {
  const c = coloursOf(null);
  return blocks.map((b) => blockHtml(b, c)).filter((h) => h !== '').join('\n');
}

export function emailBlocksText(blocks: readonly EmailBlock[]): string {
  return blocks.map(blockText).filter((t) => t !== '').join('\n\n');
}

export function layoutEmail(email: LayoutEmail): LaidOutEmail {
  const c = coloursOf(email.brand.colour);
  const lang = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(email.lang ?? '') ? (email.lang as string) : 'en';
  const subject = email.subject.replace(/[\r\n]+/g, ' ').trim();
  const body = email.body.map((b) => blockHtml(b, c)).filter((h) => h !== '');
  const firstWords =
    email.body
      .filter((b) => b.kind === 'text' || b.kind === 'html' || b.kind === 'note')
      .flatMap((b) => paragraphsOf(blockText(b)))
      .map((p) => p.split(/\s+/).filter((word) => !word.includes('://')).join(' '))
      .find((t) => t.trim() !== '') ?? '';
  const preheader = (email.preheader ?? firstWords).replace(/\s+/g, ' ').trim().slice(0, 140);
  const html = `<!doctype html>
<html lang="${escapeHtml(lang)}" dir="ltr" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="X-UA-Compatible" content="IE=edge">
<meta name="x-apple-disable-message-reformatting">
<meta name="format-detection" content="telephone=no,date=no,address=no,email=no">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${escapeHtml(subject)}</title>
<!--[if mso]><noscript><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript><![endif]-->
${STYLE(c)}
</head>
<body class="ml-page" style="margin:0;padding:0;background-color:${PAGE}">
${preheader === '' ? '' : preheaderHtml(preheader)}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="ml-page" style="background-color:${PAGE}">
<tr><td align="center" class="ml-outer" style="padding:40px 24px">
<!--[if mso]><table role="presentation" width="${WIDTH}" align="center" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:${WIDTH}px;margin:0 auto">
<tr><td style="padding:0 0 32px">${headerHtml(email.brand)}</td></tr>
<tr><td class="ml-ink" style="font-family:${FONT};font-size:16px;line-height:26px;color:${INK}">
${body.join('\n')}
</td></tr>
<tr><td class="ml-muted ml-rule" style="padding:24px 0 0;border-top:1px solid ${RULE};font-family:${FONT};font-size:12px;line-height:18px;color:${MUTED}">${footerHtml(email.footer, email.brand)}</td></tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr>
</table>
</body>
</html>`;
  const words = email.text === undefined ? email.body.map(blockText).filter((t) => t !== '').join('\n\n') : email.text.trim();
  const text = [words, `--\n${footerText(email.footer, email.brand)}`].filter((t) => t !== '').join('\n\n');
  return { subject, text, html };
}
