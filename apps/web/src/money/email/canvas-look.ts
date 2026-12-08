// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DEFAULT_TOKEN_VALUES, EMAIL_LOOK } from '@mados/shared';

export type Tokens = Readonly<Record<string, string | null>>;

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const FONT_FAMILY = /^[A-Za-z0-9][A-Za-z0-9 ,'-]{0,199}$/;

export const safeColour = (value: unknown): string | null => (typeof value === 'string' && HEX.test(value.trim()) ? value.trim() : null);
export const safeFont = (value: unknown): string | null => (typeof value === 'string' && FONT_FAMILY.test(value.trim()) ? value.trim() : null);

export function tokensFor(brand: Tokens, usesBrandStyles: boolean): Tokens {
  return usesBrandStyles ? { ...DEFAULT_TOKEN_VALUES, ...Object.fromEntries(Object.entries(brand).filter(([, v]) => v !== null)) } : DEFAULT_TOKEN_VALUES;
}

const L = EMAIL_LOOK;

export function ownColour(type: string, prop: string): string | null {
  return type === 'button' && prop === 'colour' ? L.button.colour : null;
}

const pad =([a, b]: readonly [number, number]) => `${a}px ${b}px`;

export function canvasCss(tokens: Tokens): string {
  const text = safeColour(tokens['colour.text']) ?? L.fallback.text;
  const primary = safeColour(tokens['colour.primary']) ?? L.fallback.primary;
  const accent = safeColour(tokens['colour.accent']) ?? L.fallback.accent;
  const page = safeColour(tokens['colour.background']) ?? L.fallback.background;
  const body = safeFont(tokens['font.body']) ?? L.fallback.font;
  const heading = safeFont(tokens['font.heading']) ?? L.fallback.font;
  return `
.ec { width: ${L.width}px; max-width: 100%; background: ${page}; color: ${text}; font-family: ${body}; text-align: start; }
.ec * { box-sizing: border-box; }
.ec .ec-section { background: var(--ec-bg, transparent); }
.ec .ec-run-start { padding-top: var(--ec-run-pad, ${L.sectionPadding}px); }
.ec .ec-run-end { padding-bottom: var(--ec-run-pad, ${L.sectionPadding}px); }
.ec .ec-row { display: flex; padding: var(--ec-run-pad, ${L.sectionPadding}px) 0; }
.ec .ec-column { flex: var(--ec-grow, 1) 1 var(--ec-basis, 0%); min-width: 0; }
.ec .ec-heading { padding: var(--ec-pady, ${L.padding.text[0]}px) ${L.padding.text[1]}px; margin: 0; font-weight: bold; line-height: ${L.heading.lineHeight}; color: var(--ec-colour, ${text}); font-family: var(--ec-font, ${heading}); text-align: var(--ec-align, left); overflow-wrap: anywhere; }
.ec .ec-heading-1 { font-size: ${L.heading.sizes[0]}px; }
.ec .ec-heading-2 { font-size: ${L.heading.sizes[1]}px; }
.ec .ec-heading-3 { font-size: ${L.heading.sizes[2]}px; }
.ec .ec-text { padding: var(--ec-pady, ${L.padding.text[0]}px) ${L.padding.text[1]}px; font-size: ${L.text.size}px; line-height: ${L.text.lineHeight}; color: var(--ec-colour, ${text}); font-family: var(--ec-font, ${body}); text-align: var(--ec-align, left); white-space: pre-wrap; overflow-wrap: anywhere; }
.ec .ec-footer { padding: var(--ec-pady, ${L.padding.text[0]}px) ${L.padding.text[1]}px; font-size: ${L.footer.size}px; line-height: ${L.text.lineHeight}; color: ${L.footer.colour}; font-family: ${body}; text-align: var(--ec-align, center); white-space: pre-wrap; overflow-wrap: anywhere; }
.ec .ec-button-cell { padding: var(--ec-pady, ${L.padding.button[0]}px) ${L.padding.button[1]}px; text-align: var(--ec-align, left); }
.ec .ec-button { display: inline-block; padding: ${pad(L.button.innerPadding)}; border-radius: ${L.button.radius}px; background: var(--ec-bg, ${primary}); color: var(--ec-colour, ${L.button.colour}); font-family: ${body}; font-size: ${L.button.size}px; font-weight: bold; line-height: 1.2; white-space: pre-wrap; overflow-wrap: anywhere; }
.ec .ec-image-cell { padding: var(--ec-pady, ${L.padding.image[0]}px) ${L.padding.image[1]}px; text-align: center; }
.ec .ec-image { display: inline-block; width: var(--ec-width, 100%); max-width: 100%; height: auto; vertical-align: top; }
.ec .ec-divider-cell { padding: var(--ec-pady, ${L.padding.divider[0]}px) ${L.padding.divider[1]}px; }
.ec .ec-divider { border: 0; border-top: ${L.divider.width}px solid var(--ec-colour, ${accent}); margin: 0; }
.ec .ec-spacer { height: var(--ec-height, ${L.spacer.height}px); }
.ec .ec-social { padding: var(--ec-pady, ${L.padding.text[0]}px) ${L.padding.text[1]}px; display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; font-size: 13px; font-family: ${body}; }
.ec .ec-social-item { display: inline-flex; align-items: center; gap: 6px; color: ${text}; }
.ec .ec-social-icon { display: inline-flex; width: 24px; height: 24px; align-items: center; justify-content: center; border-radius: 3px; background: ${text}; color: ${page}; font-weight: bold; font-size: 12px; text-transform: uppercase; }
.ec .ec-html { padding: var(--ec-pady, ${L.padding.text[0]}px) ${L.padding.text[1]}px; }
.ec .ec-html iframe { display: block; width: 100%; height: 120px; border: 0; pointer-events: none; background: ${page}; }
.ec [contenteditable] { outline: none; cursor: text; }
.ec .ec-aside { inset-inline-start: calc(100% + var(--ec-aside, 0px) + 8px); }
.ec .ec-mark { font-size: 0; }
.ec .ec-logo { text-align: var(--ec-align, center); }
.ec .ec-video-button { margin-top: 12px; }
.ec .ec-products { display: flex; flex-wrap: wrap; padding: 0 12px; }
.ec .ec-product { flex: 0 0 calc(100% / var(--ec-per, 2)); min-width: 0; display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 12px; text-align: center; font-size: ${L.text.size}px; line-height: ${L.text.lineHeight}; color: var(--ec-colour, ${text}); }
.ec .ec-product .ec-image { width: 100%; }
.ec .ec-product-name { font-size: ${L.product.name}px; }
.ec .ec-review { display: flex; flex-direction: column; align-items: center; gap: 10px; padding: ${pad(L.padding.text)}; text-align: center; font-size: ${L.text.size}px; color: var(--ec-colour, ${text}); }
.ec .ec-stars { color: ${L.review.star}; font-size: ${L.review.starSize}px; letter-spacing: 4px; line-height: 1; }
.ec .ec-faq { margin: 0 0 ${L.faq.gap}px; }
.ec .ec-faq:last-child { margin-bottom: 0; }
.ec .ec-chip { font-family: inherit; white-space: nowrap; cursor: default; }
.ec .ec-marked ul, .ec .ec-marked ol { margin: 0; padding-inline-start: 24px; }
.ec .ec-marked ul { list-style: disc; }
.ec .ec-marked ol { list-style: decimal; }
.ec .ec-marked a { color: inherit; text-decoration: underline; }
`;
}
