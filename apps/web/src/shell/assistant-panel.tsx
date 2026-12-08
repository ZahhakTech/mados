// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export { AssistantPanel } from '../assistant/panel.tsx';

import { createContext, useContext } from 'react';

export interface AboutChip {
  kind: 'form' | 'survey' | 'quiz' | 'site' | 'workflow' | 'record';
  id: string;
  part?: string;
  label: string;
}

export interface OpenAssistantOptions {
  firstRun?: boolean;
  prompt?: string;
  about?: readonly AboutChip[];
}

export const AssistantOpener = createContext<((options?: OpenAssistantOptions) => void) | null>(null);

export const useOpenAssistant = () => useContext(AssistantOpener);
