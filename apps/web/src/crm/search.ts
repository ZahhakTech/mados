// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export interface OpportunitiesSearch {
  pipeline?: string;
  view?: OpportunitiesView;
}

export function validateOpportunitiesSearch(search: Record<string, unknown>): OpportunitiesSearch {
  return {
    ...(typeof search['pipeline'] === 'string' ? { pipeline: search['pipeline'] } : {}),
    ...(search['view'] === 'board' || search['view'] === 'list' || search['view'] === 'forecast' ? { view: search['view'] } : {}),
  };
}

export function validateObjectsSearch(search: Record<string, unknown>): { object?: string } {
  return typeof search['object'] === 'string' ? { object: search['object'] } : {};
}

export const TASKS_VIEWS = ['mine', 'all', 'overdue', 'done', 'projects'] as const;
export type TasksView = (typeof TASKS_VIEWS)[number];

export function validateTasksSearch(search: Record<string, unknown>): { view?: TasksView } {
  const view = search['view'];
  return typeof view === 'string' && (TASKS_VIEWS as readonly string[]).includes(view) ? { view: view as TasksView } : {};
}

export function validatePipelinesSearch(search: Record<string, unknown>): { edit?: string } {
  const edit = search['edit'];
  return typeof edit === 'string' ? { edit } : {};
}

export type OpportunitiesView = 'board' | 'list' | 'forecast';
