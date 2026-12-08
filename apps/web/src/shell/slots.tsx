// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';

interface Slots {
  topBar: HTMLElement | null;
  setTopBar: (element: HTMLElement | null) => void;
  settingsMenu: HTMLElement | null;
  setSettingsMenu: (element: HTMLElement | null) => void;
}

const ShellSlots = createContext<Slots | null>(null);

export function ShellSlotsProvider({ children }: { children: ReactNode }) {
  const [topBar, setTopBar] = useState<HTMLElement | null>(null);
  const [settingsMenu, setSettingsMenu] = useState<HTMLElement | null>(null);
  const value = useMemo(() => ({ topBar, setTopBar, settingsMenu, setSettingsMenu }), [topBar, settingsMenu]);
  return <ShellSlots.Provider value={value}>{children}</ShellSlots.Provider>;
}

export function TopBarSlot() {
  const slots = useContext(ShellSlots);
  return slots ? <div ref={slots.setTopBar} className="contents" data-testid="top-bar-parts" /> : null;
}

export function useTopBarSlot(): HTMLElement | null {
  return useContext(ShellSlots)?.topBar ?? null;
}

export function SettingsMenuSlot() {
  const slots = useContext(ShellSlots);
  return slots ? <div ref={slots.setSettingsMenu} className="flex min-h-0 flex-1 flex-col" data-testid="settings-menu" /> : null;
}

export function useSettingsMenuSlot(): HTMLElement | null {
  return useContext(ShellSlots)?.settingsMenu ?? null;
}
