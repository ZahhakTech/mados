// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { useSyncExternalStore } from 'react';

export interface Keyboard {
  open: boolean;
  inset: number;
  visible: number | null;
}

const CLOSED: Keyboard = { open: false, inset: 0, visible: null };
const KEYBOARD_MIN = 120;
const NOT_TYPED = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file', 'image', 'hidden']);

let current = CLOSED;
const listeners = new Set<() => void>();
let tallest = { width: 0, height: 0 };

function typing(): boolean {
  const el = document.activeElement;
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable || el instanceof HTMLTextAreaElement) return true;
  return el instanceof HTMLInputElement && !NOT_TYPED.has(el.type);
}

function measure(): Keyboard {
  const width = window.innerWidth;
  if (width !== tallest.width || window.innerHeight > tallest.height) tallest = { width, height: window.innerHeight };
  if (!window.matchMedia('(pointer: coarse)').matches) return CLOSED;
  const view = window.visualViewport;
  if (view && view.scale <= 1.01) {
    const visible = Math.round(view.height + view.offsetTop);
    const inset = document.documentElement.clientHeight - visible;
    if (inset >= KEYBOARD_MIN) return { open: true, inset, visible };
  }
  const wasResized = current.open && current.visible === null;
  return tallest.height - window.innerHeight >= KEYBOARD_MIN && (typing() || wasResized) ? { open: true, inset: 0, visible: null } : CLOSED;
}

function update() {
  const next = measure();
  if (next.open === current.open && next.inset === current.inset && next.visible === current.visible) return;
  current = next;
  for (const changed of listeners) changed();
}

function subscribe(changed: () => void): () => void {
  listeners.add(changed);
  if (listeners.size === 1) {
    window.visualViewport?.addEventListener('resize', update);
    window.visualViewport?.addEventListener('scroll', update);
    window.addEventListener('resize', update);
    document.addEventListener('focusin', update);
    document.addEventListener('focusout', update);
    update();
  }
  return () => {
    listeners.delete(changed);
    if (listeners.size > 0) return;
    window.visualViewport?.removeEventListener('resize', update);
    window.visualViewport?.removeEventListener('scroll', update);
    window.removeEventListener('resize', update);
    document.removeEventListener('focusin', update);
    document.removeEventListener('focusout', update);
  };
}

export function useKeyboard(): Keyboard {
  return useSyncExternalStore(subscribe, () => current, () => CLOSED);
}
