// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { findRecords, hiddenKeys, loadFields, mayDo, resolveKind, seenIds, type Place } from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { TRIGGER_BY_KIND } from './catalogue.ts';

export interface Need {
  fields?: readonly string[];
  record?: { kind: string; id: string };
  module?: string;
  keyed?: true;
}

const OWN_FACTS: ReadonlySet<string> = new Set(['eventId', 'at', 'actor', 'contactId']);

export function needsOf(firing: { kind: string; facts: Record<string, unknown>; values?: Readonly<Record<string, readonly string[]>> | undefined }): Record<string, Need> {
  const spec = TRIGGER_BY_KIND.get(firing.kind);
  const out: Record<string, Need> = {};
  for (const fact of Object.keys(firing.facts)) {
    if (OWN_FACTS.has(fact)) continue;
    const named = firing.values?.[fact];
    if (named !== undefined) {
      out[fact] = { fields: named };
      continue;
    }
    const sight = spec?.facts.find((f) => f.name === fact)?.sight;
    if (sight === undefined) {
      if (spec?.seenIn) out[fact] = { module: spec.seenIn };
      continue;
    }
    if (sight === 'plain') continue;
    if (sight === 'field-keyed') out[fact] = { keyed: true };
    else if ('module' in sight) out[fact] = { module: sight.module };
    else if ('record' in sight) {
      const id = firing.facts[sight.idFact];
      out[fact] = { fields: sight.fields, record: { kind: sight.record, id: typeof id === 'string' ? id : '' } };
    } else if ('fieldOf' in sight) {
      const field = firing.facts[sight.fieldOf];
      out[fact] = { fields: typeof field === 'string' && field !== '' ? [field] : [] };
    } else out[fact] = { fields: sight.fields };
  }
  return out;
}

export interface Judge {
  hidden(kind: string): Promise<ReadonlySet<string>>;
  may(module: string): Promise<boolean>;
  sees(record: { kind: string; id: string }): Promise<boolean>;
}

export function judgeOf(reader: ToolContext, place: Place, known: ReadonlyMap<string, ReadonlySet<string>> = new Map()): Judge {
  const db = reader.db as ClientBase;
  const hidden = new Map<string, Promise<ReadonlySet<string>>>(known.size === 0 ? [] : [...known].map(([kind, set]) => [kind, Promise.resolve(set)]));
  const rights = new Map<string, Promise<boolean>>();
  const seen = new Map<string, Promise<boolean>>();
  const may = (module: string): Promise<boolean> => {
    let asked = rights.get(module);
    if (asked === undefined) {
      asked = mayDo(reader, place, module, 'view');
      rights.set(module, asked);
    }
    return asked;
  };
  return {
    hidden(kind) {
      let asked = hidden.get(kind);
      if (asked === undefined) {
        asked = loadFields(db, place, kind).then((defs) => hiddenKeys(defs, reader.visibility));
        hidden.set(kind, asked);
      }
      return asked;
    },
    may,
    sees(record) {
      const key = `${record.kind}:${record.id}`;
      let asked = seen.get(key);
      if (asked === undefined) {
        asked = (async () => {
          if (record.id === '') return false;
          const info = (await findRecords(db, place, [record.id])).get(record.id);
          if (info === undefined || info.kind !== record.kind) return false;
          if (!(await may((await resolveKind(db, place, info.kind)).module))) return false;
          return (await seenIds(reader, place, [info])).has(info.id);
        })();
        seen.set(key, asked);
      }
      return asked;
    },
  };
}

export async function factsAsSeen(facts: Record<string, unknown>, needs: Readonly<Record<string, Need>>, kind: string | null, judge: Judge | null): Promise<{ facts: Record<string, unknown>; withheld: string[] }> {
  const withheld: string[] = [];
  const out: Record<string, unknown> = { ...facts };
  const drop = (fact: string) => {
    delete out[fact];
    withheld.push(fact);
  };
  for (const [fact, need] of Object.entries(needs)) {
    if (!Object.hasOwn(facts, fact)) continue;
    if (judge === null) {
      drop(fact);
      continue;
    }
    if (need.module !== undefined && !(await judge.may(need.module))) {
      drop(fact);
      continue;
    }
    if (need.record !== undefined) {
      if (!(await judge.sees(need.record))) {
        drop(fact);
        continue;
      }
      const hidden = await judge.hidden(need.record.kind);
      if ((need.fields ?? []).some((field) => hidden.has(field))) drop(fact);
      continue;
    }
    if (kind === null) continue;
    if (need.fields !== undefined && need.fields.length > 0) {
      const hidden = await judge.hidden(kind);
      if (need.fields.some((field) => hidden.has(field))) drop(fact);
      continue;
    }
    if (need.keyed === true) {
      const value = facts[fact];
      if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
      const hidden = await judge.hidden(kind);
      const gone = Object.keys(value).filter((key) => hidden.has(key));
      if (gone.length === 0) continue;
      out[fact] = Object.fromEntries(Object.entries(value).filter(([key]) => !gone.includes(key)));
      for (const key of gone) withheld.push(`${fact}.${key}`);
    }
  }
  return { facts: withheld.length === 0 ? facts : out, withheld };
}

export function isWithheld(withheld: readonly string[] | undefined, path: string): boolean {
  return (withheld ?? []).some((w) => path === w || path.startsWith(`${w}.`));
}
