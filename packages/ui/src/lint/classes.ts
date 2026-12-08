// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

const PALETTE =
  'slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|mauve|olive|mist|taupe|black|white';
const COLOUR_UTILITIES =
  'bg|text|border(?:-[xytrblse])?|ring|ring-offset|outline|fill|stroke|from|via|to|divide|placeholder|caret|accent|decoration|shadow|inset-shadow|inset-ring|drop-shadow|text-shadow';
const PALETTE_CLASS = new RegExp(`^(?:${COLOUR_UTILITIES})-(?:${PALETTE})(?:-\\d{2,3})?(?:/\\d+)?$`);
const DEFAULT_TEXT_SIZE = /^text-(?:xs|sm|base|lg|[2-9]?xl)(?:\/.*)?$/;
const PHYSICAL =
  /^(?:m[lr]|p[lr]|scroll-m[lr]|scroll-p[lr]|left|right|border-[lr]|rounded-(?:[lr]|tl|tr|bl|br)|text-(?:left|right)|float-(?:left|right)|clear-(?:left|right))(?:-|$)/;
const LOGICAL: Record<string, string> = {
  ml: 'ms',
  mr: 'me',
  pl: 'ps',
  pr: 'pe',
  left: 'start',
  right: 'end',
  'border-l': 'border-s',
  'border-r': 'border-e',
  'rounded-l': 'rounded-s',
  'rounded-r': 'rounded-e',
  'rounded-tl': 'rounded-ss',
  'rounded-tr': 'rounded-se',
  'rounded-bl': 'rounded-es',
  'rounded-br': 'rounded-ee',
  'text-left': 'text-start',
  'text-right': 'text-end',
};

export const RAW_COLOUR = /(?:^|[^\w&/-])#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})(?![\w-])|\b(?:rgba?|hsla?|hwb|oklch|oklab|lab|lch|color)\(/i;

export function utilityOf(cls: string): string {
  let depth = 0;
  let start = 0;
  for (let i = 0; i < cls.length; i++) {
    const c = cls[i];
    if (c === '[' || c === '(') depth++;
    else if (c === ']' || c === ')') depth--;
    else if (c === ':' && depth === 0) start = i + 1;
  }
  return cls.slice(start).replace(/^!/, '').replace(/!$/, '').replace(/^-/, '');
}

export function classProblem(cls: string): string | null {
  const utility = utilityOf(cls);
  const bracket = utility.indexOf('[');
  const paren = utility.search(/-\(/);
  if (bracket !== -1 || paren !== -1) {
    const inside = bracket !== -1 ? utility.slice(bracket + 1, utility.lastIndexOf(']')) : utility.slice(paren + 2, -1);
    if (/^var\(--[\w-]+\)$/.test(inside) || (paren !== -1 && /^--[\w-]+$/.test(inside))) return null;
    return `"${cls}" is a one-off value. Use a token utility (such as p-3, h-control, text-body or bg-surface), or add the value to design/tokens.json`;
  }
  if (PALETTE_CLASS.test(utility)) {
    return `"${cls}" uses Tailwind's palette, not a token. Use a token colour such as bg-surface, text-text-muted or border-border`;
  }
  if (DEFAULT_TEXT_SIZE.test(utility)) {
    return `"${cls}" is not one of our type styles. Use one from design/tokens.json, such as text-body, text-small or text-title-md`;
  }
  if (PHYSICAL.test(utility)) {
    const head = Object.keys(LOGICAL)
      .sort((a, b) => b.length - a.length)
      .find((k) => utility === k || utility.startsWith(`${k}-`));
    const hint = head ? ` Use ${LOGICAL[head]}${utility.slice(head.length)} instead` : ' Use the logical (start and end) form instead';
    return `"${cls}" is fixed to the left or right, so it breaks right-to-left layouts.${hint}`;
  }
  return null;
}

export function classListProblems(classes: string): string[] {
  return classes
    .split(/\s+/)
    .filter(Boolean)
    .map(classProblem)
    .filter((p): p is string => p !== null);
}
