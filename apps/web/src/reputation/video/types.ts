// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ToolOutput } from '../../api/tools.generated.ts';

export type Collector = ToolOutput<'testimonials.collectors.get'>;
export type Testimonial = ToolOutput<'testimonials.list'>['testimonials'][number];

export type CollectorContent = Pick<Collector, 'welcome' | 'questions' | 'attribution' | 'thankYou' | 'look' | 'statement' | 'consentWording'> & { maxSeconds: number; maxBytes: number };

export type CollectorDraft = Pick<Collector, 'name' | 'welcome' | 'questions' | 'attribution' | 'thankYou' | 'look'>;

export const MAX_SECONDS = 180;
export const MAX_BYTES = 45 * 1024 * 1024;

export const COLLECTOR_READS = ['testimonials.collectors.list', 'testimonials.collectors.get'];
export const TESTIMONIAL_READS = ['testimonials.list', 'testimonials.get', ...COLLECTOR_READS];
