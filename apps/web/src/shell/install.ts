// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { useSyncExternalStore } from 'react';

interface InstallEvent extends Event {
  prompt: () => Promise<unknown>;
}

interface InstallState {
  offer: InstallEvent | null;
  installed: boolean;
}

let state: InstallState = { offer: null, installed: false };
const listeners = new Set<() => void>();
const set = (next: InstallState) => {
  state = next;
  for (const listener of listeners) listener();
};

if (typeof window !== 'undefined') {
  state = { offer: null, installed: window.matchMedia?.('(display-mode: standalone)').matches === true };
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    set({ ...state, offer: event as InstallEvent });
  });
  window.addEventListener('appinstalled', () => set({ offer: null, installed: true }));
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function useInstall(): { installed: boolean; install: (() => void) | null } {
  const now = useSyncExternalStore(subscribe, () => state, () => state);
  const offer = now.offer;
  return {
    installed: now.installed,
    install: offer
      ? () => {
          void offer.prompt();
          set({ ...state, offer: null });
        }
      : null,
  };
}
