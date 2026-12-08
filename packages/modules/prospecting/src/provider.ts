// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export interface ProspectHit {
  ref: string;
  name: string;
  category: string | null;
  address: string | null;
  city: string | null;
  phone: string | null;
  email: string | null;
  website: string | null;
  rating: number | null;
  reviewCount: number;
}

export const AUDIT_AREAS = ['website', 'reviews', 'listings', 'social', 'ads', 'ai-answers'] as const;
export type AuditArea = (typeof AUDIT_AREAS)[number];

export interface AreaReport {
  area: AuditArea;
  score: number;
  findings: string[];
  fixes: string[];
}

export type SearchAnswer = { ok: true; results: ProspectHit[] } | { ok: false; reason: string };
export type AuditAnswer = { ok: true; found: false } | { ok: true; found: true; name: string; website: string | null; areas: AreaReport[] } | { ok: false; reason: string };

export interface ProspectData {
  readonly available?: boolean;
  readonly name: string;
  search(query: { category: string; city: string; limit: number }): Promise<SearchAnswer>;
  audit(business: { name: string; website: string | null; city: string | null; ref: string | null }): Promise<AuditAnswer>;
}
