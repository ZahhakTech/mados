// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AreaReport, AuditAnswer, ProspectData, ProspectHit, SearchAnswer } from '@mados/prospecting';
import { AUDIT_AREAS } from '@mados/prospecting';

export const FAKE_PROSPECTS = 'fake-prospects';

export interface FakeProspects {
  port: ProspectData;
  business(details: { name: string; category: string; city: string; website?: string | null; email?: string | null; phone?: string | null; rating?: number | null; reviewCount?: number; scores?: Partial<Record<(typeof AUDIT_AREAS)[number], number>> }): string;
  refOf(name: string): string;
  unlist(ref: string): void;
  failNext(reason: string): void;
  calls(): { searches: number; audits: number };
  reset(): void;
}

const LYON_BAKERIES = ['Northwind Bakery', 'Boulangerie du Parc', 'Le Fournil', 'Pain & Co', 'Maison Brioche', 'La Mie Dorée', 'Croissant Rouge', 'Les Deux Moulins', 'Atelier Levain', 'Four à Bois'];

interface Listed extends ProspectHit {
  live: boolean;
  scores: Record<(typeof AUDIT_AREAS)[number], number>;
}

const fold = (s: string) => s.trim().toLowerCase();

export function createFakeProspects(): FakeProspects {
  const listed = new Map<string, Listed>();
  let made = 0;
  let failure: string | null = null;
  let searches = 0;
  let audits = 0;

  const business: FakeProspects['business'] = (d) => {
    const n = ++made;
    const ref = `place-${n}`;
    const scores = Object.fromEntries(AUDIT_AREAS.map((area, i) => [area, d.scores?.[area] ?? 40 + ((n * 7 + i * 11) % 50)])) as Listed['scores'];
    listed.set(ref, {
      ref,
      name: d.name,
      category: d.category,
      address: `${n} Rue de la République, ${d.city}`,
      city: d.city,
      phone: d.phone === undefined ? `+3347800${String(1000 + n).slice(-4)}` : d.phone,
      email: d.email === undefined ? null : d.email,
      website: d.website === undefined ? null : d.website,
      rating: d.rating === undefined ? 4.2 : d.rating,
      reviewCount: d.reviewCount ?? 20 + n,
      live: true,
      scores,
    });
    return ref;
  };

  const seed = () => {
    for (const name of LYON_BAKERIES) {
      business({ name, category: 'bakery', city: 'Lyon', ...(name === 'Northwind Bakery' ? { website: 'https://northwind.example', email: 'hello@northwind.example' } : {}) });
    }
  };
  seed();

  const failed = (): { ok: false; reason: string } | null => {
    if (failure === null) return null;
    const reason = failure;
    failure = null;
    return { ok: false, reason };
  };
  const hit = (l: Listed): ProspectHit => ({ ref: l.ref, name: l.name, category: l.category, address: l.address, city: l.city, phone: l.phone, email: l.email, website: l.website, rating: l.rating, reviewCount: l.reviewCount });
  const report = (l: Listed): AreaReport[] =>
    AUDIT_AREAS.map((area) => {
      const score = l.scores[area];
      return score >= 80
        ? { area, score, findings: [`${l.name}'s ${area} is in good shape.`], fixes: [] }
        : { area, score, findings: [`${l.name}'s ${area} scores ${score} of 100.`], fixes: [`Improve ${l.name}'s ${area}.`] };
    });

  const port: ProspectData = {
    name: FAKE_PROSPECTS,
    search(query): Promise<SearchAnswer> {
      searches++;
      const fail = failed();
      if (fail) return Promise.resolve(fail);
      const results = [...listed.values()].filter((l) => l.live && fold(l.category ?? '') === fold(query.category) && fold(l.city ?? '') === fold(query.city)).slice(0, query.limit);
      return Promise.resolve({ ok: true, results: results.map(hit) });
    },
    audit(b): Promise<AuditAnswer> {
      audits++;
      const fail = failed();
      if (fail) return Promise.resolve(fail);
      const byRef = b.ref === null ? undefined : listed.get(b.ref);
      const found =
        byRef ??
        [...listed.values()].find((l) => (b.website !== null && l.website !== null && fold(l.website) === fold(b.website)) || (fold(l.name) === fold(b.name) && (b.city === null || fold(l.city ?? '') === fold(b.city))));
      if (!found?.live) return Promise.resolve({ ok: true, found: false });
      return Promise.resolve({ ok: true, found: true, name: found.name, website: found.website, areas: report(found) });
    },
  };

  return {
    port,
    business,
    refOf(name) {
      const found = [...listed.values()].find((l) => fold(l.name) === fold(name));
      if (!found) throw new Error(`fake-prospects lists no ${name}`);
      return found.ref;
    },
    unlist(ref) {
      const found = listed.get(ref);
      if (found) found.live = false;
    },
    failNext(reason) {
      failure = reason;
    },
    calls: () => ({ searches, audits }),
    reset() {
      listed.clear();
      made = 0;
      failure = null;
      searches = 0;
      audits = 0;
      seed();
    },
  };
}
