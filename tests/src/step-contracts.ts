// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export type Shipped = Record<string, { handlers: number[]; newest: number }>;

export interface StepContracts {
  current(): Shipped;
  newest(kind: string): number;
  handles(kind: string, contract: number): boolean;
  merged(shipped: Shipped): Shipped;
  replace(shipped: Shipped): void;
}

const FIRST: Shipped[string] = { handlers: [1], newest: 1 };

export function createStepContracts(): StepContracts {
  let now: Shipped = {};
  const of = (kind: string) => now[kind] ?? FIRST;
  return {
    current: () => structuredClone(now),
    newest: (kind) => of(kind).newest,
    handles: (kind, contract) => of(kind).handlers.includes(contract),
    merged(shipped) {
      for (const [kind, { handlers, newest }] of Object.entries(shipped)) {
        if (!handlers.includes(newest)) throw new Error(`the deploy ships ${kind} step contract ${newest} as the newest, but no handler for it`);
      }
      return { ...structuredClone(now), ...structuredClone(shipped) };
    },
    replace(shipped) {
      now = structuredClone(shipped);
    },
  };
}
