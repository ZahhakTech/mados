// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { hiddenAnywhere, recordDocuments, rows } from '@mados/record-core';
import type { SearchSource } from '@mados/search';
import { RECORD_LINE } from './records.ts';

export const OBJECT_RECORD_SEARCH: SearchSource = {
  index: 'records',
  takes: (kind) => kind === RECORD_LINE,
  async documents(db, place, _kind, ids) {
    const found = await rows<{ id: string; kind: string }>(db, 'SELECT id, kind FROM records WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])', [
      place.subAccountId,
      place.accountId,
      [...ids],
    ]);
    const byKind = new Map<string, string[]>();
    for (const r of found) byKind.set(r.kind, [...(byKind.get(r.kind) ?? []), r.id]);
    const hidden = await hiddenAnywhere(db, place);
    const docs = [];
    for (const [kind, of] of byKind) for (const item of (await recordDocuments(db, place, kind, of, hidden))) docs.push(item);
    return docs;
  },
  every: () => Promise.resolve([]),
};
