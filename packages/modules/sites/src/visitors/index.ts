// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { registerKindHooks, type RecordUndoTarget } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import type { Deps } from '../deps.ts';
import { analyticsTools, analyticsUndoTargets } from '../tools/analytics.ts';
import { chatWidgetTools, widgetUndoTargets } from '../tools/chat-widgets.ts';
import { consentBannerTools } from '../tools/consent-banner.ts';
import { trackingTools, trackingUndoTargets, visitTimeline } from '../tools/tracking.ts';

const VISIT_KIND = 'sites-visit';

export function visitorTools(deps: Deps): AnyTool[] {
  registerKindHooks(VISIT_KIND, { timeline: visitTimeline });
  return [...consentBannerTools(deps), ...trackingTools(deps), ...analyticsTools(deps), ...chatWidgetTools(deps)];
}

export const visitorUndoTargets: Readonly<Record<string, RecordUndoTarget>> = { ...trackingUndoTargets, ...analyticsUndoTargets, ...widgetUndoTargets };
