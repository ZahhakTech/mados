// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { useToolQuery } from '../api/api-context.tsx';
import { useApp } from '../app-context.tsx';
import type { RecordKindConfig } from './types.ts';
import { plainKey } from '../shared/plain-key.ts';

export { plainKey };

export function useFieldLabel(kind: RecordKindConfig): (key: string) => string {
  const { t } = useApp();
  const custom = useToolQuery('custom-fields.list', { kind: kind.kind });
  return (key) => {
    const standard = kind.standardFields.find((f) => f.key === key);
    if (standard) return t(standard.label);
    const field = custom.data?.fields.find((f) => f.key === key || f.id === key);
    return field ? field.name : plainKey(key);
  };
}
