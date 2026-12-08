// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createContext, useContext } from 'react';
import type { Dashboard, Widget } from './types.ts';

export type SaveFirst = <T>(edit: (saved: Dashboard) => Promise<T>) => Promise<T | null>;

export const SaveFirstContext = createContext<SaveFirst | null>(null);

export const isUnsaved = (dashboard: Dashboard) => dashboard.version === 0;

export function useEdit(dashboard: Dashboard): SaveFirst {
  const saveFirst = useContext(SaveFirstContext);
  return (edit) => (isUnsaved(dashboard) && saveFirst ? saveFirst(edit) : edit(dashboard));
}

export const widgetOn = (saved: Dashboard, from: Dashboard, widget: Widget): Widget => saved.widgets[from.widgets.indexOf(widget)] ?? widget;
