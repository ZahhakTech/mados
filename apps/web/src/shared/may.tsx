// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useAllowed } from '../api/boot.ts';

export type May = Set<string> | null | undefined;

export const mayShow = (may: May, tool: string | undefined): boolean => tool === undefined || may === null || (may !== undefined && may.has(tool));

const NONE: May = new Set<string>();

export function useMay(tools: readonly string[], options: { failedIsNone?: boolean } = {}): { may: May; probe: ReactNode } {
  const [may, setMay] = useState<May>(undefined);
  return { may, probe: <MayProbe tools={tools} onResult={setMay} failed={options.failedIsNone ? NONE : null} /> };
}

function MayProbe({ tools, onResult, failed: onFail }: { tools: readonly string[]; onResult: (may: May) => void; failed: May }) {
  const { allowed, failed } = useAllowed(tools);
  useEffect(() => onResult(failed ? onFail : allowed ? new Set(allowed) : undefined), [failed, allowed, onResult, onFail]);
  return null;
}

export function IfMay({ tool, children }: { tool: string; children: ReactNode }) {
  const { may, probe } = useMay(useMemo(() => [tool], [tool]));
  return (
    <>
      {probe}
      {may !== undefined && mayShow(may, tool) ? children : null}
    </>
  );
}
