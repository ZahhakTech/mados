// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { useLayoutEffect, useRef, useState } from 'react';
import type { GoogleAnswer } from './types.ts';

const ELEMENTS = new Set(['div', 'span', 'a', 'p', 'style', 'svg', 'g', 'path', 'circle', 'rect', 'title']);
const ATTRIBUTES = new Set(['class', 'role', 'dir', 'aria-label', 'aria-hidden', 'style', 'xmlns', 'viewBox', 'width', 'height', 'x', 'y', 'cx', 'cy', 'r', 'd', 'fill', 'stroke', 'stroke-width', 'fill-rule', 'clip-rule', 'transform', 'focusable']);
const CSS = /^(?:align-(?:items|self)|background-color|border(?:-(?:top|right|bottom|left))?(?:-(?:color|style|width))?|border(?:-(?:top|bottom)-(?:left|right))?-radius|box-sizing|box-shadow|-webkit-tap-highlight-color|position|transform|color|column-gap|cursor|direction|display|flex(?:-basis|-direction|-grow|-shrink|-wrap)?|font(?:-family|-size|-weight|-style)?|gap|(?:min-|max-)?(?:height|width)|justify-content|line-height|margin(?:-(?:top|right|bottom|left|inline|inline-start|inline-end))?|opacity|overflow(?:-x|-y)?|padding(?:-(?:top|right|bottom|left|inline|inline-start|inline-end))?|scrollbar-width|text-align|text-decoration(?:-line|-style|-color|-thickness)?|text-wrap-mode|text-overflow|user-select|vertical-align|white-space(?:-collapse)?)$/;

function safeStyle(style: CSSStyleDeclaration): boolean {
  return Array.from(style).every((key) => {
    const value = style.getPropertyValue(key);
    if (key === 'background-image') return /^linear-gradient\([#A-Za-z0-9.,%()\s-]+\)$/i.test(value) && !/(?:url|image|var|attr)\s*\(/i.test(value);
    if (key.startsWith('border-image-')) return ['none', '100%', '1', '0', 'stretch', 'initial'].includes(value);
    if (/^background-(?:position-[xy]|size|repeat|attachment|origin|clip)$/.test(key)) return value === 'initial';
    if (key === 'position') return /^(?:relative|absolute|static)$/.test(value);
    return CSS.test(key) && !/[\\@]|(?:url|image|var|attr)\s*\(/i.test(value) && (key !== 'cursor' || /^(?:pointer|auto|default)$/.test(value));
  });
}
function safeRules(rules: CSSRuleList): boolean {
  return Array.from(rules).every((rule) => {
    if (rule instanceof CSSMediaRule) return safeRules(rule.cssRules);
    return rule instanceof CSSStyleRule && !/:host|::slotted|::part/i.test(rule.selectorText) && safeStyle(rule.style) && !rule.cssRules?.length;
  });
}
function searchLink(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && (
      (['www.google.com', 'google.com'].includes(url.hostname) && url.pathname === '/search') ||
      (url.hostname === 'vertexaisearch.cloud.google.com' && url.pathname.startsWith('/grounding-api-redirect/'))
    );
  } catch { return false; }
}

function showSuggestions(root: ShadowRoot, html: string): boolean {
  const template = document.createElement('template');
  template.innerHTML = html;
  const styles: CSSStyleSheet[] = [];
  let links = 0;
  for (const element of template.content.querySelectorAll('*')) {
    if (!ELEMENTS.has(element.localName)) return false;
    for (const { name, value } of Array.from(element.attributes)) {
      if (element.localName === 'a' && ['href', 'target', 'rel'].includes(name)) continue;
      if (!ATTRIBUTES.has(name)) return false;
      if (name === 'style' && (!(element instanceof HTMLElement || element instanceof SVGElement) || !safeStyle(element.style))) return false;
      if ((name === 'fill' || name === 'stroke') && !/^(?:#[0-9a-f]{3,8}|none|currentcolor|[a-z]+)$/i.test(value)) return false;
    }
    if (element.localName === 'a') {
      if (element.namespaceURI !== 'http://www.w3.org/1999/xhtml' || !searchLink(element.getAttribute('href') ?? '')) return false;
      element.setAttribute('target', '_blank');
      element.setAttribute('rel', 'noopener noreferrer');
      links++;
    }
    if (element.localName === 'style') {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(element.textContent ?? '');
      if (!safeRules(sheet.cssRules)) return false;
      styles.push(sheet);
      element.remove();
    }
  }
  if (!links) return false;
  root.adoptedStyleSheets = styles;
  root.replaceChildren(template.content);
  return true;
}

export function GoogleGroundedAnswer({ answer, unavailable }: { answer: GoogleAnswer | null; unavailable: string }) {
  const host = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const markup = answer?.grounding.searchEntryPoint.renderedContent;
  useLayoutEffect(() => {
    if (!host.current) return;
    const root = host.current.shadowRoot ?? host.current.attachShadow({ mode: 'open' });
    root.replaceChildren();
    root.adoptedStyleSheets = [];
    setVisible(!!markup && showSuggestions(root, markup));
  }, [markup]);
  return (
    <div className="w-full min-w-0" data-testid="assistant-grounded-answer">
      {visible && answer ? (
        <>
          <p className="whitespace-pre-wrap break-words text-message">{answer.text}</p>
          <ul className="my-2 flex flex-wrap gap-2">
            {answer.grounding.groundingChunks.map(({ web }, i) => (
              <li key={i}><a className="text-text-accent underline" href={web.uri} target="_blank" rel="noopener noreferrer">{web.title || web.uri}</a></li>
            ))}
          </ul>
        </>
      ) : <p className="text-small text-text-muted">{unavailable}</p>}
      <div className="relative max-w-full overflow-x-auto contain-paint" ref={host} />
    </div>
  );
}
